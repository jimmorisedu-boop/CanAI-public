import type { Request, Response, Router } from 'express'
import { asyncHandler } from './asyncHandler.js'
import type { PromptChatFileChanges } from './promptChatFileChanges.js'

export function mountPromptChatFileChangeRoutes(router: Router, options: {
  changes: Pick<PromptChatFileChanges, 'review' | 'revert'>
  requireProject(req: Request, res: Response): Promise<string | null>
  sendError(res: Response, error: unknown): void
}): void {
  const route = '/prompt-chats/:conversationId/messages/:messageId/file-changes/:operationId'
  const local = (res: Response): boolean => {
    res.setHeader('Cache-Control', 'no-store')
    if (res.locals.remoteTablet !== true) return true
    res.status(403).json({ error: 'File changes are available only on the local Desktop app', code: 'WORKSPACE_CHANGE_LOCAL_ONLY' })
    return false
  }
  router.get(route, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    try {
      res.json({ change: await options.changes.review({ projectId, conversationId: req.params.conversationId,
        messageId: req.params.messageId, operationId: req.params.operationId }) })
    } catch (error) { options.sendError(res, error) }
  }))
  router.post(`${route}/:action`, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    if ((req.params.action !== 'undo' && req.params.action !== 'redo') || typeof req.body?.requestId !== 'string') {
      res.status(400).json({ error: 'A valid action and requestId are required', code: 'WORKSPACE_CHANGE_INVALID' })
      return
    }
    try {
      res.json({ change: await options.changes.revert({ projectId, conversationId: req.params.conversationId,
        messageId: req.params.messageId, operationId: req.params.operationId }, req.params.action, req.body.requestId) })
    } catch (error) { options.sendError(res, error) }
  }))
}
