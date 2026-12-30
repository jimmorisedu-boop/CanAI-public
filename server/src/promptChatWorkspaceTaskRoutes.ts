import type { Request, Response, Router } from 'express'
import { asyncHandler } from './asyncHandler.js'
import type { PromptChatWorkspaceTasks } from './promptChatWorkspaceTasks.js'

export function mountPromptChatWorkspaceTaskRoutes(router: Router, options: {
  tasks: Pick<PromptChatWorkspaceTasks, 'view' | 'control'> & Partial<Pick<PromptChatWorkspaceTasks, 'estimateBudget' | 'extendBudget' | 'decideReview' | 'subscribe'>>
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
  router.get(`${route}/stream`, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    const location = { projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }
    const terminalStates = new Set(['succeeded', 'failed', 'cancelled'])
    try {
      if (!options.tasks.subscribe) {
        const initial = await options.tasks.view(location)
        res.status(200)
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache, no-transform')
        res.setHeader('Connection', 'keep-alive')
        res.flushHeaders?.()
        res.write(`data: ${JSON.stringify({ task: initial })}\n\n`)
        res.end()
        return
      }
      let closed = false
      let timer: NodeJS.Timeout | undefined
      let unsubscribe = () => {}
      const closeStream = () => {
        if (closed) return
        closed = true
        if (timer) clearInterval(timer)
        unsubscribe()
        if (!res.writableEnded) res.end()
      }
      req.on('close', closeStream)
      res.on('close', closeStream)
      const subscription = await options.tasks.subscribe(location, (view) => {
        if (closed || res.writableEnded) return
        res.write(`data: ${JSON.stringify({ task: view })}\n\n`)
        if (terminalStates.has(view.state)) closeStream()
      })
      unsubscribe = subscription.unsubscribe
      if (closed || req.destroyed || res.writableEnded) {
        closeStream()
        return
      }
      res.status(200)
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache, no-transform')
      res.setHeader('Connection', 'keep-alive')
      res.setHeader('X-Accel-Buffering', 'no')
      res.flushHeaders?.()
      res.write(`data: ${JSON.stringify({ task: subscription.initial })}\n\n`)
      if (subscription.terminal) {
        closeStream()
        return
      }
      timer = setInterval(() => {
        if (!closed && !res.writableEnded) res.write(': keepalive\n\n')
      }, 15_000)
      timer.unref?.()
    } catch (error) { options.sendError(res, error) }
  }))
  router.get(route, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    try {
      res.json({ task: await options.tasks.view({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }) })
    } catch (error) { options.sendError(res, error) }
  }))
  router.post(`${route}/reviews/:reviewId/decision`, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    if (!options.tasks.decideReview) { res.sendStatus(503); return }
    try {
      res.json({ task: await options.tasks.decideReview({projectId, conversationId:req.params.conversationId, messageId:req.params.messageId}, req.params.reviewId, req.body ?? {}) })
    } catch (error) { options.sendError(res, error) }
  }))
  router.post(`${route}/:action`, asyncHandler(async (req, res) => {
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
  }))
  router.post(`${route}/budget/estimate`, asyncHandler(async (req, res) => {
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
  }))
  router.post(`${route}/budget/extend`, asyncHandler(async (req, res) => {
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
  }))
}
