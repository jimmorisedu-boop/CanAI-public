import { randomUUID } from 'node:crypto'
import type { AgentLlmCatalogView } from '../../packages/agent-protocol/index.js'
import type { WorkspaceBudgetQuote, WorkspaceChatTaskView } from '../../packages/workspace-tasks/contract.js'
import { isWorkspaceContextView, isWorkspacePlan } from '../../packages/workspace-plans/contract.js'
import type { AgentHost } from './agents/host.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import { WorkspaceError } from './projectWorkspace.js'

const terminal = new Set(['succeeded', 'failed', 'cancelled'])
export function workspaceChatTaskView(task: AgentTaskRecord): WorkspaceChatTaskView {
  const planReceipt = [...task.receipts].reverse().find((row) => row.tool === 'workspace.update_plan' && row.status === 'succeeded')
  const plan = planReceipt?.result?.plan
  const contextReceipt = [...task.receipts].reverse().find((row) => row.tool === 'workspace.project_context' && row.status === 'succeeded')
  const context = contextReceipt?.result
  const contextView = context && typeof context === 'object'
    ? {
        sources: [...(Array.isArray(context.instructions) ? context.instructions : []), ...(Array.isArray(context.documents) ? context.documents : [])]
          .filter((row): row is { path: string; checksum: string } => Boolean(row && typeof row === 'object' && typeof (row as Record<string, unknown>).path === 'string' && typeof (row as Record<string, unknown>).checksum === 'string'))
          .map((row) => ({ path: row.path, checksum: row.checksum }))
          .slice(0, 128),
        refreshedAt: typeof context.refreshedAt === 'number' ? context.refreshedAt : 0,
        ...(typeof context.changed === 'boolean' ? { changed: context.changed } : {}),
        ...(typeof context.truncated === 'boolean' ? { truncated: context.truncated } : {}),
      }
    : undefined
  const budgetExhausted = task.state === 'paused'
    && (task.llmBudget ? task.llmBudget.calls >= task.llmBudget.maxCalls : false)
  const imageReview = task.input.workspaceStage13 === true && task.state === 'awaiting_review' ? task.reviews.find(row => row.status === 'pending' && row.stageId === 'workspace-image-generation' && row.generationSpec) : undefined
  const imagePlan = Object.values(task.workspaceDraft?.imageEdits ?? {})[0]
  const seriesReview=task.input.workspaceStage14===true&&task.state==='awaiting_review'?task.reviews.find(row=>row.status==='pending'&&row.stageId==='workspace-image-series'&&row.generationSpecs):undefined
  const seriesItems=seriesReview?.generationSpecs?.map(spec=>{
    const input=task.inputs.find(row=>row.artifactId===spec.refs[0]?.artifactId)!,plan=Object.values(task.workspaceDraft?.imageEdits??{}).find(row=>row.itemId===input.itemId)!
    const caption=task.workspaceDraft?.imageSeries?.materials.find(row=>row.itemId===input.itemId)?.caption
    return {itemId:input.itemId,modelName:String((task.input.workspaceImageSeries as {items:Array<{modelName:string}>})?.items[0]?.modelName??spec.modelId),path:plan.path,prompt:String(spec.prompt),estimateMicros:Number(spec.estimateMicros),sourceSrc:String(input.canvasImageSource?.src??''),...(caption?{caption}: {})}
  })
  const packagePlan=task.workspaceDraft?.contentPackage
  const packageReview=packagePlan&&task.state==='awaiting_review'&&task.reviews.some(r=>r.reviewId===packagePlan.reviewId&&r.status==='pending'&&r.stageId==='workspace-content-package')?packagePlan:undefined
  return {
    ...(task.packageCycle?{cycleStatus:task.packageCycle.status}:{}),
    ...(packagePlan?{contentPackage:{directory:packagePlan.directory,archivePath:packagePlan.archivePath,files:packagePlan.files.length,...(packagePlan.edit?{edit:true}: {}),...(task.input.workspaceStage19===true?{selectable:true}:{})}}:{}),
    ...(packageReview?{contentPackageReview:{reviewId:packageReview.reviewId,revision:1,directory:packageReview.directory,archivePath:packageReview.archivePath,fit:packageReview.fit,background:packageReview.background,formats:packageReview.formats,items:packageReview.items,files:packageReview.files,...(packageReview.edit?{edit:packageReview.edit}: {})}}:{}),
    ...(seriesReview&&seriesItems?{imageSeriesReview:{...(task.input.workspaceStage15===true?{materialRevision:true}:{}),reviewId:seriesReview.reviewId,revision:seriesReview.revision,estimateMicros:seriesItems.reduce((sum,row)=>sum+row.estimateMicros,0),items:seriesItems}}:{}),
    ...(imageReview?.generationSpec && imagePlan ? { imageReview: { reviewId: imageReview.reviewId, revision: imageReview.revision, modelName: String((task.input.workspaceImageEdit as Record<string,unknown>)?.modelName ?? imageReview.generationSpec.modelId), path: imagePlan.path, prompt: String(imageReview.generationSpec.prompt), estimateMicros: Number(imageReview.generationSpec.estimateMicros), sourceSrc: String(task.inputs.find(row=>row.itemId===imagePlan.itemId)?.canvasImageSource?.src ?? '') } } : {}),
    taskId: task.taskId, state: task.state,
    ...(task.input.workspaceStage15===true?{materialRevision:true}:{}),
    ...(task.input.workspaceStage9 === true ? { draft: { status: task.workspaceDraft?.status ?? 'preparing', mode: task.workspaceDraft?.mode ?? 'copy' } } : {}),
    ...(task.workspaceDraft?.filesystem?.entries.length ? { filesystemChanges: true } : {}),
    canPause: ['queued', 'starting', 'running'].includes(task.state),
    canResume: task.state === 'paused', canCancel: !terminal.has(task.state),
    completedOperations: new Set(task.receipts.filter(row => row.tool.startsWith('workspace.') && row.tool !== 'workspace.extend_budget' && row.status === 'succeeded').map(row => row.operationId)).size,
    modelCallsUsed: task.llmBudget?.calls ?? 0, modelCallsLimit: task.llmBudget?.maxCalls ?? 4,
    recoveryCount: task.recoveryCount ?? 0,
    ...(task.lastRecoveryAt ? { lastRecoveryAt: task.lastRecoveryAt } : {}),
    ...(!terminal.has(task.state) && task.state !== 'paused' && task.progress?.label ? { progressText: task.progress.label } : {}),
    ...(task.error?.message ? { error: task.error.message } : {}),
    ...(isWorkspacePlan(plan) ? { plan: structuredClone(plan) } : {}),
    ...(contextView && isWorkspaceContextView(contextView) ? { context: structuredClone(contextView) } : {}),
    ...(budgetExhausted ? { budgetExhausted: true, canExtendBudget: true } : {}),
    ...(task.input.workspaceStage7 === true ? {
      commandsEnabled: task.input.workspaceExecEnabled === true,
      canvasInputCount: task.inputs.length,
      canvasItemIds: task.canvasItems.map(row => row.itemId),
    } : {}),
  }
}

