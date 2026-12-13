import assert from 'node:assert/strict'
import test from 'node:test'
import { installShell, shellNavigation, tabletCachePolicy } from './serviceWorker.js'

test('service worker никогда не кэширует приватные API и медиа', () => {
  for (const path of ['/v3/me', '/v3/projects/p1', '/api/models', '/media/private.png']) {
    assert.equal(tabletCachePolicy(new URL(`https://canai.test${path}`), false), 'network-only')
  }
})

test('service worker кэширует только app shell внутри /tablet', () => {
  assert.equal(
    tabletCachePolicy(new URL('https://canai.test/tablet/assets/tablet-ABC.js'), false),
    'cache-first',
  )
  assert.equal(
    tabletCachePolicy(new URL('https://canai.test/tablet/project/p1'), true),
    'shell-navigation',
  )
  assert.equal(
    tabletCachePolicy(new URL('https://canai.test/admin'), true),
    'network-only',
  )
})

function fakeCacheStorage() {
  const putOrder: string[] = []
  const entries = new Map<string, Response>()
  const cache = {
    put: async (key: RequestInfo | URL, value: Response) => {
      const k = typeof key === 'string' ? key : key instanceof URL ? key.pathname : new URL(key.url).pathname
      putOrder.push(k)
      entries.set(k, value)
    },
  } as unknown as Cache
  const storage = {
    open: async () => cache,
    match: async (key: RequestInfo | URL) => {
      const k = typeof key === 'string' ? key : key instanceof URL ? key.pathname : new URL(key.url).pathname
      return entries.get(k)
    },
  } as unknown as CacheStorage
  return { storage, entries, putOrder }
}

test('installShell caches referenced assets before caching /tablet/ HTML atomically', async () => {
  const { storage, entries, putOrder } = fakeCacheStorage()
  const okFetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/tablet/') {
      return new Response('<script src="/tablet/assets/app.js"></script>', { status: 200, headers: { 'content-type': 'text/html' } })
    }
    return new Response('ok', { status: 200 })
  }) as typeof fetch

  await installShell(storage, okFetch)
  assert.equal(entries.has('/tablet/'), true)
  assert.equal(entries.has('/tablet/assets/app.js'), true)
  assert.ok(putOrder.indexOf('/tablet/assets/app.js') < putOrder.indexOf('/tablet/'))

  const partial = fakeCacheStorage()
  const failAssetFetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/tablet/') {
      return new Response('<script src="/tablet/assets/missing.js"></script>', { status: 200, headers: { 'content-type': 'text/html' } })
    }
    return new Response('missing', { status: 500 })
  }) as typeof fetch

  await assert.rejects(() => installShell(partial.storage, failAssetFetch), /500/)
  assert.equal(partial.entries.has('/tablet/'), false)
})

test('shellNavigation avoids caching /tablet/ HTML if referenced assets fail to fetch', async () => {
  const { storage, entries } = fakeCacheStorage()
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
    if (url.includes('/tablet/assets/broken.js')) return new Response('nope', { status: 502 })
    return new Response('<script src="/tablet/assets/broken.js"></script>', { status: 200, headers: { 'content-type': 'text/html' } })
  }) as typeof fetch

  const res = await shellNavigation(new Request('https://canai.test/tablet/board/1'), storage, fetcher)
  assert.equal(res.status, 200)
  assert.equal(entries.has('/tablet/'), false)
})
