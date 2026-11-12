import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { CATALOG } from './catalog.js'
import { config } from './config.js'
import {
  buildPromptChatContext,
  estimateChatRequestCost,
  estimateChatTokens,
} from './promptChatContext.js'
import {
  applyCompactionCheckpoint,
  buildCompactionPrompt,
  parseCompactionResponse,
  shouldCompact,
} from './promptChatCompaction.js'
import { loadBoardMemoryForProject, formatBoardMemoryForContext } from './boardMemory.js'
import { parsePromptChatResponse } from './promptChatResponse.js'
import { isWorkspaceReport } from '../../packages/prompt-chat/fileTask.js'
import { PromptChatRepository } from './promptChatStorage.js'
import { readAssistantRules } from '../../packages/assistant-rules/readRules.js'
import { ASSISTANT_MAX_OUTPUT_TOKENS } from '../../packages/assistant-rules/contract.js'
import type { Job, JobTarget } from './jobs.js'
import type { IncomingRef } from './refs.js'
import { activeAssistantContext } from './assistants.js'
import { loadProjectContext, loadFolderContext, projectSourcesAvailable } from './projectContext.js'
import { CHAT_PREPARATION, ChatPreparationError, resolveChatPreparation, saveChatPreparation, type WithChatPreparation } from './promptChatPreparation.js'
import { personalMemory } from './personalMemory.js'
import { rememberProjectTurn } from './projectMemory.js'
import { projectMemoryInstruction } from '../../packages/project-memory/contract.js'
import { buildAssistantKnowledge } from '../../packages/assistant-knowledge/retrieval.js'
import { generationTarget, generationGuide, GenerationContractError } from '../../packages/assistant-generation/contract.js'
import { effectiveCatalogPreset } from './modelRefLimits.js'
import { validateModelParams } from './modelParams.js'
import { logError, logNote } from './log.js'
import { CHAT_MEMORY_MAX_OUTPUT_TOKENS } from '../../packages/prompt-chat/memory.js'
import { MEDIA_ANALYSIS_MAX_TOKENS, planMediaReview, mediaReviewSummary, mediaReportsReserve, reuseMediaObservations } from '../../packages/project-context/media.js'
import { withBoardContext } from '../../packages/project-context/board.js'
import type {
  PromptChatAttachment,
  PromptChatEstimate,
  PromptChatMessageV2,
} from './promptChatTypes.js'

export function promptChatInstructions(): string {
  return readAssistantRules()
}

const defaultRootDir = path.join(path.dirname(config.projectFile), 'prompt-chats')
export const promptChatRepository = new PromptChatRepository({
  rootDir: defaultRootDir,
  now: Date.now,
  id: randomUUID,
})

function requireChatTarget(job: Job): Extract<JobTarget, { kind: 'prompt-chat' }> {
  if (job.target?.kind !== 'prompt-chat') throw new Error('prompt-chat: job has no target chat')
  return job.target
}

function requireCompactionTarget(job: Job): Extract<JobTarget, { kind: 'prompt-chat-compaction' }> {
  if (job.target?.kind !== 'prompt-chat-compaction') {
    throw new Error('prompt-chat: job has no target compaction')
  }
  return job.target
}

function attachmentRefs(attachments: PromptChatAttachment[]): IncomingRef[] {
  return attachments.flatMap((attachment): IncomingRef[] => {
    if (attachment.kind === 'text' && attachment.text?.trim()) {
      return [{ kind: 'text', text: attachment.text.trim() }]
    }
    if ((attachment.kind === 'image' || attachment.kind === 'video') && attachment.src) {
      return [{
        kind: attachment.kind,
        src: attachment.src,
        ...(attachment.width !== undefined ? { width: attachment.width } : {}),
        ...(attachment.height !== undefined ? { height: attachment.height } : {}),
      }]
    }
    return []
  })
}

function textModel(modelId: string) {
  const model = CATALOG.find((item) => item.id === modelId && item.kind === 'text')
  if (!model) throw new Error('prompt-chat: text model not found')
  return model
}

