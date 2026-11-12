import assert from 'node:assert/strict'
import test from 'node:test'
import { CanvasStore } from './canvasStore.js'
import type { BoardCollaborationPort, BoardCollaborationSnapshot } from '../collaboration/types.js'

function item(id: string, x = 0, y = 0) {
  return { id, kind: 'image' as const, x, y, w: 100, h: 60, src: `/media/${id}.png`, mime: 'image/png' }
}

function mixedSelection() {
  const store = new CanvasStore()
  const pending = ['pending_1', 'pending_2'].map((id, i) => ({ id, jobId: `job_${i}`, kind: 'video' as const, label: 'Test video', status: 'loading' as const, startedAt: 1, x: 800 + i * 140, y: 300, w: 100, h: 60 }))
  store.loadDoc({ ...store.toDoc(), items: [item('first', 0, 0), item('second', 140, 0)], pending })
  const ids = ['first', 'second', ...pending.map(p => p.id)]
  store.setSelection(ids)
  return { store, ids, pending }
}

test('grid includes selected generating cards and undo restores positions without restoring job status', () => {
  const { store, ids, pending } = mixedSelection()
  const before = store.toDoc()
  store.arrangeInGrid(ids, { columns: 2, gap: 24 })
  const first = store.getItem('first')!, second = store.getItem('second')!
  const [p1, p2] = store.getPending()
  assert.equal(p1!.x, first.x, 'generating card occupies the next grid row')
  assert.equal(p2!.x, second.x)
  assert.equal(p1!.y, first.y + first.h + 24)
  const placed = store.getPending().map(({ id, x, y }) => ({ id, x, y }))
  store.updatePending(pending[0]!.id, { status: 'error', error: 'Provider failed' }, { system: true })
  store.undo()
  assert.deepEqual(store.getPending().map(({ x, y }) => ({ x, y })), pending.map(({ x, y }) => ({ x, y })))
  assert.equal(store.getPending()[0]!.status, 'error', 'undo affects placement, not generation lifecycle')
  assert.deepEqual(store.getItems(), before.items)
  store.redo()
  assert.deepEqual(store.getPending().map(({ id, x, y }) => ({ id, x, y })), placed)
})

test('pending-only layouts work and publish geometry before network acknowledgment', () => {
  const { store, pending } = mixedSelection()
  const ids = pending.map(p => p.id)
  const events: import('./canvasMutations.js').CanvasMutationEnvelope[] = []
  store.subscribeMutations(event => {
    assert.equal(store.getPending()[0]!.x, store.getPending()[1]!.x)
    events.push(event)
  })
  store.arrangeInColumn(ids, { gap: 24 })
  assert.equal(events.length, 1)
  assert.ok(events[0]!.batch!.every(entry => entry.mutation.type === 'pending.patch'))
  assert.equal(store.getPending()[1]!.y - store.getPending()[0]!.y, 84)
})

test('a finished generation remains on the board when undoing its earlier arrangement', async () => {
  const { store, ids, pending } = mixedSelection()
  store.arrangeInRow(ids, { gap: 24 })
  await store.resolveJob('job_0', { url: '/media/finished.mp4', mime: 'video/mp4', width: 100, height: 40 })
  store.undo()
  assert.equal(store.getItem('pending_1')!.src, '/media/finished.mp4')
  assert.equal(store.getItem('pending_1')!.x, pending[0]!.x)
  assert.equal(store.getPending().some(p => p.id === 'pending_1'), false)
})

test('pending peer progress survives preview finalization and lost permission prevents any mixed layout', () => {
  const { store, ids } = mixedSelection()
  store.previewArrangeInRow(ids, { gap: 24 })
  store.applyRemote({ type: 'pending.patch', objectId: 'pending_1', payload: { values: { percent: 75, stage: 'Rendering' }, unset: [] } })
  store.finalizeArrangePreview()
  assert.equal(store.getPending()[0]!.percent, 75)
  const before = store.toDoc()
  store.setCollaboration(collaboration(false))
  store.arrangeInGrid(ids, { columns: 2, gap: 24 })
  assert.deepEqual(store.toDoc(), before)
})

