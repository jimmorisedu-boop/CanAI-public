import type { Request, Response, Router } from 'express'
import { asyncHandler } from './asyncHandler.js'
import type { WorkspaceCheckRunView } from '../../packages/workspace-checks/contract.js'
import type { AgentTaskJournal } from './agents/journal.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import type { WorkspaceProjectChecks } from './workspaceProjectChecks.js'
import { WorkspaceError } from './projectWorkspace.js'

/** Command logs are readable only through their original local chat task. */
export class PromptChatProjectChecks {
  constructor(private readonly options: {
    repository: Pick<PromptChatRepository, 'findMessage'>
    journal: Pick<AgentTaskJournal, 'get'>
    checks: Pick<WorkspaceProjectChecks, 'listRuns'>
  }) {}

  async list(input: { projectId: string; conversationId: string; messageId: string }): Promise<WorkspaceCheckRunView[]> {
    if (!Object.values(input).every(value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(value))) {
      throw new WorkspaceError('Invalid project check location', 400, 'WORKSPACE_CHECK_INVALID')
    }
    const message = await this.options.repository.findMessage(input.projectId, input.conversationId, input.messageId)
    const task = message?.role === 'assistant' && message.agentTaskId ? await this.options.journal.get(message.agentTaskId) : null
    if (!task || task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.installationId
      || task.projectRef.source !== 'local' || task.projectRef.id !== input.projectId
      || task.input.conversationId !== input.conversationId || task.input.responseMessageId !== input.messageId
      || task.workspaceBinding?.projectId !== input.projectId || task.workspaceBinding.checksEnabled !== true || task.input.checksEnabled !== true) {
      throw new WorkspaceError('Project check log not found in this chat', 404, 'WORKSPACE_CHECK_NOT_FOUND')
    }
    return this.options.checks.listRuns(task)
  }
}

export function mountPromptChatProjectCheckRoutes(router: Router, options: {
  checks: Pick<PromptChatProjectChecks, 'list'>
  requireProject(req: Request, res: Response): Promise<string | null>
  sendError(res: Response, error: unknown): void
}): void {
  router.get('/prompt-chats/:conversationId/messages/:messageId/project-checks', asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (res.locals.remoteTablet === true) {
      res.status(403).json({ error: 'Project checks are available only on this computer', code: 'WORKSPACE_CHECK_LOCAL_ONLY' }); return
    }
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    try { res.json({ runs: await options.checks.list({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }) }) }
    catch (error) { options.sendError(res, error) }
  }))
}