export interface WorkspaceTaskLocation { projectId: string; conversationId: string; messageId: string }
function identifier(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(value)) {
    throw new WorkspaceError('Invalid workspace task identifier', 400, 'WORKSPACE_TASK_INVALID')
  }
}

/** Chat identity is checked against Host-owned task pins on every request. */
export class PromptChatWorkspaceTasks {
  private readonly budgetQuotes = new Map<string, {
    quote: WorkspaceBudgetQuote
    taskId: string
    projectId: string
    conversationId: string
    messageId: string
    expectedRevision: number
    expectedCatalogRevision: number
    expectedModelId: string
    expectedBindingId: string
    expectedRequestFingerprint: string
    baseMaxCostMicros: number
    baseMaxCalls: number
  }>()

  constructor(private readonly options: {
    repository: Pick<PromptChatRepository, 'findMessage'>
    host: Pick<AgentHost, 'get' | 'control'> & Partial<Pick<AgentHost, 'extendWorkspaceBudget' | 'assertWorkspaceBinding' | 'llmCatalog'>>
    afterControl?(task: AgentTaskRecord, action: 'pause' | 'resume' | 'cancel'): Promise<void>
  }) {}

  private async authorize(input: WorkspaceTaskLocation): Promise<AgentTaskRecord> {
    for (const value of Object.values(input)) identifier(value)
    const message = await this.options.repository.findMessage(input.projectId, input.conversationId, input.messageId)
    const task = message?.role === 'assistant' && message.agentTaskId ? await this.options.host.get(message.agentTaskId) : null
    if (!task || task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat'
      || task.installationId || task.projectRef.source !== 'local' || task.projectRef.id !== input.projectId
      || task.input.conversationId !== input.conversationId || task.input.responseMessageId !== input.messageId
      || task.workspaceBinding?.projectId !== input.projectId) {
      throw new WorkspaceError('File task not found in this chat', 404, 'WORKSPACE_TASK_NOT_FOUND')
    }
    return task
  }