function promptKnowledge(text: string, attachments: PromptChatAttachment[], model: ReturnType<typeof textModel>, mandatory: string): string {
  const remainingTokens = Math.max(0, (model.contextWindowTokens ?? 20_000)
    - ASSISTANT_MAX_OUTPUT_TOKENS - estimateChatTokens(mandatory) - 1_000)
  return buildAssistantKnowledge(text, { imageReferenceCount: attachments.filter(ref => ref.kind === 'image').length,
    maxChars: remainingTokens }).text // one character per remaining token is a conservative optional-advice budget
}

export async function preparePromptChatJob(
  repository: PromptChatRepository,
  job: Job,
  boardMemoryLoader: typeof loadBoardMemoryForProject = loadBoardMemoryForProject,
): Promise<{ prompt: string; refs: IncomingRef[]; estimatedInputTokens: number }> {
  const target = requireChatTarget(job)
  if (target.preparation) {
    if (target.preparation.version !== 1 || target.preparation.modelId !== job.model) throw new Error('The prepared Assistant context does not match this job')
    return { prompt: target.preparation.prompt, refs: structuredClone(target.preparation.refs), estimatedInputTokens: target.preparation.estimatedInputTokens }
  }
  const [messages, context, boardMemory] = await Promise.all([
    repository.loadAll(target.projectId, target.conversationId),
    repository.loadContext(target.projectId, target.conversationId),
    target.boardMemoryEnabled === false
      ? Promise.resolve(null)
      : boardMemoryLoader(target.projectId).catch(() => null),
  ])
  const requestIndex = messages.findIndex((message) => message.id === target.requestMessageId)
  if (requestIndex < 0) throw new Error('prompt-chat: original message not found')
  const request = messages[requestIndex]
  if (request.role !== 'user') throw new Error('prompt-chat: original message has invalid role')
  const model = textModel(job.model ?? '')
  const boardMemoryText = boardMemory ? formatBoardMemoryForContext(boardMemory) : undefined
  const built = buildPromptChatContext({
    messages,
    checkpoint: context,
    throughMessageId: request.id,
    model,
    boardMemory: boardMemoryText,
  })
  const rules = promptChatInstructions()
  const knowledge = promptKnowledge(request.text, request.attachments ?? [], model, rules + built.prompt)
  const prompt = `${rules}\n${knowledge}\n\n${built.prompt}`
  return {
    prompt,
    refs: attachmentRefs(request.attachments ?? []),
    estimatedInputTokens: estimateChatTokens(prompt),
  }
}

/**
 * Build the bounded text handed to the local workspace assistant.  Workspace
 * mode intentionally skips project/folder context (the child gets selective
 * file tools instead), but it still needs the same conversation continuity,
 * assistant rules, and active profile as ordinary prompt chat.
 */
export async function prepareWorkspacePromptChatInstruction(
  repository: PromptChatRepository,
  input: Pick<Extract<JobTarget, { kind: 'prompt-chat' }>, 'projectId' | 'conversationId' | 'requestMessageId'> & { modelId: string },
): Promise<string> {
  const [messages, context, active] = await Promise.all([
    repository.loadAll(input.projectId, input.conversationId),
    repository.loadContext(input.projectId, input.conversationId),
    activeAssistantContext().catch(() => null),
  ])
  const request = messages.find((message) => message.id === input.requestMessageId)
  if (!request || request.role !== 'user') throw new Error('prompt-chat: original workspace request was not found')
  const model = textModel(input.modelId)
  const built = buildPromptChatContext({
    messages,
    checkpoint: context,
    throughMessageId: request.id,
    model,
  })
  const rawRules = promptChatInstructions()
  // The shared rules document is intentionally detailed and can exceed the
  // 16k Host instruction envelope by itself.  Keep its leading contract
  // section, then reserve room for the active profile and recent history.
  const rules = rawRules.length > 6_000
    ? `${rawRules.slice(0, 5_850)}\n[Remaining assistant rules omitted for this bounded workspace turn.]`
    : rawRules
  const rawProfile = active?.systemPrompt?.trim() ?? ''
  const profile = rawProfile
    ? `\n\nActive assistant profile:\n${rawProfile.slice(0, 3_000)}${rawProfile.length > 3_000 ? '\n[Profile truncated.]' : ''}`
    : ''
  const prefix = `${rules}${profile}\n\n`
  // AgentHost bounds task instructions at 16k chars.  Keep the rules/profile
  // and the newest conversation tail, with an explicit marker when older
  // messages were dropped.  This avoids a whole-folder scan while preserving
  // follow-up context such as “save that summary”.
  const maxChars = 15_800
  const available = Math.max(512, maxChars - prefix.length)
  const history = built.prompt.length > available
    ? `[Earlier conversation omitted for the bounded workspace turn]\n${built.prompt.slice(-(available - 70))}`
    : built.prompt
  return `${prefix}${history}`.slice(0, 16_000)
}

