// @ts-expect-error Тест запускается tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается tsx с Node-типами.
import test from 'node:test'
import { deviceName } from './deviceIdentity'
import { listenBoardUnloadRelease } from './boardUnloadRelease'

// Уходя, страница говорит серверу «меня больше нет» — см. boardUnloadRelease.

function fakeBrowser() {
  const listeners = new Map<string, Array<() => void>>()
  const requests: Array<{ url: unknown; keepalive: unknown; body: unknown }> = []
  const window = {
    addEventListener: (type: string, listener: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    removeEventListener: (type: string, listener: () => void) => {
      listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener))
    },
  }
  const fetch = (url: unknown, init?: RequestInit) => {
    requests.push({ url, keepalive: init?.keepalive, body: init?.body })
    return Promise.resolve(new Response('{}'))
  }
  return {
    window,
    fetch,
    requests,
    fire: (type: string) => { for (const listener of [...(listeners.get(type) ?? [])]) listener() },
    count: (type: string) => listeners.get(type)?.length ?? 0,
  }
}

/** Подменяет в Node окно и сеть; у Node `fetch` без сеттера, поэтому — через дескриптор. */
async function withBrowser<T>(run: (browser: ReturnType<typeof fakeBrowser>) => Promise<T>): Promise<T> {
  const browser = fakeBrowser()
  const target = globalThis as unknown as Record<string, unknown>
  const saved = ['window', 'fetch'].map((key) => [key, Object.getOwnPropertyDescriptor(target, key)] as const)
  for (const [key, value] of [['window', browser.window], ['fetch', browser.fetch]] as const) {
    Object.defineProperty(target, key, { configurable: true, writable: true, value })
  }
  try {
    return await run(browser)
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(target, key, descriptor)
      else delete target[key]
    }
  }
}

test('уходящая страница отпускает доску переживающим выгрузку запросом', async () => {
  await withBrowser(async (browser) => {
    listenBoardUnloadRelease('доска', () => 'браузер~вкладка')
    browser.fire('pagehide')
    assert.equal(browser.requests.length, 1)
    assert.equal(browser.requests[0].url, '/api/board-presence')
    assert.equal(browser.requests[0].keepalive, true, 'обычный запрос браузер на выгрузке обрывает')
    assert.deepEqual(JSON.parse(String(browser.requests[0].body)), {
      project: 'доска', clientId: 'браузер~вкладка', device: deviceName(), action: 'release',
    })
  })
})

test('не отмечались — нечего и отпускать', async () => {
  await withBrowser(async (browser) => {
    listenBoardUnloadRelease('доска', () => null)
    browser.fire('pagehide')
    assert.deepEqual(browser.requests, [])
  })
})

test('остановка снимает подписку', async () => {
  await withBrowser(async (browser) => {
    const stop = listenBoardUnloadRelease('доска', () => 'браузер~вкладка')
    assert.equal(browser.count('pagehide'), 1)
    stop()
    assert.equal(browser.count('pagehide'), 0)
    browser.fire('pagehide')
    assert.deepEqual(browser.requests, [])
  })
})

test('вне браузера подписка просто ничего не делает', () => {
  const target = globalThis as unknown as Record<string, unknown>
  const saved = Object.getOwnPropertyDescriptor(target, 'window')
  delete target.window
  try {
    const stop = listenBoardUnloadRelease('доска', () => 'браузер~вкладка')
    assert.equal(typeof stop, 'function')
    stop()
  } finally {
    if (saved) Object.defineProperty(target, 'window', saved)
  }
})
