import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createCatalogResource } from './catalogResource'

function clock() {
  let id = 0
  const queued = new Map<number, () => void>()
  const delays: number[] = []
  return {
    delays,
    schedule(callback: () => void, delay: number) {
      delays.push(delay)
      const token = ++id
      queued.set(token, callback)
      return () => { queued.delete(token) }
    },
    size: () => queued.size,
    async drain() {
      let count = 0
      while (queued.size) {
        assert.ok(++count <= 10, 'automatic retries must stop')
        const [token, callback] = queued.entries().next().value!
        queued.delete(token)
        callback()
        await setImmediate()
      }
    },
  }
}

test('two subscribers share one bounded retry burst and recover together after manual retry', async () => {
  const timers = clock()
  let failing = true
  let calls = 0
  const resource = createCatalogResource(async () => {
    calls++
    if (failing) throw { status: 503 }
    return ['restored-model']
  }, { schedule: timers.schedule })
  const left: string[] = []
  const right: string[] = []
  const unsubscribeLeft = resource.subscribe(() => left.push(resource.getSnapshot().phase))
  const unsubscribeRight = resource.subscribe(() => right.push(resource.getSnapshot().phase))
  const first = resource.load()
  assert.equal(resource.load(), first)
  await assert.rejects(first)
  assert.equal(calls, 1)
  assert.equal(timers.size(), 1)
  await timers.drain()
  assert.equal(calls, 4, 'one initial request and at most three automatic retries for the source')
  assert.ok(timers.delays.every((delay, index, all) => index === 0 || delay > all[index - 1]!), 'automatic retries back off')
  assert.equal(resource.getSnapshot().phase, 'error')
  failing = false
  resource.retry()
  resource.retry()
  assert.equal(resource.getSnapshot().phase, 'loading', 'Retry immediately enters the busy state')
  await setImmediate()
  assert.equal(calls, 5)
  assert.deepEqual(resource.getSnapshot().data, ['restored-model'])
  assert.equal(resource.getSnapshot().errorReason, null)
  assert.equal(left.at(-1), 'ready')
  assert.deepEqual(left, right, 'all subscribers receive the same error/loading/success states')
  unsubscribeLeft()
  unsubscribeRight()
})

test('permission failures do not retry or recover on focus and another source has its own retry budget', async () => {
  const timers = clock()
  let cloudCalls = 0
  let localCalls = 0
  const cloud = createCatalogResource(async () => { cloudCalls++; throw { status: 403 } }, { schedule: timers.schedule })
  const local = createCatalogResource(async () => { localCalls++; throw { status: 503 } }, { schedule: timers.schedule })
  const stopCloud = cloud.subscribe(() => {})
  const stopLocal = local.subscribe(() => {})
  await assert.rejects(cloud.load())
  cloud.recover()
  cloud.recover()
  await setImmediate()
  assert.equal(cloudCalls, 1)
  assert.equal(timers.size(), 0)
  await assert.rejects(local.load())
  await timers.drain()
  assert.equal(localCalls, 4)
  assert.equal(cloud.getSnapshot().errorReason, 'permission')
  assert.equal(local.getSnapshot().errorReason, 'transient')
  stopCloud()
  stopLocal()
})

test('failed unmounted requests clear pending state and a new subscriber can load models', async () => {
  const timers = clock()
  let reject!: (error: unknown) => void
  let calls = 0
  const resource = createCatalogResource(() => {
    calls++
    return calls === 1 ? new Promise<string[]>((_, fail) => { reject = fail }) : Promise.resolve(['new'])
  }, { schedule: timers.schedule })
  const stop = resource.subscribe(() => {})
  const first = resource.load()
  await setImmediate()
  stop()
  reject(new Error('connection lost'))
  await assert.rejects(first)
  assert.equal(timers.size(), 0)
  const stopNext = resource.subscribe(() => {})
  assert.deepEqual(await resource.load(), ['new'])
  assert.equal(calls, 2)
  stopNext()
})

test('an obsolete rejection cannot clear a new in-flight request after catalog invalidation', async () => {
  let rejectOld!: (error: unknown) => void
  let resolveNew!: (value: string[]) => void
  let calls = 0
  const resource = createCatalogResource(() => ++calls === 1
    ? new Promise<string[]>((_, reject) => { rejectOld = reject })
    : new Promise<string[]>((resolve) => { resolveNew = resolve }))
  const old = resource.load()
  await setImmediate()
  resource.invalidate(false)
  const fresh = resource.load()
  await setImmediate()
  rejectOld(new Error('old request failed'))
  await assert.rejects(old)
  assert.equal(resource.load(), fresh)
  assert.equal(resource.getSnapshot().phase, 'loading')
  resolveNew(['fresh'])
  await fresh
  assert.deepEqual(resource.getSnapshot().data, ['fresh'])
  assert.equal(calls, 2)
})

test('online/focus recovery is singleflight and stopping the last subscriber cancels scheduled retries', async () => {
  const timers = clock()
  let failing = true
  let calls = 0
  const resource = createCatalogResource(async () => {
    calls++
    if (failing) throw { status: 502 }
    return ['ready']
  }, { schedule: timers.schedule })
  const stop = resource.subscribe(() => {})
  await assert.rejects(resource.load())
  assert.equal(timers.size(), 1)
  stop()
  assert.equal(timers.size(), 0)
  const stopNext = resource.subscribe(() => {})
  failing = false
  resource.recover()
  resource.recover()
  await setImmediate()
  assert.equal(calls, 2)
  assert.equal(resource.getSnapshot().phase, 'ready')
  stopNext()
})
