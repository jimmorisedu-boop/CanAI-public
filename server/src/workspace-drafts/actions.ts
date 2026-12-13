import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { WorkspaceDraftView } from '../../../packages/workspace-drafts/contract.js'
import { WorkspaceError } from '../projectWorkspace.js'
import { canvasVersion } from '../../../packages/workspace-changes/canvas.js'
import { taskLayerChanged } from '../../../packages/workspace-changes/layers.js'
import { hash } from '../workspace-exec/io.js'
import { readBlob, scanDraft } from './snapshot.js'
import type { DraftApplyFile } from './types.js'
import path from 'node:path'
import { resolveOriginalVersion, verifyDraftChecks } from './resolution.js'
import { applyPathDraft } from './path-apply.js'
import { keepOriginalPaths } from './path-keep.js'
import {cycleRunning} from './cycle-types.js'

const conflict = (message: string) => new WorkspaceError(message, 409, 'WORKSPACE_DRAFT_CONFLICT')
const validRequest = (id: string) => {
  if (!/^[A-Za-z0-9_.:-]{1,200}$/u.test(id)) throw new WorkspaceError('Invalid draft request ID', 400, 'WORKSPACE_DRAFT_INVALID')
}
export class WorkspaceDraftActions {
  constructor(private readonly engine: WorkspaceDraftEngine) {}
  async apply(task: AgentTaskRecord, requestId: string, expectedRevision?: number): Promise<WorkspaceDraftView> {
    validRequest(requestId)
    if(cycleRunning(task))throw conflict('Finish or explicitly stop the saved package cycle before Apply')
    if(task.packageCycle&&!task.workspaceDraft?.application&&task.workspaceDraft?.status!=='applied'){if(task.state!=='succeeded'||task.workspaceDraft?.contentPackage?.status!=='ready')throw conflict('Finish the private package before Apply');await this.engine.packageQuality.assertApply(task)}
    if(this.engine.packageRefinements.pin(task))throw conflict('Accept this revision into its source draft before Apply')
    if(this.engine.packageSelections.enabled(task))return this.engine.packageSelections.apply(task,requestId,expectedRevision)
    if(task.input.workspaceStage16===true&&!task.workspaceDraft?.application&&task.workspaceDraft?.status!=='applied')await this.engine.contentPackages.assertForApply(task,await this.engine.review(task))
    if (task.input.workspaceStage10 === true) return applyPathDraft(this.engine, task, requestId, expectedRevision)
    if (task.state !== 'succeeded' || !task.workspaceDraft) throw conflict('Wait until the draft task finishes successfully')
    const draft = task.workspaceDraft
    if (draft.status === 'discarded') throw conflict('This draft was discarded')
    if (draft.status === 'applied') return this.appliedView(task)
    if (draft.application && draft.application.requestId !== requestId) throw conflict('Resume the existing saved application first')
    const prior = draft.history.find(row => row.id === requestId)
    if (prior && prior.action !== 'apply') throw conflict('This request ID belongs to another draft action')
    if (prior?.status === 'error' && !draft.application) throw conflict('This request already conflicted; review the draft and use a new request ID')
    await this.engine.assertRoot(task)
    await this.engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
    if ((await this.engine.options.execution.runs.list(task.taskId)).some(row => row.status === 'starting' || row.status === 'running')) throw conflict('Wait for the draft command to finish')
    const scanned = await scanDraft(draft.root)
    const required = Array.isArray(task.input.requiredChecks) ? task.input.requiredChecks as string[] : []
    if (!await this.engine.checks.current(task, scanned.fingerprint, required)) throw conflict('Run the required checks against the current draft before applying')
    if (scanned.changes.length > 64 || scanned.changes.some(row => !row.afterBlob)) throw conflict('Draft application supports at most 64 created or modified files; file deletion must be restored first')
    const rows = (task.workspaceCanvasChanges ?? []).filter(row => !row.delivered)
    if (!scanned.changes.length && !rows.length) throw conflict('This draft has no changes to apply')
    if (draft.application && draft.application.fingerprint !== scanned.fingerprint) throw conflict('The draft changed after application started')
    let files: DraftApplyFile[] = draft.application?.files ?? scanned.changes.map(row => ({ ...row, operationId: `draft-apply-${task.taskId}-${hash(row.path).slice(0, 32)}` }))
    if (!prior) await this.engine.options.journal.mutate(task.taskId, entry => {
      entry.workspaceDraft!.history.push({ id: requestId, action: 'apply', status: 'requested', at: Date.now() })
    }, { type: 'workspace.draft.apply_requested', payload: { requestId, files: files.length, canvas: rows.length } })
    try {
      const saved = await this.engine.boards.mutate(task.projectRef.id, async (raw, revision) => {
        // A newly created local project is a valid empty board even before the
        // browser has flushed its default document to project.json. The board
        // port has already established that the project exists; only a missing
        // snapshot for a file-only task needs the client's empty document.
        // Canvas proposals must never recreate a potentially lost snapshot.
        // Keep rejecting malformed persisted snapshots, and let a missing
        // project continue through mutate() as `not-found` below.
        const snapshot = raw === null && rows.length === 0
          ? { version: 1, items: [], camera: { x: 0, y: 0, scale: 1 } } as Record<string, unknown>
          : raw
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !Array.isArray((snapshot as { items?: unknown }).items)) throw conflict('The original board is unavailable')
        const board = snapshot as Record<string, unknown>, items = board.items as Record<string, unknown>[], archive = Array.isArray(board.archive) ? board.archive as Record<string, unknown>[] : []
        if (!draft.application && (expectedRevision === undefined || expectedRevision !== revision)) throw conflict('The board changed in another window. Refresh the review before applying.')
        for (const row of rows) {
          const existing = items.filter(item => item.id === row.itemId)
          const ownCommitted = draft.application && existing.length === 1 && canvasVersion(existing[0]) === canvasVersion(row.after)
          if (archive.some(item => item.id === row.itemId) || existing.length && !ownCommitted) throw conflict(`A canvas result conflicts with an existing object: ${row.after.name ?? row.itemId}`)
          if (existing.length && draft.application?.canvasOrder && taskLayerChanged(row.itemId, items, draft.application.canvasOrder)) throw conflict(`The canvas result layer changed: ${row.itemId}`)
        }
        // All originals are checked before the first write, including receipts
        // already committed before a crash. Never reinterpret a human revert
        // as permission to replay a completed file operation.
        for (const row of files) {
          const state = await this.engine.options.files.inspectVersion(task.projectRef.id, task.workspaceBinding!, row.path)
          const committed = row.done || await this.engine.options.files.committedWrite(task.projectRef.id, task.workspaceBinding!, row.operationId)
          const desired = state.exists && state.checksum === row.afterChecksum
          const source = row.beforeChecksum === null ? !state.exists : state.exists && state.checksum === row.beforeChecksum
          if (committed ? !desired : !source && !(draft.application && desired)) throw conflict(`The original file changed: ${row.path}`)
        }
        if (!draft.application) await this.engine.options.journal.mutate(task.taskId, entry => {
          entry.workspaceDraft!.status = 'applying'
          entry.workspaceDraft!.application = { requestId, phase: 'prepared', files, fingerprint: scanned.fingerprint, at: Date.now() }
        }, { type: 'workspace.draft.apply_prepared', payload: { requestId, files: files.length, canvas: rows.length } })
        await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.application!.phase = 'files'; entry.workspaceDraft!.status = 'applying' })
        for (const row of files) {
          if (!row.afterBlob) throw conflict('The saved draft output is missing')
          const parent = path.posix.dirname(row.path)
          if (parent !== '.') await this.engine.options.files.execute(task.projectRef.id, 'workspace.create_directory', { path: parent }, `draft-dir-${task.taskId}-${hash(parent).slice(0, 32)}`, task.workspaceBinding!)
          const body = await readBlob(this.engine.owner(task), row.afterBlob)
          const result = await this.engine.options.files.publishOutput(task.projectRef.id, row.path, body, row.operationId, task.workspaceBinding!, row.beforeChecksum ?? undefined)
          const state = await this.engine.options.files.inspectVersion(task.projectRef.id, task.workspaceBinding!, row.path)
          if (!state.exists || state.checksum !== row.afterChecksum) throw conflict(`A file changed while application was finishing: ${row.path}`)
          await this.engine.options.journal.mutate(task.taskId, entry => {
            const current = entry.workspaceDraft!.application!.files.find(item => item.path === row.path)!
            current.done = true; current.changeId = String(result.changeId)
          }, { type: 'workspace.draft.file_applied', payload: { requestId, path: row.path, checksum: row.afterChecksum } })
        }
        await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.application!.phase = 'canvas' }, { type: 'workspace.draft.files_committed', payload: { requestId, files: files.length } })
        const next = [...items]
        for (const row of rows) if (!next.some(item => item.id === row.itemId)) next.push(structuredClone(row.after))
        await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.application!.canvasOrder ??= next.map(item => String(item.id)) })
        return canvasVersion(items) === canvasVersion(next) ? null : { ...board, items: next }
      })
      if (saved === 'not-found') throw conflict('The original board was removed')
      const board = await this.engine.boards.load(task.projectRef.id)
      const items = (board?.snapshot as { items?: Array<{ id: string }> })?.items ?? []
      const updated = await this.engine.options.journal.mutate(task.taskId, entry => {
        entry.workspaceCanvasOrder = entry.workspaceDraft!.application!.canvasOrder ?? items.map(item => String(item.id))
        for (const row of entry.workspaceCanvasChanges ?? []) {
          row.delivered = true; row.applied = true; row.index = entry.workspaceCanvasOrder.indexOf(row.itemId)
        }
        for (const receipt of entry.receipts.filter(row => row.tool === 'canvas.create_results' && row.status === 'succeeded')) {
          for (const item of (Array.isArray(receipt.result?.items) ? receipt.result.items : []) as AgentTaskRecord['canvasItems']) if (!entry.canvasItems.some(row => row.itemId === item.itemId)) entry.canvasItems.push(structuredClone(item))
        }
        entry.workspaceDraft!.status = 'applied'; entry.workspaceDraft!.application!.phase = 'done'; entry.workspaceDraft!.application!.error = undefined
        const history = entry.workspaceDraft!.history.find(row => row.id === requestId)!
        history.status = 'done'; history.at = Date.now(); history.message = undefined
      }, { type: 'workspace.draft.applied', payload: { requestId, files: files.length, itemIds: rows.map(row => row.itemId) } })
      return this.appliedView(updated)
    } catch (error) {
      const committed = await this.engine.get(task.taskId).catch(() => null)
      if (committed?.workspaceDraft?.status === 'applied' && committed.workspaceDraft.application?.phase === 'done') throw error
      await this.engine.options.journal.mutate(task.taskId, entry => {
        entry.workspaceDraft!.status = 'conflict'
        if (entry.workspaceDraft!.application) entry.workspaceDraft!.application!.error = error instanceof Error ? error.message.slice(0, 500) : 'Application interrupted'
        const history = entry.workspaceDraft!.history.find(row => row.id === requestId)
        if (history) { history.status = entry.workspaceDraft!.application ? 'requested' : 'error'; history.message = error instanceof Error ? error.message.slice(0, 500) : 'Application interrupted' }
      }, { type: 'workspace.draft.apply_stopped', payload: { requestId, code: error instanceof WorkspaceError ? error.code : 'WORKSPACE_DRAFT_INTERRUPTED' } })
      throw error
    }
  }
  private async appliedView(task: AgentTaskRecord): Promise<WorkspaceDraftView> {
    const view = await this.engine.review(task), board = await this.engine.boards.load(task.projectRef.id)
    return { ...view, ...(board ? { board } : {}) }
  }
  async discard(task: AgentTaskRecord, requestId: string): Promise<WorkspaceDraftView> {
    validRequest(requestId)
    if(this.engine.packageSelections.pending(task))throw conflict('Resume the saved package action before discarding')
    if (!task.workspaceDraft || !['succeeded', 'failed', 'cancelled'].includes(task.state)) throw conflict('Stop the draft task before discarding it')
    if (task.workspaceDraft.status === 'applied' || task.workspaceDraft.application) throw conflict('A started application must finish; an applied task uses Undo task')
    if (task.workspaceDraft.status === 'discarded') return this.engine.review(task)
    const prior = task.workspaceDraft.history.find(row => row.id === requestId)
    if (prior && prior.action !== 'discard') throw conflict('This request ID belongs to another action')
    const updated = await this.engine.options.journal.mutate(task.taskId, entry => {
      entry.workspaceDraft!.status = 'discarded'; entry.workspaceDraft!.history.push({ id: requestId, action: 'discard', status: 'done', at: Date.now() })
    }, { type: 'workspace.draft.discarded', payload: { requestId } })
    return this.engine.review(updated)
  }
  keep(task: AgentTaskRecord, path: string, requestId: string) { validRequest(requestId); if(task.input.workspaceStage16===true)throw conflict('A content package is applied together with its manifest and ZIP; discard or choose a new destination'); return task.input.workspaceStage10 === true ? keepOriginalPaths(this.engine, task, path, requestId) : resolveOriginalVersion(this.engine, task, path, requestId) }
  verify(task: AgentTaskRecord, requestId: string) { validRequest(requestId); return verifyDraftChecks(this.engine, task, requestId) }
}
