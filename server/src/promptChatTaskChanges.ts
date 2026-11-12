import type { WorkspaceChangeAction } from '../../packages/workspace-changes/contract.js'
import type { WorkspaceTaskChangesView } from '../../packages/workspace-changes/taskContract.js'
import type { AgentTaskJournal } from './agents/journal.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import { WorkspaceError } from './projectWorkspace.js'
import type { WorkspaceFileTools } from './workspaceFileTools.js'
import type { WorkspaceCombinedChanges } from './workspaceCombinedChanges.js'
import type { WorkspaceDraftEngine } from './workspace-drafts/engine.js'

export interface TaskChangeLocation { projectId: string; conversationId: string; messageId: string }
function identifier(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(value)) throw new WorkspaceError('Invalid task change identifier', 400, 'WORKSPACE_CHANGE_INVALID')
}

/** Authority comes from Host receipts, never a browser-provided list of paths. */
export class PromptChatTaskChanges {
  constructor(private readonly options: {
    repository: Pick<PromptChatRepository, 'findMessage'>
    journal: Pick<AgentTaskJournal, 'get' | 'mutate' | 'withTaskLock'>
    files: Pick<WorkspaceFileTools, 'reviewChanges' | 'revertChanges'>
    combined?: WorkspaceCombinedChanges
    drafts?: WorkspaceDraftEngine
  }) {}

  private fileView(task: AgentTaskRecord, operations: string[]) {
    if (task.workspaceDraft?.filesystem) {
      if (!this.options.drafts) throw new WorkspaceError('Filesystem task history is unavailable', 409, 'WORKSPACE_CHANGE_UNAVAILABLE')
      return this.options.drafts.filesystem.review(task)
    }
    return operations.length ? this.options.files.reviewChanges(task.projectRef.id, operations, task.workspaceBinding!) : Promise.resolve(emptyFiles())
  }

  private async authorize(input: TaskChangeLocation): Promise<{ task: AgentTaskRecord; operations: string[] }> {
    Object.values(input).forEach(identifier)
    const message = await this.options.repository.findMessage(input.projectId, input.conversationId, input.messageId)
    const task = message?.role === 'assistant' && message.agentTaskId ? await this.options.journal.get(message.agentTaskId) : null
    if (!task || task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.installationId
      || task.projectRef.source !== 'local' || task.projectRef.id !== input.projectId
      || task.input.conversationId !== input.conversationId || task.input.responseMessageId !== input.messageId
      || task.workspaceBinding?.projectId !== input.projectId) throw new WorkspaceError('File task not found in this chat', 404, 'WORKSPACE_CHANGE_NOT_FOUND')
    if (!['succeeded', 'failed', 'cancelled'].includes(task.state)) throw new WorkspaceError('Wait for the assistant file task to finish', 409, 'WORKSPACE_CHANGE_TASK_ACTIVE')
    const latest = new Map(task.receipts.map(receipt => [receipt.operationId, receipt]))
    const operations = task.workspaceDraft
      ? task.workspaceDraft.status === 'applied' && task.workspaceDraft.application?.phase === 'done'
        ? task.workspaceDraft.application.files.filter(row => row.done && row.changeId).map(row => row.operationId) : []
      : [...latest.values()].filter(receipt => receipt.status === 'succeeded'
      && ['workspace.write_text', 'workspace.patch_text', 'workspace.publish_output'].includes(receipt.tool)
      && task.operationIntents[receipt.operationId]?.tool === receipt.tool && typeof receipt.result?.changeId === 'string')
      .map(receipt => receipt.operationId)
    if (operations.length > 64) throw new WorkspaceError('Too many file changes in one task', 409, 'WORKSPACE_CHANGE_LIMIT')
    return { task, operations }
  }

