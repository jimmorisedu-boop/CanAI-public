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
import { generationTarget as parseGenerationTarget, type GenerationTarget } from '../../../packages/assistant-generation/contract.js'
import { isScenarioGenerationRequest } from '../../../packages/prompt-chat/scenarioGeneration.js'
import { parseAssistantActions, type ReplyAction } from '../../../packages/prompt-chat/actions.js'
import {
  continuationConsumption,
  continuationPinOf,
  continuationResidue,
  type WorkspaceContinuationPin,
  type WorkspaceContinuationView,
} from './workspace-budget.js'
import { folderImageRequest, selectFolderImages, sameFolderImage, type WorkspaceFolderImageDescriptor } from './workspace-image-capture.js'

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
  /** Set only when the Host found a still-authorized residue in the same
   * logical workspace conversation.  The browser may use this to avoid a
   * second dialog, but createTask revalidates the pin and residue. */
  continuation?: WorkspaceContinuationView
  workspaceScenarioGeneration?: { version: 1; kind: 'image' | 'video'; target: GenerationTarget }
  /** Metadata-only folder image candidates shown before any bytes leave disk. */
  folderImageCandidates?: WorkspaceFolderImageDescriptor[]
  /** Explicitly approved folder images to transfer, in order. */
  folderImages?: WorkspaceFolderImageDescriptor[]
  folderImageSelection?: 'none' | 'sole' | 'explicit' | 'ambiguous' | 'missing'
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
  continuation?: WorkspaceContinuationView
  workspaceScenarioGeneration?: { version: 1; kind: 'image' | 'video'; target: GenerationTarget }
  folderImageCandidates?: WorkspaceFolderImageDescriptor[]
  folderImages?: WorkspaceFolderImageDescriptor[]
  folderImageSelection?: 'none' | 'sole' | 'explicit' | 'ambiguous' | 'missing'
}