export async function estimatePromptChatTurn(
  repository: PromptChatRepository,
  projectId: string,
  conversationId: string,
  modelId: string,
  text: string,
  attachments: PromptChatAttachment[],
  boardMemoryEnabled = true,
  boardMemoryLoader: typeof loadBoardMemoryForProject = loadBoardMemoryForProject,
  options: {
    enabled?: boolean
    projectMemoryEnabled?: boolean
    contextHash?: string
    projectLoader?: typeof loadProjectContext
    profileLoader?: typeof activeAssistantContext
    sourcesAvailable?: typeof projectSourcesAvailable
    generationTarget?: unknown
  } = {},
): Promise<PromptChatEstimate & WithChatPreparation> {
  const projectContextEnabled = options.enabled === true
  const projectMemoryEnabled = projectContextEnabled && boardMemoryEnabled && options.projectMemoryEnabled === true
  const contextHash = options.contextHash
  const projectContextLoader = options.projectLoader ?? loadProjectContext
  const active = projectContextEnabled ? await (options.profileLoader ?? activeAssistantContext)() : null
  const profile = JSON.stringify(active)
  let selectedGeneration: ReturnType<typeof generationTarget>
  let modelGuide = ''
  try {
    selectedGeneration = generationTarget(options.generationTarget)
    if (selectedGeneration && !projectContextEnabled) throw Error('Generation model context must be prepared before sending. Refresh the Assistant.')
    if (selectedGeneration) {
      const choice = selectedGeneration
      const selected = CATALOG.find(item => item.id === choice.modelId && item.kind === choice.kind)
      if (!selected) throw Error('The selected generation model is unavailable. Refresh the catalog.')
      const refs = attachmentRefs(attachments)
      const resolved = effectiveCatalogPreset(selected.id, selectedGeneration.kind, refs) ?? selected
      if (!validateModelParams(selected.id, selectedGeneration.kind, refs, selectedGeneration.params)) throw Error('Generation settings do not match the selected model. Review its settings.')
      modelGuide = generationGuide(selectedGeneration, { ...resolved, params: resolved.params ?? [] }, attachments.map(ref => ref.kind))
    }
  } catch (error) { throw new GenerationContractError((error as Error).message) }
  const binding = { projectId, conversationId, modelId, text, attachments, boardMemoryEnabled, projectContextEnabled, ...(projectMemoryEnabled ? { projectMemoryEnabled: true } : {}), ...(selectedGeneration ? { generationTarget: selectedGeneration, generationContract: modelGuide } : {}) }
  if (contextHash && projectContextEnabled) {
    const prepared = resolveChatPreparation(contextHash, binding, profile)
    if (!await (options.sourcesAvailable ?? projectSourcesAvailable)(projectId, prepared.sources)) throw new ChatPreparationError()
    const model = textModel(prepared.modelId)
    return {
      modelId: prepared.modelId, inputTokens: prepared.estimatedInputTokens, outputTokens: ASSISTANT_MAX_OUTPUT_TOKENS,
      costUsd: prepared.mediaCostUsd ?? estimateChatRequestCost(model, prepared.estimatedInputTokens, ASSISTANT_MAX_OUTPUT_TOKENS), requiresConfirmation: Boolean(prepared.mediaReview),
      ...(prepared.mediaReview ? { mediaReview: mediaReviewSummary(prepared.mediaReview, CATALOG) } : {}),
      contextHealth: 'ready', boardMemoryEnabled, contextHash: prepared.contextHash,
      contextSources: prepared.sources, [CHAT_PREPARATION]: prepared,
    }
  }
  const [messages, context, boardMemory, loadedProjectContext] = await Promise.all([
    repository.loadAll(projectId, conversationId),
    repository.loadContext(projectId, conversationId),
    boardMemoryEnabled === false
      ? Promise.resolve(null)
      : boardMemoryLoader(projectId).catch(() => null),
    projectContextEnabled && boardMemoryEnabled ? projectContextLoader(projectId, text)
      : projectContextEnabled && projectContextLoader === loadProjectContext ? loadFolderContext(projectId, text) : Promise.resolve({ text: '', sources: [] }),
  ])
  let projectContext = loadedProjectContext
  if ('folderMedia' in projectContext && projectContext.folderMedia?.length) {
    const finished = (history: PromptChatMessageV2[]) => history.filter(message => message.role === 'assistant' && message.status === 'done' && message.contextSources?.length).reverse().map(message => message.contextSources!)
    const snapshots = finished(messages)
    projectContext = reuseMediaObservations(loadedProjectContext, snapshots, text)
    if (projectContext.folderMedia?.length && boardMemoryEnabled) {
      const index = await repository.list(projectId)
      for (const chat of [...index.conversations].sort((a, b) => b.updatedAt - a.updatedAt).filter(chat => chat.id !== conversationId).slice(0, 8)) {
        snapshots.push(...finished(await repository.loadAll(projectId, chat.id).catch(() => [])))
      }
      projectContext = reuseMediaObservations(loadedProjectContext, snapshots, text)
    }
  }
  const current: PromptChatMessageV2 = {
    id: 'estimate-current',
    role: 'user',
    text,
    createdAt: Date.now(),
    attachments: structuredClone(attachments),
  }
  const model = textModel(active?.modelId ?? modelId)
  if (projectContextEnabled && boardMemory?.inventory) {
    projectContext = withBoardContext(projectContext, boardMemory.inventory.items, text,
      attachments.map(attachment => attachment.shapeId), boardMemory.inventory.pending, undefined,
      messages.flatMap(message => (message.attachments ?? []).map(attachment => attachment.shapeId)))
  }
  const boardMemoryText = [boardMemory ? formatBoardMemoryForContext(boardMemory) : '', projectContext.text].filter(Boolean).join('\n\n') || undefined
  const built = buildPromptChatContext({
    messages: [...messages, current],
    checkpoint: context,
    throughMessageId: current.id,
    model,
    boardMemory: boardMemoryText,
  })
  const rules = `${promptChatInstructions()}\n${projectMemoryInstruction(projectMemoryEnabled)}\n${modelGuide}`
  const knowledge = promptKnowledge(text, attachments, model, rules + built.prompt + (active?.systemPrompt ?? ''))
  const prompt = `${rules}\n${knowledge}\n\n${built.prompt}`
  const inputTokens = estimateChatTokens(active?.systemPrompt ? `${active.systemPrompt}\n${prompt}` : prompt)
  const outputTokens = ASSISTANT_MAX_OUTPUT_TOKENS
  const mediaReview = planMediaReview('folderMedia' in projectContext ? projectContext.folderMedia ?? [] : [], model.id, CATALOG)
  if (mediaReview && 'reusedReports' in projectContext) mediaReview.reused = projectContext.reusedReports
  if (mediaReview && 'folderTotalFiles' in projectContext) mediaReview.coverage = { totalFiles: projectContext.folderTotalFiles ?? 0, unprocessedFiles: projectContext.folderUnprocessedFiles ?? 0 }
  const finalInputTokens = inputTokens + (mediaReview ? estimateChatTokens('я'.repeat(mediaReportsReserve(mediaReview))) + 2000 : 0)
    + attachments.filter(ref => ref.kind === 'image').length * 16_384
  if (finalInputTokens + outputTokens > (model.contextWindowTokens ?? 20_000)) throw new Error('Project media reports exceed the selected model context. Choose a larger-context model or a smaller folder.')
  const mediaCostUsd = mediaReview ? mediaReview.batches.reduce((cost, batch) => {
    const analyzer = textModel(batch.modelId)
    const value = estimateChatRequestCost(analyzer, analyzer.contextWindowTokens ?? 1_000_000, MEDIA_ANALYSIS_MAX_TOKENS)
    if (value === null) throw new Error('Project media analysis price is unavailable')
    return cost + value
  }, estimateChatRequestCost(model, finalInputTokens, outputTokens) ?? 0) : undefined
  const prepared = projectContextEnabled ? saveChatPreparation(binding, profile, {
    version: 1, prompt, refs: attachmentRefs(attachments), modelId: model.id,
    ...(active?.systemPrompt ? { systemPrompt: active.systemPrompt } : {}), estimatedInputTokens: inputTokens, sources: projectContext.sources,
    personalMemoryEnabled: 'personalMemoryEnabled' in projectContext && projectContext.personalMemoryEnabled === true,
    projectMemoryEnabled,
    ...(mediaReview ? { mediaReview, mediaCostUsd } : {}),
  }) : null
  return {
    modelId: model.id,
    inputTokens,
    outputTokens,
    costUsd: mediaCostUsd ?? estimateChatRequestCost(model, inputTokens, outputTokens),
    requiresConfirmation: Boolean(mediaReview),
    ...(mediaReview ? { mediaReview: mediaReviewSummary(mediaReview, CATALOG) } : {}),
    contextHealth: built.contextHealth,
    boardMemoryEnabled,
    ...(prepared ? { contextSources: prepared.sources, contextHash: prepared.contextHash, [CHAT_PREPARATION]: prepared } : {}),
  }
}


