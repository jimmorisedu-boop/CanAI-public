import assert from 'node:assert/strict'
import test from 'node:test'

test('content-filter failures explain the reason and next action in both device languages', () => {
  const previous = languageStore.getSnapshot()
  const error = 'Gemini blocked the request: PROHIBITED_CONTENT'
  try {
    languageStore.set('en')
    const english = systemMessage(error)
    assert.match(english, /content filter.*PROHIBITED_CONTENT/u)
    assert.match(english, /reference files.*another Assistant model/u)
    languageStore.set('ru')
    const russian = systemMessage(error)
    assert.match(russian, /фильтр.*PROHIBITED_CONTENT/u)
    assert.match(russian, /референсы.*другую модель/u)
    assert.equal(systemMessage(russian), russian)
    languageStore.set('en')
    assert.equal(systemMessage(russian), english)
    assert.equal(systemMessage('Provider is temporarily unavailable'), 'Provider is temporarily unavailable')
  } finally { languageStore.set(previous) }
})
import { systemErrorMessage, systemMessage, systemStatusMessage, SYSTEM_ERROR_FALLBACK } from './systemMessage'
import { languageStore } from '../i18n/language'
import { onToast, showErrorToast } from '../spaces/canvas/toastBus'
import { FOLDER_MEDIA_LIMIT_ERROR } from '../../../packages/project-context/media'

test('a translated folder-limit error reaches the toast without losing its explanation', () => {
  const previous = languageStore.getSnapshot()
  let shown: string | undefined
  const off = onToast(event => { if (event.type === 'show') shown = event.toast.message })
  try {
    languageStore.set('ru')
    const apiMessage = systemMessage(FOLDER_MEDIA_LIMIT_ERROR)
    assert.match(apiMessage, /1000.*2 ГБ/u)
    showErrorToast(apiMessage)
    assert.equal(shown, apiMessage)
    assert.equal(systemMessage(systemMessage(apiMessage)), apiMessage)
    languageStore.set('en')
    assert.equal(systemMessage(apiMessage), FOLDER_MEDIA_LIMIT_ERROR)
  } finally { off(); languageStore.set(previous) }
})

test('known translated failures remain readable while unknown provider text stays guarded', () => {
  const previous = languageStore.getSnapshot()
  try {
    languageStore.set('ru')
    for (const message of ['A project media file exceeds 128 MB or has an invalid size.', 'Failed to run assistant', SYSTEM_ERROR_FALLBACK]) {
      const rendered = systemMessage(message)
      assert.equal(systemMessage(rendered), rendered)
    }
    assert.equal(systemMessage('Новый неизвестный ответ провайдера'), systemMessage(SYSTEM_ERROR_FALLBACK))
    assert.equal(systemMessage('Provider returned "Неизвестная ошибка"'), systemMessage(SYSTEM_ERROR_FALLBACK))
  } finally { languageStore.set(previous) }
})

test('предупреждение о локальном медиа переводит и причину, и пояснение', () => {
  const previous = languageStore.getSnapshot()
  try {
    languageStore.set('ru')
    assert.equal(systemMessage('Only you have this object: the file has not yet been uploaded to the team server.'),
      'Правка осталась только у вас: файл ещё не загружен на сервер команды')
    languageStore.set('en')
    assert.equal(systemMessage('Only you have this object: embedded file instead of link.'),
      'Only you have this object: embedded file instead of link.')
  } finally { languageStore.set(previous) }
})

test('known legacy server errors keep a concrete English explanation', () => {
  assert.equal(systemMessage('Тип файла не поддерживается'), 'This file type is not supported.')
  assert.equal(systemMessage('  ТИП ФАЙЛА НЕ ПОДДЕРЖИВАЕТСЯ.  '), 'This file type is not supported.')
  assert.equal(systemMessage('Диалог не найден'), 'Chat not found.')
  assert.equal(systemMessage('Не удалось загрузить описание модели'), 'Could not load the model description.')
  assert.equal(systemMessage('Файл проекта повреждён'), 'The project file is corrupted.')
  assert.equal(systemMessage('Сервер команды сбросил вход.'), 'The team server reset your sign-in.')
  assert.equal(systemMessage('отменено'), 'Cancelled')
})