  async view(input: WorkspaceTaskLocation): Promise<WorkspaceChatTaskView> {
    return workspaceChatTaskView(await this.authorize(input))
  }

  async estimateBudget(input: WorkspaceTaskLocation & { requestId: string; additionalCalls?: number }): Promise<{ quote: WorkspaceBudgetQuote }> {
    identifier(input.requestId)
    const task = await this.authorize({ projectId: input.projectId, conversationId: input.conversationId, messageId: input.messageId })
    const budget = task.llmBudget
    if (!budget || task.state !== 'paused' || !(budget.calls >= budget.maxCalls)) {
      throw new WorkspaceError('Workspace task is not paused at its model-call allowance', 409, 'WORKSPACE_BUDGET_NOT_EXHAUSTED')
    }
    if (this.options.host.assertWorkspaceBinding) await this.options.host.assertWorkspaceBinding(task)
    const additionalCalls = input.additionalCalls ?? 8
    if (!Number.isSafeInteger(additionalCalls) || additionalCalls < 1 || additionalCalls > 16 || budget.maxCalls + additionalCalls > 40) {
      throw new WorkspaceError('Invalid workspace budget extension size', 400, 'WORKSPACE_BUDGET_INVALID')
    }
    const catalog = this.options.host.llmCatalog?.()
    if (catalog && (catalog.connection.status !== 'ready' || catalog.revision !== budget.catalogRevision)) {
      throw new WorkspaceError('Assistant model catalog changed; request a fresh task', 409, 'WORKSPACE_BUDGET_STALE')
    }
    const model = catalog?.models.find((candidate) => candidate.id === budget.modelId && candidate.active)
    if (catalog && (!model?.textPricing
      || model.textPricing.inputPerMillion !== budget.pricing.inputPerMillion
      || model.textPricing.outputPerMillion !== budget.pricing.outputPerMillion)) {
      throw new WorkspaceError('Assistant model pricing changed; request a fresh task', 409, 'WORKSPACE_BUDGET_STALE')
    }
    const perCall = Math.ceil(16_000 * budget.pricing.inputPerMillion) + Math.ceil((task.input.workspaceStage7 === true ? 2_048 : 1_024) * budget.pricing.outputPerMillion)
    const additionalCostMicros = Math.max(1, perCall * additionalCalls)
    if (budget.maxCostMicros + additionalCostMicros > 1_000_000_000_000) {
      throw new WorkspaceError('Workspace budget extension exceeds the Host limit', 409, 'WORKSPACE_BUDGET_LIMIT')
    }
    const now = Date.now()
    const quote: WorkspaceBudgetQuote = {
      quoteId: randomUUID(), taskId: task.taskId, additionalCalls,
      estimatedCostUsd: additionalCostMicros / 1_000_000,
      maxCalls: budget.maxCalls + additionalCalls,
      maxCostMicros: budget.maxCostMicros + additionalCostMicros,
      issuedAt: now, expiresAt: now + 10 * 60 * 1_000,
    }
    const binding = task.workspaceBinding
    if (!binding?.bindingId || !binding.requestFingerprint || !binding.conversationId || !binding.modelId || !binding.catalogRevision) {
      throw new WorkspaceError('Workspace task pins are incomplete; request a new task', 409, 'WORKSPACE_BUDGET_STALE')
    }
    this.budgetQuotes.set(quote.quoteId, {
      quote, taskId: task.taskId, projectId: input.projectId, conversationId: input.conversationId, messageId: input.messageId,
      expectedRevision: task.revision, expectedCatalogRevision: budget.catalogRevision, expectedModelId: budget.modelId,
      expectedBindingId: binding.bindingId, expectedRequestFingerprint: binding.requestFingerprint,
      baseMaxCostMicros: budget.maxCostMicros,
      baseMaxCalls: budget.maxCalls,
    })
    return { quote }
  }

