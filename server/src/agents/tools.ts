import type { AgentTool } from '../../../packages/agent-protocol/index.js'
import type { AgentConnection, AgentGenerationAuthorization, AgentGenerationBudgetView, AgentGenerationGrantSpec, AgentGrant, AgentLlmAuthorization, AgentLlmBudgetView, AgentLlmCatalogView, AgentSpendBudgetView } from '../../../packages/agent-protocol/index.js'
import type { AgentTaskRecord } from './types.js'
import { copyArtifact } from './tool-artifact.js'
import { readMedia } from './tool-media-read.js'
import { cancelMediaRenders, renderMedia } from './tool-media-render.js'
import { createResults } from './tool-results.js'
import { requireDeliverableResults } from './result-review-gate.js'
import {
  AgentToolError,
    type ToolBrokerOptions,
  type ToolResult,
  type ToolExecutionContext,
  createSharedSpendBudget,
  record,
} from './tool-shared.js'

export {
  AgentToolError,
    type ToolBrokerOptions,
  type ToolResult,
} from './tool-shared.js'
import type { AgentLlmBroker } from './llm-broker.js'
import { artifactForRef, estimateMicros, modelParamCheck, validateModelRefs } from './generation-broker-helpers.js'
import { WORKSPACE_EXEC_TOOLS } from '../../../packages/workspace-exec/contract.js'
import { captureFolderImage } from './workspace-image-capture.js'
import { catalogLibrary } from '../catalogLibrary.js'
import { loadProjectSnapshot } from '../projects.js'
import { workflowStore, type Macro } from '../workflows.js'

const TOOLS_WITHOUT_DRAFT = new Set<AgentTool>([
  'workspace.project_context', 'workspace.list', 'workspace.search', 'workspace.read_text',
  'workspace.capture_image', 'workspace.list_board', 'workspace.list_models', 'workspace.list_macros',
  'workspace.update_plan', 'canvas.read_selected', 'llm.request',
])

const PLAN_MODE_READ_ONLY_TOOLS = new Set<AgentTool>([
  'workspace.project_context',
  'workspace.list',
  'workspace.search',
  'workspace.read_text',
  'workspace.inspect_path',
  'workspace.capture_image',
  'workspace.list_board',
  'workspace.list_models',
  'workspace.list_macros',
  'workspace.update_plan',
  'canvas.read_selected',
  'media.read',
  'llm.request',
  'generation.quote',
])

function truncateStudioText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed
}