test('arrangement undo and redo leave unselected generating cards at their newer positions', () => {
  const { store, ids, pending } = mixedSelection()
  store.loadDoc({ ...store.toDoc(), pending: [...pending, { ...pending[0]!, id: 'unselected', jobId: 'other_job', x: 1400 }] })
  store.arrangeInGrid(ids, { columns: 2, gap: 24 })
  store.updatePending('unselected', { x: 1600 })
  store.undo()
  assert.equal(store.getPending().find(p => p.id === 'unselected')!.x, 1600)
  store.updatePending('unselected', { x: 1800 })
  store.redo()
  assert.equal(store.getPending().find(p => p.id === 'unselected')!.x, 1800)
})

test('a result delivered during live layout keeps its reserved position and remains present through undo', async () => {
  const { store, ids, pending } = mixedSelection()
  store.previewArrangeInGrid(ids, { columns: 2, gap: 24 })
  const preview = store.getRenderablePending()
  assert.notEqual(preview[0]!.x, pending[0]!.x)
  assert.equal(store.getPending()[0]!.x, pending[0]!.x, 'preview does not persist early')
  await store.resolveJob('job_0', { url: '/media/result.mp4', mime: 'video/mp4', width: 100, height: 40 })
  const result = store.getRenderableItems().find(i => i.id === 'pending_1')!
  assert.equal(result.x, preview[0]!.x)
  assert.equal(result.y + result.h, preview[0]!.y + preview[0]!.h, 'natural aspect keeps the reserved bottom anchor')
  assert.equal(store.finalizeArrangePreview(), true)
  assert.equal(store.getItem('pending_1')!.x, preview[0]!.x)
  store.undo()
  assert.equal(store.getItem('pending_1')!.x, pending[0]!.x)
  assert.equal(store.getItem('pending_1')!.y + result.h, pending[0]!.y + pending[0]!.h)
  assert.equal(store.getPending().some(p => p.id === 'pending_1'), false, 'undo never resurrects a completed spinner')
})

function collaboration(canMutate: boolean): BoardCollaborationPort {
  const snapshot: BoardCollaborationSnapshot = {
    state: 'ready',
    selfSessionId: 'self',
    ownedIds: [],
    requestedIds: [],
    conflicts: [],
    participants: [],
    locks: [],
    previews: [],
  }
  return {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    requestSelection: async () => canMutate,
    canMutate: () => canMutate,
    withSelection: async (ids, work) => {
      if (ids.length > 0 && !canMutate) return false
      await work()
      return true
    },
    setCursor: () => undefined,
    setPreview: () => undefined,
  }
}

test('arrange mutation is visible before the local batch listener and undoes as one step', () => {
  const store = new CanvasStore()
  const first = store.addItem(item('first', 0, 0))
  const second = store.addItem(item('second', 320, 240))
  const before = store.getItems().map(({ id, x, y }) => ({ id, x, y }))
  const events: Array<{ batch?: readonly unknown[] }> = []
  let sawLocalState = false
  store.subscribeMutations((event) => {
    events.push(event)
    sawLocalState = store.getItem(first)!.y !== before[0]!.y || store.getItem(second)!.y !== before[1]!.y
  })

  store.arrangeInColumn([first, second], { gap: 24 })

  assert.equal(events.length, 1)
  assert.equal(events[0]?.batch?.length, 2)
  assert.equal(sawLocalState, true)
  assert.notDeepEqual(store.getItems().map(({ id, x, y }) => ({ id, x, y })), before)

  store.undo()
  assert.deepEqual(store.getItems().map(({ id, x, y }) => ({ id, x, y })), before)
})