export async function finalizePromptChatJob(
  repository: PromptChatRepository,
  job: Job,
): Promise<void> {
  const target = requireChatTarget(job)
  const [responseMessage, requestMessage, meta] = await Promise.all([
    repository.findMessage(target.projectId, target.conversationId, target.responseMessageId),
    repository.findMessage(target.projectId, target.conversationId, target.requestMessageId),
    repository.loadMeta(target.projectId, target.conversationId),
  ])
  if (!responseMessage) throw new Error('prompt-chat: expected response was not found')
  if (!requestMessage) throw new Error('prompt-chat: original message not found')

  let replacement: PromptChatMessageV2
  if (job.status === 'done' && typeof job.result?.text === 'string') {
    const parsed = parsePromptChatResponse(job.result.text, (requestMessage.attachments?.length ?? 0) > 0)
    const fileReport = isWorkspaceReport(responseMessage) || Boolean(job.workspaceAgentTaskId || target.workspaceAgentTaskId)
    replacement = {
      ...responseMessage,
      status: 'done',
      progressText: undefined,
      error: undefined,
      projectMemoryFailed: undefined,
      reply: parsed.reply,
      prompts: fileReport ? [] : parsed.prompts,
      referenceNotes: parsed.referenceNotes,
      ...(fileReport ? { actions: [] } : parsed.actions?.length ? { actions: parsed.actions } : {}),
      ...(target.preparation?.mediaReview ? { contextSources: target.preparation.sources } : {}),
      modelId: job.model ?? responseMessage.modelId ?? null,
      ...(job.workspaceAgentTaskId ? {
        workspaceAgent: true,
        agentTaskId: job.workspaceAgentTaskId,
        ...(Array.isArray(job.result.workspaceOperations) ? { workspaceOperations: job.result.workspaceOperations as PromptChatMessageV2['workspaceOperations'] } : {}),
      } : {}),
    }
  } else {
    replacement = {
      ...responseMessage,
      status: job.cancelled || job.error === 'Cancelled' || job.error === 'отменено' ? 'cancelled' : 'error',
      progressText: undefined,
      error: job.error || 'Response not received',
      ...(job.workspaceAgentTaskId ? {
        workspaceAgent: true,
        agentTaskId: job.workspaceAgentTaskId,
        ...(Array.isArray(job.result?.workspaceOperations) ? { workspaceOperations: job.result.workspaceOperations as PromptChatMessageV2['workspaceOperations'] } : {}),
      } : {}),
    }
  }
  await repository.replaceMessage(target.projectId, target.conversationId, replacement)
  if (replacement.status === 'done' && requestMessage.role === 'user' && target.boardMemoryEnabled !== false
    && target.preparation?.projectMemoryEnabled && await repository.getBoardMemoryEnabled(target.projectId)) {
    try {
      await rememberProjectTurn({ projectId: target.projectId, conversationId: target.conversationId,
        requestMessageId: requestMessage.id, userText: requestMessage.text, response: job.result!.text!,
        at: requestMessage.createdAt, sources: target.preparation.sources })
    } catch (error) {
      logError('project-memory', error)
      replacement.projectMemoryFailed = true
      await repository.replaceMessage(target.projectId, target.conversationId, replacement)
    }
  }
  if (replacement.status === 'done' && requestMessage.role === 'user' && target.boardMemoryEnabled !== false
    && target.preparation?.personalMemoryEnabled) {
    try {
      await personalMemory.remember({
        projectId: target.projectId, conversationId: target.conversationId, requestMessageId: requestMessage.id,
        title: meta.title, userText: requestMessage.text,
        reply: JSON.stringify({ reply: replacement.reply, prompts: replacement.prompts }), createdAt: replacement.createdAt,
      })
    } catch (error) { logError('personal-memory', error) }
  }
  if (meta.activeJobIds.includes(job.id)) {
    await repository.patchMeta(target.projectId, target.conversationId, {
      activeJobIds: meta.activeJobIds.filter((id) => id !== job.id),
    })
  }
}