function summarizeBoardSnapshot(
  rawSnapshot: unknown,
  revision: number,
  selectedInputs: unknown,
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  const kindFilter = typeof rawArgs.kind === 'string' && ['all', 'image', 'video', 'audio', 'text', 'link'].includes(rawArgs.kind)
    ? rawArgs.kind
    : 'all'
  const limit = typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
    ? Math.max(1, Math.min(80, Math.floor(rawArgs.limit)))
    : 40
  const selectedIds = new Set<string>()
  if (Array.isArray(selectedInputs)) {
    for (const entry of selectedInputs) {
      if (!entry || typeof entry !== 'object') continue
      const candidate = entry as { itemId?: unknown; id?: unknown }
      if (typeof candidate.itemId === 'string') selectedIds.add(candidate.itemId)
      else if (typeof candidate.id === 'string') selectedIds.add(candidate.id)
    }
  }
  const snapshot = rawSnapshot && typeof rawSnapshot === 'object' && !Array.isArray(rawSnapshot)
    ? rawSnapshot as Record<string, unknown>
    : null
  const rawItems = snapshot && Array.isArray(snapshot.items) ? snapshot.items : []
  const counts: Record<string, number> = { image: 0, video: 0, audio: 0, text: 0, link: 0, other: 0 }
  const summaries: Array<Record<string, unknown>> = []
  let matchedCount = 0
  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
    const item = rawItem as Record<string, unknown>
    const kind = typeof item.kind === 'string' ? item.kind : 'other'
    counts[kind in counts ? kind : 'other'] = (counts[kind in counts ? kind : 'other'] ?? 0) + 1
    if (kindFilter !== 'all' && kind !== kindFilter) continue
    matchedCount += 1
    if (summaries.length >= limit) continue
    const id = typeof item.id === 'string' ? item.id : undefined
    const meta = item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
      ? item.meta as Record<string, unknown>
      : null
    const link = item.link && typeof item.link === 'object' && !Array.isArray(item.link)
      ? item.link as Record<string, unknown>
      : null
    const title = truncateStudioText(link?.title ?? item.title ?? item.name, 140)
    const text = truncateStudioText(item.text, 280)
    const prompt = truncateStudioText(meta?.prompt ?? item.prompt, 160)
    const modelId = typeof (meta?.model ?? item.modelId) === 'string' ? String(meta?.model ?? item.modelId) : undefined
    const src = typeof item.src === 'string' ? item.src : undefined
    const url = typeof link?.url === 'string' ? link.url : undefined
    const duration = typeof item.duration === 'number' && Number.isFinite(item.duration) ? Math.round(item.duration * 100) / 100 : undefined
    const provider = typeof link?.provider === 'string' ? link.provider : undefined
    const linkState = typeof link?.state === 'string' ? link.state : undefined
    summaries.push({
      ...(id ? { id } : {}),
      kind,
      ...(title ? { title } : {}),
      ...(text ? { text } : {}),
      ...(prompt ? { prompt } : {}),
      ...(modelId ? { modelId } : {}),
      ...(src ? { src } : {}),
      ...(url ? { url } : {}),
      ...(duration !== undefined ? { duration } : {}),
      ...(provider ? { provider } : {}),
      ...(linkState ? { linkState } : {}),
      ...(typeof item.x === 'number' && Number.isFinite(item.x) ? { x: Math.round(item.x) } : {}),
      ...(typeof item.y === 'number' && Number.isFinite(item.y) ? { y: Math.round(item.y) } : {}),
      ...(typeof item.w === 'number' && Number.isFinite(item.w) ? { w: Math.round(item.w) } : {}),
      ...(typeof item.h === 'number' && Number.isFinite(item.h) ? { h: Math.round(item.h) } : {}),
      ...(id && selectedIds.has(id) ? { selected: true } : {}),
    })
  }
  return {
    revision,
    totalCount: rawItems.length,
    matchedCount,
    selectedCount: selectedIds.size,
    counts,
    items: summaries,
    truncated: matchedCount > summaries.length,
  }
}

function summarizeModelCatalog(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const kindFilter = typeof rawArgs.kind === 'string' && ['all', 'image', 'video', 'audio', 'text'].includes(rawArgs.kind)
    ? rawArgs.kind
    : 'all'
  const limit = typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
    ? Math.max(1, Math.min(80, Math.floor(rawArgs.limit)))
    : 40
  const active = catalogLibrary.models().filter(model => model.lifecycle !== 'archived' && model.lifecycle !== 'disabled')
  const matched = kindFilter === 'all' ? active : active.filter(model => model.kind === kindFilter)
  return {
    totalCount: matched.length,
    truncated: matched.length > limit,
    defaults: {
      assistant: catalogLibrary.defaultModelId('assistant'),
      image: catalogLibrary.defaultModelId('image'),
      video: catalogLibrary.defaultModelId('video'),
      audio: catalogLibrary.defaultModelId('audio'),
    },
    models: matched.slice(0, limit).map(model => ({
      id: model.id,
      name: model.name,
      kind: model.kind,
      endpoint: model.endpoint,
      ...(model.pricingNote ? { note: truncateStudioText(model.pricingNote, 200) } : {}),
      refs: Boolean(model.refs),
      videoRefs: Boolean(model.videoRefs),
      audioRefs: Boolean(model.audioInputField),
      ...(model.pricing ? { pricing: model.pricing } : {}),
      ...(model.textPricing ? { textPricing: model.textPricing } : {}),
    })),
  }
}