export interface WorkspaceAgentQuoteRequest {
  packageRefinement?:import('../../../packages/workspace-changes/contentPackage.js').PackageDraftRefinement
  projectId: string
  conversationId: string
  modelId: string
  text: string
  attachments: unknown[]
  generationTarget?: GenerationTarget
  assistantMode?: 'act' | 'plan'
  effort?: 'low' | 'medium' | 'high'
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
  continuation?: WorkspaceContinuationPin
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
  assistantMode?: 'act' | 'plan'
  effort?: 'low' | 'medium' | 'high'
  continuation?: WorkspaceContinuationPin
  continuationView?: WorkspaceContinuationView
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
    generationTarget: request.generationTarget ?? null,
    ...(request.assistantMode && request.assistantMode !== 'act' ? { assistantMode: request.assistantMode } : {}),
    ...(request.effort && request.effort !== 'medium' ? { effort: request.effort } : {}),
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

/** Larger multi-file requests or deeper effort get a larger allowance, shown before admission. */
export function workspaceStepAllowance(text: string, effort?: 'low' | 'medium' | 'high'): number {
  if (effort === 'low') return WORKSPACE_AGENT_DEFAULT_CALLS
  if (effort === 'high') return WORKSPACE_AGENT_LONG_CALLS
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

/** A new explicit task starts a new approval lineage. */
function explicitNewWorkspaceTask(text: string): boolean {
  return /\b(?:new|separate|different|fresh)\s+(?:workspace\s+)?task\b|\b(?:start|begin|create)\s+(?:a\s+)?new\s+(?:workspace\s+)?task\b|нов(?:ую|ая)\s+(?:задач\p{L}*)/iu.test(text)
}

/**
 * Capability changes are intentionally conservative.  A changed attachment,
 * draft refinement, or media intent may add a paid/native operation, so it
 * cannot silently consume the old approval.  Plain text follow-ups keep the
 * same fingerprint.
 */
function continuationCapabilityFingerprint(request: WorkspaceAgentQuoteRequest): string {
  return createHash('sha256').update(stable({
    // Shape IDs alone are not an authority: a board can replace the bytes or
    // text behind the same ID. Hash the complete frozen reference metadata.
    attachments: request.attachments,
    packageRefinement: request.packageRefinement ?? null,
    requiredChecks: workspaceRequiredChecks(request.text),
    imageIntent: request.attachments.some((attachment) => attachment && typeof attachment === 'object' && (attachment as { kind?: unknown }).kind === 'image')
      && imageEditRequested(request.text),
    commandIntent: workspaceCommandRequested(request.text),
    canvasIntent: canvasReturnRequested(request.text),
    generationTarget: request.generationTarget ?? null,
    assistantMode: request.assistantMode ?? 'act',
  })).digest('hex')
}

function continuationEligibleTask(task: AgentTaskRecord): boolean {
  // Drafts and package edits are safe here because continuation reuses the
  // original AgentTaskRecord (and therefore its private draft root/receipts),
  // rather than creating a second task with a cloned folder.
  const input = task.input as Record<string, unknown>
  const binding = task.workspaceBinding as (NonNullable<AgentTaskRecord['workspaceBinding']> & { packageCycle?: unknown }) | undefined
  return ['succeeded', 'failed', 'paused'].includes(task.state)
    && !['discarded', 'applied', 'applying', 'conflict'].includes(task.workspaceDraft?.status ?? '')
    && input.workspaceStage7 !== true
    && input.workspaceStage13 !== true
    && input.workspaceStage14 !== true
    && input.workspaceStage15 !== true
    && input.workspaceStage16 !== true
    && input.workspaceStage17 !== true
    && input.workspaceStage19 !== true
    && input.workspaceImageEdit === undefined
    && input.workspaceImageSeries === undefined
    && input.workspaceContentPackage === undefined
    && binding?.packageCycle === undefined
    && !task.generationBudget
    && (task.generationOperations?.length ?? 0) === 0
}

/**
 * Safely migrate the old Stage9 task shape.  Before continuation pins were
 * introduced, generic private-draft tasks already carried the model, folder,
 * conversation and approved LLM ceiling in their binding/budget.  Only that
 * narrow shape is upgraded: no generation/media/package/command/canvas task
 * may inherit an approval whose capability scope cannot be reconstructed.
 */
function legacyContinuationPin(
  task: AgentTaskRecord,
  request: WorkspaceAgentQuoteRequest,
  binding: WorkspaceFolderBinding,
): WorkspaceContinuationPin | undefined {
  const persisted = task.workspaceBinding as (PersistedWorkspaceBinding & { continuation?: WorkspaceContinuationPin }) | undefined
  const input = task.input as Record<string, unknown>
  const requestedChecks = workspaceRequiredChecks(request.text)
  const savedChecks = Array.isArray(input.requiredChecks)
    ? input.requiredChecks.filter((value): value is string => typeof value === 'string')
    : []
  if (stable(savedChecks) !== stable(requestedChecks)) return undefined
  if (continuationPinOf(task)
    || persisted?.quoteVersion !== 1
    || persisted.projectId !== request.projectId
    || persisted.bindingId !== binding.bindingId
    || persisted.conversationId !== request.conversationId
    || persisted.modelId !== request.modelId
    || persisted.catalogRevision !== task.llmBudget?.catalogRevision
    || task.llmBudget?.modelId !== request.modelId
    || task.llmBudget?.catalogRevision !== persisted.catalogRevision
    || input.workspaceStage9 !== true
    || request.attachments.length > 0
    || request.packageRefinement !== undefined
    || (request.generationTarget !== undefined && !isScenarioGenerationRequest(request.text))
    || workspaceCommandRequested(request.text)
    || canvasReturnRequested(request.text)
    || imageEditRequested(request.text)
    || Boolean(task.generationBudget)
    || (task.generationOperations?.length ?? 0) > 0
    || Boolean(persisted.packageCycle)
    || Boolean(input.workspaceExecEnabled)
    || Boolean(input.workspaceStage7)
    || Boolean(input.workspaceStage13)
    || Boolean(input.workspaceStage14)
    || Boolean(input.workspaceStage15)
    || Boolean(input.workspaceStage16)
    || Boolean(input.workspaceStage17)
    || Boolean(input.workspaceStage19)
    || input.workspaceImageEdit !== undefined
    || input.workspaceImageSeries !== undefined
    || input.workspaceContentPackage !== undefined
    || input.workspaceScenarioGeneration !== undefined
    || (task.inputs?.length ?? 0) > 0
    || (task.workspaceCanvasChanges?.length ?? 0) > 0
    || !task.llmBudget
    || !Number.isSafeInteger(task.llmBudget.maxCalls) || task.llmBudget.maxCalls < 1
    || !Number.isSafeInteger(task.llmBudget.maxCostMicros) || task.llmBudget.maxCostMicros < 1) return undefined
  return {
    version: 1,
    lineageId: `legacy-${task.taskId}`,
    rootTaskId: task.taskId,
    projectId: request.projectId,
    conversationId: request.conversationId,
    modelId: request.modelId,
    catalogRevision: persisted.catalogRevision,
    bindingId: binding.bindingId,
    capabilityFingerprint: continuationCapabilityFingerprint(request),
    approvedCalls: task.llmBudget.maxCalls,
    approvedCostMicros: task.llmBudget.maxCostMicros,
    turns: [],
  }
}

/**
 * Admission and estimate boundary for the main prompt chat's local-folder
 * mode.  The class deliberately knows only the Host and binding service; the
 * package itself remains an ordinary AgentHost child process.
 */
export class WorkspaceChatAgent {
  private readonly quotes = new Map<string, WorkspaceAgentQuoteSnapshot>()
  /** Serializes lineage admission in this Host process.  Durable task ledgers
   * are re-read after every wait, so a restart still reconstructs the same
   * residue from the journal. */
  private continuationAdmission: Promise<void> = Promise.resolve()

  constructor(
    private readonly host: AgentHost,
    private readonly files: WorkspaceFolderAdmission,
    private readonly clock: () => number = Date.now,
    private readonly execution?: WorkspaceExecution,
    private readonly drafts?: WorkspaceDraftEngine,
    private readonly cycle?: WorkspacePackageCycle,
  ) {}

  private async withContinuationAdmission<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.continuationAdmission
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.continuationAdmission = previous.then(() => current)
    await previous
    try { return await operation() } finally { release() }
  }

  /** Find the latest durable generic task eligible for a chat continuation. */
  private async latestContinuationTask(
    request: WorkspaceAgentQuoteRequest,
    binding: WorkspaceFolderBinding,
    catalogRevision: number,
    pricing: { inputPerMillion: number; outputPerMillion: number },
  ): Promise<{ task: AgentTaskRecord; pin: WorkspaceContinuationPin } | null> {
    if (explicitNewWorkspaceTask(request.text) || typeof (this.host as Partial<AgentHost>).list !== 'function') return null
    const capabilityFingerprint = continuationCapabilityFingerprint(request)
    const tasks = await this.host.list()
    const candidates: Array<{ task: AgentTaskRecord; pin: WorkspaceContinuationPin }> = []
    for (const candidate of tasks.filter((task) => continuationEligibleTask(task))) {
      let task = candidate
      let pin = continuationPinOf(task)
      if (pin && (pin.catalogRevision !== catalogRevision
        || task.llmBudget?.catalogRevision !== catalogRevision
        || task.llmBudget.pricing.inputPerMillion !== pricing.inputPerMillion
        || task.llmBudget.pricing.outputPerMillion !== pricing.outputPerMillion)) continue
      if (!pin) {
        const legacy = legacyContinuationPin(task, request, binding)
        if (!legacy) continue
        if (legacy.catalogRevision !== catalogRevision
          || task.llmBudget?.pricing.inputPerMillion !== pricing.inputPerMillion
          || task.llmBudget?.pricing.outputPerMillion !== pricing.outputPerMillion) continue
        pin = legacy
      }
      if (pin) candidates.push({ task, pin })
    }
    const scopedCandidates = candidates
      .filter(({ task, pin }) => (
        pin.projectId === request.projectId
          && pin.conversationId === request.conversationId
          && pin.modelId === request.modelId
          && pin.bindingId === binding.bindingId
          && pin.capabilityFingerprint === capabilityFingerprint
          && task.workspaceBinding?.projectId === request.projectId
          && task.workspaceBinding?.bindingId === binding.bindingId
      ))
      .sort((left, right) => right.task.createdAt - left.task.createdAt || right.task.taskId.localeCompare(left.task.taskId))
    const candidate = scopedCandidates[0]
    if (!candidate) return null
    // Bundled code may change across restarts. Keep old tasks and their drafts
    // pinned, but quote a fresh task instead of trying to run unavailable code.
    if (!this.host.hasPinnedPackage(candidate.task)) {
      if (continuationConsumption(candidate.task).uncertain || continuationResidue(tasks, candidate.pin).uncertain) {
        throw quoteError('WORKSPACE_BUDGET_BLOCKED', 'An earlier provider request has an unknown outcome; reconcile it before continuing')
      }
      return null
    }
    if (!continuationPinOf(candidate.task)) {
      candidate.task = await this.host.migrateWorkspaceContinuation(candidate.task.taskId, candidate.pin)
    }
    return candidate
  }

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
    const isPlanMode = request.assistantMode === 'plan'
    const scenarioRequested = !isPlanMode && isScenarioGenerationRequest(request.text)
    let workspaceScenarioGeneration: WorkspaceAgentBudget['workspaceScenarioGeneration'] | undefined
    if (scenarioRequested) {
      if (!request.generationTarget) throw quoteError('WORKSPACE_SCENARIO_TARGET_REQUIRED', 'Choose an image or video target before generating from this scenario')
      try {
        const target = parseGenerationTarget(request.generationTarget)
        if (!target || (target.kind !== 'image' && target.kind !== 'video')) throw new Error('unsupported')
        workspaceScenarioGeneration = { version: 1, kind: target.kind, target: structuredClone(target) }
      } catch {
        throw quoteError('WORKSPACE_SCENARIO_TARGET_INVALID', 'The selected scenario generation target is invalid')
      }
    } else if (request.generationTarget !== undefined) {
      throw quoteError('WORKSPACE_SCENARIO_TARGET_INVALID', 'A generation target is only valid for an explicit scenario request')
    }
    // Capture now to fail closed for missing, invalid, or Cloud/tablet routes.
    const binding = await this.files.captureBinding(request.projectId)
    // Existing canvas/image-edit requests already carry explicit refs.  Do not
    // silently add a bound-folder image to those priced flows; folder-image
    // discovery is opt-in for otherwise unreferenced assistant turns.
    const folderImages = request.attachments.length === 0 && folderImageRequest(request.text)
      ? await selectFolderImages(binding, request.text)
      : { candidates: [], selected: [], mode: 'none' as const, truncated: false }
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
    if (folderImages.selected.length > 0 && !model.inputModalities?.includes('image')) {
      throw new AgentHostError('LLM_REFS_UNSUPPORTED', 'The selected assistant model cannot inspect image references', 409)
    }
    if (folderImages.selected.length > 0
      && ((model.maxImageRefs !== undefined && folderImages.selected.length > model.maxImageRefs)
        || (model.maxTotalRefs !== undefined && folderImages.selected.length > model.maxTotalRefs))) {
      throw new AgentHostError('LLM_REFS_INVALID', 'The selected assistant model cannot accept all selected folder images', 409)
    }
    // AgentLlmBroker accepts up to 64k input chars. Canvas tasks reserve 2048
    // output tokens for exact artifact references; other tasks reserve 1024.
    // Quote the complete bounded allowance for the task's
    // calls so a short instruction cannot under-reserve a later tool turn.
    // Reserve the same bounded image-token allowance used by AgentLlmBroker;
    // the quote must cover the visual payload before consent is accepted.
    const effort = request.effort === 'low' || request.effort === 'high' ? request.effort : 'medium'
    const inputTokens = Math.ceil(WORKSPACE_AGENT_MAX_INPUT_CHARS / 4) + folderImages.selected.length * 256
    const contentPackage=this.drafts&&!isPlanMode?(await resolvePackageRefinement(this.host,this.drafts,request)??await resolvePackageRevision(this.host,this.drafts,request)??await resolveContentPackage(this.host,this.drafts,request)):undefined
    const revision=this.drafts&&!contentPackage&&!isPlanMode?await resolveImageRevision(this.host,this.drafts,request):undefined
    const attachmentsForTask=contentPackage?.attachments??revision?.attachments??request.attachments
    const imageSeriesRequested=!isPlanMode&&(Boolean(contentPackage)||Boolean(revision)||imageEditRequested(request.text)&&attachmentsForTask.filter(row=>row&&typeof row==='object'&&(row as {kind?:unknown}).kind==='image').length>=2)
    const execEnabled = !isPlanMode && Boolean(this.execution && !imageSeriesRequested && workspaceCommandRequested(request.text))
    const stage7 = !isPlanMode && Boolean(this.execution && (execEnabled || canvasReturnRequested(request.text) || attachmentsForTask.length > 0))
    const perCall = Math.ceil(inputTokens * model.textPricing.inputPerMillion)
      + Math.ceil((this.drafts && !isPlanMode ? WORKSPACE_DRAFT_OUTPUT_TOKENS : stage7 ? 2048 : WORKSPACE_AGENT_OUTPUT_TOKENS) * model.textPricing.outputPerMillion)
    const programs = execEnabled ? (await this.execution!.runtime.programs()).map(row => row.id) : []
    if (execEnabled) await this.execution!.runtime.helper()
    const canvasOutput = !isPlanMode && stage7 && (canvasReturnRequested(request.text) || (execEnabled && request.attachments.length > 0))
    const canvas = stage7 && (attachmentsForTask.length > 0 || canvasOutput) ? await this.execution!.canvas.capture(request.projectId, attachmentsForTask) : undefined
    const singleImage = this.drafts&&!contentPackage&&!isPlanMode ? workspaceImageQuote(this.host, request.text, canvas) : undefined
    const imageEdit = isPlanMode || revision ? undefined : singleImage
    const imageSeries: WorkspaceImageSeriesQuote | undefined = isPlanMode ? undefined : revision && singleImage ? {version:1,items:[singleImage],estimateMicros:singleImage.estimateMicros,materialRevision:revision.revision} : this.drafts&&!contentPackage ? workspaceImageSeriesQuote(this.host, request.text, canvas) : undefined
    const wantsCycle=!isPlanMode&&packageCycleRequested(request.text)
    const requestedMaxCalls = contentPackage?.quote.edit?.refinement ? 1 : contentPackage ? WORKSPACE_AGENT_MAX_CALLS : stage7 ? Math.max(WORKSPACE_AGENT_LONG_CALLS, workspaceStepAllowance(request.text, effort)) : workspaceStepAllowance(request.text, effort)
    let maxCalls = requestedMaxCalls
    let continuation: WorkspaceContinuationPin | undefined
    let continuationView: WorkspaceContinuationView | undefined
    const continuationCandidate = isPlanMode || wantsCycle || Boolean(contentPackage) || Boolean(revision) || Boolean(imageEdit) || Boolean(imageSeries)
      ? null
      : await this.latestContinuationTask(request, binding, catalog.revision, {
          inputPerMillion: model.textPricing.inputPerMillion,
          outputPerMillion: model.textPricing.outputPerMillion,
        })
    if (continuationCandidate) {
      const residue = continuationResidue(await this.host.list(), continuationCandidate.pin)
      const mediaCost = imageEdit?.estimateMicros ?? imageSeries?.estimateMicros ?? 0
      const perCallBudget = Math.max(1, perCall)
      const costCalls = Math.floor(Math.max(0, residue.remainingCostMicros - mediaCost) / perCallBudget)
      const availableCalls = Math.min(requestedMaxCalls, residue.remainingCalls, costCalls)
      // A continuation may consume only a finite residue of the original
      // approval.  If the residue cannot cover one bounded turn, fall through
      // to a fresh quote so the UI asks for renewed consent.
      if (availableCalls > 0 && residue.remainingCostMicros >= mediaCost + perCallBudget) {
        maxCalls = availableCalls
        continuation = continuationCandidate.pin
        continuationView = {
          approved: true,
          taskId: continuationCandidate.task.taskId,
          lineageId: continuationCandidate.pin.lineageId,
          remainingCalls: availableCalls,
          remainingCostMicros: Math.max(0, residue.remainingCostMicros - mediaCost),
        }
      } else {
        // The lineage is known but exhausted (or too small for one bounded
        // call). Keep the task identity in the quote so a confirmed estimate
        // can atomically extend this same draft task instead of creating a
        // fresh task and losing its private files.
        continuation = continuationCandidate.pin
        continuationView = {
          approved: false,
          taskId: continuationCandidate.task.taskId,
          lineageId: continuationCandidate.pin.lineageId,
          remainingCalls: residue.remainingCalls,
          remainingCostMicros: residue.remainingCostMicros,
          requiresConfirmation: true,
        }
      }
    }
    const initialTotal = perCall * maxCalls + (imageEdit?.estimateMicros ?? imageSeries?.estimateMicros ?? 0)
    if(wantsCycle&&contentPackage?.quote.edit&&!contentPackage.quote.edit.targets&&!contentPackage.quote.edit.refinement){const edit=contentPackage.quote.edit;edit.targets=[{materialIndex:edit.materialIndex,format:edit.format,imageItemId:edit.imageItemId,captionItemId:edit.captionItemId}]}
    if(wantsCycle&&(!this.cycle||!contentPackage))throw quoteError('WORKSPACE_CYCLE_UNAVAILABLE','Automatic quality review requires a local content package and an image-capable assistant model')
    const cycleQuote=wantsCycle?this.cycle!.estimate(request.text,contentPackage!.quote,model.id,initialTotal):undefined
    const total=initialTotal+(cycleQuote?.quote.additionalCostMicros??0)
    const now = this.clock()
    const quoteId = randomUUID()
    const checksEnabled = !isPlanMode && !contentPackage && workspaceRequiredChecks(request.text).length > 0
    const budget = { supported: true as const, maxCalls, estimatedCostUsd: usd(total), quoteId, ...(continuationView ? { continuation: continuationView } : {}), ...(workspaceScenarioGeneration ? { workspaceScenarioGeneration } : {}), ...(folderImages.candidates.length || folderImages.mode !== 'none' ? { folderImageCandidates: folderImages.candidates, ...(folderImages.selected.length ? { folderImages: folderImages.selected } : {}), folderImageSelection: folderImages.mode } : {}), ...(this.drafts && !isPlanMode ? { draftEnabled: true as const, pathOperations: true as const } : {}),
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
      assistantMode: isPlanMode ? 'plan' : 'act',
      effort,
      ...(stage7 ? { stage7, canvas } : {}),
      ...(continuation ? { continuation, continuationView } : {}),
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
    const historical = (await this.host.list()).find((candidate) => {
      if (candidate.taskType !== WORKSPACE_AGENT_TASK_TYPE || !candidate.workspaceBinding) return false
      const continuation = continuationPinOf(candidate)
      return continuation?.turns?.some((turn) => turn.requestId === input.requestId) === true
    })
    const matched = existing ?? historical
    if (!matched || matched.taskType !== WORKSPACE_AGENT_TASK_TYPE || !matched.workspaceBinding) return null
    const pin = matched.workspaceBinding as unknown as Partial<PersistedWorkspaceBinding> & { continuation?: WorkspaceContinuationPin }
    const turn = pin.continuation?.turns?.find((item) => item.requestId === input.requestId)
    if (pin.quoteVersion !== 1
      || (turn ? turn.requestFingerprint : pin.requestFingerprint) !== fingerprint(input.request)
      || pin.projectId !== input.request.projectId
      || pin.conversationId !== input.request.conversationId
      || pin.modelId !== input.request.modelId) {
      throw quoteError('WORKSPACE_AGENT_QUOTE_MISMATCH', 'The workspace assistant request was already admitted with different parameters')
    }
    return { task: matched, binding: matched.workspaceBinding as unknown as WorkspaceFolderBinding }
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
    generationTarget?: GenerationTarget
    responseMessageId?: string
    /** The caller will persist a companion chat wrapper before starting Host. */
    wrapperRequired?: boolean
    assistantMode?: 'act' | 'plan'
    effort?: 'low' | 'medium' | 'high'
  }): Promise<{ task: AgentTaskRecord; binding: { projectId: string; root: string; bindingId: string } }> {
    return this.withContinuationAdmission(() => this.createTaskUnlocked(input))
  }