export async function prepareCompactionJob(
  repository: PromptChatRepository,
  job: Job,
): Promise<{ prompt: string; refs: IncomingRef[]; estimatedInputTokens: number }> {
  const target = requireCompactionTarget(job)
  const [messages, context] = await Promise.all([
    repository.loadAll(target.projectId, target.conversationId),
    repository.loadContext(target.projectId, target.conversationId),
  ])
  const throughIndex = messages.findIndex((message) => message.id === target.throughMessageId)
  if (throughIndex < 0) throw new Error('prompt-chat: boundary compaction not found')
  let fromIndex = 0
  if (target.fromMessageId) {
    fromIndex = messages.findIndex((message) => message.id === target.fromMessageId)
    if (fromIndex < 0 || fromIndex > throughIndex) throw new Error('prompt-chat: invalid range compaction')
  } else if (context.summaryThroughMessageId) {
    const summaryIndex = messages.findIndex((message) => message.id === context.summaryThroughMessageId)
    if (summaryIndex >= 0) fromIndex = summaryIndex + 1
  }
  const prompt = buildCompactionPrompt(context.summary, messages.slice(fromIndex, throughIndex + 1))
  return { prompt, refs: [], estimatedInputTokens: estimateChatTokens(prompt) }
}

export async function finalizeCompactionJob(
  repository: PromptChatRepository,
  job: Job,
): Promise<void> {
  const target = requireCompactionTarget(job)
  if (job.status === 'done' && typeof job.result?.text === 'string') {
    try { await applyCompactionCheckpoint(repository, {
      jobId: job.id,
      projectId: target.projectId,
      conversationId: target.conversationId,
      fromMessageId: target.fromMessageId,
      throughMessageId: target.throughMessageId,
      expectedContextRevision: target.contextRevision,
      createdAt: job.finishedAt ?? Date.now(),
      modelId: job.model ?? 'qwen',
    }, parseCompactionResponse(job.result.text)) } catch (error) {
      const context = await repository.loadContext(target.projectId, target.conversationId)
      if (context.revision === target.contextRevision) await repository.replaceContext(target.projectId, target.conversationId, context.revision, {
        ...context, revision: context.revision + 1,
        compaction: { ...context.compaction, status: 'error', jobId: job.id, error: error instanceof Error ? error.message : 'Could not apply saved chat memory' },
      })
      throw error
    }
    logNote('chat-memory', `Applied saved result ${job.id}; provider ${job.falRequestId ?? 'none'}`)
    return
  }

  const context = await repository.loadContext(target.projectId, target.conversationId)
  if (context.revision !== target.contextRevision) return
  await repository.replaceContext(
    target.projectId,
    target.conversationId,
    context.revision,
    {
      ...context,
      revision: context.revision + 1,
      compaction: {
        ...context.compaction,
        status: 'error',
        jobId: job.id,
        error: job.error || 'Could not refresh memory',
      },
    },
  )
}