function summarizeMacros(macros: readonly Macro[], rawArgs: Record<string, unknown>): Record<string, unknown> {
  const scopeFilter = typeof rawArgs.scope === 'string' && ['all', 'canvas', 'assistant'].includes(rawArgs.scope)
    ? rawArgs.scope
    : 'all'
  const limit = typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
    ? Math.max(1, Math.min(40, Math.floor(rawArgs.limit)))
    : 20
  const matched = macros.filter((macro) => {
    const scope = macro.scope === 'assistant' ? 'assistant' : 'canvas'
    return scopeFilter === 'all' || scope === scopeFilter
  })
  return {
    totalCount: matched.length,
    truncated: matched.length > limit,
    macros: matched.slice(0, limit).map((macro) => {
      const rawGraph = macro.graph && typeof macro.graph === 'object' && !Array.isArray(macro.graph)
        ? macro.graph as { nodes?: unknown[] }
        : null
      const nodes = Array.isArray(rawGraph?.nodes) ? rawGraph!.nodes : []
      const nodeKinds: string[] = []
      const models: string[] = []
      let hasInputNode = false
      let hasOutputNode = false
      for (const entry of nodes) {
        if (!entry || typeof entry !== 'object') continue
        const data = (entry as { data?: unknown }).data
        if (!data || typeof data !== 'object') continue
        const row = data as { kind?: unknown; model?: unknown }
        if (typeof row.kind === 'string' && row.kind) {
          if (row.kind === 'input') hasInputNode = true
          else if (row.kind === 'output') hasOutputNode = true
          if (!nodeKinds.includes(row.kind)) nodeKinds.push(row.kind)
        }
        if (typeof row.model === 'string' && row.model && !models.includes(row.model)) models.push(row.model)
      }
      return {
        id: macro.id,
        name: truncateStudioText(macro.name, 120) ?? macro.id,
        scope: macro.scope === 'assistant' ? 'assistant' : 'canvas',
        ...(typeof macro.slot === 'number' ? { slot: macro.slot } : {}),
        nodeCount: nodes.length,
        nodeKinds: nodeKinds.slice(0, 12),
        models: models.slice(0, 8),
        hasInputNode,
        hasOutputNode,
      }
    }),
  }
}

function workspacePlanArguments(raw: unknown, now: number): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AgentToolError('INPUT_INVALID', 'workspace.update_plan.arguments must be an object')
  const value = raw as Record<string, unknown>
  const source = value.plan && typeof value.plan === 'object' && !Array.isArray(value.plan)
    ? value.plan as Record<string, unknown>
    : value
  if (!Array.isArray(source.steps) || source.steps.length > 32) throw new AgentToolError('INPUT_INVALID', 'workspace.update_plan.steps must contain at most 32 steps')
  const ids = new Set<string>()
  const steps = source.steps.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new AgentToolError('INPUT_INVALID', `workspace.update_plan.steps[${index}] is invalid`)
    const row = step as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    if (!/^[A-Za-z0-9_.:-]{1,80}$/u.test(id) || ids.has(id)) throw new AgentToolError('INPUT_INVALID', `workspace.update_plan.steps[${index}].id is invalid`)
    if (!title || title.length > 240 || /[<>]/u.test(title)) throw new AgentToolError('INPUT_INVALID', `workspace.update_plan.steps[${index}].title is invalid`)
    if (row.status !== 'pending' && row.status !== 'in_progress' && row.status !== 'completed') throw new AgentToolError('INPUT_INVALID', `workspace.update_plan.steps[${index}].status is invalid`)
    ids.add(id)
    return { id, title, status: row.status }
  })
  const explanation = source.explanation === undefined ? undefined : typeof source.explanation === 'string' ? source.explanation.trim().slice(0, 1_000) : null
  if (explanation === null || (typeof explanation === 'string' && /[<>]/u.test(explanation))) throw new AgentToolError('INPUT_INVALID', 'workspace.update_plan.explanation is invalid')
  return { plan: { steps, updatedAt: now, ...(explanation ? { explanation } : {}) } }
}

export class AgentToolBroker {
  constructor(private readonly options: ToolBrokerOptions) {}

  async recoverContentPackageReply(task:AgentTaskRecord):Promise<string|undefined>{
    if(task.packageId!=='canai.workspace-assistant'||task.installationId||task.taskType!=='workspace-chat'||task.projectRef.source!=='local'||task.input.workspaceStage16!==true||task.workspaceDraft?.status!=='working'||task.workspaceDraft.contentPackage?.status!=='ready'||!this.options.workspaceDrafts||task.llmOperations?.some(op=>!['succeeded','failed'].includes(op.status)))return undefined
    try { await this.options.workspaceDrafts.contentPackages.assertForApply(task,await this.options.workspaceDrafts.review(task)) } catch { return undefined }
    return 'Content package draft is ready. Review the image variants, captions, folder and ZIP, then Apply. Originals are unchanged.'
  }

