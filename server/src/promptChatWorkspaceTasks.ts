import { randomUUID } from 'node:crypto'
import type { AgentLlmCatalogView } from '../../packages/agent-protocol/index.js'
import type { WorkspaceBudgetQuote, WorkspaceChatTaskView, WorkspaceTaskActivityItem } from '../../packages/workspace-tasks/contract.js'
import { isWorkspaceContextView, isWorkspacePlan } from '../../packages/workspace-plans/contract.js'
import type { AgentHost } from './agents/host.js'
import type { AgentTaskJournal } from './agents/journal.js'
import type { AgentJournalEvent, AgentTaskRecord } from './agents/types.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import { WorkspaceError } from './projectWorkspace.js'
import { continuationPinOf } from './agents/workspace-budget.js'

const terminal = new Set(['succeeded', 'failed', 'cancelled'])

function activityKindForTool(tool: string): WorkspaceTaskActivityItem['kind'] | null {
  if (tool === 'workspace.search' || tool === 'workspace.list') return 'explore'
  if (tool === 'workspace.update_plan') return 'plan'
  if (tool === 'workspace.project_context') return 'context'
  if (tool === 'workspace.list_board' || tool === 'canvas.read_selected' || tool === 'canvas.create_results') return 'canvas'
  if (tool === 'workspace.list_models' || tool === 'workspace.list_checks' || tool === 'workspace.run_check' || tool === 'workspace.run_command' || tool === 'workspace.read_output') return 'system'
  if (tool === 'workspace.prepare_content_package') return 'package'
  if (['workspace.read_text', 'workspace.inspect_path', 'workspace.capture_image'].includes(tool)) return 'read'
  if (['workspace.create_directory', 'workspace.write_text', 'workspace.patch_text', 'workspace.edit_canvas_text', 'workspace.edit_canvas_image', 'workspace.edit_image_series', 'workspace.move_path', 'workspace.delete_path', 'workspace.import_canvas', 'workspace.stage_files', 'workspace.publish_output'].includes(tool)) return 'edit'
  if (tool === 'media.read' || tool === 'media.render' || tool === 'generation.quote' || tool === 'generation.request') return 'media'
  return null
}

function activityLabelForTool(tool: string, pathText?: string): string {
  const shortPath = pathText ? pathText.split(/[\\/]/).filter(Boolean).slice(-2).join('/') : undefined
  switch (tool) {
    case 'workspace.project_context': return shortPath ? `Loaded project context: ${shortPath}` : 'Loaded project context'
    case 'workspace.list': return shortPath ? `Listed folder ${shortPath}` : 'Listed project folder'
    case 'workspace.search': return 'Searched project materials'
    case 'workspace.read_text': return shortPath ? `Read ${shortPath}` : 'Read file'
    case 'workspace.inspect_path': return shortPath ? `Inspected ${shortPath}` : 'Inspected path'
    case 'workspace.capture_image': return shortPath ? `Viewed image ${shortPath}` : 'Viewed folder image'
    case 'workspace.list_board': return 'Reviewed canvas board'
    case 'workspace.list_models': return 'Checked available models'
    case 'workspace.update_plan': return 'Updated execution plan'
    case 'workspace.write_text':
    case 'workspace.patch_text': return shortPath ? `Edited ${shortPath}` : 'Updated file'
    case 'workspace.create_directory': return shortPath ? `Created folder ${shortPath}` : 'Created folder'
    case 'workspace.move_path': return shortPath ? `Moved ${shortPath}` : 'Moved file'
    case 'workspace.delete_path': return shortPath ? `Removed ${shortPath}` : 'Removed file'
    case 'workspace.edit_canvas_text': return 'Edited linked board card'
    case 'workspace.edit_canvas_image': return 'Edited linked board image'
    case 'workspace.edit_image_series': return 'Edited linked image series'
    case 'workspace.prepare_content_package': return 'Prepared content package'
    case 'canvas.read_selected': return 'Read selected canvas items'
    case 'canvas.create_results': return 'Staged canvas results'
    case 'workspace.list_checks': return 'Listed checks'
    case 'workspace.run_check': return 'Ran check'
    case 'workspace.run_command': return 'Ran isolated helper'
    default: return tool
  }
}

