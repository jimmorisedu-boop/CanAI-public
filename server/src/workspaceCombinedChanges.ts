import { canvasVersion } from '../../packages/workspace-changes/canvas.js'
import { restoreTaskLayers, taskLayerChanged } from '../../packages/workspace-changes/layers.js'
import type { WorkspaceTaskChangesView } from '../../packages/workspace-changes/taskContract.js'
import type { WorkspaceChangeAction } from '../../packages/workspace-changes/contract.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { AgentTaskJournal } from './agents/journal.js'
import { WorkspaceError } from './projectWorkspace.js'
import { loadProjectSnapshot, mutateProjectSnapshot } from './projects.js'

type FileView = Omit<WorkspaceTaskChangesView, 'taskId'>
const conflict = (message: string) => new WorkspaceError(message, 409, 'WORKSPACE_TASK_CHANGE_CONFLICT')
function document(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw conflict('The saved board is unavailable')
  return raw as Record<string, unknown>
}
function itemsOf(raw: unknown): Record<string, unknown>[] {
  const items = document(raw).items
  if (!Array.isArray(items)) throw conflict('The saved board has no item list')
  return items as Record<string, unknown>[]
}

/** Both resource preflights run under the board lock, before the first write.
 * The durable file-group receipt plus filesDone recovers the two-store commit.
 * Every recovery is CAS checked again; manual edits are never compensation data. */
export class WorkspaceCombinedChanges {
  constructor(private readonly journal: Pick<AgentTaskJournal, 'get' | 'mutate'>, private readonly boards = {
    load: loadProjectSnapshot, mutate: mutateProjectSnapshot,
  }) {}

  async review(task: AgentTaskRecord, files: FileView): Promise<WorkspaceTaskChangesView> {
    const changes = (task.workspaceCanvasChanges ?? []).filter(row => row.delivered)
    const legacy = Boolean(task.canvasItems?.some(item => !changes.some(row => row.itemId === item.itemId)))
    if (changes.length === 0 && !legacy) return { ...files, taskId: task.taskId }
    const board = await this.boards.load(task.projectRef.id)
    const items = itemsOf(board?.snapshot)
    const archived = Array.isArray(document(board?.snapshot).archive) ? document(board?.snapshot).archive as Record<string, unknown>[] : []
    const canvas = changes.map(row => {
      const found = items.filter(item => item.id === row.itemId)
      const matches = found.length <= 1 && canvasVersion(found[0] ?? null) === canvasVersion(row.applied ? row.after : row.before ?? null)
      const collision = archived.some(item => item.id === row.itemId) || ((row.applied || row.before) && taskLayerChanged(row.itemId, items, task.workspaceCanvasOrder, row.index))
      const status = !matches || collision ? 'conflict' as const : row.applied ? 'applied' as const : 'undone' as const
      const material=task.workspaceDraft?.imageSeries?.materials.find(item=>item.itemId===row.itemId||item.caption?.itemId===row.itemId)
      return { itemId: row.itemId,...(material?{materialId:material.itemId}:{}), name: String(row.after.name ?? row.itemId), kind: String(row.after.kind), status,
        before: row.before ?? null, after: row.after, ...(row.linkedFile ? { linkedPath: row.linkedFile.path } : {}), ...(status === 'conflict' ? { conflict: `Canvas object changed: ${row.itemId}` } : {}) }
    })
    const pending = Object.entries(task.workspaceTaskChangeRequests ?? {}).find(([, row]) => row.canvas && row.status === 'requested')
    const states = [...(files.files.length || files.directories?.length ? [files.status] : []), ...canvas.map(row => row.status)]
    const status = legacy || states.includes('conflict') ? 'conflict' : states.every(value => value === 'applied') ? 'applied'
      : states.every(value => value === 'undone') ? 'undone' : 'mixed'
    const reason = legacy ? 'Canvas versions from this older task are unavailable. Combined rollback is disabled.'
      : files.conflict ?? canvas.find(row => row.conflict)?.conflict
    const history = Object.entries(task.workspaceTaskChangeRequests ?? {}).filter(([, row]) => row.canvas && row.status !== 'requested')
      .map(([id, row]) => ({ id, action: row.action, status: row.status === 'done' ? 'done' as const : 'error' as const, at: row.at ?? task.updatedAt, ...(row.error ? { message: row.error } : {}) }))
    return { ...files, taskId: task.taskId, canvas, canvasLegacy: legacy, status, ...(board ? { board } : {}),
      canUndo: !pending && status !== 'conflict' && states.includes('applied'), canRedo: !pending && status !== 'conflict' && states.includes('undone'),
      ...(reason ? { conflict: reason } : {}),
      ...(pending ? { pendingAction: { requestId: pending[0], action: pending[1].action, message: pending[1].error } } : {}),
      history: [...new Map([...files.history, ...history].map(row => [`${row.id}:${row.status}`, row])).values()].sort((a, b) => a.at - b.at) }
  }