  /** A completed private material and its paid final answer need no new model turn. */
  async recoverMaterialRevisionReply(task:AgentTaskRecord):Promise<string|undefined> {
    if(task.packageId!=='canai.workspace-assistant'||task.installationId||task.projectRef.source!=='local'||task.input.workspaceStage15!==true||!this.options.workspaceDrafts||task.workspaceDraft?.status!=='working'||task.generationOperations?.length!==1||task.generationOperations[0]?.status!=='succeeded'||task.llmOperations?.some(op=>!['succeeded','failed'].includes(op.status)))return undefined
    const pin=(task.input.workspaceImageSeries as unknown as import('../../../packages/workspace-changes/image.js').WorkspaceImageSeriesQuote)?.materialRevision,series=task.workspaceDraft.imageSeries
    if(!pin||series?.materials.length!==1||series.materials[0]?.itemId!==pin.itemId)return undefined
    const stage=task.receipts.find(row=>row.tool==='workspace.stage_image_edit'&&row.status==='succeeded'&&row.result?.itemId===pin.itemId&&row.result.staged===true)
    if(!stage)return undefined
    const view=await this.options.workspaceDrafts.review(task),paths=[pin.path,...(pin.caption?[pin.caption.path]:[])].sort()
    if(view.conflict||view.pendingRequestId||view.files.length!==paths.length||JSON.stringify(view.files.map(row=>row.path).sort())!==JSON.stringify(paths)||view.canvas?.length!==paths.length)return undefined
    for(const op of [...task.llmOperations??[]].reverse()){
      if(op.status!=='succeeded'||typeof op.result?.text!=='string')continue
      try{const result=JSON.parse(op.result.text);if(Array.isArray(result.toolCalls)&&result.toolCalls.length===0&&typeof result.answer==='string'&&result.answer.trim())return result.answer.trim().slice(0,16000)}catch{/* A partial model reply cannot finish a task. */}
    }
    return undefined
  }

  prepareLlmTask(
    taskId: string,
    projectSource: 'local',
    permissions: string[],
    authorization?: AgentLlmAuthorization,
    policy?: { allowReasoning?: boolean },
  ): AgentLlmBudgetView | undefined {
    if (!this.options.llm) {
      if (permissions.includes('llm.request') || authorization) throw new AgentToolError('LLM_UNAVAILABLE', 'LLM broker is not configured in this Host')
      return undefined
    }
    return this.options.llm.prepareTask(taskId, projectSource, permissions, authorization, policy)
  }

  prepareGenerationTask(
    taskId: string,
    projectSource: 'local',
    permissions: string[],
    authorization?: AgentGenerationAuthorization,
    existingBudget?: AgentGenerationBudgetView,
  ): AgentGenerationBudgetView | undefined {
    if (!this.options.generation) {
      if (permissions.includes('generation.request') || authorization) throw new AgentToolError('GENERATION_UNAVAILABLE', 'Generation broker is not configured in this Host')
      return undefined
    }
    return this.options.generation.prepareTask(taskId, projectSource, permissions, authorization, existingBudget)
  }

  createSpendBudget(taskId: string, llmBudget?: AgentLlmBudgetView, generationBudget?: AgentGenerationBudgetView): AgentSpendBudgetView | undefined {
    return createSharedSpendBudget(taskId, llmBudget, generationBudget)
  }

  /**
   * The bundled Creator must receive one Host-calculated media pin.  Keep this
   * calculation outside the generation broker so the package cannot invent an
   * estimate or silently change the selected catalog defaults.
   */
  generationGrantSpec(task: AgentTaskRecord): AgentGenerationGrantSpec | undefined {
    if (task.packageId !== 'canai.creator' || !task.generationBudget || Boolean(task.generationBudget.pins?.length) || !this.options.generation) return undefined
    const catalog = this.options.generation.catalogView()
    const model = catalog.models.find((candidate) => candidate.id === task.generationBudget!.modelId)
    if (!model || (model.kind !== 'image' && model.kind !== 'video' && model.kind !== 'audio') || model.lifecycle !== 'active') {
      throw new AgentToolError('GENERATION_MODEL_UNSUPPORTED', 'Pinned Creator media model is unavailable')
    }
    if (task.generationBudget.catalogRevision !== catalog.revision) {
      throw new AgentToolError('GENERATION_CATALOG_STALE', 'Pinned Creator media catalog is stale')
    }
    const params = structuredClone(task.generationParams ?? {})
    modelParamCheck(model, params)
    const refs = (task.generationBudget.artifactRefs ?? []).map((ref) => artifactForRef(task, ref))
    validateModelRefs(model, refs)
    return {
      kind: model.kind,
      modelId: model.id,
      catalogRevision: catalog.revision,
      params,
      // Без промпта: его ещё нет. Creator отдаёт это число в ревью как есть,
      // поэтому цена, зависящая от длины текста, здесь — отказ (см. estimateMicros).
      estimateMicros: estimateMicros(model, params, refs),
    }
  }

