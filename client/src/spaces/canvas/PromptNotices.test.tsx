import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PromptNotices } from './PromptNotices'

function render(patch: Partial<React.ComponentProps<typeof PromptNotices>> = {}): string {
  return renderToStaticMarkup(
    <PromptNotices
      projectSource="local"
      serverStatus={null}
      serverStatusReady={false}
      catalogEmpty
      catalogError={false}
      onRetryCatalog={() => {}}
      replacementNumber={undefined}
      onCancelReplacement={() => {}}
      localError={null}
      onDismissLocalError={() => {}}
      editorNotice={null}
      onDismissEditorNotice={() => {}}
      {...patch}
    />,
  )
}

test('не показывает offline и пустой каталог до первого подтверждённого статуса', () => {
  const html = render()
  assert.doesNotMatch(html, /Server unavailable|model catalog unavailable|Loading CanAI models/)
})

test('ошибка каталога на локальной доске объясняет источник и оставляет Retry models', () => {
  const html = render({ catalogError: true, catalogErrorReason: 'transient' })
  assert.match(html, /CanAI model catalog unavailable/)
  assert.match(html, /Your prompt and references stay here/)
  assert.match(html, /Retry models to enable generation/)
  assert.match(html, />Retry models</)
})

test('загрузка каталога блокирует повторную кнопку и на cloud называет сервер команды', () => {
  const html = render({ projectSource: 'cloud', catalogError: true, catalogLoading: true })
  assert.doesNotMatch(html, /catalog unavailable/)
  assert.match(html, /Loading team server models/)
  assert.match(html, /Generation waits for the model list/)
  assert.match(html, /disabled=""/)
  assert.match(html, />Loading models…</)
})

test('готовый каталог убирает сообщение и кнопку повтора', () => {
  assert.doesNotMatch(render({ catalogEmpty: false }), /Retry models|Loading models|catalog unavailable/)
})

test('ошибка доступа на локальной доске не предлагает вход на сервер команды', () => {
  const html = render({ catalogError: true, catalogErrorReason: 'auth' })
  assert.match(html, /CanAI server requires authorization/)
  assert.doesNotMatch(html, /Sign in to the team server/)
})

test('после grace window честно показывает подтверждённый offline', () => {
  const html = render({ serverStatusReady: true })
  assert.match(html, /Server unavailable/)
})

test('shows a backup review notice and a distinct blocked-generation notice', () => {
  const recovered = render({ serverStatus: {
    falConfigured: true, mockMode: false,
    jobsRecovery: { state: 'recovered-backup' }, recoveryNeedsReview: true,
  } })
  assert.match(recovered, /Recovered data needs review/)
  assert.match(recovered, /Media cleanup is paused/)
  assert.doesNotMatch(recovered, /Generation is temporarily blocked/)

  const blocked = render({ serverStatus: {
    falConfigured: true, mockMode: false,
    jobsRecovery: { state: 'blocked' }, recoveryNeedsReview: true,
  } })
  assert.match(blocked, /Generation queue needs recovery/)
  assert.match(blocked, /Generation is temporarily blocked/)
  assert.doesNotMatch(blocked, /CanAI restored a backup/)
})

test('в деморежиме явно сообщает, что AI и списаний нет, даже при сохранённом ключе', () => {
  const html = render({ serverStatus: { falConfigured: true, mockMode: true } })
  assert.match(html, /Test results only/)
  assert.match(html, /there are no charges/)
})
