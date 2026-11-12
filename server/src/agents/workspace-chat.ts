import { createHash, randomUUID } from 'node:crypto'
import type { AgentTaskRecord } from './types.js'
import type { AgentHost } from './host.js'
import type { WorkspaceFolderBinding, WorkspaceFolderService } from '../workspaceFolder.js'
import { AgentHostError } from './host-shared.js'
import type { WorkspaceExecution } from '../workspaceExecution.js'
import type { WorkspaceDraftEngine } from '../workspace-drafts/engine.js'
import { WORKSPACE_DRAFT_OUTPUT_TOKENS } from '../workspace-drafts/limits.js'
import type { WorkspaceCanvasCapture } from '../workspaceCanvasInputs.js'
import type { WorkspaceImageEditQuote, WorkspaceImageSeriesQuote } from '../../../packages/workspace-changes/image.js'
import { workspaceImageQuote, workspaceImageSeriesQuote, assertWorkspaceImageQuote, imageEditRequested } from './workspace-image-quote.js'
import { resolveImageRevision } from './workspace-image-revision.js'
import { resolveContentPackage } from './workspace-content-package.js'
import { resolvePackageRevision } from './workspace-package-revision.js'
import {resolvePackageRefinement} from './workspace-package-refinement.js'
import {packageCycleRequested} from '../workspace-drafts/cycle-model.js'
import type {WorkspacePackageCycle} from '../workspace-drafts/cycle.js'
import type {PackageCyclePin} from '../workspace-drafts/cycle-types.js'

export const WORKSPACE_AGENT_PACKAGE_ID = 'canai.workspace-assistant'
export const WORKSPACE_AGENT_TASK_TYPE = 'workspace-chat'
export const WORKSPACE_AGENT_MAX_CALLS = 8
/** Stage6 admits a separately quoted long project task without changing the
 * legacy eight-call allowance for ordinary multi-file requests. */
export const WORKSPACE_AGENT_LONG_CALLS = 24
export const WORKSPACE_AGENT_DEFAULT_CALLS = 4
export const WORKSPACE_AGENT_MAX_CHECK_RUNS = 6
export const WORKSPACE_AGENT_QUOTE_TTL_MS = 10 * 60 * 1_000
const WORKSPACE_AGENT_MAX_INPUT_CHARS = 64_000
const WORKSPACE_AGENT_OUTPUT_TOKENS = 1_024

export interface WorkspaceAgentEstimate {
  packageCycle?:import('../../../packages/workspace-drafts/cycle.js').PackageCycleQuote
  contentPackage?: import('../../../packages/workspace-changes/contentPackage.js').ContentPackageQuote
  imageEdit?: WorkspaceImageEditQuote
  imageSeries?: WorkspaceImageSeriesQuote
  draftEnabled?: boolean
  pathOperations?: boolean
  supported: true
  maxCalls: number
  estimatedCostUsd: number | null
  /** Opaque Host-owned admission token. Never contains a folder path. */
  quoteId: string
  checksEnabled?: boolean
  maxCheckRuns?: number
  execEnabled?: boolean
  programs?: string[]
  canvasInputs?: number
  canvasOutput?: boolean
}

export interface WorkspaceAgentBudget {
  packageCycle?:import('../../../packages/workspace-drafts/cycle.js').PackageCycleQuote
  contentPackage?: import('../../../packages/workspace-changes/contentPackage.js').ContentPackageQuote
  imageEdit?: WorkspaceImageEditQuote
  imageSeries?: WorkspaceImageSeriesQuote
  pathOperations?: boolean
  supported: true
  maxCalls: number
  estimatedCostUsd: number | null
  quoteId: string
  checksEnabled?: boolean
  maxCheckRuns?: number
  execEnabled?: boolean
  programs?: string[]
  canvasInputs?: number
  canvasOutput?: boolean
}

export interface WorkspaceAgentQuoteRequest {
  packageRefinement?:import('../../../packages/workspace-changes/contentPackage.js').PackageDraftRefinement
  projectId: string
  conversationId: string
  modelId: string
  text: string
  attachments: unknown[]
}