  /** Admission hook used by Host before the child process is launched. */
  assertGenerationGrant(task: AgentTaskRecord): void {
    this.generationGrantSpec(task)
  }

  computeGenerationSpec(task: AgentTaskRecord, rawInput: unknown) {
    if (!this.options.generation) throw new AgentToolError('GENERATION_UNAVAILABLE', 'Generation broker is not configured in this Host')
    return this.options.generation.computeGenerationSpec(task, rawInput)
  }

  llmCatalog(): AgentLlmCatalogView {
    if (!this.options.llm) return { revision: 0, connection: { id: 'local-fal', kind: 'llm', status: 'unavailable' }, defaultModelId: null, models: [] }
    return this.options.llm.catalogView()
  }

  generationCatalog(): ReturnType<NonNullable<ToolBrokerOptions['generation']>['catalogView']> {
    if (!this.options.generation) return {
      revision: 0,
      connection: { id: 'local-fal', kind: 'generation', status: 'unavailable' },
      models: [],
    }
    return this.options.generation.catalogView()
  }

  llmStartAccess(task: AgentTaskRecord): ReturnType<AgentLlmBroker['startAccess']> {
    return this.options.llm?.startAccess(task) ?? { connections: [], grants: [] }
  }

  startAccess(task: AgentTaskRecord): { connections: AgentConnection[]; grants: AgentGrant[] } {
    if (task.spendBudget) {
      const connections: AgentConnection[] = []
      if (task.llmBudget) connections.push({ id: 'local-fal', kind: 'llm', status: this.options.llm?.connectionStatus() ?? 'unavailable' })
      if (task.generationBudget) connections.push({ id: 'local-fal', kind: 'generation', status: this.options.generation?.connectionStatus() ?? 'unavailable' })
      const refs = task.generationBudget?.artifactRefs ?? []
      const maxCalls = (task.llmBudget?.maxCalls ?? 0) + (task.generationBudget?.maxCalls ?? 0)
      const generationSpec = this.generationGrantSpec(task)
      return {
        connections,
        grants: [{
          id: task.spendBudget.grantId,
          tools: [
            ...(task.llmBudget ? ['llm.request' as const] : []),
            ...(task.generationBudget ? ['generation.request' as const] : []),
          ],
          connectionId: 'local-fal',
          artifactRefs: structuredClone(refs),
          maxCalls: Math.max(1, Math.min(maxCalls, task.spendBudget.maxCalls)),
          maxCost: { currency: 'USD', amountMicros: task.spendBudget.maxCostMicros },
          status: task.spendBudget.status === 'active' ? 'active' : 'exhausted',
          ...(generationSpec ? { generationSpec } : {}),
        }],
      }
    }
    const llm = this.llmStartAccess(task)
    const generation = this.options.generation?.startAccess(task) ?? { connections: [], grants: [] }
    const connections = [...llm.connections]
    for (const connection of generation.connections) {
      if (!connections.some((candidate) => candidate.id === connection.id && candidate.kind === connection.kind)) connections.push(connection)
    }
    const grants = [...llm.grants]
    for (const grant of generation.grants) {
      const existing = grants.find((candidate) => candidate.id === grant.id)
      if (!existing) grants.push(grant)
      else {
        existing.tools = Array.from(new Set([...existing.tools, ...grant.tools]))
        existing.artifactRefs = grant.artifactRefs.length ? grant.artifactRefs : existing.artifactRefs
        existing.maxCalls = Math.max(existing.maxCalls, grant.maxCalls)
        existing.maxCost.amountMicros = Math.max(existing.maxCost.amountMicros, grant.maxCost.amountMicros)
        if (grant.status !== 'active') existing.status = grant.status
      }
    }
    const generationSpec = this.generationGrantSpec(task)
    if (generationSpec) {
      const grant = grants.find((candidate) => candidate.tools.includes('generation.request'))
      if (grant) grant.generationSpec = generationSpec
    }
    return { connections, grants }
  }

  async cancelExternal(task: AgentTaskRecord): Promise<void> {
    // Свой ffmpeg гасим первым: это мгновенно, без сети и не может упасть.
    // Платные брокеры — строго по очереди, как и было: их отмена ходит к
    // провайдеру и пишет в общий журнал расходов.
    cancelMediaRenders(task.taskId)
    await this.options.workspaceChecks?.cancelTask(task.taskId)
    await this.options.workspaceExecution?.stop(task.taskId)
    await this.options.llm?.cancelTask(task)
    await this.options.generation?.cancelTask(task)
  }

