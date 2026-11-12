import type { Request, Response, Router } from 'express'
import type { AgentTaskJournal } from './agents/journal.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import type { WorkspaceExecution } from './workspaceExecution.js'
import { WorkspaceError } from './projectWorkspace.js'

type Location = { projectId: string; conversationId: string; messageId: string }
export class PromptChatWorkspaceCommands {
  constructor(private readonly options: {
    repository: Pick<PromptChatRepository, 'findMessage'>
    journal: Pick<AgentTaskJournal, 'get'>
    execution: Pick<WorkspaceExecution, 'runs' | 'stop'>
  }) {}
  private async authorize(input: Location) {
    if (!Object.values(input).every(value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(value))) throw new WorkspaceError('Invalid command location', 400, 'WORKSPACE_EXEC_INVALID')
    const message = await this.options.repository.findMessage(input.projectId, input.conversationId, input.messageId)
    const task = message?.role === 'assistant' && message.agentTaskId ? await this.options.journal.get(message.agentTaskId) : null
    if (!task || task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.installationId
      || task.projectRef.source !== 'local' || task.projectRef.id !== input.projectId
      || task.input.conversationId !== input.conversationId || task.input.responseMessageId !== input.messageId
      || task.workspaceBinding?.projectId !== input.projectId || task.workspaceBinding.execEnabled !== true || task.input.workspaceExecEnabled !== true) {
      throw new WorkspaceError('Command log not found in this chat', 404, 'WORKSPACE_EXEC_NOT_FOUND')
    }
    return task
  }
  async list(input: Location) { return this.options.execution.runs.list((await this.authorize(input)).taskId) }
  async stop(input: Location, runId: string) {
    if (!/^[a-f0-9]{32}$/u.test(runId)) throw new WorkspaceError('Invalid command identifier', 400, 'WORKSPACE_EXEC_INVALID')
    const task = await this.authorize(input)
    const runs = await this.options.execution.runs.list(task.taskId)
    if (!runs.some(row => row.runId === runId)) throw new WorkspaceError('Command not found', 404, 'WORKSPACE_EXEC_NOT_FOUND')
    await this.options.execution.stop(task.taskId, runId)
    return this.options.execution.runs.list(task.taskId)
  }
}

export function mountPromptChatWorkspaceCommandRoutes(router: Router, options: {
  commands: Pick<PromptChatWorkspaceCommands, 'list' | 'stop'>
  requireProject(req: Request, res: Response): Promise<string | null>
  sendError(res: Response, error: unknown): void
}) {
  const handle = (stop: boolean) => async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store')
    if (res.locals.remoteTablet === true) { res.status(403).json({ error: 'Commands are available only on this computer', code: 'WORKSPACE_EXEC_LOCAL_ONLY' }); return }
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    const location = { projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }
    try { res.json({ runs: stop ? await options.commands.stop(location, req.params.runId) : await options.commands.list(location) }) }
    catch (error) { options.sendError(res, error) }
  }
  router.get('/prompt-chats/:conversationId/messages/:messageId/commands', handle(false))
  router.post('/prompt-chats/:conversationId/messages/:messageId/commands/:runId/stop', handle(true))
}