type WorkspaceFolderAdmission = Pick<WorkspaceFolderService, 'captureBinding'>
  & Partial<Pick<WorkspaceFolderService, 'assertBinding'>>

type PersistedWorkspaceBinding = WorkspaceFolderBinding & {
  packageCycle?:PackageCyclePin
  /** Server-only descriptor pins retained with the durable AgentTaskRecord. */
  quoteVersion: 1
  requestFingerprint: string
  conversationId: string
  modelId: string
  catalogRevision: number
  maxCostMicros: number
  checksEnabled?: boolean
  maxCheckRuns?: number
  execEnabled?: boolean
}

interface WorkspaceAgentQuoteSnapshot {
  cyclePin?:PackageCyclePin
  quoteId: string
  requestFingerprint: string
  projectId: string
  conversationId: string
  modelId: string
  catalogRevision: number
  inputPerMillion: number
  outputPerMillion: number
  binding: WorkspaceFolderBinding
  budget: WorkspaceAgentBudget
  issuedAt: number
  expiresAt: number
  consuming: boolean
  canvas?: WorkspaceCanvasCapture
  stage7?: boolean
}

export function workspaceCommandRequested(text: string): boolean {
  return /\b(?:node(?:\.js)?|python|ffmpeg|script|command|process the|resize|convert)\b|скрипт\p{L}*|команд\p{L}*|обработа\p{L}*|конверт\p{L}*|уменьш\p{L}*/iu.test(text)
}
function canvasReturnRequested(text: string): boolean {
  return /(?:на|верни\p{L}*\s+на)\s+(?:канвас|холст|доск)|\b(?:on|to)\s+(?:the\s+)?(?:canvas|board)\b/iu.test(text)
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stable(nested)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function fingerprint(request: WorkspaceAgentQuoteRequest): string {
  return createHash('sha256').update(stable({
    projectId: request.projectId,
    conversationId: request.conversationId,
    modelId: request.modelId,
    text: request.text,
    attachments: request.attachments,
    ...(request.packageRefinement?{packageRefinement:request.packageRefinement}:{}),
  })).digest('hex')
}

function sameRootIdentity(a: WorkspaceFolderBinding['rootIdentity'], b: WorkspaceFolderBinding['rootIdentity']): boolean {
  if (a === undefined) return true
  return b !== undefined && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs
}

function usd(micros: number | null): number | null {
  return micros === null ? null : micros / 1_000_000
}

/** Larger multi-file requests get a larger allowance, shown before admission. */
export function workspaceStepAllowance(text: string): number {
  const paths = new Set(text.match(/[\p{L}\p{N}_./-]+\.(?:md|txt|json|csv|ya?ml|tsx?|jsx?|html|css|py|xml|toml)\b/giu)?.map(value => value.toLowerCase()))
  const multiple = paths.size > 1 || /(?:нескольк\p{L}*|тр[её]х|три|three|multiple|[3-9])\s+(?:\p{L}+\s+)?(?:файл\p{L}*|files)/iu.test(text)
  const longProject = /\b(?:plan|planning|roadmap|refactor|migration|complex|comprehensive|repository|project-wide|workspace-wide)\b|план\p{L}*|рефактор\p{L}*|миграц\p{L}*/iu.test(text)
  return longProject ? WORKSPACE_AGENT_LONG_CALLS : multiple || workspaceRequiredChecks(text).length > 0 ? WORKSPACE_AGENT_MAX_CALLS : WORKSPACE_AGENT_DEFAULT_CALLS
}

/** Stage6 is opt-in for legacy workspace requests; explicit planning/rules or
 * budget/resume language activates context receipts and durable plans. */
export function workspaceStage6Requested(text: string): boolean {
  return /\b(?:plan|planning|AGENTS(?:\.override)?|instructions?|project context|budget|resume|checkpoint|rules?)\b|план\p{L}*|инструкц\p{L}*|правил\p{L}*|бюджет\p{L}*|контекст\p{L}*/iu.test(text)
}

/** Explicit check intent is disclosed by the quote and frozen at admission. */
export function workspaceRequiredChecks(text: string): Array<'test' | 'build' | 'check' | 'typecheck' | 'lint'> {
  const checks: Array<'test' | 'build' | 'check' | 'typecheck' | 'lint'> = []
  if (/\btests?\b|тест\p{L}*/iu.test(text)) checks.push('test')
  if (/\bbuild\b|сборк\p{L}*|собер\p{L}*/iu.test(text)) checks.push('build')
  if (/\btypecheck\b/iu.test(text)) checks.push('typecheck')
  if (/\blint\b/iu.test(text)) checks.push('lint')
  if (/\bnpm\s+(?:run\s+)?check\b/iu.test(text)) checks.push('check')
  return checks
}

function quoteError(code: string, message: string): AgentHostError {
  return new AgentHostError(code, message, 409)
}

/**
 * Admission and estimate boundary for the main prompt chat's local-folder
 * mode.  The class deliberately knows only the Host and binding service; the
 * package itself remains an ordinary AgentHost child process.
 */
export class WorkspaceChatAgent {
  private readonly quotes = new Map<string, WorkspaceAgentQuoteSnapshot>()

  constructor(
    private readonly host: AgentHost,
    private readonly files: WorkspaceFolderAdmission,
    private readonly clock: () => number = Date.now,
    private readonly execution?: WorkspaceExecution,
    private readonly drafts?: WorkspaceDraftEngine,
    private readonly cycle?: WorkspacePackageCycle,
  ) {}

  async estimate(request: WorkspaceAgentQuoteRequest): Promise<WorkspaceAgentEstimate>
  async estimate(projectId: string, modelId: string, text: string, conversationId?: string, attachments?: unknown[]): Promise<WorkspaceAgentEstimate>
  async estimate(
    requestOrProject: WorkspaceAgentQuoteRequest | string,
    modelIdOrLegacy?: string,
    textOrLegacy?: string,
    conversationId = '',
    attachments: unknown[] = [],
  ): Promise<WorkspaceAgentEstimate> {
    const request: WorkspaceAgentQuoteRequest = typeof requestOrProject === 'string'
      ? {
          projectId: requestOrProject,
          modelId: modelIdOrLegacy!,
          text: textOrLegacy!,
          conversationId,
          attachments,
        }
      : requestOrProject
    // Capture now to fail closed for missing, invalid, or Cloud/tablet routes.
    const binding = await this.files.captureBinding(request.projectId)
    const catalog = this.host.llmCatalog()
    if (catalog.connection.status !== 'ready') {
      throw new AgentHostError('LLM_CONNECTION_UNAVAILABLE', 'The local assistant model is unavailable', 409)
    }
    // The model selected in the quote is part of admission.  Falling back to
    // the catalog default here would let a stale/disabled selection silently
    // turn into a different paid request.
    const model = catalog.models.find((candidate) => candidate.id === request.modelId && candidate.active)
    if (!model || !model.textPricing) {
      throw new AgentHostError('LLM_MODEL_UNSUPPORTED', 'The selected assistant model has no verified price', 409)
    }
    // AgentLlmBroker accepts up to 64k input chars. Canvas tasks reserve 2048
    // output tokens for exact artifact references; other tasks reserve 1024.
    // Quote the complete bounded allowance for the task's
    // calls so a short instruction cannot under-reserve a later tool turn.
    const inputTokens = Math.ceil(WORKSPACE_AGENT_MAX_INPUT_CHARS / 4)
    const contentPackage=this.drafts?(await resolvePackageRefinement(this.host,this.drafts,request)??await resolvePackageRevision(this.host,this.drafts,request)??await resolveContentPackage(this.host,this.drafts,request)):undefined
    const revision=this.drafts&&!contentPackage?await resolveImageRevision(this.host,this.drafts,request):undefined
    const attachmentsForTask=contentPackage?.attachments??revision?.attachments??request.attachments
    const imageSeriesRequested=Boolean(contentPackage)||Boolean(revision)||imageEditRequested(request.text)&&attachmentsForTask.filter(row=>row&&typeof row==='object'&&(row as {kind?:unknown}).kind==='image').length>=2
    const execEnabled = Boolean(this.execution && !imageSeriesRequested && workspaceCommandRequested(request.text))
    const stage7 = Boolean(this.execution && (execEnabled || canvasReturnRequested(request.text) || attachmentsForTask.length > 0))
    const perCall = Math.ceil(inputTokens * model.textPricing.inputPerMillion)
      + Math.ceil((this.drafts ? WORKSPACE_DRAFT_OUTPUT_TOKENS : stage7 ? 2048 : WORKSPACE_AGENT_OUTPUT_TOKENS) * model.textPricing.outputPerMillion)
    const programs = execEnabled ? (await this.execution!.runtime.programs()).map(row => row.id) : []
    if (execEnabled) await this.execution!.runtime.helper()
    const canvasOutput = stage7 && (canvasReturnRequested(request.text) || (execEnabled && request.attachments.length > 0))
    const canvas = stage7 && (attachmentsForTask.length > 0 || canvasOutput) ? await this.execution!.canvas.capture(request.projectId, attachmentsForTask) : undefined
    const maxCalls = contentPackage?.quote.edit?.refinement ? 1 : contentPackage ? WORKSPACE_AGENT_MAX_CALLS : stage7 ? Math.max(WORKSPACE_AGENT_LONG_CALLS, workspaceStepAllowance(request.text)) : workspaceStepAllowance(request.text)
    const singleImage = this.drafts&&!contentPackage ? workspaceImageQuote(this.host, request.text, canvas) : undefined
    const imageEdit = revision ? undefined : singleImage
    const imageSeries: WorkspaceImageSeriesQuote | undefined = revision && singleImage ? {version:1,items:[singleImage],estimateMicros:singleImage.estimateMicros,materialRevision:revision.revision} : this.drafts&&!contentPackage ? workspaceImageSeriesQuote(this.host, request.text, canvas) : undefined
    const initialTotal = perCall * maxCalls + (imageEdit?.estimateMicros ?? imageSeries?.estimateMicros ?? 0)
    const wantsCycle=packageCycleRequested(request.text)
    if(wantsCycle&&contentPackage?.quote.edit&&!contentPackage.quote.edit.targets&&!contentPackage.quote.edit.refinement){const edit=contentPackage.quote.edit;edit.targets=[{materialIndex:edit.materialIndex,format:edit.format,imageItemId:edit.imageItemId,captionItemId:edit.captionItemId}]}
    if(wantsCycle&&(!this.cycle||!contentPackage))throw quoteError('WORKSPACE_CYCLE_UNAVAILABLE','Automatic quality review requires a local content package and an image-capable assistant model')
    const cycleQuote=wantsCycle?this.cycle!.estimate(request.text,contentPackage!.quote,model.id,initialTotal):undefined
    const total=initialTotal+(cycleQuote?.quote.additionalCostMicros??0)
    const now = this.clock()
    const quoteId = randomUUID()
    const checksEnabled = !contentPackage && workspaceRequiredChecks(request.text).length > 0
    const budget = { supported: true as const, maxCalls, estimatedCostUsd: usd(total), quoteId, ...(this.drafts ? { draftEnabled: true as const, pathOperations: true as const } : {}),
      ...(cycleQuote?{packageCycle:cycleQuote.quote}:{}),
      ...(contentPackage?{contentPackage:contentPackage.quote}:{}),
      ...(imageEdit ? { imageEdit } : {}),
      ...(imageSeries ? { imageSeries } : {}),
      ...(stage7 ? { execEnabled, programs, canvasInputs: canvas?.inputs.length ?? 0, canvasOutput } : {}),
      ...(checksEnabled ? { checksEnabled: true, maxCheckRuns: WORKSPACE_AGENT_MAX_CHECK_RUNS } : {}) }
    this.quotes.set(quoteId, {
      ...(cycleQuote?{cyclePin:cycleQuote.pin}:{}),
      quoteId,
      requestFingerprint: fingerprint(request),
      projectId: request.projectId,
      conversationId: request.conversationId,
      modelId: request.modelId,
      catalogRevision: catalog.revision,
      inputPerMillion: model.textPricing.inputPerMillion,
      outputPerMillion: model.textPricing.outputPerMillion,
      binding,
      budget,
      issuedAt: now,
      expiresAt: now + WORKSPACE_AGENT_QUOTE_TTL_MS,
      consuming: false,
      ...(stage7 ? { stage7, canvas } : {}),
    })
    this.pruneQuotes(now)
    return budget
  }

  /** Validate a quote without consuming it; used before chat history is written. */
  async resolveQuote(request: WorkspaceAgentQuoteRequest & { quoteId: string }): Promise<WorkspaceAgentEstimate> {
    const snapshot = await this.readQuote(request)
    await this.assertPinnedBinding(snapshot)
    return snapshot.budget
  }

  private pruneQuotes(now: number): void {
    for (const [id, quote] of this.quotes) {
      if (quote.expiresAt <= now || quote.consuming) this.quotes.delete(id)
    }
  }

  private async readQuote(request: WorkspaceAgentQuoteRequest & { quoteId: string }): Promise<WorkspaceAgentQuoteSnapshot> {
    if (typeof request.quoteId !== 'string' || request.quoteId.length < 16 || request.quoteId.length > 200) {
      throw quoteError('WORKSPACE_AGENT_QUOTE_INVALID', 'The workspace assistant quote is invalid')
    }
    const now = this.clock()
    this.pruneQuotes(now)
    const snapshot = this.quotes.get(request.quoteId)
    if (!snapshot) throw quoteError('WORKSPACE_AGENT_QUOTE_EXPIRED', 'The workspace assistant quote has expired; request a new estimate')
    if (snapshot.budget.imageEdit) assertWorkspaceImageQuote(this.host, snapshot.budget.imageEdit)
    for(const pin of snapshot.budget.imageSeries?.items??[])assertWorkspaceImageQuote(this.host,pin)
    if (snapshot.consuming) throw quoteError('WORKSPACE_AGENT_QUOTE_INVALID', 'The workspace assistant quote is already being admitted')
    if (snapshot.expiresAt <= now) {
      this.quotes.delete(request.quoteId)
      throw quoteError('WORKSPACE_AGENT_QUOTE_EXPIRED', 'The workspace assistant quote has expired; request a new estimate')
    }
    const fingerprintRequest = snapshot.conversationId
      ? request
      : { ...request, conversationId: '' }
    if (snapshot.requestFingerprint !== fingerprint(fingerprintRequest)) {
      throw quoteError('WORKSPACE_AGENT_QUOTE_MISMATCH', 'The workspace assistant quote does not match this request')
    }
    const catalog = this.host.llmCatalog()
    const model = catalog.models.find((candidate) => candidate.id === snapshot.modelId && candidate.active)
    if (catalog.connection.status !== 'ready' || !model || !model.textPricing) {
      throw quoteError('WORKSPACE_AGENT_QUOTE_STALE', 'The quoted assistant model is no longer available; request a new estimate')
    }
    if (catalog.revision !== snapshot.catalogRevision
      || model.textPricing.inputPerMillion !== snapshot.inputPerMillion
      || model.textPricing.outputPerMillion !== snapshot.outputPerMillion) {
      throw quoteError('WORKSPACE_AGENT_QUOTE_STALE', 'The assistant model catalog changed; request a new estimate')
    }
    if(snapshot.budget.contentPackage?.edit?.refinement&&this.drafts)await resolvePackageRefinement(this.host,this.drafts,request)
    return snapshot
  }

  private async assertPinnedBinding(snapshot: WorkspaceAgentQuoteSnapshot): Promise<void> {
    if (this.files.assertBinding) {
      await this.files.assertBinding(snapshot.projectId, snapshot.binding)
      return
    }
    const current = await this.files.captureBinding(snapshot.projectId)
    if (current.bindingId !== snapshot.binding.bindingId
      || current.root !== snapshot.binding.root
      || !sameRootIdentity(snapshot.binding.rootIdentity, current.rootIdentity)) {
      throw quoteError('WORKSPACE_FOLDER_REBOUND', 'The connected project folder changed; request a new estimate')
    }
  }

  private async findDurableReplay(input: {
    requestId: string
    request: WorkspaceAgentQuoteRequest
  }): Promise<{ task: AgentTaskRecord; binding: WorkspaceFolderBinding } | null> {
    if (typeof (this.host as Partial<AgentHost>).list !== 'function') return null
    const requestId = `workspace-${input.requestId}`
    const existing = (await this.host.list()).find((candidate) => candidate.requestId === requestId)
    if (!existing || existing.taskType !== WORKSPACE_AGENT_TASK_TYPE || !existing.workspaceBinding) return null
    const pin = existing.workspaceBinding as unknown as Partial<PersistedWorkspaceBinding>
    if (pin.quoteVersion !== 1
      || pin.requestFingerprint !== fingerprint(input.request)
      || pin.conversationId !== input.request.conversationId
      || pin.modelId !== input.request.modelId) {
      throw quoteError('WORKSPACE_AGENT_QUOTE_MISMATCH', 'The workspace assistant request was already admitted with different parameters')
    }
    return { task: existing, binding: existing.workspaceBinding as unknown as WorkspaceFolderBinding }
  }

  async createTask(input: {
    packageRefinement?:WorkspaceAgentQuoteRequest['packageRefinement']
    requestId: string
    projectId: string
    conversationId: string
    instruction: string
    modelId: string
    budget?: WorkspaceAgentBudget
    quoteId: string
    requestText: string
    attachments: unknown[]
    responseMessageId?: string
  }): Promise<{ task: AgentTaskRecord; binding: { projectId: string; root: string; bindingId: string } }> {
    const request: WorkspaceAgentQuoteRequest = {
      projectId: input.projectId,
      conversationId: input.conversationId,
      modelId: input.modelId,
      text: input.requestText,
      attachments: input.attachments,
      ...(input.packageRefinement?{packageRefinement:input.packageRefinement}:{}),
    }
    const replay = await this.findDurableReplay({ requestId: input.requestId, request })
    if (replay) {await this.cycle?.admit(replay.task);return replay}
    const snapshot = await this.readQuote({ ...request, quoteId: input.quoteId })
    // Mark before awaiting filesystem I/O so one opaque quote cannot admit two
    // independent paid tasks in parallel.
    snapshot.consuming = true
    try {
      await this.assertPinnedBinding(snapshot)
      this.quotes.delete(snapshot.quoteId)
    } catch (error) {
      this.quotes.delete(snapshot.quoteId)
      throw error
    }
    const catalog = this.host.llmCatalog()
    const model = catalog.models.find((candidate) => candidate.id === snapshot.modelId && candidate.active)
    if (!model || !model.textPricing || snapshot.budget.estimatedCostUsd === null) {
      throw new AgentHostError('LLM_MODEL_UNSUPPORTED', 'The selected assistant model has no usable price', 409)
    }
    const maxCostMicros = Math.max(1, Math.round(snapshot.budget.estimatedCostUsd * 1_000_000)-(snapshot.cyclePin?.additionalCostMicros??0))
    const persistedBinding: PersistedWorkspaceBinding = {
      ...snapshot.binding,
      packageCycle:snapshot.cyclePin,
      quoteVersion: 1,
      requestFingerprint: snapshot.requestFingerprint,
      conversationId: snapshot.conversationId,
      modelId: snapshot.modelId,
      catalogRevision: snapshot.catalogRevision,
      maxCostMicros,
      ...(snapshot.budget.checksEnabled ? { checksEnabled: true, maxCheckRuns: snapshot.budget.maxCheckRuns } : {}),
      ...(snapshot.budget.execEnabled ? { execEnabled: true } : {}),
    }
    const task = await this.host.create({
      requestId: `workspace-${input.requestId}`,
      packageId: WORKSPACE_AGENT_PACKAGE_ID,
      taskType: WORKSPACE_AGENT_TASK_TYPE,
      instruction: input.instruction,
      input: {
        conversationId: input.conversationId,
        ...(input.responseMessageId ? { responseMessageId: input.responseMessageId } : {}),
        maxIterations: snapshot.budget.maxCalls,
        // Every newly admitted main-chat task gets the Stage6 context/plan
        // lifecycle.  Older persisted/direct Host tasks without this field
        // remain on the legacy package path for backwards compatibility.
        workspaceStage6: true,
        ...(snapshot.budget.contentPackage?{workspaceStage16:true,...(snapshot.budget.contentPackage.edit?{workspaceStage17:true,...(snapshot.budget.contentPackage.edit.targets?{workspaceStage19:true}:{})}:{}),workspaceContentPackage:snapshot.budget.contentPackage}:{}),
        ...(snapshot.budget.imageEdit ? { workspaceStage13: true, workspaceImageEdit: snapshot.budget.imageEdit } : {}),
        ...(snapshot.budget.imageSeries ? { workspaceStage14: true, workspaceImageSeries: snapshot.budget.imageSeries } : {}),
        ...(snapshot.budget.imageSeries?.materialRevision ? {workspaceStage15:true} : {}),
        ...(this.drafts && snapshot.canvas?.inputs.some(row => row.kind === 'text' && row.canvasTextSource) ? { workspaceStage12: true } : {}),
        ...(this.drafts ? { workspaceStage9: true, ...(snapshot.budget.pathOperations ? { workspaceStage10: true } : {}) } : {}),
        ...(snapshot.stage7 ? { workspaceStage7: true, workspaceExecEnabled: snapshot.budget.execEnabled === true, workspacePrograms: snapshot.budget.programs ?? [],
          canvasReturnRequired: snapshot.budget.canvasOutput === true, ...(snapshot.canvas ? { canvasPlacement: snapshot.canvas.placement } : {}) } : {}),
        ...(snapshot.budget.checksEnabled ? { checksEnabled: true, maxCheckRuns: snapshot.budget.maxCheckRuns,
          requiredChecks: workspaceRequiredChecks(input.requestText) } : {}),
      },
      projectRef: { source: 'local', id: input.projectId },
      ...(snapshot.canvas ? { inputs: snapshot.canvas.inputs, capturedArtifacts: snapshot.canvas.capturedArtifacts } : {}),
      workspaceBinding: persistedBinding,
      ...(snapshot.budget.imageEdit ? { generation: { connectionId: 'local-fal' as const, mediaTransferConsent: true as const, maxCalls: 1, maxCostMicros, expectedModelId: snapshot.budget.imageEdit.modelId, expectedCatalogRevision: snapshot.budget.imageEdit.catalogRevision, params: snapshot.budget.imageEdit.params, artifactRefs: snapshot.canvas!.inputs.filter(row=>row.kind==='image').map(row=>({artifactId:row.artifactId,revision:row.revision,checksum:row.checksum})) } } : {}),
      ...(snapshot.budget.imageSeries ? { generation: { connectionId:'local-fal' as const,mediaTransferConsent:true as const,maxCalls:snapshot.budget.imageSeries.items.length,maxCostMicros,expectedCatalogRevision:snapshot.budget.imageSeries.items[0]!.catalogRevision,models:[{kind:'image' as const,modelId:snapshot.budget.imageSeries.items[0]!.modelId,params:snapshot.budget.imageSeries.items[0]!.params}],artifactRefs:snapshot.canvas!.inputs.filter(row=>row.kind==='image').map(row=>({artifactId:row.artifactId,revision:row.revision,checksum:row.checksum})) } } : {}),
      autoStart: false,
      llm: {
        connectionId: 'local-fal',
        textTransferConsent: true,
        maxCostMicros,
        maxCalls: snapshot.budget.maxCalls,
        expectedModelId: snapshot.modelId,
        expectedCatalogRevision: snapshot.catalogRevision,
      },
    })
    await this.cycle?.admit(task)
    return { task, binding: snapshot.binding }
  }
}

export function workspaceReply(task: AgentTaskRecord): string | null {
  const reply = task.output?.reply
  return typeof reply === 'string' && reply.trim() ? reply.trim() : null
}