  async closeWorkspaceChecks(): Promise<void> { await this.options.workspaceChecks?.close() }

  /**
   * Revalidate the server-captured physical workspace binding.  Workspace
   * chat tasks carry this pin so automatic restart/recovery cannot silently
   * send paid text to a rebound folder.
   */
  async assertWorkspaceBinding(task: AgentTaskRecord): Promise<void> {
    if (!task.workspaceBinding || task.projectRef.source !== 'local') return
    const files = this.options.workspaceFiles
    if (!files?.assertBinding) throw new AgentToolError('WORKSPACE_BINDING_REQUIRED', 'This task has no workspace binding validator')
    try {
      await files.assertBinding(task.projectRef.id, task.workspaceBinding)
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === 'string'
        ? String((error as { code: string }).code)
        : 'WORKSPACE_FOLDER_REBOUND'
      throw new AgentToolError(code, error instanceof Error ? error.message : 'The connected project folder changed')
    }
  }

  /**
   * Reconcile journaled paid work after Host restart.  This method deliberately
   * has no task-state admission: each broker only resumes a saved provider/job
   * ID against its immutable model snapshot and never starts a new operation.
   */
  async recoverPersisted(task: AgentTaskRecord): Promise<void> {
    await Promise.all([
      this.options.llm?.recoverPersisted(task),
      this.options.generation?.recoverPersisted(task),
    ])
  }

