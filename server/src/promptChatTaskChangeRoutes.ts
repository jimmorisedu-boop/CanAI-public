import type { Request, Response, Router } from 'express'
import { asyncHandler } from './asyncHandler.js'
import type { PromptChatTaskChanges } from './promptChatTaskChanges.js'

export function mountPromptChatTaskChangeRoutes(router: Router, options: {
  changes: Pick<PromptChatTaskChanges, 'review' | 'revert'>
  requireProject(req: Request, res: Response): Promise<string | null>
  sendError(res: Response, error: unknown): void
}): void {
  const route = '/prompt-chats/:conversationId/messages/:messageId/task-changes'
  const local = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store')
    if (res.locals.remoteTablet !== true) return true
    res.status(403).json({ error: 'File changes are available only on this computer', code: 'WORKSPACE_CHANGE_LOCAL_ONLY' })
    return false
  }
  router.get(route, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    try { res.json({ changes: await options.changes.review({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }) }) }
    catch (error) { options.sendError(res, error) }
  }))
  router.post(`${route}/:action`, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res)
    if (!projectId) return
    const action = req.params.action
    if ((action !== 'undo' && action !== 'redo') || typeof req.body?.requestId !== 'string') {
      res.status(400).json({ error: 'A valid action and requestId are required', code: 'WORKSPACE_CHANGE_INVALID' }); return
    }
    const revision = req.body.expectedRevision
    const itemId=req.body.itemId
    if(itemId!==undefined&&(typeof itemId!=='string'||!itemId||itemId.length>100)){res.status(400).json({error:'Invalid material identifier',code:'WORKSPACE_CHANGE_INVALID'});return}
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) {
      res.status(400).json({ error: 'Invalid board revision', code: 'WORKSPACE_CHANGE_INVALID' }); return
    }
    try { res.json({ changes: await options.changes.revert({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }, action, req.body.requestId, revision,itemId) }) }
    catch (error) { options.sendError(res, error) }
  }))
}
