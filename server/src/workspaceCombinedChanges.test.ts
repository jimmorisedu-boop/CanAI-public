import assert from 'node:assert/strict'
import test from 'node:test'
import { WorkspaceCombinedChanges } from './workspaceCombinedChanges.js'
import { WorkspaceError } from './projectWorkspace.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { WorkspaceTaskChangesView } from '../../packages/workspace-changes/taskContract.js'

const assistant = { id: 'result', kind: 'text', name: 'Report', text: 'Assistant result', x: 500, y: 20, w: 520, h: 120 }
const original = { id: 'original', kind: 'text', text: 'My manual note', x: 10, y: 20 }
function fixture() {
  const task = { taskId: 'task', projectRef: { source: 'local', id: 'board' }, updatedAt: 1,
    canvasItems: [{ itemId: 'result' }], workspaceCanvasChanges: [{ itemId: 'result', operationId: 'canvas1', after: assistant, delivered: true, applied: true, index: 1 }],
    workspaceCanvasOrder: ['original', 'result'],
    workspaceTaskChangeRequests: {},
  } as unknown as AgentTaskRecord
  let snapshot = { items: [structuredClone(original), structuredClone(assistant)], archive: [], camera: { x: 0, y: 0, scale: 1 } }
  let revision = 10, boardWrites = 0, fileWrites = 0, fileCalls = 0
  let crash: 'before-board' | 'after-board' | undefined
  let files: 'applied' | 'undone' = 'applied'
  const receipts = new Set<string>(), events: string[] = []
  const journal = {
    get: async () => structuredClone(task),
    mutate: async (_id: string, change: (entry: AgentTaskRecord) => unknown, event?: { type: string }) => {
      if (crash === 'after-board' && event?.type === 'workspace.task_changes.canvas_committed') { crash = undefined; throw new Error('process died after board write') }
      change(task); if (event) events.push(event.type); return structuredClone(task)
    },
  }
  const boards = {
    load: async () => ({ snapshot: structuredClone(snapshot), revision }),
    mutate: async (_id: string, change: (raw: unknown, revision: number) => unknown | Promise<unknown>) => {
      const next = await change(structuredClone(snapshot), revision)
      if (crash === 'before-board') { crash = undefined; throw new Error('process died after file commit') }
      if (next) { snapshot = structuredClone(next) as typeof snapshot; revision++; boardWrites++ }
      return next ? 'saved' as const : 'skipped' as const
    },
  }
  const service = () => new WorkspaceCombinedChanges(journal as never, boards)
  const fileView = (): Omit<WorkspaceTaskChangesView, 'taskId'> => ({ files: [{ path: 'report.txt' }] as never, status: files, canUndo: files === 'applied', canRedo: files === 'undone', history: [] })
  const start = (id: string, action: 'undo' | 'redo') => { task.workspaceTaskChangeRequests![id] ??= { action, operations: ['file1'], status: 'requested', canvas: true } }
  const run = async (id: string, action: 'undo' | 'redo', expectedRevision = revision) => {
    start(id, action)
    return service().run(structuredClone(task), action, id, async () => {
      fileCalls++
      if (!receipts.has(id)) { fileWrites++; receipts.add(id); files = action === 'undo' ? 'undone' : 'applied' }
      return fileView()
    }, expectedRevision)
  }
  return { task, service, boards, fileView, run, get snapshot() { return snapshot }, get revision() { return revision },
    get boardWrites() { return boardWrites }, get fileWrites() { return fileWrites }, get fileCalls() { return fileCalls },
    set crash(value: typeof crash) { crash = value }, events }
}

test('one action undoes and restores both resources, preserving unrelated manual content and layer order', async () => {
  const f = fixture()
  const undo = await f.run('undo1', 'undo')
  assert.equal(undo.status, 'undone'); assert.equal(undo.canvas?.length, 1)
  assert.deepEqual(f.snapshot.items, [original])
  const redo = await f.run('redo1', 'redo')
  assert.equal(redo.status, 'applied'); assert.deepEqual(f.snapshot.items, [original, assistant])
  assert.equal(f.fileWrites, 2); assert.equal(f.boardWrites, 2)
})