  async execute(task: AgentTaskRecord, tool: AgentTool, rawArguments: unknown, operationId = 'operation', execution?: ToolExecutionContext): Promise<ToolResult> {
    if (task.input.assistantMode === 'plan' && !PLAN_MODE_READ_ONLY_TOOLS.has(tool)) {
      throw new AgentToolError('WORKSPACE_PLAN_READ_ONLY', 'This step is read-only in Plan mode; switch to Work mode to apply changes')
    }
    if (task.input.workspaceStage9 === true) {
      if (!this.options.workspaceDrafts) throw new AgentToolError('WORKSPACE_DRAFT_UNAVAILABLE', 'Private task drafts are unavailable')
      // A folder overview only needs the pinned source. Once a copy is ready,
      // reads and follow-ups must see the same staged versions as writes.
      const canReadOriginal = task.projectRef.source === 'local' && !task.installationId && task.workspaceBinding
        && (!task.workspaceDraft || task.workspaceDraft.status === 'preparing') && TOOLS_WITHOUT_DRAFT.has(tool)
      if (!canReadOriginal) task = await this.options.workspaceDrafts.scope(task, execution?.assertTaskActive)
    }
    const args = record(rawArguments, 'arguments')
    if(task.input.workspaceStage16===true&&!['workspace.list','workspace.search','workspace.read_text','workspace.inspect_path','workspace.project_context','workspace.update_plan','workspace.prepare_content_package','workspace.stage_content_package','llm.request','canvas.read_selected'].includes(tool))throw new AgentToolError('WORKSPACE_PACKAGE_SCOPE','A content package can only create its approved variants, captions, manifest and ZIP')
    if(tool==='workspace.prepare_content_package'||tool==='workspace.stage_content_package'){
      if(!this.options.workspaceDrafts)throw new AgentToolError('WORKSPACE_DRAFT_UNAVAILABLE','Private content packages are unavailable')
      try{return {result:tool==='workspace.prepare_content_package'?await this.options.workspaceDrafts.contentPackages.prepare(task,args,operationId,execution):await this.options.workspaceDrafts.contentPackages.stage(task,args,operationId,execution)}}catch(error){if(tool==='workspace.stage_content_package'&&['EACCES','EBUSY','EIO','ENOSPC','EPERM','WORKSPACE_FILE_IO'].includes(String((error as {code?:string}).code)))throw new AgentToolError('WORKSPACE_PACKAGE_STAGE_INTERRUPTED','Saved package progress can be resumed without rewriting completed outputs',true);throw error}
    }
    if(task.input.workspaceStage15===true&&!['workspace.list','workspace.search','workspace.read_text','workspace.inspect_path','workspace.project_context','workspace.update_plan','workspace.edit_image_series','workspace.stage_image_edit','generation.quote','generation.request','llm.request','canvas.read_selected'].includes(tool))throw new AgentToolError('WORKSPACE_REVISION_SCOPE','A material revision can only stage its admitted image, caption and linked files')
    if (tool === 'workspace.edit_canvas_image' || tool === 'workspace.edit_image_series' || tool === 'workspace.stage_image_edit') {
      if (!this.options.workspaceDrafts) throw new AgentToolError('WORKSPACE_DRAFT_UNAVAILABLE', 'Private image editing is unavailable')
      try {
        return { result: tool === 'workspace.edit_image_series' ? await this.options.workspaceDrafts.imageEdits.prepareSeries(task,args,operationId,execution) : tool === 'workspace.edit_canvas_image' ? await this.options.workspaceDrafts.imageEdits.prepare(task,args,operationId,execution) : await this.options.workspaceDrafts.imageEdits.stage(task,args,operationId,execution) }
      } catch (error) {
        if (tool === 'workspace.stage_image_edit' && ['EACCES','EBUSY','EIO','ENOSPC','EPERM','WORKSPACE_FILE_IO'].includes(String((error as {code?:string}).code))) throw new AgentToolError('WORKSPACE_IMAGE_STAGE_INTERRUPTED',error instanceof Error?error.message:'Image staging was interrupted',true)
        throw error
      }
    }
    if ((tool === 'generation.quote' || tool === 'generation.request') && (task.input.workspaceStage13 === true || task.input.workspaceStage14 === true)) {
      await this.options.workspaceDrafts!.imageEdits.assertGeneration(task,args)
      const spec = this.computeGenerationSpec(task,args)
      const quote = task.input.workspaceStage14===true ? (task.input.workspaceImageSeries as unknown as import('../../../packages/workspace-changes/image.js').WorkspaceImageSeriesQuote).items.find(row=>task.inputs.find(input=>input.itemId===row.itemId)?.artifactId===(args.refs as Array<{artifactId:string}>|undefined)?.[0]?.artifactId)! : task.input.workspaceImageEdit as unknown as import('../../../packages/workspace-changes/image.js').WorkspaceImageEditQuote
      if (spec.estimateMicros > quote.estimateMicros) throw new AgentToolError('GENERATION_COST_INVALID','The image price exceeds the approved quote')
    }
    if (tool === 'workspace.edit_canvas_text') {
      if (!this.options.workspaceDrafts) throw new AgentToolError('WORKSPACE_DRAFT_UNAVAILABLE', 'Private text editing is unavailable')
      return { result: await this.options.workspaceDrafts.textEdits.execute(task, args, operationId, execution) }
    }
    if ((WORKSPACE_EXEC_TOOLS as readonly string[]).includes(tool)) {
      if (!this.options.workspaceExecution) throw new AgentToolError('WORKSPACE_EXEC_UNAVAILABLE', 'Project command and canvas tools are unavailable')
      return { result: await this.options.workspaceExecution.execute(task, tool, args, operationId, execution) }
    }
    if (tool === 'workspace.update_plan') {
      await execution?.assertTaskActive?.()
      if (task.projectRef.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Workspace tools are available only to the local project')
      return { result: workspacePlanArguments(args, Date.now()) }
    }
    if (tool === 'workspace.project_context') {
      await execution?.assertTaskActive?.()
      if (task.projectRef.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Workspace tools are available only to the local project')
      if (!task.workspaceBinding) throw new AgentToolError('WORKSPACE_BINDING_REQUIRED', 'This task has no pinned local workspace folder')
      if (!this.options.workspaceProjectContext) throw new AgentToolError('WORKSPACE_CONTEXT_UNAVAILABLE', 'Project context is unavailable')
      return { result: await this.options.workspaceProjectContext.execute(task, args, operationId, execution) }
    }
    if (tool === 'workspace.capture_image') {
      await execution?.assertTaskActive?.()
      if (task.projectRef.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Workspace image capture is available only to the local project')
      if (!task.workspaceBinding) throw new AgentToolError('WORKSPACE_BINDING_REQUIRED', 'This task has no pinned local workspace folder')
      await this.assertWorkspaceBinding(task)
      const captured = await captureFolderImage(task, args, this.options.mediaDir)
      await this.assertWorkspaceBinding(task)
      return { result: captured as unknown as Record<string, unknown> }
    }
    if (tool === 'workspace.list_checks' || tool === 'workspace.run_check') {
      if (!this.options.workspaceChecks) throw new AgentToolError('WORKSPACE_CHECKS_UNAVAILABLE', 'Project checks are unavailable')
      await execution?.assertTaskActive?.()
      if (task.input.workspaceStage9 === true) return { result: await this.options.workspaceDrafts!.checks.execute(task, tool, args, operationId, execution) }
      return { result: await this.options.workspaceChecks.execute(task, tool, args, operationId, execution) }
    }
    if (tool === 'workspace.inspect_path' || tool === 'workspace.move_path' || tool === 'workspace.delete_path') {
      if (!this.options.workspaceDrafts) throw new AgentToolError('WORKSPACE_DRAFT_UNAVAILABLE', 'Private task path operations are unavailable')
      return { result: await this.options.workspaceDrafts.pathOperations.execute(task, tool, args, operationId, execution) }
    }
    if (tool === 'artifact.publish') {
      await execution?.assertTaskActive?.()
      const publish = () => copyArtifact(task, args, operationId, this.options.mediaDir)
      const artifact = execution?.canCommit ? await execution.canCommit(publish) : await publish()
      return { result: { artifact } }
    }
    if (tool === 'media.read') {
      return readMedia(task, this.options.mediaDir, args, { link: this.options.linkFile })
    }
    if (tool === 'media.render') {
      return renderMedia(task, this.options.mediaDir, args, operationId, this.options.mediaRender)
    }
    if (tool === 'canvas.create_results') {
      if (task.input.workspaceStage7) await execution?.assertTaskActive?.()
      requireDeliverableResults(task, args)
      return execution?.canCommit ? execution.canCommit(() => createResults(task, args, operationId, this.options)) : createResults(task, args, operationId, this.options)
    }
    if (tool === 'canvas.read_selected') {
      return { result: { items: structuredClone(Array.isArray(task.inputs) ? task.inputs : []) } }
    }
    if (tool === 'workspace.list_board') {
      await execution?.assertTaskActive?.()
      if (task.projectRef.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Board overview is available only to the local project')
      const loaded = await loadProjectSnapshot(task.projectRef.id)
      return { result: summarizeBoardSnapshot(loaded?.snapshot ?? null, loaded?.revision ?? 0, task.inputs, args) }
    }
    if (tool === 'workspace.list_models') {
      await execution?.assertTaskActive?.()
      return { result: summarizeModelCatalog(args) }
    }
    if (tool === 'workspace.list_macros') {
      await execution?.assertTaskActive?.()
      if (task.projectRef.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Saved macros overview is available only to the local project')
      const macros = await workflowStore.listMacros()
      return { result: summarizeMacros(macros, args) }
    }
    if (tool === 'llm.request') {
      if (!this.options.llm) throw new AgentToolError('LLM_UNAVAILABLE', 'LLM broker is not configured in this Host')
      await this.assertWorkspaceBinding(task)
      return this.options.llm.execute(task, rawArguments, operationId)
    }
    if (tool === 'generation.quote') {
      if (!this.options.generation) throw new AgentToolError('GENERATION_UNAVAILABLE', 'Generation broker is not configured in this Host')
      return this.options.generation.quote(task, rawArguments, operationId)
    }
    if (tool === 'generation.request') {
      if (!this.options.generation) throw new AgentToolError('GENERATION_UNAVAILABLE', 'Generation broker is not configured in this Host')
      await this.assertWorkspaceBinding(task)
      return this.options.generation.execute(task, rawArguments, operationId)
    }
    if (tool === 'workspace.list' || tool === 'workspace.search' || tool === 'workspace.read_text'
      || tool === 'workspace.create_directory' || tool === 'workspace.write_text' || tool === 'workspace.patch_text') {
      await execution?.assertTaskActive?.()
      if (task.projectRef.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Workspace tools are available only to the local project')
      if (!task.workspaceBinding) throw new AgentToolError('WORKSPACE_BINDING_REQUIRED', 'This task has no pinned local workspace folder')
      if (!this.options.workspaceFiles) throw new AgentToolError('WORKSPACE_UNAVAILABLE', 'Workspace file tools are not configured')
      const result = await this.options.workspaceFiles.execute(
        task.projectRef.id,
        tool,
        rawArguments as Record<string, unknown>,
        operationId,
        task.workspaceBinding,
        execution,
      )
      return { result }
    }
    throw new AgentToolError('UNSUPPORTED_TOOL', 'Tool ' + tool + ' is not yet supported by the local Host')
  }
}
