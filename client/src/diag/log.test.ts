import assert from 'node:assert/strict'
import test from 'node:test'
import { clearLog, dumpLogText, getLogEntries, log, logEvent } from './log.js'
import { sanitizeLogValue } from './logSanitize.js'

test('журнал копится сам, без включения, и не растёт бесконечно', () => {
  clearLog()
  for (let i = 0; i < 1600; i += 1) logEvent('debug', 'gen', `шаг ${i}`)
  const entries = getLogEntries()
  assert.ok(entries.length <= 1500, `кольцо не должно расти: ${entries.length}`)
  assert.equal(entries.at(-1)?.event, 'шаг 1599', 'последние записи обязаны сохраниться')
  assert.ok(!entries.some((entry) => entry.event === 'шаг 0'), 'самые старые вытесняются')
})

test('в журнал не попадают ни base64, ни секреты, ни простыни', () => {
  const clean = sanitizeLogValue({
    src: `data:image/png;base64,${'A'.repeat(50_000)}`,
    falKey: 'секрет-который-нельзя-пересылать',
    accessToken: 'abc',
    prompt: 'п'.repeat(1000),
    ok: true,
  }) as Record<string, string>
  assert.ok(clean.src.startsWith('data:image/png;base64,…'), clean.src)
  assert.ok(clean.src.length < 60, 'картинка обязана схлопнуться в одну строку')
  assert.equal(clean.falKey, '[hidden]')
  assert.equal(clean.accessToken, '[hidden]')
  assert.ok(clean.prompt.length < 260, 'длинный промпт обрезается')
  assert.equal(clean.ok as unknown, true)
})

test('строка запроса у ссылки на медиа не засоряет журнал', () => {
  assert.equal(sanitizeLogValue('/media/кадр.png?v=1712345678901'), '/media/кадр.png?…')
})

test('запись в журнал не бросает ни на чём', () => {
  clearLog()
  const loop: Record<string, unknown> = { name: 'сам на себя' }
  loop.self = loop
  assert.doesNotThrow(() => log.error('cloud', 'правка отклонена', loop))
  assert.doesNotThrow(() => log.info('net', 'ответ', undefined))
  assert.doesNotThrow(() => log.info('net', 'ответ', 42))
  assert.equal(getLogEntries().length, 3)
})

test('выгрузка читается глазами и содержит событие с данными', () => {
  clearLog()
  log.error('cloud', 'правка отклонена', { code: 'invalid', reason: 'Недопустимый jobId pending' })
  const text = dumpLogText({ Доска: 'prj_1' })
  assert.match(text, /CanAI log/)
  assert.match(text, /Доска: prj_1/)
  assert.match(text, /ERROR/)
  assert.match(text, /правка отклонена/)
  assert.match(text, /Недопустимый jobId pending/)
})

test('url query/hash и секреты внутри строк и ошибок редактируются в журнале', () => {
  assert.equal(sanitizeLogValue('ws://host:8787/socket?token=secret-jwt#frag'), 'ws://host:8787/socket?…')
  assert.equal(sanitizeLogValue('https://site.test/board#secret=123'), 'https://site.test/board#…')
  const sanitizedMsg = sanitizeLogValue(new Error('GET wss://relay.test/ws?token=abc failed with Authorization: Bearer topsecret_123 and Cookie: sid=xyz; pin=9999')) as { error: string; message: string }
  assert.ok(!sanitizedMsg.message.includes('topsecret_123'), sanitizedMsg.message)
  assert.ok(!sanitizedMsg.message.includes('sid=xyz'), sanitizedMsg.message)
  assert.ok(!sanitizedMsg.message.includes('token=abc'), sanitizedMsg.message)
  assert.ok(!sanitizedMsg.message.includes('9999'), sanitizedMsg.message)

  clearLog()
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { href: 'https://canai.local/board?token=secret&pin=1234#frag' } },
  })
  try {
    const dumped = dumpLogText()
    assert.match(dumped, /URL: https:\/\/canai\.local\/board/)
    assert.ok(!dumped.includes('token=secret'), dumped)
    assert.ok(!dumped.includes('#frag'), dumped)
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