export interface CompactionJobDescriptor {
  id: string
  prompt: string
  model: string
  modelSnapshot: import('../../packages/model-catalog/catalog.js').CatalogModel
  target: Extract<JobTarget, { kind: 'prompt-chat-compaction' }>
  internal: true
}

export async function schedulePromptChatCompaction(
  repository: PromptChatRepository,
  sourceJob: Job,
  options: {
    confirmCostAboveUsd: number
    reserveId: () => string
    createJob: (descriptor: CompactionJobDescriptor) => Promise<void>
    force?: boolean
    confirmedCostUsd?: number
    confirmedModelId?: string
  },
): Promise<'skipped' | 'confirmation-required' | 'queued'> {
  const sourceTarget = requireChatTarget(sourceJob)
  const [messages, context] = await Promise.all([
    repository.loadAll(sourceTarget.projectId, sourceTarget.conversationId),
    repository.loadContext(sourceTarget.projectId, sourceTarget.conversationId),
  ])
  if (context.compaction.status === 'queued' || context.compaction.status === 'running') return 'skipped'
  if (!options.force && context.compaction.status !== 'idle') return 'skipped'
  const summaryIndex = context.summaryThroughMessageId
    ? messages.findIndex((message) => message.id === context.summaryThroughMessageId)
    : -1
  const completed = messages.slice(Math.max(0, summaryIndex + 1)).filter((message) => (
    message.role === 'user' || (message.role === 'assistant' && message.status === 'done')
  ))
  const prompt = buildCompactionPrompt(context.summary, completed)
  const recentTokens = estimateChatTokens(prompt)
  if (!options.force && !shouldCompact({
    completedSinceCheckpoint: completed.length,
    recentTokens,
  })) return 'skipped'
  const model = textModel(sourceJob.model ?? (await repository.loadMeta(sourceTarget.projectId, sourceTarget.conversationId)).selectedModelId)
  if (recentTokens + CHAT_MEMORY_MAX_OUTPUT_TOKENS > (model.contextWindowTokens ?? 20_000)) throw new Error('Chat memory exceeds the selected model context. Choose a larger-context chat model.')
  const estimatedCostUsd = estimateChatRequestCost(model, recentTokens, CHAT_MEMORY_MAX_OUTPUT_TOKENS)
  if (estimatedCostUsd === null) throw new Error('The selected chat model has no verified memory price')
  if (
    estimatedCostUsd > 0
    && estimatedCostUsd >= options.confirmCostAboveUsd
    && !(options.confirmedModelId === model.id && typeof options.confirmedCostUsd === 'number' && options.confirmedCostUsd >= estimatedCostUsd)
  ) {
    await repository.replaceContext(
      sourceTarget.projectId,
      sourceTarget.conversationId,
      context.revision,
      {
        ...context,
        revision: context.revision + 1,
        compaction: {
          status: 'confirmation-required',
          modelId: model.id,
          estimatedCostUsd,
        },
      },
    )
    return 'confirmation-required'
  }

  const first = completed[0]
  const last = completed.at(-1)
  if (!first || !last) return 'skipped'
  const id = options.reserveId()
  const target: Extract<JobTarget, { kind: 'prompt-chat-compaction' }> = {
    kind: 'prompt-chat-compaction',
    projectId: sourceTarget.projectId,
    conversationId: sourceTarget.conversationId,
    fromMessageId: first.id,
    throughMessageId: last.id,
    contextRevision: context.revision + 1,
  }
  await repository.replaceContext(
    sourceTarget.projectId,
    sourceTarget.conversationId,
    context.revision,
    {
      ...context,
      revision: context.revision + 1,
      compaction: {
        status: 'queued',
        modelId: model.id,
        jobId: id,
        estimatedCostUsd,
      },
    },
  )
  try {
    await options.createJob({
      id,
      prompt: 'Updating chat memory',
      model: model.id,
      modelSnapshot: structuredClone(model),
      target,
      internal: true,
    })
  } catch (error) {
    const queued = await repository.loadContext(sourceTarget.projectId, sourceTarget.conversationId)
    if (queued.revision === target.contextRevision) {
      await repository.replaceContext(
        sourceTarget.projectId,
        sourceTarget.conversationId,
        queued.revision,
        {
          ...queued,
          revision: queued.revision + 1,
          compaction: { status: 'error', error: 'Could not create the memory job' },
        },
      )
    }
    throw error
  }
  logNote('chat-memory', `Queued ${id} on ${model.id}; cost cap $${estimatedCostUsd.toFixed(6)}`)
  return 'queued'
}
