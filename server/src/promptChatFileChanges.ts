import type { WorkspaceChangeAction, WorkspaceFileChangeView } from '../../packages/workspace-changes/contract.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import { WorkspaceError } from './projectWorkspace.js'
import type { AgentTaskJournal } from './agents/journal.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { WorkspaceFileTools } from './workspaceFileTools.js'

interface FileChangeLocation {
  projectId: string
  conversationId: string
  messageId: string
  operationId: string
}

function identifier(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(value)) {
    throw new WorkspaceError('Invalid file change identifier', 400, 'WORKSPACE_CHANGE_INVALID')
  }
}

/** Only a trusted write receipt linked to this exact chat message can be reviewed. */
export class PromptChatFileChanges {
  constructor(private readonly options: {
    repository: Pick<PromptChatRepository, 'findMessage'>
    journal: Pick<AgentTaskJournal, 'get' | 'mutate' | 'withTaskLock'>
    files: Pick<WorkspaceFileTools, 'reviewChange' | 'revertChange'>
  }) {}

  private async authorize(input: FileChangeLocation): Promise<AgentTaskRecord> {
    for (const value of Object.values(input)) identifier(value)
    const message = await this.options.repository.findMessage(input.projectId, input.conversationId, input.messageId)
    const task = message?.role === 'assistant' && message.agentTaskId
      ? await this.options.journal.get(message.agentTaskId) : null
    if (!task || task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat'
      || task.installationId || task.projectRef.source !== 'local' || task.projectRef.id !== input.projectId
      || task.input.conversationId !== input.conversationId || task.input.responseMessageId !== input.messageId
      || !task.workspaceBinding || task.workspaceBinding.projectId !== input.projectId) {
      throw new WorkspaceError('File change not found in this chat', 404, 'WORKSPACE_CHANGE_NOT_FOUND')
    }
    if (!['succeeded', 'failed', 'cancelled'].includes(task.state)) {
      throw new WorkspaceError('Wait for the assistant file task to finish', 409, 'WORKSPACE_CHANGE_TASK_ACTIVE')
    }
    const receipt = [...task.receipts].reverse().find(row => row.operationId === input.operationId)
    if (!receipt || !['workspace.write_text', 'workspace.patch_text', 'workspace.publish_output'].includes(receipt.tool) || receipt.status !== 'succeeded'
      || task.operationIntents[input.operationId]?.tool !== receipt.tool
      || typeof receipt.result?.changeId !== 'string') {
      throw new WorkspaceError('No saved file versions are available for this operation', 404, 'WORKSPACE_CHANGE_UNAVAILABLE')
    }
    return task
  }

  async review(input: FileChangeLocation): Promise<WorkspaceFileChangeView> {
    const task = await this.authorize(input)
    const view = await this.options.files.reviewChange(input.projectId, input.operationId, task.workspaceBinding!)
    if (!view) throw new WorkspaceError('No saved file versions are available for this operation', 404, 'WORKSPACE_CHANGE_UNAVAILABLE')
    return view
  }

  async revert(input: FileChangeLocation, action: WorkspaceChangeAction, requestId: string): Promise<WorkspaceFileChangeView> {
    identifier(requestId)
    if (action !== 'undo' && action !== 'redo') throw new WorkspaceError('Invalid file change action', 400, 'WORKSPACE_CHANGE_INVALID')
    const admitted = await this.authorize(input)
    return this.options.journal.withTaskLock(admitted.taskId, async () => {
      const task = await this.authorize(input)
      if (task.workspaceDraft) throw new WorkspaceError('Use the draft review or the applied task change review', 409, 'WORKSPACE_CHANGE_COMBINED_REQUIRED')
      if (task.workspaceCanvasChanges?.some(row => row.delivered)) {
        throw new WorkspaceError('Use Review task changes to undo the folder and canvas together', 409, 'WORKSPACE_CHANGE_COMBINED_REQUIRED')
      }
      const prior = task.workspaceChangeRequests?.[requestId]
      if (prior && (prior.operationId !== input.operationId || prior.action !== action)) {
        throw new WorkspaceError('This request was already used for another file change', 409, 'WORKSPACE_CHANGE_REQUEST_CONFLICT')
      }
      if (!prior) {
        await this.options.journal.mutate(task.taskId, entry => {
          entry.workspaceChangeRequests ??= {}
          entry.workspaceChangeRequests[requestId] = { operationId: input.operationId, action, status: 'requested' }
        }, { type: 'workspace.change.requested', payload: { operationId: input.operationId, action, requestId } })
      }
      try {
        const change = await this.options.files.revertChange(input.projectId, input.operationId, action, requestId, task.workspaceBinding!)
        if (prior?.status !== 'done') {
          await this.options.journal.mutate(task.taskId, entry => {
            entry.workspaceChangeRequests ??= {}
            entry.workspaceChangeRequests[requestId] = { operationId: input.operationId, action, status: 'done' }
          }, { type: `workspace.change.${action === 'undo' ? 'undone' : 'restored'}`, payload: {
            operationId: input.operationId, changeId: change.changeId, path: change.path, action, requestId,
          } })
        }
        return change
      } catch (error) {
        if (prior?.status !== 'error') {
          await this.options.journal.mutate(task.taskId, entry => {
            entry.workspaceChangeRequests ??= {}
            entry.workspaceChangeRequests[requestId] = { operationId: input.operationId, action, status: 'error' }
          }, { type: 'workspace.change.failed', payload: {
            operationId: input.operationId, action, requestId,
            code: error instanceof WorkspaceError ? error.code : 'WORKSPACE_CHANGE_FAILED',
          } })
        }
        throw error
      }
    })
  }
}
