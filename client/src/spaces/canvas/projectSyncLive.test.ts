import assert from 'node:assert/strict'
import test from 'node:test'
import { CanvasStore } from './konva/canvasStore.js'
import type { CanvasDoc } from './konva/types.js'
import { createProjectRecoveryStorage } from './projectRecoveryStorage.js'
import { initProjectSync, type ProjectLiveEvent, type ProjectSyncDeps } from './projectSync.js'

const CONFLICT_KEY = '9b2ca32f-c155-4c5e-b5db-8273070710de'

function liveFixture() {
  const store = new CanvasStore()
  let serverDoc: CanvasDoc = {
    version: 1,
    items: [{ id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 }],
    camera: { x: 150, y: 250, scale: 1.5 },
  }
  let serverRevision = 3
  let emit: ((event: ProjectLiveEvent) => void) | null = null
  const savedRevisions: number[] = []

  const deps: ProjectSyncDeps = {
    loadProject: async () => ({ snapshot: structuredClone(serverDoc), revision: serverRevision }),
    saveProject: async (_id, snapshot, expectedRevision) => {
      savedRevisions.push(expectedRevision)
      if (expectedRevision !== serverRevision) {
        const err = new Error('Conflict') as Error & { status?: number }
        err.status = 409
        throw err
      }
      serverDoc = structuredClone(snapshot)
      serverRevision += 1
      return { ok: true, revision: serverRevision }
    },
    subscribeProjectEvents: (_projectId, onEvent) => {
      emit = onEvent
      return () => { emit = null }
    },
    onHidden: () => () => {},
    schedule: (cb, ms) => setTimeout(cb, ms),
    unschedule: (t) => clearTimeout(t as NodeJS.Timeout),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    createConflictKey: () => CONFLICT_KEY,
    recoveryStorage: (() => {
      const mem = new Map<string, ReturnType<typeof createProjectRecoveryStorage> extends { load(id: string): infer R } ? Exclude<R, null> : never>()
      return {
        load: (id: string) => mem.get(id) ?? null,
        save: (rec) => { mem.set(rec.projectId, structuredClone(rec)); return { durable: true } },
        clear: (id: string) => { mem.delete(id); return { cleared: true, durable: true } },
      }
    })(),
  }

  return {
    store,
    deps,
    savedRevisions,
    getServerDoc: () => serverDoc,
    setServerState: (nextDoc: CanvasDoc, nextRevision: number) => {
      serverDoc = structuredClone(nextDoc)
      serverRevision = nextRevision
    },
    emit: (event: ProjectLiveEvent) => emit?.(event),
  }
}