  private async createTaskUnlocked(input: {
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
    generationTarget?: GenerationTarget
    responseMessageId?: string
    wrapperRequired?: boolean
    assistantMode?: 'act' | 'plan'
    effort?: 'low' | 'medium' | 'high'
  }): Promise<{ task: AgentTaskRecord; binding: { projectId: string; root: string; bindingId: string } }> {
    const request: WorkspaceAgentQuoteRequest = {
      projectId: input.projectId,
      conversationId: input.conversationId,
      modelId: input.modelId,
      text: input.requestText,
      attachments: input.attachments,
      ...(input.generationTarget ? { generationTarget: input.generationTarget } : {}),
      ...(input.assistantMode ? { assistantMode: input.assistantMode } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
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
    const turnId = `turn-${input.requestId}`
    const continuationPin: WorkspaceContinuationPin = snapshot.continuation ?? {
      version: 1,
      lineageId: `lineage-${randomUUID()}`,
      rootTaskId: `workspace-${input.requestId}`,
      projectId: input.projectId,
      conversationId: input.conversationId,
      modelId: input.modelId,
      catalogRevision: snapshot.catalogRevision,
      bindingId: snapshot.binding.bindingId,
      capabilityFingerprint: continuationCapabilityFingerprint(request),
      approvedCalls: snapshot.budget.maxCalls,
      approvedCostMicros: maxCostMicros,
      turns: [{
        turnId,
        requestId: input.requestId,
        requestFingerprint: snapshot.requestFingerprint,
        ...(input.responseMessageId ? { responseMessageId: input.responseMessageId } : {}),
        createdAt: this.clock(),
      }],
    }
    const persistedBinding: PersistedWorkspaceBinding = {
      ...snapshot.binding,
      packageCycle:snapshot.cyclePin,
      quoteVersion: 1,
      requestFingerprint: snapshot.requestFingerprint,
      conversationId: snapshot.conversationId,
      modelId: snapshot.modelId,
      catalogRevision: snapshot.catalogRevision,
      maxCostMicros,
      continuation: continuationPin,
      ...(snapshot.budget.checksEnabled ? { checksEnabled: true, maxCheckRuns: snapshot.budget.maxCheckRuns } : {}),
      ...(snapshot.budget.execEnabled ? { execEnabled: true } : {}),
    }
    const approvedFolderImages = snapshot.budget.folderImages ?? []
    if (approvedFolderImages.length > 0) {
      const currentFolderImages = await selectFolderImages(snapshot.binding, input.requestText)
      if (currentFolderImages.selected.length !== approvedFolderImages.length || currentFolderImages.selected.some((candidate, index) => !sameFolderImage(candidate, approvedFolderImages[index]!))) {
        throw new AgentHostError('WORKSPACE_IMAGE_CHANGED', 'The selected folder image changed; review the image selection again', 409)
      }
    }
    if (snapshot.continuation && snapshot.continuationView) {
      const continued = await this.host.continueWorkspaceTask({
        taskId: snapshot.continuationView.taskId,
        requestId: input.requestId,
        requestFingerprint: snapshot.requestFingerprint,
        turnId,
        lineageId: snapshot.continuation.lineageId,
        instruction: input.instruction,
        ...(input.responseMessageId ? { responseMessageId: input.responseMessageId } : {}),
        assistantMode: snapshot.assistantMode ?? 'act',
        effort: snapshot.effort ?? 'medium',
        maxIterations: snapshot.budget.maxCalls,
        maxCostMicros,
        ...(!snapshot.continuationView.approved ? { renewal: { additionalCalls: snapshot.budget.maxCalls, additionalCostMicros: maxCostMicros } } : {}),
        ...(snapshot.budget.workspaceScenarioGeneration ? { workspaceScenarioGeneration: snapshot.budget.workspaceScenarioGeneration } : {}),
        ...(approvedFolderImages.length ? { workspaceFolderImages: structuredClone(approvedFolderImages), workspaceFolderImageConsent: true as const } : {}),
        expectedModelId: snapshot.modelId,
        expectedCatalogRevision: snapshot.catalogRevision,
        expectedBindingId: snapshot.binding.bindingId,
      })
      await this.cycle?.admit(continued)
      return { task: continued, binding: snapshot.binding }
    }
    const isPlanTask = snapshot.assistantMode === 'plan'
    const task = await this.host.create({
      requestId: `workspace-${input.requestId}`,
      packageId: WORKSPACE_AGENT_PACKAGE_ID,
      taskType: WORKSPACE_AGENT_TASK_TYPE,
      instruction: input.instruction,
      input: {
        conversationId: input.conversationId,
        workspaceTurnId: turnId,
        assistantMode: isPlanTask ? 'plan' : 'act',
        effort: snapshot.effort ?? 'medium',
        ...(snapshot.budget.workspaceScenarioGeneration ? { workspaceScenarioGeneration: snapshot.budget.workspaceScenarioGeneration } : {}),
        ...(input.responseMessageId ? { responseMessageId: input.responseMessageId } : {}),
        ...(input.wrapperRequired ? { workspaceWrapperRequired: true } : {}),
        maxIterations: snapshot.budget.maxCalls,
        // Every newly admitted main-chat task gets the Stage6 context/plan
        // lifecycle.  Older persisted/direct Host tasks without this field
        // remain on the legacy package path for backwards compatibility.
        workspaceStage6: true,
        ...(approvedFolderImages.length ? { workspaceFolderImages: structuredClone(approvedFolderImages), workspaceFolderImageConsent: true } : {}),
        ...(!isPlanTask && snapshot.budget.contentPackage?{workspaceStage16:true,...(snapshot.budget.contentPackage.edit?{workspaceStage17:true,...(snapshot.budget.contentPackage.edit.targets?{workspaceStage19:true}:{})}:{}),workspaceContentPackage:snapshot.budget.contentPackage}:{}),
        ...(!isPlanTask && snapshot.budget.imageEdit ? { workspaceStage13: true, workspaceImageEdit: snapshot.budget.imageEdit } : {}),
        ...(!isPlanTask && snapshot.budget.imageSeries ? { workspaceStage14: true, workspaceImageSeries: snapshot.budget.imageSeries } : {}),
        ...(!isPlanTask && snapshot.budget.imageSeries?.materialRevision ? {workspaceStage15:true} : {}),
        ...(this.drafts && !isPlanTask && snapshot.canvas?.inputs.some(row => row.kind === 'text' && row.canvasTextSource) ? { workspaceStage12: true } : {}),
        ...(this.drafts && !isPlanTask ? { workspaceStage9: true, ...(snapshot.budget.pathOperations ? { workspaceStage10: true } : {}) } : {}),
        ...(!isPlanTask && snapshot.stage7 ? { workspaceStage7: true, workspaceExecEnabled: snapshot.budget.execEnabled === true, workspacePrograms: snapshot.budget.programs ?? [],
          canvasReturnRequired: snapshot.budget.canvasOutput === true, ...(snapshot.canvas ? { canvasPlacement: snapshot.canvas.placement } : {}) } : {}),
        ...(!isPlanTask && snapshot.budget.checksEnabled ? { checksEnabled: true, maxCheckRuns: snapshot.budget.maxCheckRuns,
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
        ...(approvedFolderImages.length ? { mediaTransferConsent: true as const } : {}),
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

/**
 * Return only the bounded, declarative reply suggestions from a durable
 * workspace result.  Workspace tasks are file reports: generation, import and
 * board-inspection actions must never leak into their follow-up action strip.
 * Parsing again on reload keeps old journal entries safe even if a package
 * returned malformed or unsupported action rows. Suggestions are read only
 * from the task's durable final output; intermediate provider receipts are
 * never promoted into a completed answer.
 */
export function workspaceReplyActions(task: AgentTaskRecord): ReplyAction[] {
  const fromValue = (value: unknown): ReplyAction[] => parseAssistantActions(value)
    .filter((action): action is ReplyAction => action.kind === 'reply')
    .slice(0, 3)
  return fromValue(task.output?.actions)
}