test('deleting an unrelated earlier object permits undo and redo with stable result layers', async () => {
  const f = fixture()
  ;(f.task as AgentTaskRecord & { workspaceCanvasOrder: string[] }).workspaceCanvasOrder = ['original', 'result']
  f.snapshot.items.shift()
  assert.equal((await f.service().review(f.task, f.fileView())).canUndo, true)
  assert.equal((await f.run('undo', 'undo')).status, 'undone')
  assert.equal(f.snapshot.items.length, 0)
  const manual = { id: 'new-manual', kind: 'text', text: 'My new note', x: 20, y: 30 }
  f.snapshot.items.push(manual)
  assert.equal((await f.run('redo', 'redo')).status, 'applied')
  assert.deepEqual(f.snapshot.items, [manual, assistant])
  assert.equal((await f.run('undo-again', 'undo')).status, 'undone')
  assert.deepEqual(f.snapshot.items, [manual])
})

test('inserting and editing unrelated objects preserves them through the complete task history', async () => {
  const f = fixture()
  ;(f.task as AgentTaskRecord & { workspaceCanvasOrder: string[] }).workspaceCanvasOrder = ['original', 'result']
  const manual = { id: 'new-manual', kind: 'text', text: 'Manual inserted note', x: 20, y: 30 }
  f.snapshot.items.unshift(manual)
  f.snapshot.items[1]!.text = 'Edited unrelated original'
  const others = structuredClone(f.snapshot.items.filter(row=>row.id!=='result'))
  assert.equal((await f.run('undo', 'undo')).status, 'undone')
  assert.deepEqual(f.snapshot.items, others)
  assert.equal((await f.run('redo', 'redo')).status, 'applied')
  assert.deepEqual(f.snapshot.items, [...others, assistant])
})

test('redo recovery after a torn receipt never reinserts completed results across a new manual object', async () => {
  const f = fixture(); await f.run('undo', 'undo'); f.snapshot.items.shift()
  const manual = { id: 'manual-before', kind: 'text', text: 'Before', x: 1, y: 1 }
  const later = { id: 'manual-after', kind: 'text', text: 'After', x: 2, y: 2 }
  f.snapshot.items.push(manual); f.crash = 'after-board'
  await assert.rejects(f.run('redo', 'redo'), /process died/u)
  f.snapshot.items.push(later)
  const expected = structuredClone(f.snapshot)
  assert.equal((await f.run('redo', 'redo', 0)).status, 'applied')
  assert.deepEqual(f.snapshot, expected); assert.equal(f.fileWrites, 2); assert.equal(f.boardWrites, 2)
})

test('crossed surviving anchors block redo before file writes', async () => {
  const f = fixture(), end = { id: 'end', kind: 'text', text: 'End', x: 1, y: 1 }
  f.snapshot.items.push(end); f.task.workspaceCanvasOrder = ['original', 'result', 'end']
  await f.run('undo', 'undo'); f.snapshot.items.reverse()
  const before = structuredClone(f.snapshot)
  await assert.rejects(f.run('redo', 'redo'), /anchors changed/u)
  assert.deepEqual(f.snapshot, before); assert.equal(f.fileWrites, 1); assert.equal(f.boardWrites, 1)
})

test('old receipts without layer anchors remain conservative until a verified undo captures them', async () => {
  const f = fixture(); delete f.task.workspaceCanvasOrder
  await f.run('undo', 'undo'); assert.deepEqual(f.task.workspaceCanvasOrder, ['original', 'result'])
  f.snapshot.items.shift()
  assert.equal((await f.run('redo', 'redo')).status, 'applied')
  assert.deepEqual(f.snapshot.items, [assistant])
})

test('manual text, geometry, deletion, archive, duplication and layer reorder stop before file writes', async () => {
  for (const edit of [
    (f: ReturnType<typeof fixture>) => { (f.snapshot.items[1] as typeof assistant).text = 'My edit' },
    (f: ReturnType<typeof fixture>) => { f.snapshot.items[1]!.x = 555 },
    (f: ReturnType<typeof fixture>) => { f.snapshot.items.pop() },
    (f: ReturnType<typeof fixture>) => { (f.snapshot.archive as unknown[]).push(assistant) },
    (f: ReturnType<typeof fixture>) => { f.snapshot.items.push(structuredClone(assistant)) },
    (f: ReturnType<typeof fixture>) => { f.snapshot.items.reverse() },
  ]) {
    const f = fixture(); edit(f); const before = structuredClone(f.snapshot)
    const review = await f.service().review(f.task, f.fileView())
    assert.equal(review.status, 'conflict'); assert.equal(review.canUndo, false)
    await assert.rejects(f.run('undo', 'undo'), WorkspaceError)
    assert.equal(f.fileCalls, 0); assert.deepEqual(f.snapshot, before)
  }
})