  async review(input: TaskChangeLocation): Promise<WorkspaceTaskChangesView> {
    let { task, operations } = await this.authorize(input)
    if(this.options.drafts?.packageSelections.enabled(task)){
      const pending=this.options.drafts.packageSelections.pending(task)
      if(pending&&['undo','redo'].includes(pending.kind)){try{return await this.revert(input,pending.kind as 'undo'|'redo',pending.requestId,undefined,pending.itemId)}catch{/* The durable conflict remains visible. */}}
      return this.options.drafts.packageSelections.reviewChanges(await this.options.journal.get(task.taskId) as AgentTaskRecord)
    }
    if (task.workspaceDraft && task.workspaceDraft.status !== 'applied') throw new WorkspaceError('Review and apply the private draft before using task undo', 409, 'WORKSPACE_DRAFT_NOT_APPLIED')
    const pending = Object.entries(task.workspaceTaskChangeRequests ?? {}).find(([, row]) => row.canvas && row.status === 'requested')
    if (pending && this.options.combined) {
      try {
        const resumed = await this.revert(input, pending[1].action, pending[0],undefined,pending[1].itemId)
        if (resumed.board) return resumed
      } catch { /* review displays the durable recovery conflict */ }
      ;({ task, operations } = await this.authorize(input))
    }
    const files = await this.fileView(task, operations)
    const view=this.options.combined ? await this.options.combined.review(task, files) : { ...files, taskId: task.taskId }
    if(task.input.workspaceStage17===true){try{
      if(!this.options.drafts)throw new WorkspaceError('Package history is unavailable',409,'WORKSPACE_CHANGE_UNAVAILABLE')
      await this.options.drafts.contentPackageRevisions.assertRemainder(task)
    }catch(error){return{...view,status:'conflict',canUndo:false,canRedo:false,conflict:error instanceof Error?error.message:'The package changed'}}}
    return view
  }

