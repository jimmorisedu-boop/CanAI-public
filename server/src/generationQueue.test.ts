import assert from 'node:assert/strict'
import test from 'node:test'
import { createGenerationQueue } from './generationQueue.js'
import type { Job } from './jobs.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}


test('submission slots stay bounded; release is idempotent; local tasks hold a slot to completion', async () => {
  const blocks = Array.from({ length: 5 }, deferred)
  const releases: Array<() => void> = []
  const started: number[] = []
  const errors: unknown[] = []
  const queue = createGenerationQueue<number>(2, () => true, async (id, release) => {
    started.push(id); releases[id] = release
    await blocks[id]!.promise
    if (id === 2) throw new Error('submission refused')
  }, error => errors.push(error))
  for (let id = 0; id < 5; id++) queue.enqueue(id)
  await tick()
  assert.deepEqual(started, [0, 1])
  releases[0]!(); releases[0]!()
  await tick()
  assert.deepEqual(started, [0, 1, 2])
  blocks[0]!.resolve()
  await tick()
  assert.deepEqual(started, [0, 1, 2], 'completion cannot release the slot a second time')
  blocks[2]!.resolve()
  await tick()
  assert.deepEqual(started, [0, 1, 2, 3])
  assert.equal(errors.length, 1)
  blocks[1]!.resolve()
  await tick()
  assert.deepEqual(started, [0, 1, 2, 3, 4])
  blocks[3]!.resolve(); blocks[4]!.resolve()
  await tick()
})

test('shutdown leaves pending work unstarted even when an active remote submission releases', async () => {
  let closing = false
  const block = deferred()
  let release!: () => void
  const started: number[] = []
  const queue = createGenerationQueue<number>(1, () => !closing, async (id, accepted) => {
    started.push(id); release = accepted; await block.promise
  }, error => { throw error })
  queue.enqueue(1); queue.enqueue(2)
  await tick()
  closing = true; release(); block.resolve()
  await tick()
  assert.deepEqual(started, [1])
})