function buildWorkspaceTaskActivities(
  task: AgentTaskRecord,
  events?: readonly AgentJournalEvent[],
): { commentary?: string; activities: WorkspaceTaskActivityItem[] } {
  const activities: WorkspaceTaskActivityItem[] = []
  let latestCommentary: string | undefined
  for (const [operationId, intent] of Object.entries(task.operationIntents ?? {})) {
    const kind = activityKindForTool(intent.tool)
    if (!kind) continue
    const matching = task.receipts.filter((row) => row.operationId === operationId)
    const receipt = matching.at(-1)
    const result = receipt?.result && typeof receipt.result === 'object' ? receipt.result as Record<string, unknown> : undefined
    const pathText = typeof result?.targetPath === 'string'
      ? result.targetPath
      : typeof result?.path === 'string'
        ? result.path
        : typeof result?.directory === 'string'
          ? result.directory
          : undefined
    const failedExec = (intent.tool === 'workspace.run_check' || intent.tool === 'workspace.run_command')
      && receipt?.status === 'succeeded' && result?.status !== 'passed'
    const status: WorkspaceTaskActivityItem['status'] = failedExec
      ? 'error'
      : receipt?.status === 'succeeded'
        ? 'done'
        : receipt?.status === 'failed' || receipt?.status === 'uncertain'
          ? 'error'
          : 'running'
    const detailText = receipt?.error?.message ?? pathText
    activities.push({
      id: operationId.slice(0, 120),
      kind,
      label: activityLabelForTool(intent.tool, pathText).slice(0, 260),
      ...(detailText ? { detail: detailText.slice(0, 420) } : {}),
      status,
      startedAt: intent.createdAt,
      ...(receipt ? { finishedAt: receipt.createdAt } : {}),
    })
  }
  for (const event of events ?? []) {
    if ((event.type !== 'agent.progress' && event.type !== 'task.progress') || !event.payload || typeof event.payload !== 'object') continue
    const stageId = typeof event.payload.stageId === 'string' ? event.payload.stageId : ''
    const label = typeof event.payload.label === 'string' ? event.payload.label.trim() : ''
    if (!stageId.startsWith('workspace-commentary-') || !label) continue
    latestCommentary = label.slice(0, 260)
    activities.push({
      id: `commentary-${event.cursor}`,
      kind: 'commentary',
      label: label.slice(0, 260),
      status: 'done',
      startedAt: event.at,
      finishedAt: event.at,
    })
  }
  if (!latestCommentary && typeof task.progress?.stageId === 'string' && task.progress.stageId.startsWith('workspace-commentary-') && typeof task.progress.label === 'string') {
    latestCommentary = task.progress.label.slice(0, 260)
  }
  activities.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  return {
    ...(latestCommentary ? { commentary: latestCommentary } : {}),
    activities: activities.slice(-64),
  }
}