  async run(task: AgentTaskRecord, action: WorkspaceChangeAction, requestId: string,
    runFiles: () => Promise<FileView>, expectedRevision?: number): Promise<WorkspaceTaskChangesView> {
    const rows = (task.workspaceCanvasChanges ?? []).filter(row => row.delivered)
    if (task.canvasItems?.some(item => !rows.some(row => row.itemId === item.itemId))) throw conflict('This older task has no saved canvas versions; combined rollback is unavailable')
    const prior = task.workspaceTaskChangeRequests?.[requestId]
    if (prior?.status === 'done') return this.review(task, await runFiles())
    let files: FileView | undefined
    const outcome = await this.boards.mutate(task.projectRef.id, async (raw, revision) => {
      // The project exists under this lock; a file-only task may still have
      // no saved canvas document, just like a newly opened empty board.
      const snapshot = raw === null && rows.length === 0 ? { version: 1, items: [], camera: { x: 0, y: 0, scale: 1 } } : raw
      const items = itemsOf(snapshot)
      // A retry after a partial commit uses object CAS, rather than a stale
      // browser revision. A first attempt must include all flushed manual edits.
      if (!prior?.filesDone && expectedRevision !== undefined && expectedRevision !== revision) throw conflict('The board changed in another window. Refresh the review before retrying.')
      const archive = document(snapshot).archive
      for (const row of rows) {
        const matches = items.filter(item => item.id === row.itemId)
        const source = row.applied ? row.after : row.before ?? null
        const desired = action === 'undo' ? row.before ?? null : row.after
        const current = matches[0] ?? null
        const order = prior?.filesDone && prior.canvasOrder ? prior.canvasOrder : task.workspaceCanvasOrder
        if (current && (canvasVersion(current) === canvasVersion(row.after) || row.before && canvasVersion(current) === canvasVersion(row.before)) && taskLayerChanged(row.itemId, items, order, row.index)) throw conflict(`Canvas layer order changed: ${row.itemId}`)
        if (matches.length > 1 || (Array.isArray(archive) && archive.some(item => item?.id === row.itemId))) throw conflict(`Canvas object moved to archive or duplicated: ${row.itemId}`)
        if (canvasVersion(current) !== canvasVersion(source) && !(prior?.filesDone && canvasVersion(current) === canvasVersion(desired))) throw conflict(`Canvas object changed after the assistant action: ${row.itemId}`)
      }
      const ids = new Set(rows.map(row => row.itemId))
      const desiredAlreadyPresent = action === 'redo' && prior?.filesDone && rows.every(row => items.some(item => item.id === row.itemId && canvasVersion(item) === canvasVersion(row.after)))
      const edits = new Map(rows.filter(row => row.before).map(row => [row.itemId, row]))
      const replacements = items.flatMap(item => {
        const edit = edits.get(String(item.id))
        return edit ? [structuredClone(action === 'undo' ? edit.before! : edit.after)] : action === 'undo' && ids.has(String(item.id)) ? [] : [item]
      })
      const next = desiredAlreadyPresent ? items : action === 'redo' ? restoreTaskLayers(replacements, rows.filter(row => !row.before), task.workspaceCanvasOrder) : replacements
      const expectedOrder = desiredAlreadyPresent ? prior?.canvasOrder : task.workspaceCanvasOrder
      if (action === 'redo' && expectedOrder && rows.some(row => taskLayerChanged(row.itemId, next, expectedOrder))) throw conflict('Canvas layer anchors changed; restoring results would cross your manual layers')
      files = await runFiles()
      if (files.status !== (action === 'undo' ? 'undone' : 'applied')) throw conflict(files.conflict ?? 'The saved file versions changed while the task action was pending')
      const order = action === 'redo' ? next.map(item => String(item.id))
        : rows.some(row => items.some(item => item.id === row.itemId)) ? items.map(item => String(item.id)) : prior?.canvasOrder ?? task.workspaceCanvasOrder
      await this.journal.mutate(task.taskId, entry => {
        const request = entry.workspaceTaskChangeRequests![requestId]!
        request.filesDone = true; request.canvas = true; request.status = 'requested'
        request.canvasOrder = order
      }, { type: 'workspace.task_changes.files_committed', payload: { requestId, action, fileCount: files.files.length, canvasCount: rows.length } })
      // A recovery that finds the desired board does not write it again.
      return canvasVersion(items) === canvasVersion(next) ? null : { ...document(snapshot), items: next }
    })
    if (outcome === 'not-found') throw conflict('The board was removed')
    const updated = await this.journal.mutate(task.taskId, entry => {
      for (const row of entry.workspaceCanvasChanges ?? []) if (row.delivered&&rows.some(selected=>selected.itemId===row.itemId)) row.applied = action === 'redo'
      const request = entry.workspaceTaskChangeRequests![requestId]!
      entry.workspaceCanvasOrder = request.canvasOrder
      if (action === 'redo' && request.canvasOrder) for (const row of entry.workspaceCanvasChanges ?? []) if (row.delivered) row.index = request.canvasOrder.indexOf(row.itemId)
      request.status = 'done'; request.at = Date.now(); request.error = undefined
    }, { type: 'workspace.task_changes.canvas_committed', payload: { requestId, action, itemIds: rows.map(row => row.itemId) } })
    const view = await this.review(updated, files!)
    const board = await this.boards.load(task.projectRef.id)
    return { ...view, ...(board ? { board } : {}) }
  }
}
