import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftView } from '../../../packages/workspace-drafts/contract.js'
import { bufferChangeDiff } from '../workspaceFileChanges.js'
import { scanDraft, readBlob } from './snapshot.js'
import type { WorkspaceDraftEngine } from './engine.js'
import { WorkspaceError } from '../projectWorkspace.js'
import { WorkspaceCombinedChanges } from '../workspaceCombinedChanges.js'
import { canvasVersion } from '../../../packages/workspace-changes/canvas.js'
import { filesystemPlan, preflightPaths } from './path-plan.js'
import { pathOperationViews } from './path-review.js'

export async function reviewDraft(engine: WorkspaceDraftEngine, task: AgentTaskRecord): Promise<WorkspaceDraftView> {
  const draft = task.workspaceDraft
  if (!draft) throw new WorkspaceError('This task has no private draft', 404, 'WORKSPACE_DRAFT_NOT_FOUND')
  if(engine.packageSelections.enabled(task)&&draft.status!=='discarded')return engine.packageSelections.reviewDraft(task)
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(task.state)
  if (draft.status === 'discarded') return { taskId: task.taskId, status: 'discarded', mode: draft.mode, createdAt: draft.createdAt, files: [], canvas: [], canApply: false, canDiscard: false, requiredChecks: [], checksCurrent: true, history: draft.history }
  await engine.assertRoot(task)
  await engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
  const scanned = await scanDraft(draft.root), files: WorkspaceDraftView['files'] = []
  let conflict: string | undefined
  const requiredChecks = Array.isArray(task.input.requiredChecks) ? task.input.requiredChecks.filter((row): row is string => typeof row === 'string') : []
  const checksCurrent = await engine.checks.current(task, scanned.fingerprint, requiredChecks)
  const applying = Boolean(draft.application && draft.application.phase !== 'done')
  for (const change of scanned.changes) {
    const before = change.beforeBlob ? await readBlob(engine.owner(task), change.beforeBlob) : null
    const after = change.afterBlob ? await readBlob(engine.owner(task), change.afterBlob) : Buffer.alloc(0)
    let fileConflict: string | undefined
    if (draft.status !== 'applied') {
      const current = await engine.options.files.inspectVersion(task.projectRef.id, task.workspaceBinding!, change.path)
      const progress = draft.application?.files.find(row => row.path === change.path)
      const expected = progress?.done ? change.afterChecksum : change.beforeChecksum
      const matches = expected === null ? !current.exists : current.exists && current.checksum === expected
      const mayHaveCommitted = applying && !progress?.done && current.checksum === change.afterChecksum
      if (!matches && !mayHaveCommitted) fileConflict = `The original file changed: ${change.path}`
    }
    if (change.afterChecksum === null && task.input.workspaceStage10 !== true && draft.status !== 'applied') fileConflict ??= `File deletion is not supported by draft application: ${change.path}`
    conflict ??= fileConflict
    files.push({ path: change.path, kind: change.beforeChecksum === null ? 'created' : change.afterChecksum === null ? 'deleted' : 'modified',
      beforeChecksum: change.beforeChecksum, afterChecksum: change.afterChecksum, beforeBytes: change.beforeBytes, afterBytes: change.afterBytes,
      diff: bufferChangeDiff(before, after), ...(fileConflict ? { conflict: fileConflict } : {}) })
  }
  if (draft.status !== 'applied') try { await engine.textEdits.assertFiles(task) } catch (error) { conflict ??= error instanceof Error ? error.message : 'Linked file changed' }
  const board = await engine.boards.load(task.projectRef.id)
  const raw = board?.snapshot as { items?: Array<Record<string, unknown>>; archive?: Array<Record<string, unknown>> } | undefined
  const occupied = [...(raw?.items ?? []), ...(raw?.archive ?? [])]
  const canvas = (task.workspaceCanvasChanges ?? []).map(row => {
    const found = occupied.filter(item => item.id === row.itemId), existing = found[0]
    const canResume = applying && canvasVersion(existing ?? null) === canvasVersion(row.after)
    const matches = found.length <= 1 && !(raw?.archive ?? []).some(item => item.id === row.itemId) && canvasVersion(existing ?? null) === canvasVersion(row.before ?? null)
    const message = draft.status !== 'applied' && !matches && !canResume ? `The original canvas object changed: ${row.after.name ?? row.itemId}` : undefined
    conflict ??= message
    return { itemId: row.itemId, name: String(row.after.name ?? row.itemId), kind: String(row.after.kind), snapshot: row.after, before: row.before ?? null, ...(row.linkedFile ? { linkedPath: row.linkedFile.path } : {}), ...(message ? { conflict: message } : {}) }
  })
  if (scanned.changes.length > 64) conflict ??= 'A draft can apply at most 64 changed files'
  const directories = task.input.workspaceStage10 === true ? scanned.directories.map(row => ({ path: row.path, kind: row.after ? 'created' as const : 'deleted' as const })) : []
  if (task.input.workspaceStage10 === true && draft.status !== 'applied') {
    try { await preflightPaths(engine, task, draft.filesystem ?? filesystemPlan(task, scanned), 'apply', draft.application?.requestId) }
    catch (error) { conflict ??= error instanceof Error ? error.message : 'The original paths changed' }
  }
  if (!checksCurrent) conflict ??= 'Run the required checks again: the draft changed after their last successful run'
  if (task.input.workspaceStage16 === true && draft.contentPackage?.status === 'ready' && draft.status !== 'applied' && !draft.application) {
    try { await engine.contentPackages.assertForApply(task, { files, canvas }) }
    catch (error) { conflict ??= error instanceof Error ? error.message : 'The package sources or destination changed' }
  }
  const running = (await engine.options.execution.runs.list(task.taskId)).some(row => row.status === 'starting' || row.status === 'running')
  const status = draft.status === 'applied' ? 'applied' : conflict ? 'conflict' : draft.status === 'conflict' ? 'ready' : draft.status
  const view: WorkspaceDraftView = { taskId: task.taskId, status, mode: draft.mode, createdAt: draft.createdAt, files, canvas,
    canApply: task.state === 'succeeded' && draft.status !== 'applied' && !conflict && !running && Boolean(files.length || canvas.length || directories.length),
    canDiscard: terminal && !applying && draft.status !== 'applied' && !running,
    requiredChecks, checksCurrent, history: draft.history,
    ...(task.input.workspaceStage10 === true ? { directories, pathOperations: pathOperationViews(task) } : {}),
    pendingVerificationId: Object.entries(draft.verifications ?? {}).find(([, row]) => row.state === 'requested')?.[0],
    keptPaths: [...new Set([...Object.values(draft.resolutions ?? {}).filter(row => row.state === 'done').map(row => row.path), ...Object.values(draft.pathKeeps ?? {}).filter(row => row.state === 'done').flatMap(row => row.roots)])],
    ...(conflict ? { conflict } : {}), ...(applying ? { pendingRequestId: draft.application!.requestId, appliedFileCount: draft.application!.files.filter(row => row.done).length } : {}) }
  if (draft.status === 'applied') {
    const ids = draft.application!.files.map(row => row.operationId)
    const fileView = draft.filesystem ? await engine.filesystem.review(task) : ids.length ? await engine.options.files.reviewChanges(task.projectRef.id, ids, task.workspaceBinding!) : { files: [], status: 'applied' as const, canUndo: true, canRedo: false, history: [] }
    view.appliedChanges = await new WorkspaceCombinedChanges(engine.options.journal, engine.boards).review(task, fileView)
  }
  if(engine.packageRefinements.pin(task)){view.canApply=false;view.refinement=await engine.packageRefinements.review(task)}
  return view
}