  async extendBudget(input: WorkspaceTaskLocation & { requestId: string; quoteId: string; confirmedCostUsd?: number }): Promise<{ task: WorkspaceChatTaskView; resumed: boolean; quote: WorkspaceBudgetQuote }> {
    identifier(input.requestId); identifier(input.quoteId)
    const task = await this.authorize({ projectId: input.projectId, conversationId: input.conversationId, messageId: input.messageId })
    // Prefer the durable Host receipt over the in-memory quote map. A process
    // can lose the extension response (or outlive the short quote TTL) after
    // the Host has committed the receipt; replay must reconcile that receipt
    // before applying expiry/confirmation checks and must not charge again.
    let record = this.budgetQuotes.get(input.quoteId)
    let durableReplay = false
    const receipt = task.receipts.find((row) => row.operationId === `workspace-budget-${input.requestId}`
      && row.tool === 'workspace.extend_budget' && row.status === 'succeeded'
      && row.result?.quoteId === input.quoteId)
    const result = receipt?.result
    if (result && typeof result.additionalCalls === 'number' && typeof result.additionalCostMicros === 'number'
      && typeof result.previousMaxCalls === 'number' && typeof result.previousMaxCostMicros === 'number') {
      const additionalCalls = result.additionalCalls
      const previousMaxCalls = result.previousMaxCalls
      const previousMaxCostMicros = result.previousMaxCostMicros
      const issuedAt = typeof result.issuedAt === 'number' ? result.issuedAt : task.updatedAt
      const expiresAt = typeof result.expiresAt === 'number' ? result.expiresAt : issuedAt + 10 * 60 * 1_000
      const additionalCostMicros = result.additionalCostMicros
      record = {
        quote: {
          quoteId: input.quoteId, taskId: task.taskId, additionalCalls,
          estimatedCostUsd: additionalCostMicros / 1_000_000,
          maxCalls: typeof result.maxCalls === 'number' ? result.maxCalls : previousMaxCalls + additionalCalls,
          maxCostMicros: typeof result.maxCostMicros === 'number' ? result.maxCostMicros : previousMaxCostMicros + additionalCostMicros,
          issuedAt, expiresAt,
        },
        taskId: task.taskId, projectId: input.projectId, conversationId: input.conversationId, messageId: input.messageId,
        expectedRevision: task.revision, expectedCatalogRevision: task.llmBudget?.catalogRevision ?? 0,
        expectedModelId: task.llmBudget?.modelId ?? '', expectedBindingId: task.workspaceBinding?.bindingId ?? '',
        expectedRequestFingerprint: task.workspaceBinding?.requestFingerprint ?? '',
        baseMaxCostMicros: previousMaxCostMicros, baseMaxCalls: previousMaxCalls,
      }
      durableReplay = true
    } else {
      record = this.budgetQuotes.get(input.quoteId)
    }
    if (!record || record.projectId !== input.projectId || record.conversationId !== input.conversationId || record.messageId !== input.messageId) {
      throw new WorkspaceError('Workspace budget quote is expired; request a new estimate', 409, 'WORKSPACE_BUDGET_QUOTE_EXPIRED')
    }
    if (!durableReplay && record.quote.expiresAt <= Date.now()) {
      this.budgetQuotes.delete(input.quoteId)
      throw new WorkspaceError('Workspace budget quote is expired; request a new estimate', 409, 'WORKSPACE_BUDGET_QUOTE_EXPIRED')
    }
    if (!durableReplay && record.quote.estimatedCostUsd !== null
      && (typeof input.confirmedCostUsd !== 'number' || !Number.isFinite(input.confirmedCostUsd) || input.confirmedCostUsd + 1e-9 < record.quote.estimatedCostUsd)) {
      throw new WorkspaceError('Confirm the quoted workspace budget extension', 409, 'WORKSPACE_BUDGET_CONFIRM_REQUIRED')
    }
    if (this.options.host.assertWorkspaceBinding) await this.options.host.assertWorkspaceBinding(task)
    if (!this.options.host.extendWorkspaceBudget) throw new WorkspaceError('Workspace budget extension is unavailable', 409, 'WORKSPACE_BUDGET_UNSUPPORTED')
    const changed = await this.options.host.extendWorkspaceBudget({
      taskId: task.taskId,
      requestId: input.requestId,
      quoteId: input.quoteId,
      expectedRevision: record.expectedRevision,
      expectedCatalogRevision: record.expectedCatalogRevision,
      expectedModelId: record.expectedModelId,
      expectedBindingId: record.expectedBindingId,
      expectedConversationId: record.conversationId,
      expectedRequestFingerprint: record.expectedRequestFingerprint,
      additionalCalls: record.quote.additionalCalls,
      additionalCostMicros: record.quote.maxCostMicros - record.baseMaxCostMicros,
      quoteIssuedAt: record.quote.issuedAt,
      quoteExpiresAt: record.quote.expiresAt,
    })
    let latest = changed
    let resumed = latest.state === 'running'
    if (latest.state === 'paused') {
      const resumeRequestId = `${input.requestId.slice(0, 175)}-resume`
      latest = await this.options.host.control(latest.taskId, 'resume', {
        requestId: resumeRequestId, expectedRevision: latest.revision, reason: 'Workspace budget extension approved',
      })
      resumed = true
    }
    return { task: workspaceChatTaskView(latest), resumed, quote: record.quote }
  }

  async control(input: WorkspaceTaskLocation, action: 'pause' | 'resume' | 'cancel', requestId: string): Promise<WorkspaceChatTaskView> {
    identifier(requestId)
    if (!['pause', 'resume', 'cancel'].includes(action)) throw new WorkspaceError('Invalid task action', 400, 'WORKSPACE_TASK_INVALID')
    // Host provides durable request receipts. Reuse their original revision on
    // transport retries, even if a later control has already changed the task.
    for (let attempt = 0; attempt < 3; attempt++) {
      const task = await this.authorize(input)
      const previous = task.controlReceipts[requestId]
      const reason = 'Main chat file task: ' + action
      try {
        const changed = await this.options.host.control(task.taskId, action, {
          requestId, expectedRevision: previous?.expectedRevision ?? task.revision, reason,
        })
        await this.options.afterControl?.(changed, action)
        return workspaceChatTaskView((await this.options.host.get(task.taskId)) ?? changed)
      } catch (error) {
        if ((error as { code?: string }).code !== 'REVISION_CONFLICT' || attempt === 2) throw error
      }
    }
    throw new Error('Workspace task control did not complete')
  }
}