test('bootstrap MCP rebase preserves baseSnapshot across storage and retryConflictRecovery without resurrecting MCP deletions', async () => {
  const rawStorage = new Map<string, string>()
  const storage = {
    get length() { return rawStorage.size },
    clear: () => rawStorage.clear(),
    getItem: (key: string) => rawStorage.get(key) ?? null,
    key: (index: number) => [...rawStorage.keys()][index] ?? null,
    removeItem: (key: string) => rawStorage.delete(key),
    setItem: (key: string, value: string) => rawStorage.set(key, value),
  }
  const f = liveFixture()
  f.deps.recoveryStorage = createProjectRecoveryStorage(storage)
  f.deps.sleep = async () => {}
  f.deps.schedule = (cb, ms) => setTimeout(cb, Math.min(ms, 5)).unref()
  const boardId = 'board-bootstrap-base-snapshot'
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-delete-me', kind: 'text', text: 'Delete by MCP', x: 160, y: 20, w: 120, h: 60 },
      { id: 'mcp-edit-me', kind: 'text', text: 'Before MCP edit', x: 310, y: 20, w: 120, h: 60 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 3)

  const baseSave = f.deps.saveProject
  let mode: 'offline' | 'mcp-conflict' | 'normal' = 'offline'
  const seenSnapshots: CanvasDoc[] = []
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    seenSnapshots.push(structuredClone(snapshot))
    if (mode === 'offline') {
      throw new Error('offline')
    }
    if (mode === 'mcp-conflict') {
      f.setServerState({
        version: 1,
        items: [
          { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
          { id: 'mcp-edit-me', kind: 'text', text: 'Updated by MCP', x: 310, y: 20, w: 120, h: 60 },
          { id: 'mcp-added', kind: 'text', text: 'Added by MCP v2', x: 460, y: 20, w: 120, h: 60 },
        ],
        camera: { x: 0, y: 0, scale: 1 },
      }, 5)
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  // Session 1 edits locally while offline, persisting snapshot + baseSnapshot
  const handle1 = await initProjectSync(f.store, boardId, undefined, undefined, f.deps)
  f.store.updateItem('existing-1', { text: 'Local edit' })
  f.store.placeText('Local note')
  await handle1.dispose().catch(() => undefined)

  const persisted = f.deps.recoveryStorage.load(boardId)
  assert.ok(persisted?.baseSnapshot)
  assert.equal(persisted.baseSnapshot.items.some((item) => item.id === 'mcp-delete-me'), true)

  // While browser was closed, MCP deleted mcp-delete-me and updated mcp-edit-me to rev 4;
  // then bootstrap rebase itself exhausts concurrent MCP updates (rev 5) before manual retry.
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-edit-me', kind: 'text', text: 'Updated by MCP', x: 310, y: 20, w: 120, h: 60 },
      { id: 'mcp-added', kind: 'text', text: 'Added by MCP', x: 460, y: 20, w: 120, h: 60 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)
  mode = 'mcp-conflict'
  seenSnapshots.length = 0

  const store2 = new CanvasStore()
  const conflicts: Array<import('./projectConflict.js').ProjectConflictSnapshot | null> = []
  const handle2 = await initProjectSync(store2, boardId, undefined, (c) => conflicts.push(c), f.deps)

  assert.ok(seenSnapshots.length >= 2)
  const rebasedCandidate = seenSnapshots[1]!
  assert.equal(rebasedCandidate.items.some((item) => item.id === 'mcp-delete-me'), false, 'bootstrap rebase must not resurrect MCP-deleted item')
  assert.equal(rebasedCandidate.items.find((item) => item.id === 'mcp-edit-me')?.text, 'Updated by MCP')
  assert.equal(rebasedCandidate.items.find((item) => item.id === 'existing-1')?.text, 'Local edit')

  const lastConflict = conflicts.at(-1)
  assert.ok(lastConflict)
  assert.equal(lastConflict.reason, 'mcp-rebase')

  mode = 'normal'
  const retried = await handle2.retryConflictRecovery()
  assert.equal(retried?.status, 'saved')

  const finalDoc = f.getServerDoc()
  assert.equal(finalDoc.items.some((item) => item.id === 'mcp-delete-me'), false, 'retryConflictRecovery must also preserve MCP deletion')
  assert.equal(finalDoc.items.find((item) => item.id === 'mcp-edit-me')?.text, 'Updated by MCP')
  assert.equal(finalDoc.items.find((item) => item.id === 'mcp-added')?.text, 'Added by MCP v2')
  assert.equal(finalDoc.items.find((item) => item.id === 'existing-1')?.text, 'Local edit')
  assert.equal(finalDoc.items.some((item) => item.kind === 'text' && item.text === 'Local note'), true)
  await handle2.dispose()
})

test('external board.updated refreshes CanvasStore live, preserves camera, marks new items fresh, and avoids 409', async () => {
  const f = liveFixture()
  const handle = await initProjectSync(f.store, 'board-live-1', undefined, undefined, f.deps)
  f.store.setCamera({ x: 420, y: 310, scale: 2 })

  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Updated by LLM', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-2', kind: 'text', text: 'Added by LLM', x: 200, y: 20, w: 160, h: 80 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)

  f.emit({ type: 'board.updated', revision: 4, writer: 'mcp' })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(f.store.getItem('existing-1')?.text, 'Updated by LLM')
  assert.equal(f.store.getItem('mcp-2')?.text, 'Added by LLM')
  assert.deepEqual(f.store.getCamera(), { x: 420, y: 310, scale: 2 })
  assert.equal(f.store.takeFresh('mcp-2'), true)
  assert.equal(f.store.takeFresh('existing-1'), false)

  // Local edit after external update saves using updated revision 4 without conflict
  f.store.placeText('Local follow-up')
  const receipt = await handle.flushAndWait()
  assert.equal(receipt.revision, 5)
  assert.deepEqual(f.savedRevisions, [4])
  await handle.dispose()
})

test('ignores self-echo board.updated events matching local conflictKey', async () => {
  const f = liveFixture()
  let loads = 0
  const baseLoad = f.deps.loadProject
  f.deps.loadProject = async (id) => {
    loads += 1
    return baseLoad(id)
  }
  const handle = await initProjectSync(f.store, 'board-live-2', undefined, undefined, f.deps)
  assert.equal(loads, 1)

  f.setServerState({
    version: 1,
    items: [{ id: 'existing-1', kind: 'text', text: 'Self echo', x: 10, y: 20, w: 120, h: 60 }],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)
  f.emit({ type: 'board.updated', revision: 4, writer: CONFLICT_KEY })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(loads, 1)
  assert.equal(f.store.getItem('existing-1')?.text, 'Initial')
  await handle.dispose()
})

test('3-way merge preserves concurrent unsaved local edit when MCP updates another item', async () => {
  const f = liveFixture()
  let scheduledCallback: (() => void) | null = null
  f.deps.schedule = (cb) => {
    scheduledCallback = cb
    return 1
  }
  f.deps.unschedule = () => {
    scheduledCallback = null
  }
  const handle = await initProjectSync(f.store, 'board-live-3', undefined, undefined, f.deps)

  // User starts an unsaved local edit (held in debounce window)
  f.store.updateItem('existing-1', { text: 'Local edit in flight' })
  assert.ok(scheduledCallback)

  // Meanwhile MCP adds a second item and bumps server revision to 4
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-added', kind: 'text', text: 'MCP item', x: 300, y: 40, w: 180, h: 80 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)
  f.emit({ type: 'board.updated', revision: 4, writer: 'mcp' })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(f.store.getItem('existing-1')?.text, 'Local edit in flight')
  assert.equal(f.store.getItem('mcp-added')?.text, 'MCP item')

  const receipt = await handle.flushAndWait()
  assert.equal(receipt.revision, 5)
  assert.equal(f.getServerDoc().items.length, 2)
  await handle.dispose()
})

test('board.viewport event reveals requested items and updates camera', async () => {
  const f = liveFixture()
  const handle = await initProjectSync(f.store, 'board-live-4', undefined, undefined, f.deps)

  f.emit({ type: 'board.viewport', action: { kind: 'reveal', itemIds: ['existing-1'] } })
  assert.deepEqual(f.store.getSelection(), ['existing-1'])

  f.emit({ type: 'board.viewport', action: { kind: 'camera', camera: { x: -50, y: -80, scale: 0.75 } } })
  assert.deepEqual(f.store.getCamera(), { x: -50, y: -80, scale: 0.75 })
  await handle.dispose()
})

test('board.ready with newer revision triggers syncFromServer and applies updates', async () => {
  const f = liveFixture()
  const handle = await initProjectSync(f.store, 'board-live-ready', undefined, undefined, f.deps)

  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'ready-item', kind: 'text', text: 'Synced on ready', x: 100, y: 120, w: 160, h: 60 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)
  f.emit({ type: 'board.ready', revision: 4 })
  await new Promise((resolve) => setTimeout(resolve, 25))

  assert.equal(f.store.getItem('ready-item')?.text, 'Synced on ready')
  await handle.dispose()
})

test('409 BOARD_UPDATED_BY_MCP during save auto-merges and retries without calling onConflict', async () => {
  const f = liveFixture()
  const baseSave = f.deps.saveProject
  let saveAttempts = 0
  let conflicts = 0
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    saveAttempts += 1
    if (saveAttempts === 1) {
      f.setServerState({
        version: 1,
        items: [
          { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
          { id: 'mcp-during-save', kind: 'text', text: 'MCP parallel write', x: 240, y: 40, w: 180, h: 70 },
        ],
        camera: { x: 0, y: 0, scale: 1 },
      }, 4)
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  const handle = await initProjectSync(
    f.store,
    'board-live-rebase',
    undefined,
    () => { conflicts += 1 },
    f.deps,
  )

  f.store.placeText('Local unsaved edit')
  const receipt = await handle.flushAndWait()
  assert.equal(conflicts, 0)
  assert.equal(saveAttempts, 2)
  assert.equal(receipt.revision, 5)
  assert.equal(f.store.getItem('mcp-during-save')?.text, 'MCP parallel write')
  assert.equal(f.store.getItems().some((item) => item.text === 'Local unsaved edit'), true)
  await handle.dispose()
})

test('board.viewport reveal, camera, and fit events do not schedule camera autosaves', async () => {
  const f = liveFixture()
  let initialized = false
  let scheduledAfterInit = 0
  let savesAfterInit = 0
  const baseSchedule = f.deps.schedule!
  const baseSave = f.deps.saveProject
  f.deps.schedule = (cb, ms) => {
    if (initialized) scheduledAfterInit += 1
    return baseSchedule(cb, ms)
  }
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    if (initialized) savesAfterInit += 1
    return baseSave(id, snapshot, expectedRevision, key)
  }

  const handle = await initProjectSync(f.store, 'board-live-viewport-no-save', undefined, undefined, f.deps)
  initialized = true

  f.emit({ type: 'board.viewport', action: { kind: 'reveal', itemIds: ['existing-1'] } })
  f.emit({ type: 'board.viewport', action: { kind: 'camera', camera: { x: -20, y: -40, scale: 1.25 } } })
  f.emit({ type: 'board.viewport', action: { kind: 'fit' } })
  await new Promise((resolve) => setTimeout(resolve, 25))

  assert.equal(scheduledAfterInit, 0)
  assert.equal(savesAfterInit, 0)
  await handle.dispose()
})

test('board.viewport reveal during in-flight loadProject defers and reveals newly synced item', async () => {
  const f = liveFixture()
  const baseLoad = f.deps.loadProject
  let loadCalls = 0
  let releaseSecondLoad!: () => void
  f.deps.loadProject = async (id) => {
    loadCalls += 1
    if (loadCalls === 2) {
      await new Promise<void>((resolve) => {
        releaseSecondLoad = resolve
      })
    }
    return baseLoad(id)
  }

  const handle = await initProjectSync(f.store, 'board-live-deferred-reveal', undefined, undefined, f.deps)

  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'deferred-1', kind: 'text', text: 'Newly synced', x: 300, y: 120, w: 160, h: 70 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)

  f.emit({ type: 'board.updated', revision: 4, writer: 'mcp' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(loadCalls, 2)

  f.emit({ type: 'board.viewport', action: { kind: 'reveal', itemIds: ['deferred-1'] } })
  assert.equal(f.store.getItem('deferred-1'), undefined)
  assert.deepEqual(f.store.getSelection(), [])

  releaseSecondLoad()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(f.store.getItem('deferred-1')?.text, 'Newly synced')
  assert.deepEqual(f.store.getSelection(), ['deferred-1'])
  await handle.dispose()
})

test('applyExternalSnapshot clears undo history when items change', async () => {
  const f = liveFixture()
  const handle = await initProjectSync(f.store, 'board-live-undo-clear', undefined, undefined, f.deps)

  f.store.placeText('Local undoable item')
  assert.equal(f.store.canUndo(), true)

  f.store.applyExternalSnapshot({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'ext-item', kind: 'text', text: 'From server', x: 220, y: 60, w: 140, h: 70 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  })
  assert.equal(f.store.canUndo(), false)
  await handle.dispose()
})

test('dispose() flushFinal receiving 409 BOARD_UPDATED_BY_MCP rebases and saves cleanly', async () => {
  const f = liveFixture()
  const baseSave = f.deps.saveProject
  let saveAttempts = 0
  let conflicts = 0
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    saveAttempts += 1
    if (saveAttempts === 1) {
      f.setServerState({
        version: 1,
        items: [
          { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
          { id: 'mcp-final', kind: 'text', text: 'MCP during close', x: 260, y: 40, w: 180, h: 70 },
        ],
        camera: { x: 0, y: 0, scale: 1 },
      }, 4)
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  const handle = await initProjectSync(
    f.store,
    'board-live-final-mcp',
    undefined,
    () => { conflicts += 1 },
    f.deps,
  )
  f.store.placeText('Saved during close')
  await handle.dispose()

  assert.equal(conflicts, 0)
  assert.equal(saveAttempts, 2)
  assert.equal(f.getServerDoc().items.some((i) => i.id === 'mcp-final'), true)
  assert.equal(f.getServerDoc().items.some((i) => i.text === 'Saved during close'), true)
})

test('exhausted BOARD_UPDATED_BY_MCP retries enter recoverable mcp-rebase state and succeed on retryConflictRecovery', async () => {
  const f = liveFixture()
  const baseSave = f.deps.saveProject
  let failWithMcp = true
  let conflicts: Array<import('./projectConflict.js').ProjectConflictSnapshot | null> = []
  let mcpRev = 3
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    if (failWithMcp) {
      mcpRev += 1
      f.setServerState({
        version: 1,
        items: [
          { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
          { id: 'mcp-burst', kind: 'text', text: `MCP v${mcpRev}`, x: 260, y: 40, w: 180, h: 70 },
        ],
        camera: { x: 0, y: 0, scale: 1 },
      }, mcpRev)
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  const handle = await initProjectSync(
    f.store,
    'board-live-exhaust-mcp',
    undefined,
    (c) => { conflicts.push(c) },
    f.deps,
  )
  f.store.placeText('Local edit after burst')
  await assert.rejects(() => handle.flushAndWait(), /External AI \(MCP\)/u)
  assert.equal(conflicts.at(-1)?.reason, 'mcp-rebase')
  assert.equal(conflicts.at(-1)?.status, 'needs-retry')

  failWithMcp = false
  const recovered = await handle.retryConflictRecovery()
  assert.equal(recovered.status, 'saved')
  assert.equal(conflicts.at(-1), null)
  assert.equal(f.store.getItems().some((item) => item.text === 'Local edit after burst'), true)
  assert.equal(f.store.getItem('mcp-burst')?.text, `MCP v${mcpRev}`)
  await handle.dispose()
})

test('bootstrap recovery hitting 409 BOARD_UPDATED_BY_MCP merges and does not fail with missing copy error', async () => {
  const f = liveFixture()
  const projectId = 'board-live-bootstrap-mcp'
  f.deps.recoveryStorage!.save({
    projectId,
    revision: 2,
    updatedAt: 100,
    conflictKey: CONFLICT_KEY,
    snapshot: {
      version: 1,
      items: [
        { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
        { id: 'local-pending', kind: 'text', text: 'Pending before reload', x: 50, y: 120, w: 150, h: 60 },
      ],
      camera: { x: 0, y: 0, scale: 1 },
    },
  })
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-item', kind: 'text', text: 'MCP while reloading', x: 300, y: 20, w: 150, h: 60 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 3)

  const baseSave = f.deps.saveProject
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    if (expectedRevision !== 3) {
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  const conflicts: Array<import('./projectConflict.js').ProjectConflictSnapshot | null> = []
  const handle = await initProjectSync(
    f.store,
    projectId,
    undefined,
    (c) => { conflicts.push(c) },
    f.deps,
  )
  assert.equal(conflicts.length, 0)
  assert.equal(f.store.getItem('mcp-item')?.text, 'MCP while reloading')
  assert.equal(f.store.getItem('local-pending')?.text, 'Pending before reload')
  assert.equal(f.deps.recoveryStorage!.load(projectId), null)
  await handle.dispose()
})

test('panning/zooming while MCP bursts 409 BOARD_UPDATED_BY_MCP never conflicts and dispose finishes cleanly', async () => {
  const f = liveFixture()
  const scheduled: Array<() => void> = []
  f.deps.schedule = (cb) => {
    scheduled.push(cb)
    return cb
  }
  f.deps.unschedule = (t) => {
    const idx = scheduled.indexOf(t as () => void)
    if (idx >= 0) scheduled.splice(idx, 1)
  }
  f.deps.sleep = async () => {}

  let mcpRev = 3
  f.deps.saveProject = async () => {
    mcpRev += 1
    f.setServerState({
      version: 1,
      items: [
        { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
        { id: 'mcp-live', kind: 'text', text: `Live v${mcpRev}`, x: 260, y: 40, w: 180, h: 70 },
      ],
      camera: { x: 0, y: 0, scale: 1 },
    }, mcpRev)
    const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
    err.status = 409
    err.code = 'BOARD_UPDATED_BY_MCP'
    throw err
  }

  const states: Array<import('./projectSync.js').ProjectLoadState> = []
  let conflictCalls = 0
  const handle = await initProjectSync(
    f.store,
    'board-live-camera-watch',
    (s) => states.push(s),
    () => { conflictCalls += 1 },
    f.deps,
  )

  for (let i = 0; i < 8; i += 1) {
    f.store.setCamera({ x: 300 + i * 25, y: 120, scale: 1.5 })
    const next = scheduled.shift()
    assert.ok(next)
    next()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  assert.equal(conflictCalls, 0)
  assert.equal(states.includes('conflict'), false)
  assert.equal(f.store.getItem('mcp-live')?.text, `Live v${mcpRev}`)
  assert.deepEqual(f.store.getCamera(), { x: 300 + 7 * 25, y: 120, scale: 1.5 })
  assert.equal(f.deps.recoveryStorage!.load('board-live-camera-watch'), null)

  // Closing the board while MCP continues writing should not throw on camera-only changes.
  await handle.dispose()
  assert.equal(conflictCalls, 0)
  assert.equal(f.deps.recoveryStorage!.load('board-live-camera-watch'), null)
})

test('bootstrap with camera-only pendingRecovery skips conflicting save and opens MCP board directly', async () => {
  const f = liveFixture()
  const projectId = 'board-bootstrap-camera-only'
  const baseDoc: CanvasDoc = {
    version: 1,
    items: [{ id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 }],
    camera: { x: 0, y: 0, scale: 1 },
  }
  f.deps.recoveryStorage!.save({
    projectId,
    revision: 3,
    updatedAt: 100,
    conflictKey: CONFLICT_KEY,
    baseSnapshot: baseDoc,
    snapshot: { ...structuredClone(baseDoc), camera: { x: 480, y: 260, scale: 1.8 } },
  })
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-added', kind: 'text', text: 'Added by MCP', x: 300, y: 40, w: 180, h: 70 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 6)

  let saveCalls = 0
  f.deps.saveProject = async () => {
    saveCalls += 1
    throw new Error('Must not attempt recovery save for camera-only diff')
  }

  const states: Array<import('./projectSync.js').ProjectLoadState> = []
  let conflicts = 0
  const handle = await initProjectSync(
    f.store,
    projectId,
    (s) => states.push(s),
    () => { conflicts += 1 },
    f.deps,
  )

  assert.equal(saveCalls, 0)
  assert.equal(conflicts, 0)
  assert.deepEqual(states, ['loading', 'ready'])
  assert.equal(f.store.getItem('mcp-added')?.text, 'Added by MCP')
  assert.deepEqual(f.store.getCamera(), { x: 480, y: 260, scale: 1.8 })
  assert.equal(f.deps.recoveryStorage!.load(projectId), null)
  await handle.dispose()
})

test('background content edits hitting >5 MCP rebases stay live on board and save after burst', async () => {
  const f = liveFixture()
  const baseSave = f.deps.saveProject
  const timers: Array<() => void> = []
  f.deps.schedule = (cb) => {
    timers.push(cb)
    return cb
  }
  f.deps.unschedule = (t) => {
    const idx = timers.indexOf(t as () => void)
    if (idx >= 0) timers.splice(idx, 1)
  }

  let mcpFailuresRemaining = 7
  let mcpRev = 3
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    if (mcpFailuresRemaining > 0) {
      mcpFailuresRemaining -= 1
      mcpRev += 1
      f.setServerState({
        version: 1,
        items: [
          { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
          { id: 'mcp-burst', kind: 'text', text: `MCP step ${mcpRev}`, x: 260, y: 40, w: 180, h: 70 },
        ],
        camera: { x: 0, y: 0, scale: 1 },
      }, mcpRev)
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  let conflicts = 0
  const states: Array<import('./projectSync.js').ProjectLoadState> = []
  const handle = await initProjectSync(
    f.store,
    'board-live-background-burst',
    (s) => states.push(s),
    () => { conflicts += 1 },
    f.deps,
  )

  f.store.placeText('Local note during MCP work')
  for (let i = 0; i < 8; i += 1) {
    const cb = timers.shift()
    if (!cb) break
    cb()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  assert.equal(conflicts, 0)
  assert.equal(states.includes('conflict'), false)
  assert.equal(f.getServerDoc().items.some((i) => i.text === 'Local note during MCP work'), true)
  assert.equal(f.getServerDoc().items.some((i) => i.text === 'MCP step 10'), true)
  await handle.dispose()
})

test('resumeMcpRebase exits bootstrap mcp-rebase wall, keeps watching MCP live, and saves later', async () => {
  const f = liveFixture()
  const baseSave = f.deps.saveProject
  f.deps.sleep = async () => {}
  const timers: Array<() => void> = []
  f.deps.schedule = (cb) => {
    timers.push(cb)
    return cb
  }
  f.deps.unschedule = (t) => {
    const idx = timers.indexOf(t as () => void)
    if (idx >= 0) timers.splice(idx, 1)
  }

  const projectId = 'board-resume-mcp-wall'
  const baseDoc: CanvasDoc = {
    version: 1,
    items: [{ id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 }],
    camera: { x: 0, y: 0, scale: 1 },
  }
  f.deps.recoveryStorage!.save({
    projectId,
    revision: 2,
    updatedAt: 100,
    conflictKey: CONFLICT_KEY,
    baseSnapshot: baseDoc,
    snapshot: {
      version: 1,
      items: [
        { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
        { id: 'local-edit', kind: 'text', text: 'Local recovery item', x: 40, y: 160, w: 140, h: 60 },
      ],
      camera: { x: 0, y: 0, scale: 1 },
    },
  })

  let failWithMcp = true
  let mcpRev = 3
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    if (failWithMcp) {
      mcpRev += 1
      f.setServerState({
        version: 1,
        items: [
          { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
          { id: 'mcp-wall', kind: 'text', text: `MCP rev ${mcpRev}`, x: 260, y: 40, w: 180, h: 70 },
        ],
        camera: { x: 0, y: 0, scale: 1 },
      }, mcpRev)
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  const states: Array<import('./projectSync.js').ProjectLoadState> = []
  const conflicts: Array<import('./projectConflict.js').ProjectConflictSnapshot | null> = []
  const handle = await initProjectSync(
    f.store,
    projectId,
    (s) => states.push(s),
    (c) => conflicts.push(c),
    f.deps,
  )

  assert.equal(states.at(-1), 'conflict')
  assert.equal(conflicts.at(-1)?.reason, 'mcp-rebase')

  // Even while MCP keeps bumping revisions, clicking Return to board puts user live on canvas.
  handle.resumeMcpRebase()
  assert.equal(states.at(-1), 'ready')
  assert.equal(conflicts.at(-1), null)
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(f.store.getItem('local-edit')?.text, 'Local recovery item')
  assert.equal(f.store.getItem('mcp-wall')?.text, `MCP rev ${mcpRev}`)

  // MCP adds another card live over SSE while user is watching.
  mcpRev += 1
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-wall', kind: 'text', text: `MCP rev ${mcpRev}`, x: 260, y: 40, w: 180, h: 70 },
      { id: 'mcp-after', kind: 'text', text: 'MCP live after resume', x: 480, y: 40, w: 180, h: 70 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, mcpRev)
  f.emit({ type: 'board.updated', revision: mcpRev, writer: 'mcp' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(f.store.getItem('mcp-after')?.text, 'MCP live after resume')

  // Once MCP pauses, pending background timer saves merged board cleanly.
  failWithMcp = false
  const retryCb = timers.shift()
  assert.ok(retryCb)
  retryCb()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(f.getServerDoc().items.some((i) => i.id === 'local-edit'), true)
  assert.equal(f.getServerDoc().items.some((i) => i.id === 'mcp-after'), true)
  assert.equal(f.deps.recoveryStorage!.load(projectId), null)
  await handle.dispose()
})

test('MCP rebase deduplicates single unsaved local resolution sharing sourceJobId while preserving Alt+drag clones', async () => {
  const f = liveFixture()
  const baseSave = f.deps.saveProject
  let attempts = 0
  f.deps.saveProject = async (id, snapshot, expectedRevision, key) => {
    attempts += 1
    if (attempts === 1) {
      f.setServerState({
        version: 1,
        items: [
          { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
          { id: 'server-slot', kind: 'image', src: '/media/gen.png', x: 100, y: 100, w: 200, h: 200, sourceJobId: 'job-mcp-1' },
          { id: 'server-clone-base', kind: 'image', src: '/media/cloned.png', x: 0, y: 300, w: 100, h: 100, sourceJobId: 'job-cloned' },
        ],
        camera: { x: 0, y: 0, scale: 1 },
      }, 4)
      const err = new Error('Board updated by MCP') as Error & { status?: number; code?: string }
      err.status = 409
      err.code = 'BOARD_UPDATED_BY_MCP'
      throw err
    }
    return baseSave(id, snapshot, expectedRevision, key)
  }

  const handle = await initProjectSync(f.store, 'board-dedupe-source-job', undefined, undefined, f.deps)
  f.store.placeMedia({
    kind: 'image',
    src: '/media/gen.png',
    mime: 'image/png',
    name: 'Local copy',
    naturalW: 200,
    naturalH: 200,
    sourceJobId: 'job-mcp-1',
  })
  f.store.placeMedia({
    kind: 'image',
    src: '/media/cloned.png',
    mime: 'image/png',
    name: 'Alt drag 1',
    naturalW: 100,
    naturalH: 100,
    sourceJobId: 'job-cloned',
  })
  f.store.placeMedia({
    kind: 'image',
    src: '/media/cloned.png',
    mime: 'image/png',
    name: 'Alt drag 2',
    naturalW: 100,
    naturalH: 100,
    sourceJobId: 'job-cloned',
  })
  await handle.flushAndWait()

  const matchingSingle = f.getServerDoc().items.filter((i) => i.sourceJobId === 'job-mcp-1')
  assert.equal(matchingSingle.length, 1)
  assert.equal(matchingSingle[0]?.id, 'server-slot')
  const clones = f.getServerDoc().items.filter((i) => i.sourceJobId === 'job-cloned')
  assert.equal(clones.length, 3)
  await handle.dispose()
})

test('board.viewport camera with next revision updates camera without loadProject and advances save revision', async () => {
  const f = liveFixture()
  let loads = 0
  const baseLoad = f.deps.loadProject
  f.deps.loadProject = async (id) => {
    loads += 1
    return baseLoad(id)
  }
  const handle = await initProjectSync(f.store, 'board-camera-rev', undefined, undefined, f.deps)
  assert.equal(loads, 1)

  f.setServerState({
    version: 1,
    items: [{ id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 }],
    camera: { x: 420, y: 610, scale: 2 },
  }, 4)
  f.emit({ type: 'board.viewport', revision: 4, action: { kind: 'camera', camera: { x: 420, y: 610, scale: 2 } } })
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(loads, 1, 'Camera viewport event at revision+1 must not reload project')
  assert.deepEqual(f.store.getCamera(), { x: 420, y: 610, scale: 2 })

  f.store.placeText('After MCP camera move')
  const receipt = await handle.flushAndWait()
  assert.equal(receipt.revision, 5)
  assert.deepEqual(f.savedRevisions, [4])
  await handle.dispose()
})

test('board.ping and board.sync-needed pull missed external MCP items without page reload', async () => {
  const f = liveFixture()
  const handle = await initProjectSync(f.store, 'board-live-ping-wake', undefined, undefined, f.deps)

  // First missed update caught via heartbeat ping carrying newer revision
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-img-1', kind: 'image', src: '/media/mcp-1.png', x: 300, y: 20, w: 440, h: 248 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)
  f.emit({ type: 'board.ping', revision: 4 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(f.store.getItems().some((i) => i.id === 'mcp-img-1'), true)

  // Second missed update caught on tab wake / fallback sync-needed
  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-img-1', kind: 'image', src: '/media/mcp-1.png', x: 300, y: 20, w: 440, h: 248 },
      { id: 'mcp-img-2', kind: 'image', src: '/media/mcp-2.png', x: 780, y: 20, w: 440, h: 248 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 5)
  f.emit({ type: 'board.sync-needed' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(f.store.getItems().some((i) => i.id === 'mcp-img-2'), true)

  await handle.dispose()
})

test('retries external sync automatically after a transient loadProject error on board.updated', async () => {
  const f = liveFixture()
  let loadCalls = 0
  const baseLoad = f.deps.loadProject
  f.deps.loadProject = async (id) => {
    loadCalls += 1
    if (loadCalls === 2) throw new Error('Temporary server restart')
    return baseLoad(id)
  }
  f.deps.schedule = (cb, ms) => setTimeout(cb, Math.min(ms, 20))

  const handle = await initProjectSync(f.store, 'board-live-retry-load', undefined, undefined, f.deps)
  assert.equal(loadCalls, 1)

  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'mcp-after-retry', kind: 'image', src: '/media/mcp-retry.png', x: 400, y: 20, w: 440, h: 248 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)
  f.emit({ type: 'board.updated', revision: 4, writer: 'mcp' })

  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.ok(loadCalls >= 3, 'must retry loadProject automatically after transient failure')
  assert.equal(f.store.getItems().some((i) => i.id === 'mcp-after-retry'), true)

  await handle.dispose()
})

test('board.viewport fit waits for in-flight board.updated loadProject before fitting items', async () => {
  const f = liveFixture()
  f.store.setContainerSize(1000, 800)
  let releaseSecondLoad!: () => void
  let loadCount = 0
  const baseLoad = f.deps.loadProject
  f.deps.loadProject = async (id) => {
    loadCount += 1
    if (loadCount === 2) {
      await new Promise<void>((resolve) => { releaseSecondLoad = resolve })
    }
    return baseLoad(id)
  }

  const handle = await initProjectSync(f.store, 'board-fit-race', undefined, undefined, f.deps)
  assert.equal(loadCount, 1)

  f.setServerState({
    version: 1,
    items: [
      { id: 'existing-1', kind: 'text', text: 'Initial', x: 10, y: 20, w: 120, h: 60 },
      { id: 'far-new-item', kind: 'text', text: 'Far away', x: 3000, y: 2000, w: 400, h: 300 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 4)

  f.emit({ type: 'board.updated', revision: 4, writer: 'mcp' })
  f.emit({ type: 'board.viewport', action: { kind: 'fit' } })
  await new Promise((resolve) => setTimeout(resolve, 15))

  // Camera must not have already settled onto stale single item while revision 4 is still loading
  const camBeforeLoad = f.store.getCamera()
  assert.deepEqual(camBeforeLoad, { x: 150, y: 250, scale: 1.5 })

  releaseSecondLoad()
  await new Promise((resolve) => setTimeout(resolve, 25))

  assert.equal(f.store.getItems().length, 2)
  const camAfterLoad = f.store.getCamera()
  assert.ok(camAfterLoad.scale < 0.5, `Expected zoomToFit to frame far-new-item, got scale=${camAfterLoad.scale}`)
  await handle.dispose()
})