test('blocked collaboration prevents alignment and emits no local mutation', () => {
  const store = new CanvasStore()
  const first = store.addItem(item('first', 0, 0))
  const second = store.addItem(item('second', 320, 240))
  store.setCollaboration(collaboration(false))
  const before = store.getItems().map(({ id, x, y }) => ({ id, x, y }))
  const events: unknown[] = []
  store.subscribeMutations((event) => events.push(event))

  store.alignSelection([first, second], 'left')

  assert.deepEqual(store.getItems().map(({ id, x, y }) => ({ id, x, y })), before)
  assert.equal(events.length, 0)
})

test('repeated alignment previews compose while durable state stays at the original snapshot', () => {
  const store = new CanvasStore()
  const first = store.addItem(item('first', 40, 80))
  const second = store.addItem(item('second', 320, 240))
  const before = store.getItems().map(({ id, x, y }) => ({ id, x, y }))
  store.setSelection([first, second])

  store.previewAlignSelection([first, second], 'left')
  const leftPreview = store.getRenderableSelectedItems()
  assert.equal(leftPreview[1]!.x, leftPreview[0]!.x)
  store.previewAlignSelection([first, second], 'top')
  const combinedPreview = store.getRenderableSelectedItems()
  assert.equal(combinedPreview[1]!.x, leftPreview[1]!.x, 'Top keeps the preceding Left alignment')
  assert.equal(combinedPreview[1]!.y, combinedPreview[0]!.y)
  assert.deepEqual(store.getItems().map(({ id, x, y }) => ({ id, x, y })), before)

  store.finalizeArrangePreview()
  assert.equal(store.canUndo(), true)
  store.undo()
  assert.deepEqual(store.getItems().map(({ id, x, y }) => ({ id, x, y })), before)
})

test('a peer position update is preserved when the arrange draft closes', () => {
  const store = new CanvasStore()
  const first = store.addItem(item('first', 0, 0))
  const second = store.addItem(item('second', 320, 240))
  store.setSelection([first, second])
  store.previewArrangeInRow([first, second], { gap: 24 })
  store.applyRemote({
    type: 'item.patch',
    objectId: second,
    payload: { values: { x: 900 }, unset: [] },
  })
  store.finalizeArrangePreview()
  assert.equal(store.getItem(second)?.x, 900)
})

test('finalizing an arrange draft twice records one step and redo restores it', () => {
  const store = new CanvasStore()
  const first = store.addItem(item('first', 0, 0))
  const second = store.addItem(item('second', 300, 180))
  store.setSelection([first, second])
  const events: unknown[] = []
  store.subscribeMutations((event) => events.push(event))
  store.previewArrangeInRow([first, second], { gap: 24 })
  assert.equal(store.finalizeArrangePreview(), true)
  assert.equal(store.finalizeArrangePreview(), false)
  assert.equal(events.length, 1)
  const arranged = store.getItems().map(({ id, x, y }) => ({ id, x, y }))
  assert.equal(store.undo(), true)
  assert.equal(store.redo(), undefined)
  assert.deepEqual(store.getItems().map(({ id, x, y }) => ({ id, x, y })), arranged)
})

test('permission loss while previewing discards the draft without history or mutation', () => {
  let permitted = true
  const store = new CanvasStore()
  const first = 'first'
  const second = 'second'
  store.loadDoc({ ...store.toDoc(), items: [item(first, 0, 0), item(second, 300, 180)] })
  store.setCollaboration({
    ...collaboration(true),
    canMutate: () => permitted,
    withSelection: async (_ids, work) => { if (!permitted) return false; await work(); return true },
  })
  store.setSelection([first, second])
  const before = store.getItems().map(({ id, x, y }) => ({ id, x, y }))
  const events: unknown[] = []
  store.subscribeMutations((event) => events.push(event))
  store.previewArrangeInRow([first, second], { gap: 24 })
  permitted = false
  assert.equal(store.finalizeArrangePreview(), false)
  assert.deepEqual(store.getItems().map(({ id, x, y }) => ({ id, x, y })), before)
  assert.equal(store.canUndo(), false)
  assert.equal(events.length, 0)
})
