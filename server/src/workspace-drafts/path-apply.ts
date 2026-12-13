import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { WorkspaceDraftView } from '../../../packages/workspace-drafts/contract.js'
import { canvasVersion } from '../../../packages/workspace-changes/canvas.js'
import { WorkspaceError } from '../projectWorkspace.js'
import { scanDraft } from './snapshot.js'
import { filesystemPlan } from './path-plan.js'
import { taskLayerChanged } from '../../../packages/workspace-changes/layers.js'
import { pathConflict } from './path-io.js'

export async function applyPathDraft(engine: WorkspaceDraftEngine, task: AgentTaskRecord, requestId: string, expectedRevision?: number): Promise<WorkspaceDraftView> {
  const draft = task.workspaceDraft
  if (!draft || task.state !== 'succeeded') throw pathConflict('Wait for the draft task to finish successfully')
  if (draft.status === 'discarded') throw pathConflict('This draft was discarded')
  const result = async (value: AgentTaskRecord) => ({ ...await engine.review(value), ...(await engine.boards.load(value.projectRef.id) ? { board: (await engine.boards.load(value.projectRef.id))! } : {}) })
  if (draft.status === 'applied') return result(task)
  if (draft.application && draft.application.requestId !== requestId) throw pathConflict('Resume the existing saved application first')
  const prior = draft.history.find(row => row.id === requestId)
  if (prior && prior.action !== 'apply' || prior?.status === 'error' && !draft.application) throw pathConflict('This request already conflicted or belongs to another action; use a fresh request after review')
  await engine.assertRoot(task); await engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
  if ((await engine.options.execution.runs.list(task.taskId)).some(row => row.status === 'running' || row.status === 'starting')) throw pathConflict('Wait for the draft command to finish')
  const scanned = await scanDraft(draft.root)
  const required = Array.isArray(task.input.requiredChecks) ? task.input.requiredChecks as string[] : []
  if (!await engine.checks.current(task, scanned.fingerprint, required)) throw pathConflict('Run required checks against the current draft before applying')
  if (draft.application && draft.application.fingerprint !== scanned.fingerprint) throw pathConflict('The private draft changed after application started')
  await engine.textEdits.assertFiles(task)
  const plan = draft.filesystem ?? filesystemPlan(task, scanned), rows = (task.workspaceCanvasChanges ?? []).filter(row => !row.delivered)
  if (!plan.entries.length && !rows.length) throw pathConflict('This draft has no changes to apply')
  if (!prior) await engine.options.journal.mutate(task.taskId, entry => {
    entry.workspaceDraft!.history.push({ id: requestId, action: 'apply', status: 'requested', at: Date.now() })
  }, { type: 'workspace.draft.apply_requested', payload: { requestId, paths: plan.entries.length, canvas: rows.length } })
  try {
    const saved = await engine.boards.mutate(task.projectRef.id, async (raw, revision) => {
      // mutate() has already verified the project exists. New empty boards
      // legitimately have no persisted snapshot until their first canvas save.
      // Only file-only drafts can proceed without recreating canvas content.
      const document = raw === null && rows.length === 0 ? { version: 1, items: [], camera: { x: 0, y: 0, scale: 1 } } : raw
      if (!document || typeof document !== 'object' || Array.isArray(document) || !Array.isArray((document as { items?: unknown }).items)) throw pathConflict('The original board is unavailable')
      const snapshot = document as Record<string, unknown>, items = snapshot.items as Record<string, unknown>[], archive = Array.isArray(snapshot.archive) ? snapshot.archive as Record<string, unknown>[] : []
      if (!draft.application && (expectedRevision === undefined || expectedRevision !== revision)) throw pathConflict('The board changed in another window; refresh the review')
      for (const row of rows) {
        const found = items.filter(item => item.id === row.itemId)
        if (archive.some(item => item.id === row.itemId) || found.length > 1 || canvasVersion(found[0] ?? null) !== canvasVersion(row.before ?? null) && !(draft.application && found.length === 1 && canvasVersion(found[0]) === canvasVersion(row.after))) throw pathConflict(`The canvas result conflicts with an existing object: ${row.itemId}`)
        if (found.length && draft.application?.canvasOrder && taskLayerChanged(row.itemId, items, draft.application.canvasOrder)) throw pathConflict(`The canvas result layer changed: ${row.itemId}`)
      }
      const files = await engine.filesystem.run(task, 'apply', requestId, plan, scanned.fingerprint)
      if (files.status !== 'applied') throw pathConflict(files.conflict ?? 'The original paths changed while application was pending')
      await engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.application!.phase = 'canvas' }, { type: 'workspace.draft.files_committed', payload: { requestId, paths: plan.entries.length } })
      const next = [...items]
      for (const row of rows) {
        const index = next.findIndex(item => item.id === row.itemId)
        if (index >= 0) next[index] = structuredClone(row.after)
        else next.push(structuredClone(row.after))
      }
      await engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.application!.canvasOrder ??= next.map(item => String(item.id)) })
      return canvasVersion(items) === canvasVersion(next) ? null : { ...snapshot, items: next }
    })
    if (saved === 'not-found') throw pathConflict('The original board was removed')
    const board = await engine.boards.load(task.projectRef.id), items = (board?.snapshot as { items?: Array<{ id: string }> })?.items ?? []
    const updated = await engine.options.journal.mutate(task.taskId, entry => {
      entry.workspaceCanvasOrder = entry.workspaceDraft!.application!.canvasOrder ?? items.map(item => item.id)
      for (const row of entry.workspaceCanvasChanges ?? []) { row.delivered = true; row.applied = true; row.index = entry.workspaceCanvasOrder.indexOf(row.itemId) }
      for (const receipt of entry.receipts.filter(row => row.tool === 'canvas.create_results' && row.status === 'succeeded')) for (const item of (Array.isArray(receipt.result?.items) ? receipt.result.items : []) as AgentTaskRecord['canvasItems']) if (!entry.canvasItems.some(row => row.itemId === item.itemId)) entry.canvasItems.push(structuredClone(item))
      entry.workspaceDraft!.status = 'applied'; entry.workspaceDraft!.application!.phase = 'done'; entry.workspaceDraft!.application!.error = undefined
      const history = entry.workspaceDraft!.history.find(row => row.id === requestId)!
      history.status = 'done'; history.at = Date.now(); history.message = undefined
    }, { type: 'workspace.draft.applied', payload: { requestId, paths: plan.entries.length, itemIds: rows.map(row => row.itemId) } })
    return result(updated)
  } catch (error) {
    const fresh = await engine.get(task.taskId)
    if (fresh.workspaceDraft?.status === 'applied' && fresh.workspaceDraft.application?.phase === 'done') throw error
    await engine.options.journal.mutate(task.taskId, entry => {
      const record = entry.workspaceDraft!
      record.status = 'conflict'
      if (record.application) record.application.error = error instanceof Error ? error.message : 'Application interrupted'
      const history = record.history.find(row => row.id === requestId)
      if (history) { history.status = record.application ? 'requested' : 'error'; history.message = error instanceof Error ? error.message : 'Application interrupted' }
    }, { type: 'workspace.draft.apply_stopped', payload: { requestId, code: error instanceof WorkspaceError ? error.code : 'WORKSPACE_PATH_INTERRUPTED' } })
    throw error
  }
}