  async revert(input: TaskChangeLocation, action: WorkspaceChangeAction, requestId: string, expectedRevision?: number,itemId?:string): Promise<WorkspaceTaskChangesView> {
    identifier(requestId)
    if (!['undo', 'redo'].includes(action)) throw new WorkspaceError('Invalid task change action', 400, 'WORKSPACE_CHANGE_INVALID')
    const admitted = await this.authorize(input)
    return this.options.journal.withTaskLock(admitted.task.taskId, async () => {
      const { task, operations } = await this.authorize(input)
      if(this.options.drafts?.packageSelections.enabled(task))return this.options.drafts.packageSelections.revert(task,action,requestId,expectedRevision,itemId)
      if (task.workspaceDraft && task.workspaceDraft.status !== 'applied') throw new WorkspaceError('This draft has not been applied', 409, 'WORKSPACE_DRAFT_NOT_APPLIED')
      if(task.input.workspaceStage17===true){
        if(!this.options.drafts)throw new WorkspaceError('Package history is unavailable',409,'WORKSPACE_CHANGE_UNAVAILABLE')
        await this.options.drafts.contentPackageRevisions.assertRemainder(task)
      }
      const hasCanvas = Boolean(task.canvasItems?.length || task.workspaceCanvasChanges?.some(row => row.delivered))
      const hasFilesystem = Boolean(task.workspaceDraft?.filesystem?.entries.length)
      const useCombined = hasCanvas || hasFilesystem
      if (operations.length === 0 && !useCombined) throw new WorkspaceError('This task has no saved changes', 404, 'WORKSPACE_CHANGE_UNAVAILABLE')
      const active = Object.entries(task.workspaceTaskChangeRequests ?? {}).find(([id, row]) => id !== requestId && row.canvas && row.status === 'requested')
      if (active) throw new WorkspaceError('Finish the pending task change first', 409, 'WORKSPACE_TASK_CHANGE_BUSY')
      const previous = task.workspaceTaskChangeRequests?.[requestId]
      if (previous && (previous.action !== action || previous.itemId!==itemId || JSON.stringify(previous.operations) !== JSON.stringify(operations))) {
        throw new WorkspaceError('This request was already used for another task change', 409, 'WORKSPACE_CHANGE_REQUEST_CONFLICT')
      }
      const material=itemId?task.workspaceDraft?.imageSeries?.materials.find(row=>row.itemId===itemId):undefined
      if(itemId&&(task.input.workspaceStage14!==true||!material||!task.workspaceCanvasChanges?.some(row=>row.itemId===itemId&&row.delivered&&row.linkedFile)))throw new WorkspaceError('This material is not part of the saved series',400,'WORKSPACE_CHANGE_INVALID')
      const captionId=material?.caption?.itemId
      const materialIds=itemId?[itemId,...(captionId?[captionId]:[])]:undefined
      const selection=itemId?task.workspaceCanvasChanges!.filter(row=>materialIds!.includes(row.itemId)&&row.delivered&&row.linkedFile).map(row=>row.linkedFile!.path):undefined
      if (!previous) await this.options.journal.mutate(task.taskId, entry => {
        entry.workspaceTaskChangeRequests ??= {}
        entry.workspaceTaskChangeRequests[requestId] = { action, operations,...(itemId?{itemId}:{}), status: 'requested', ...(useCombined ? { canvas: true } : {}), at: Date.now() }
      }, { type: 'workspace.task_changes.requested', payload: { action, requestId, operationCount: operations.length } })
      try {
        const runFiles = () => hasFilesystem ? this.options.drafts!.filesystem.run(task, action, requestId,undefined,undefined,selection)
          : operations.length ? this.options.files.revertChanges(input.projectId, operations, action, requestId, task.workspaceBinding!) : Promise.resolve(emptyFiles(action === 'undo' ? 'undone' : 'applied'))
        if (hasFilesystem && !this.options.drafts) throw new WorkspaceError('Filesystem task history is unavailable', 409, 'WORKSPACE_CHANGE_UNAVAILABLE')
        if (previous?.status === 'done' && this.options.combined && useCombined) {
          const files = await this.fileView(task, operations)
          return this.options.combined.review(task, files)
        }
        const changes = this.options.combined && useCombined
          ? await this.options.combined.run(itemId?{...(await this.options.journal.get(task.taskId))!,canvasItems:task.canvasItems.filter(row=>materialIds!.includes(row.itemId)),workspaceCanvasChanges:task.workspaceCanvasChanges!.filter(row=>materialIds!.includes(row.itemId))}:(await this.options.journal.get(task.taskId))!, action, requestId, runFiles, expectedRevision)
          : await runFiles()
        if (previous?.status !== 'done') await this.options.journal.mutate(task.taskId, entry => {
          entry.workspaceTaskChangeRequests ??= {}
          entry.workspaceTaskChangeRequests[requestId] = { ...entry.workspaceTaskChangeRequests[requestId], action, operations, status: 'done', at: Date.now() }
        }, { type: `workspace.task_changes.${action === 'undo' ? 'undone' : 'restored'}`, payload: { action, requestId, fileCount: changes.files.length } })
        const current=(await this.options.journal.get(task.taskId))!
        const full=this.options.combined&&useCombined?await this.options.combined.review(current,await this.fileView(current,operations)):changes
        return { ...full,...(changes.board?{board:changes.board}:{}),taskId: task.taskId }
      } catch (error) {
        const fsRequest = (await this.options.journal.get(task.taskId))?.workspaceDraft?.filesystem?.requests[requestId]
        const filesystemPending = fsRequest?.status === 'prepared' || fsRequest?.status === 'committing'
        if (previous?.status !== 'error') await this.options.journal.mutate(task.taskId, entry => {
          entry.workspaceTaskChangeRequests ??= {}
          const progress = entry.workspaceTaskChangeRequests[requestId]
          entry.workspaceTaskChangeRequests[requestId] = { ...progress, action, operations,
            status: filesystemPending || progress?.filesDone || !(error instanceof WorkspaceError && error.status === 409) ? 'requested' : 'error',
            error: error instanceof Error ? error.message.slice(0, 500) : 'Task change failed', at: Date.now() }
        }, { type: 'workspace.task_changes.failed', payload: { action, requestId, code: error instanceof WorkspaceError ? error.code : 'WORKSPACE_CHANGE_FAILED' } })
        throw error
      }
    })
  }
}

function emptyFiles(status: 'applied' | 'undone' = 'applied'): Omit<WorkspaceTaskChangesView, 'taskId'> {
  return { files: [], status, canUndo: status === 'applied', canRedo: status === 'undone', history: [] }
}
