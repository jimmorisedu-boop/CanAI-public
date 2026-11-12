import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { api } from '../../api'
import type { CatalogModel } from '../../types'
import {
  catalogErrorReason,
  loadCatalogSnapshot,
  notifyCatalogChanged,
  resetCatalogCacheForTests,
} from './genOptions'

const editionManifest = new URL('../../../../PUBLIC-SOURCE-MANIFEST.json', import.meta.url)
const localEdition = fs.existsSync(editionManifest)
  && (JSON.parse(fs.readFileSync(editionManifest, 'utf8')) as { edition?: string }).edition === 'local'

const model = (id: string): CatalogModel => ({
  id,
  name: id,
  kind: 'image',
  params: [],
})

function deferred<T>(): {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('catalog requests are singleflight per source and invalidating local keeps cloud cached', async () => {
  resetCatalogCacheForTests()
  const previousLocal = api.models
  const previousCloud = api.cloudAccountModels
  const localResponse = deferred<{ models: CatalogModel[] }>()
  const cloudResponse = deferred<{ models: CatalogModel[] }>()
  let localCalls = 0
  let cloudCalls = 0
  ;(api as unknown as { models: typeof api.models }).models = () => {
    localCalls += 1
    return localResponse.promise
  }
  ;(api as unknown as { cloudAccountModels: typeof api.cloudAccountModels }).cloudAccountModels = () => {
    cloudCalls += 1
    return cloudResponse.promise
  }
  try {
    const localA = loadCatalogSnapshot('local')
    const localB = loadCatalogSnapshot('local')
    const cloud = localEdition ? undefined : loadCatalogSnapshot('cloud')
    await Promise.resolve()
    assert.equal(localCalls, 1)
    assert.equal(cloudCalls, localEdition ? 0 : 1)

    localResponse.resolve({ models: [model('local-a')] })
    cloudResponse.resolve({ models: [model('cloud-a')] })
    assert.deepEqual((await Promise.all([localA, localB]))[0].models.map((item) => item.id), ['local-a'])
    if (localEdition) {
      notifyCatalogChanged('local')
      assert.deepEqual((await loadCatalogSnapshot('local')).models.map(item => item.id), ['local-a'])
      assert.equal(localCalls, 2, 'invalidation refreshes the local catalogue')
      assert.equal(cloudCalls, 0, 'the local edition never fetches a team catalogue')
      return
    }
    assert.deepEqual((await cloud!).models.map((item) => item.id), ['cloud-a'])

    notifyCatalogChanged('local')
    assert.deepEqual((await loadCatalogSnapshot('cloud')).models.map((item) => item.id), ['cloud-a'])
    assert.equal(cloudCalls, 1)
  } finally {
    ;(api as unknown as { models: typeof api.models }).models = previousLocal
    ;(api as unknown as { cloudAccountModels: typeof api.cloudAccountModels }).cloudAccountModels = previousCloud
    resetCatalogCacheForTests()
  }
})

test('stale response after invalidation cannot repopulate the source cache', async () => {
  resetCatalogCacheForTests()
  const previousLocal = api.models
  const first = deferred<{ models: CatalogModel[] }>()
  const second = deferred<{ models: CatalogModel[] }>()
  let calls = 0
  ;(api as unknown as { models: typeof api.models }).models = () => {
    calls += 1
    return calls === 1 ? first.promise : second.promise
  }
  try {
    const stale = loadCatalogSnapshot('local')
    notifyCatalogChanged('local')
    const fresh = loadCatalogSnapshot('local')
    await Promise.resolve()
    assert.equal(calls, 2)
    first.resolve({ models: [model('stale')] })
    await stale
    second.resolve({ models: [model('fresh')] })
    await fresh
    assert.deepEqual((await loadCatalogSnapshot('local')).models.map((item) => item.id), ['fresh'])
  } finally {
    ;(api as unknown as { models: typeof api.models }).models = previousLocal
    resetCatalogCacheForTests()
  }
})

test('rejected singleflight is cleared even when its consumer is gone', async () => {
  resetCatalogCacheForTests()
  const previousLocal = api.models
  let calls = 0
  ;(api as unknown as { models: typeof api.models }).models = () => {
    calls += 1
    return calls === 1
      ? Promise.reject(new Error('temporary network outage'))
      : Promise.resolve({ models: [model('recovered')] })
  }
  try {
    await assert.rejects(loadCatalogSnapshot('local'))
    await Promise.resolve()
    assert.deepEqual((await loadCatalogSnapshot('local')).models.map((item) => item.id), ['recovered'])
    assert.equal(calls, 2)
  } finally {
    ;(api as unknown as { models: typeof api.models }).models = previousLocal
    resetCatalogCacheForTests()
  }
})

test('catalog errors distinguish authentication, permission, transient and unknown failures', () => {
  assert.equal(catalogErrorReason(new Error('offline')), 'transient')
  assert.equal(catalogErrorReason({ status: 503 }), 'transient')
  assert.equal(catalogErrorReason({ status: 401 }), 'auth')
  assert.equal(catalogErrorReason({ status: 403 }), 'permission')
  assert.equal(catalogErrorReason({ status: 429 }), 'transient')
  assert.equal(catalogErrorReason({ status: 400 }), 'unknown')
})

test('an invalid model list is a load failure and cannot poison the next retry', async () => {
  resetCatalogCacheForTests()
  const previousLocal = api.models
  let calls = 0
  api.models = () => Promise.resolve(++calls === 1
    ? { models: null as unknown as CatalogModel[] }
    : { models: [model('valid-after-retry')] })
  try {
    await assert.rejects(loadCatalogSnapshot('local'), /Invalid model catalog response/)
    assert.deepEqual((await loadCatalogSnapshot('local')).models.map(item => item.id), ['valid-after-retry'])
    assert.equal(calls, 2)
  } finally {
    api.models = previousLocal
    resetCatalogCacheForTests()
  }
})
