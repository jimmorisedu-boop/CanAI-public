import type { Request, Response, Router } from 'express'
import type { PromptChatWorkspaceTasks } from './promptChatWorkspaceTasks.js'

export function mountPromptChatWorkspaceTaskRoutes(router: Router, options: {
  tasks: Pick<PromptChatWorkspaceTasks, 'view' | 'control'> & Partial<Pick<PromptChatWorkspaceTasks, 'estimateBudget' | 'extendBudget'>>
  requireProject(req: Request, res: Response): Promise<string | null>
  sendError(res: Response, error: unknown): void
}): void {
  const route = '/prompt-chats/:conversationId/messages/:messageId/workspace-task'
  const local = (res: Response): boolean => {
    res.setHeader('Cache-Control', 'no-store')
    if (res.locals.remoteTablet !== true) return true
    res.status(403).json({ error: 'File tasks are available only on the local Desktop app', code: 'WORKSPACE_TASK_LOCAL_ONLY' })
    return false
  }
  router.get(route, async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    try {
      res.json({ task: await options.tasks.view({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }) })
    } catch (error) { options.sendError(res, error) }
  })
  router.post(`${route}/:action`, async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    const action = req.params.action
    if (!['pause', 'resume', 'cancel'].includes(action) || typeof req.body?.requestId !== 'string') {
      res.status(400).json({ error: 'A valid action and requestId are required', code: 'WORKSPACE_TASK_INVALID' })
      return
    }
    try {
      res.json({ task: await options.tasks.control({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId },
        action as 'pause' | 'resume' | 'cancel', req.body.requestId) })
    } catch (error) { options.sendError(res, error) }
  })
  router.post(`${route}/budget/estimate`, async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    const requestId = req.body?.requestId
    const additionalCalls = req.body?.additionalCalls
    if (typeof requestId !== 'string' || (additionalCalls !== undefined && (!Number.isSafeInteger(additionalCalls) || additionalCalls < 1 || additionalCalls > 16))) {
      res.status(400).json({ error: 'A valid requestId and additionalCalls are required', code: 'WORKSPACE_BUDGET_INVALID' })
      return
    }
    try {
      if (!options.tasks.estimateBudget) { res.status(409).json({ error: 'Workspace budget extension is unavailable', code: 'WORKSPACE_BUDGET_UNSUPPORTED' }); return }
      res.json(await options.tasks.estimateBudget({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId, requestId,
        ...(additionalCalls !== undefined ? { additionalCalls } : {}) }))
    } catch (error) { options.sendError(res, error) }
  })
  router.post(`${route}/budget/extend`, async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    const { requestId, quoteId, confirmedCostUsd } = req.body ?? {}
    if (typeof requestId !== 'string' || typeof quoteId !== 'string'
      || (confirmedCostUsd !== undefined && (typeof confirmedCostUsd !== 'number' || !Number.isFinite(confirmedCostUsd) || confirmedCostUsd < 0))) {
      res.status(400).json({ error: 'A valid requestId, quoteId and confirmedCostUsd are required', code: 'WORKSPACE_BUDGET_INVALID' })
      return
    }
    try {
      if (!options.tasks.extendBudget) { res.status(409).json({ error: 'Workspace budget extension is unavailable', code: 'WORKSPACE_BUDGET_UNSUPPORTED' }); return }
      res.json(await options.tasks.extendBudget({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId, requestId, quoteId,
        ...(confirmedCostUsd !== undefined ? { confirmedCostUsd } : {}) }))
    } catch (error) { options.sendError(res, error) }
  })
}
