import type { Request, Response, Router } from 'express'
import { asyncHandler } from './asyncHandler.js'
import type { AgentTaskJournal } from './agents/journal.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import type { WorkspaceDraftEngine } from './workspace-drafts/engine.js'
import { WorkspaceError } from './projectWorkspace.js'
import {materialVersions} from './workspace-drafts/package-refinement.js'
import type {PackageVisualQuality} from './workspace-drafts/quality-vision.js'
import type {WorkspacePackageCycle} from './workspace-drafts/cycle.js'

interface Location { projectId: string; conversationId: string; messageId: string }
export class PromptChatDrafts {
  constructor(private readonly options: { repository: Pick<PromptChatRepository, 'findMessage'>; journal: Pick<AgentTaskJournal, 'get' | 'withTaskLock' | 'mutate'>; drafts: WorkspaceDraftEngine; visualQuality?:PackageVisualQuality; cycle?:WorkspacePackageCycle }) {}
  async cycle(input:Location,action='get',requestId=''){
    const task=await this.authorize(input),service=this.options.cycle
    if(!service)throw new WorkspaceError('Package cycle is unavailable',409,'WORKSPACE_DRAFT_CONFLICT')
    if(action==='get')return service.view(task)
    if(action==='pause'||action==='resume'||action==='stop')return service.control(task,action,requestId)
    throw new WorkspaceError('Invalid cycle action',400,'WORKSPACE_DRAFT_INVALID')
  }
  async quality(input:Location,action='get',body:Record<string,unknown>={}){
    const task=await this.authorize(input),visual=this.options.visualQuality
    if(!visual)throw new WorkspaceError('Visual quality is unavailable',409,'WORKSPACE_DRAFT_CONFLICT')
    if(action==='get')return visual.get(task)
    if(action==='local'){await this.options.journal.withTaskLock(task.taskId,()=>this.options.drafts.packageQuality.check(task));return visual.get(task)}
    if(action==='quote')return visual.quote(task,body.requirements,typeof body.modelId==='string'?body.modelId:task.llmBudget!.modelId)
    if(typeof body.requestId==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/u.test(body.requestId)){
      if(action==='resume')return visual.resume(task,body.requestId)
      if(action==='start'&&typeof body.quoteId==='string'&&typeof body.estimatedCostUsd==='number'&&Number.isFinite(body.estimatedCostUsd)&&body.estimatedCostUsd>=0)return visual.start(task,body.requestId,body.quoteId,body.estimatedCostUsd,body.consent===true)
    }
    throw new WorkspaceError('Invalid package quality action',400,'WORKSPACE_DRAFT_INVALID')
  }
  private async authorize(input: Location) {
    if (!Object.values(input).every(value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(value))) throw new WorkspaceError('Invalid draft location', 400, 'WORKSPACE_DRAFT_INVALID')
    const message = await this.options.repository.findMessage(input.projectId, input.conversationId, input.messageId)
    const task = message?.role === 'assistant' && message.agentTaskId ? await this.options.journal.get(message.agentTaskId) : null
    if (!task || task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.installationId
      || task.input.workspaceStage9 !== true || !task.workspaceDraft || task.projectRef.source !== 'local' || task.projectRef.id !== input.projectId
      || task.input.conversationId !== input.conversationId || task.input.responseMessageId !== input.messageId || task.workspaceBinding?.projectId !== input.projectId) throw new WorkspaceError('Draft not found in this chat', 404, 'WORKSPACE_DRAFT_NOT_FOUND')
    return task
  }
  async review(input: Location) {
    const task = await this.authorize(input)
    const selection=this.options.drafts.packageSelections.pending(task)
    if(selection&&selection.kind==='version'){
      try{await this.options.journal.withTaskLock(task.taskId,()=>this.options.drafts.packageSelections.resume(task,selection.requestId))}catch{/* Preserve the pending version and show its conflict. */}
      return this.options.drafts.review(await this.authorize(input))
    }
    if(selection&&selection.kind==='select'){
      try{return await this.action(input,selection.include?'include-material':'exclude-material',selection.requestId,undefined,selection.itemId)}catch{/* Keep the saved selection and show its conflict. */}
    }
    const pending = task.workspaceDraft!.application
    if (pending && pending.phase !== 'done') {
      try { return await this.action(input, 'apply', pending.requestId) } catch { /* The saved intent and conflict remain visible. */ }
    }
    return this.options.drafts.review(await this.authorize(input))
  }
  async action(input: Location, action: 'apply' | 'discard' | 'keep' | 'verify' | 'stop-checks' | 'include-material' | 'exclude-material' | 'choose-material-version' | 'adopt-refinement', requestId: string, expectedRevision?: number, filePath?: string) {
    const admitted = await this.authorize(input)
    await this.options.journal.mutate(admitted.taskId, () => {}, { type: 'workspace.draft.action_requested', payload: { action, requestId, ...(filePath ? { path: filePath } : {}) } })
    if (action === 'stop-checks') {
      await this.options.drafts.options.execution.stop(admitted.taskId)
      return this.options.drafts.review(await this.authorize(input))
    }
    if(action==='adopt-refinement'){await this.options.drafts.packageRefinements.adopt(admitted,requestId);return this.options.drafts.review(await this.authorize(input))}
    try { return await this.options.journal.withTaskLock(admitted.taskId, async () => {
      const task = await this.authorize(input), actions = this.options.drafts.actions
      if((action==='include-material'||action==='exclude-material')&&typeof filePath==='string')return this.options.drafts.packageSelections.select(task,filePath,action==='include-material',requestId,expectedRevision)
      if(action==='choose-material-version'&&typeof filePath==='string'){
        const state=task.workspaceDraft!.contentPackage?.selection
        if(!state)throw new WorkspaceError('The material version is unavailable',409,'WORKSPACE_DRAFT_CONFLICT')
        if(state.requests[requestId]){const prior=state.requests[requestId]!;if(prior.kind!=='version'||prior.versionId!==filePath)throw new WorkspaceError('This request belongs to another version',409,'WORKSPACE_DRAFT_CONFLICT');await this.options.drafts.packageSelections.resume(task,requestId);return this.options.drafts.review(await this.authorize(input))}
        const version=Object.values(materialVersions(state)).flat().find(v=>v.id===filePath)
        if(!version||expectedRevision===undefined)throw new WorkspaceError('Choose a saved material version',409,'WORKSPACE_DRAFT_CONFLICT')
        return this.options.drafts.packageRefinements.choose(task,version,requestId,expectedRevision)
      }
      if (action === 'apply') return actions.apply(task, requestId, expectedRevision)
      if (action === 'discard') return actions.discard(task, requestId)
      if (action === 'keep' && typeof filePath === 'string') return actions.keep(task, filePath, requestId)
      if (action === 'verify') return actions.verify(task, requestId)
      throw new WorkspaceError('Invalid draft action', 400, 'WORKSPACE_DRAFT_INVALID')
    }) } catch (error) {
      await this.options.journal.mutate(admitted.taskId, () => {}, { type: 'workspace.draft.action_failed', payload: { action, requestId, message: error instanceof Error ? error.message : String(error) } })
      throw error
    }
  }
}
export function mountPromptChatDraftRoutes(router: Router, options: {
  drafts: PromptChatDrafts
  requireProject(req: Request, res: Response): Promise<string | null>
  sendError(res: Response, error: unknown): void
}) {
  const route = '/prompt-chats/:conversationId/messages/:messageId/draft'
  const local = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store')
    if (res.locals.remoteTablet !== true) return true
    res.status(403).json({ error: 'Task drafts are available only on this computer', code: 'WORKSPACE_DRAFT_LOCAL_ONLY' }); return false
  }
  router.get(route, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res); if (!projectId) return
    try { res.json({ draft: await options.drafts.review({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }) }) }
    catch (error) { options.sendError(res, error) }
  }))
  router.get(`${route}/quality`,asyncHandler(async(req,res)=>{
    if(!local(res))return
    const projectId=await options.requireProject(req,res);if(!projectId)return
    try{res.json({quality:await options.drafts.quality({projectId,conversationId:req.params.conversationId,messageId:req.params.messageId})})}catch(error){options.sendError(res,error)}
  }))
  router.get(`${route}/cycle`,asyncHandler(async(req,res)=>{
    if(!local(res))return
    const projectId=await options.requireProject(req,res);if(!projectId)return
    try{res.json({cycle:await options.drafts.cycle({projectId,conversationId:req.params.conversationId,messageId:req.params.messageId})})}catch(error){options.sendError(res,error)}
  }))
  router.post(`${route}/cycle/:action`,asyncHandler(async(req,res)=>{
    if(!local(res))return
    const projectId=await options.requireProject(req,res);if(!projectId)return
    try{res.json({cycle:await options.drafts.cycle({projectId,conversationId:req.params.conversationId,messageId:req.params.messageId},req.params.action,typeof req.body?.requestId==='string'?req.body.requestId:'')})}catch(error){options.sendError(res,error)}
  }))
  router.post(`${route}/quality/:action`,asyncHandler(async(req,res)=>{
    if(!local(res))return
    const projectId=await options.requireProject(req,res);if(!projectId)return
    try{const result=await options.drafts.quality({projectId,conversationId:req.params.conversationId,messageId:req.params.messageId},req.params.action,req.body);res.json(req.params.action==='quote'?{quote:result}:{quality:result})}catch(error){options.sendError(res,error)}
  }))
  router.post(`${route}/:action`, asyncHandler(async (req, res) => {
    if (!local(res)) return
    const projectId = await options.requireProject(req, res); if (!projectId) return
    const action = req.params.action, body = req.body as Record<string, unknown>, revision = body?.expectedRevision
    if (!['apply', 'discard', 'keep', 'verify', 'stop-checks','include-material','exclude-material','choose-material-version','adopt-refinement'].includes(action) || typeof body?.requestId !== 'string'
      || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(body.requestId) || revision !== undefined && (!Number.isSafeInteger(revision) || Number(revision) < 0)
      || ['keep','include-material','exclude-material','choose-material-version'].includes(action) && (typeof body.path !== 'string' || body.path.length > 240)) {
      res.status(400).json({ error: 'Invalid draft action', code: 'WORKSPACE_DRAFT_INVALID' }); return
    }
    try { res.json({ draft: await options.drafts.action({ projectId, conversationId: req.params.conversationId, messageId: req.params.messageId }, action as 'apply', body.requestId, revision as number | undefined, body.path as string | undefined) }) }
    catch (error) { options.sendError(res, error) }
  }))
}