test('quote expiry and changed-price errors stay readable across locales and repeated rendering', () => {
  const previous = languageStore.getSnapshot()
  const legacyExpiry = 'Срок котировки истёк — запросите новую'
  const expiry = 'The price estimate expired before launch. Try again to get a new price. No generation was started.'
  const changed = 'The generation price changed while waiting. Review the updated price and try again.'
  const full = 'The team generation queue is full. Try again shortly. No generation was started.'
  const unknownRussian = 'Цена провайдера изменилась неизвестным образом'
  try {
    languageStore.set('en')
    assert.equal(systemMessage(legacyExpiry), expiry)
    assert.equal(systemMessage(`  ${legacyExpiry.toUpperCase()}.  `), expiry)
    assert.equal(systemMessage(systemMessage(legacyExpiry)), expiry)
    assert.equal(systemMessage(changed), changed)
    assert.equal(systemMessage(full), full)
    assert.equal(systemMessage(unknownRussian), SYSTEM_ERROR_FALLBACK)

    languageStore.set('ru')
    const russianExpiry = systemMessage(expiry)
    const russianChanged = systemMessage(changed)
    const russianFull = systemMessage(full)
    assert.match(russianExpiry, /Срок оценки цены истёк до запуска/u)
    assert.match(russianChanged, /Цена генерации изменилась во время ожидания/u)
    assert.match(russianFull, /Очередь генерации.*заполнена/u)
    assert.equal(systemMessage(russianFull), russianFull)
    assert.equal(systemMessage(russianExpiry), russianExpiry)
    assert.equal(systemMessage(russianChanged), russianChanged)
    assert.equal(systemMessage(expiry), russianExpiry)
    assert.equal(systemMessage(changed), russianChanged)
    assert.equal(systemMessage(unknownRussian), systemMessage(SYSTEM_ERROR_FALLBACK))

    languageStore.set('en')
    assert.equal(systemMessage(russianExpiry), expiry)
    assert.equal(systemMessage(russianChanged), changed)
    assert.equal(systemMessage(russianFull), full)
  } finally { languageStore.set(previous) }
})

test('English context is retained around a legacy server error', () => {
  assert.equal(systemMessage('Upload failed: Тип файла не поддерживается'), 'Upload failed: This file type is not supported.')
})

test('structured codes preserve a useful action for unrecognized legacy messages', () => {
  assert.equal(systemMessage('Vimeo отдаёт видео только после входа в аккаунт', undefined, 'MEDIA_LINK_LOGIN_REQUIRED'),
    'Sign in to the source website to download this file.')
})

test('unknown Russian system errors use an English fallback rather than leaking into the interface', () => {
  assert.equal(systemMessage('Новый текст ошибки старого сервера'), SYSTEM_ERROR_FALLBACK)
  assert.equal(systemMessage('Новый текст ошибки', 'Could not export the board.'), 'Could not export the board.')
  assert.equal(systemMessage(undefined, 'Could not export the board.'), 'Could not export the board.')
})

test('English errors and quoted user names retain their original text', () => {
  for (const message of [
    'HTTP 429: rate limit exceeded',
    'constructor',
    '__proto__',
    'Board "Моя доска" is read-only',
    'Could not upload «котик.png»',
    'Could not open “Педро”',
  ]) assert.equal(systemMessage(message), message)
})

test('quoted provider failures and serialized errors cannot bypass English presentation', () => {
  assert.equal(systemMessage('Provider returned "Неизвестная ошибка"'), SYSTEM_ERROR_FALLBACK)
  assert.equal(systemMessage('{"error":"Ошибка сервера"}'), SYSTEM_ERROR_FALLBACK)
  assert.equal(systemMessage('Provider returned: "Ошибка сервера"'), `Provider returned: ${SYSTEM_ERROR_FALLBACK}`)
})

test('typed error fields accept persisted strings without mutating the raw value', () => {
  const persisted = { error: 'Нет связи', code: 'NETWORK', retryable: true }
  assert.equal(systemErrorMessage(persisted.error), 'Connection lost.')
  assert.deepEqual(persisted, { error: 'Нет связи', code: 'NETWORK', retryable: true })
})

test('progress fields use a neutral English stage while preserving unknown raw text', () => {
  assert.equal(systemStatusMessage('загрузка'), 'Uploading…')
  assert.equal(systemStatusMessage('ожидание'), 'Waiting…')
  assert.equal(systemStatusMessage('Неизвестная стадия'), 'Working…')
  assert.equal(systemStatusMessage('Uploading…'), 'Uploading…')
  assert.equal(systemStatusMessage('constructor'), 'constructor')
  assert.equal(systemStatusMessage('__proto__'), '__proto__')
})


test('folder preparation and part progress stay readable after repeated localization', () => {
  const previous = languageStore.getSnapshot()
  try {
    languageStore.set('ru')
    for (const status of ['Preparing project files (2/1668)…', 'Uploading project files (50/1668)…', 'Analyzing project files (17/120) · part 2/3…']) {
      const shown = systemMessage(status)
      assert.equal(systemMessage(shown), shown)
      assert.equal(systemStatusMessage(status), shown)
      assert.match(shown, /файлов проекта/)
    }
  } finally { languageStore.set(previous) }
})