export function workspaceChatTaskView(task: AgentTaskRecord, events?: readonly AgentJournalEvent[]): WorkspaceChatTaskView {
  const { commentary, activities } = buildWorkspaceTaskActivities(task, events)
  const effort = task.input.effort === 'low' || task.input.effort === 'medium' || task.input.effort === 'high'
    ? task.input.effort
    : undefined
  const assistantMode = task.input.assistantMode === 'plan' ? 'plan' : 'act'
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
  const draft = task.workspaceDraft
  return {
    ...(task.packageCycle?{cycleStatus:task.packageCycle.status}:{}),
    ...(packagePlan?{contentPackage:{directory:packagePlan.directory,archivePath:packagePlan.archivePath,files:packagePlan.files.length,...(packagePlan.edit?{edit:true}: {}),...(task.input.workspaceStage19===true?{selectable:true}:{})}}:{}),
    ...(packageReview?{contentPackageReview:{reviewId:packageReview.reviewId,revision:1,directory:packageReview.directory,archivePath:packageReview.archivePath,fit:packageReview.fit,background:packageReview.background,formats:packageReview.formats,items:packageReview.items,files:packageReview.files,...(packageReview.edit?{edit:packageReview.edit}: {})}}:{}),
    ...(seriesReview&&seriesItems?{imageSeriesReview:{...(task.input.workspaceStage15===true?{materialRevision:true}:{}),reviewId:seriesReview.reviewId,revision:seriesReview.revision,estimateMicros:seriesItems.reduce((sum,row)=>sum+row.estimateMicros,0),items:seriesItems}}:{}),
    ...(imageReview?.generationSpec && imagePlan ? { imageReview: { reviewId: imageReview.reviewId, revision: imageReview.revision, modelName: String((task.input.workspaceImageEdit as Record<string,unknown>)?.modelName ?? imageReview.generationSpec.modelId), path: imagePlan.path, prompt: String(imageReview.generationSpec.prompt), estimateMicros: Number(imageReview.generationSpec.estimateMicros), sourceSrc: String(task.inputs.find(row=>row.itemId===imagePlan.itemId)?.canvasImageSource?.src ?? '') } } : {}),
    taskId: task.taskId, state: task.state, revision: task.revision,
    assistantMode,
    ...(effort ? { effort } : {}),
    startedAt: task.createdAt,
    ...(terminal.has(task.state) ? { finishedAt: task.updatedAt } : {}),
    ...(commentary ? { commentary } : {}),
    ...(activities.length > 0 ? { activities } : {}),
    ...(task.input.workspaceStage15===true?{materialRevision:true}:{}),
    ...(draft && (draft.status !== 'preparing' || !terminal.has(task.state)) ? { draft: { status: draft.status, mode: draft.mode } } : {}),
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
    host: Pick<AgentHost, 'get' | 'control'> & Partial<Pick<AgentHost, 'extendWorkspaceBudget' | 'assertWorkspaceBinding' | 'llmCatalog' | 'decide'>>
    journal?: Pick<AgentTaskJournal, 'events' | 'subscribe'>
    afterControl?(task: AgentTaskRecord, action: 'pause' | 'resume' | 'cancel'): Promise<void>
  }) {}

  private async authorize(input: WorkspaceTaskLocation): Promise<AgentTaskRecord> {
    for (const value of Object.values(input)) identifier(value)
    const message = await this.options.repository.findMessage(input.projectId, input.conversationId, input.messageId)
    const task = message?.role === 'assistant' && message.agentTaskId ? await this.options.host.get(message.agentTaskId) : null
    const historicalResponse = task ? continuationPinOf(task)?.turns?.some((turn) => turn.responseMessageId === input.messageId) === true : false
    if (!task || task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat'
      || task.installationId || task.projectRef.source !== 'local' || task.projectRef.id !== input.projectId
      || task.input.conversationId !== input.conversationId || (task.input.responseMessageId !== input.messageId && !historicalResponse)
      || task.workspaceBinding?.projectId !== input.projectId) {
      throw new WorkspaceError('File task not found in this chat', 404, 'WORKSPACE_TASK_NOT_FOUND')
    }
    return task
  }

  private async taskEvents(taskId: string): Promise<readonly AgentJournalEvent[] | undefined> {
    if (!this.options.journal?.events) return undefined
    try {
      return await this.options.journal.events(taskId, 0)
    } catch {
      return undefined
    }
  }

  async view(input: WorkspaceTaskLocation): Promise<WorkspaceChatTaskView> {
    const task = await this.authorize(input)
    return workspaceChatTaskView(task, await this.taskEvents(task.taskId))
  }

  async subscribe(
    input: WorkspaceTaskLocation,
    onUpdate: (view: WorkspaceChatTaskView) => void,
  ): Promise<{ initial: WorkspaceChatTaskView; terminal: boolean; unsubscribe: () => void }> {
    const task = await this.authorize(input)
    const initial = workspaceChatTaskView(task, await this.taskEvents(task.taskId))
    if (terminal.has(task.state) || !this.options.journal?.subscribe) {
      return { initial, terminal: terminal.has(task.state), unsubscribe: () => {} }
    }
    let queue = Promise.resolve()
    let active = true
    const unsubscribe = this.options.journal.subscribe(task.taskId, () => {
      if (!active) return
      queue = queue.then(async () => {
        if (!active) return
        const latest = await this.options.host.get(task.taskId)
        if (!latest || !active) return
        const nextView = workspaceChatTaskView(latest, await this.taskEvents(latest.taskId))
        onUpdate(nextView)
      }).catch(() => undefined)
    })
    return {
      initial,
      terminal: false,
      unsubscribe: () => {
        active = false
        unsubscribe()
      },
    }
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
    if (!binding?.bindingId || !binding.requestFingerprint || !binding.conversationId || !binding.modelId || binding.catalogRevision == null) {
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

  async decideReview(input: WorkspaceTaskLocation, reviewId: string, decision: Parameters<AgentHost['decide']>[2]): Promise<WorkspaceChatTaskView> {
    identifier(reviewId); identifier(decision.requestId)
    const task = await this.authorize(input)
    const review = task.reviews.find(row => row.reviewId === reviewId)
    if (!review || !['workspace-image-generation', 'workspace-image-series', 'workspace-content-package'].includes(review.stageId)) {
      throw new WorkspaceError('Review not found in this chat task', 404, 'WORKSPACE_REVIEW_NOT_FOUND')
    }
    if (!this.options.host.decide) throw new WorkspaceError('Review decisions unavailable', 503, 'WORKSPACE_REVIEW_UNAVAILABLE')
    // The lifecycle owns revision checks, durable decision receipts and paid
    // generation consent. Never accept browser actor IDs or grants.
    return workspaceChatTaskView(await this.options.host.decide(task.taskId, reviewId, {
      requestId: decision.requestId, expectedRevision: decision.expectedRevision,
      reviewId, revision: decision.revision, decision: decision.decision,
      comment: decision.comment, answers: decision.answers,
    }))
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