test('file CAS rejection leaves every canvas object untouched', async () => {
  const f = fixture(); f.task.workspaceTaskChangeRequests!.undo = { action: 'undo', operations: ['file1'], status: 'requested', canvas: true }
  await assert.rejects(f.service().run(f.task, 'undo', 'undo', async () => { throw new WorkspaceError('manual file edit', 409, 'WORKSPACE_FILE_CHANGE_CONFLICT') }, f.revision), /manual file edit/u)
  assert.deepEqual(f.snapshot.items, [original, assistant]); assert.equal(f.boardWrites, 0)
})

test('stale board revision stops both writes', async () => {
  const f = fixture(); await assert.rejects(f.run('undo', 'undo', 1), /another window/u)
  assert.equal(f.fileCalls, 0); assert.equal(f.boardWrites, 0)
})

test('restart after file commit resumes from receipt without a second file write', async () => {
  const f = fixture(); f.crash = 'before-board'
  await assert.rejects(f.run('undo', 'undo'), /process died/u)
  assert.equal(f.task.workspaceTaskChangeRequests!.undo!.filesDone, true)
  assert.equal(f.fileWrites, 1); assert.equal(f.boardWrites, 0)
  const result = await f.run('undo', 'undo', 0)
  assert.equal(result.status, 'undone'); assert.equal(f.fileWrites, 1); assert.equal(f.boardWrites, 1)
})

test('restart after board commit does not repeat either resource write', async () => {
  const f = fixture(); f.crash = 'after-board'
  await assert.rejects(f.run('undo', 'undo'), /process died/u)
  assert.equal(f.fileWrites, 1); assert.equal(f.boardWrites, 1)
  const result = await f.run('undo', 'undo', 0)
  assert.equal(result.status, 'undone'); assert.equal(f.fileWrites, 1); assert.equal(f.boardWrites, 1)
})

test('manual edit after an interrupted commit is preserved and exposed as pending recovery', async () => {
  const f = fixture(); f.crash = 'before-board'; await assert.rejects(f.run('undo', 'undo'))
  ;(f.snapshot.items[1] as typeof assistant).text = 'Manual edit after restart'
  await assert.rejects(f.run('undo', 'undo'), /changed after/u)
  assert.equal(f.fileWrites, 1); assert.equal(f.boardWrites, 0)
  const result = await f.service().review(f.task, f.fileView())
  assert.equal(result.status, 'conflict'); assert.equal(result.pendingAction?.requestId, 'undo'); assert.equal(result.canRedo, false)
})

test('old canvas tasks without version receipts never gain speculative rollback', async () => {
  const f = fixture(); delete f.task.workspaceCanvasChanges
  const result = await f.service().review(f.task, f.fileView())
  assert.equal(result.canvasLegacy, true); assert.equal(result.canUndo, false)
  await assert.rejects(f.run('undo', 'undo'), /older task/u); assert.equal(f.fileCalls, 0)
})

test('manual file change during recovery stops canvas even when the file group already has a completed receipt', async () => {
  const f = fixture(); f.crash = 'before-board'; await assert.rejects(f.run('undo', 'undo'))
  await assert.rejects(f.service().run(f.task, 'undo', 'undo', async () => ({ ...f.fileView(), status: 'conflict', conflict: 'Manual file edit after file commit' })), /Manual file edit/u)
  assert.equal(f.fileWrites, 1); assert.equal(f.boardWrites, 0)
  assert.deepEqual(f.snapshot.items, [original, assistant])
})

test('combined history orders canvas-only conflicts and file receipts by their real timestamps', async () => {
  const f = fixture()
  f.task.workspaceTaskChangeRequests!.canvasConflict = { action: 'undo', operations: ['file1'], status: 'error', canvas: true, at: 2 }
  const review = await f.service().review(f.task, { ...f.fileView(), history: [{ id: 'fileReceipt', action: 'redo', status: 'done', at: 4 }] })
  assert.deepEqual(review.history.map(row => row.id), ['canvasConflict', 'fileReceipt'])
})
