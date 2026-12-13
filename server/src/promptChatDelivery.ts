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
import { parseWorkspaceScenarioGeneration } from '../../packages/prompt-chat/scenarioGeneration.js'
import { characterStageForActions, isBoardReference, parseAssistantActions, type AssistantAction } from '../../packages/prompt-chat/actions.js'
import { PromptChatRepository } from './promptChatStorage.js'
import { readAssistantRules } from '../../packages/assistant-rules/readRules.js'
import { assistantMaxOutputTokens } from '../../packages/assistant-rules/contract.js'
import type { Job, JobTarget } from './jobs.js'
import type { IncomingRef } from './refs.js'
import { activeAssistantContext } from './assistants.js'
import { loadProjectContext, projectSourcesAvailable } from './projectContext.js'
import { CHAT_PREPARATION, ChatPreparationError, resolveChatPreparation, saveChatPreparation, type WithChatPreparation } from './promptChatPreparation.js'
import { personalMemory } from './personalMemory.js'
import { rememberProjectTurn } from './projectMemory.js'
import { projectMemoryInstruction } from '../../packages/project-memory/contract.js'
import { buildAssistantKnowledge } from '../../packages/assistant-knowledge/retrieval.js'
import { resolveActivePromptBaseSnapshot, type LivePromptBaseSnapshot } from '../../packages/assistant-knowledge/livePromptBase.js'
import { generationTarget, generationGuide, GenerationContractError } from '../../packages/assistant-generation/contract.js'
import { effectiveCatalogPreset } from './modelRefLimits.js'
import { validateModelParams } from './modelParams.js'
import { logError, logNote } from './log.js'
import { CHAT_MEMORY_MAX_OUTPUT_TOKENS } from '../../packages/prompt-chat/memory.js'
import { MEDIA_ANALYSIS_MAX_TOKENS, TEXT_REVIEW_CHARS, planMediaReview, mediaReviewSummary, mediaReportsReserve, reuseMediaObservations, type MediaBatch } from '../../packages/project-context/media.js'
import {
  asksForPaidMediaReview,
  hasExplicitOriginalConflict,
  isOriginalPreparationTurn,
  isProductGenerationAction,
  resolveOriginalAssets,
  toOriginalActionSelection,
  withOriginalSelection,
  type OriginalSelection,
} from '../../packages/project-context/originals.js'
import { withBoardContext } from '../../packages/project-context/board.js'
import type {
  AssistantEffort,
  AssistantMode,
  PromptChatAttachment,
  PromptChatEstimate,
  PromptChatMessageV2,
} from './promptChatTypes.js'

export function promptChatInstructions(): string {
  return readAssistantRules()
}

function applyModeAndEffortRules(
  baseRules: string,
  assistantMode: AssistantMode | undefined,
  effort: AssistantEffort | undefined,
  variant: 'chat' | 'workspace',
): string {
  let result = baseRules
  if (variant === 'chat') {
    if (assistantMode === 'plan') {
      result += '\n[COLLABORATION MODE: PLAN — READ-ONLY] Provide a structured plan and clear next-step recommendations only; do not emit generation-launching prompts.'
    }
    if (effort === 'low') {
      result += '\n[DEPTH PREFERENCE: FAST] Keep the answer concise and directly actionable.'
    } else if (effort === 'high') {
      result += '\n[DEPTH PREFERENCE: DEEP] Analyze thoroughly across context before answering.'
    }
    return result
  }
  if (assistantMode === 'plan') {
    result += '\n\n[COLLABORATION MODE: PLAN — READ-ONLY] Inspect only, outline a step-by-step plan, and include a reply action {"kind":"reply","title":"Run this plan","text":"Run this plan.","mode":"send"}.'
  }
  if (effort === 'low') {
    result += '\n\n[DEPTH PREFERENCE: FAST] Keep inspection bounded and reply concisely.'
  } else if (effort === 'high') {
    result += '\n\n[DEPTH PREFERENCE: DEEP] Inspect thoroughly across folder sources, board cards, and models before finalizing.'
  }
  return result
}

const defaultRootDir = path.join(path.dirname(config.projectFile), 'prompt-chats')
export const promptChatRepository = new PromptChatRepository({
  rootDir: defaultRootDir,
  now: Date.now,
  id: randomUUID,
  // Loaded lazily to avoid the runner -> delivery -> jobs initialization
  // cycle.  The repository uses this only to repair stale activeJobIds.
  jobExists: async id => Boolean((await import('./jobs.js')).jobs.get(id)),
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
    if ((attachment.kind === 'image' || attachment.kind === 'video' || attachment.kind === 'audio') && attachment.src) {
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

function estimatedMediaBatchInputTokens(batch: MediaBatch, analyzer: ReturnType<typeof textModel>): number {
  const overheadTokens = 2_500
  let estimated = overheadTokens
  if (batch.kind === 'text') {
    estimated += Math.ceil(Math.max(0, (batch.textEnd ?? TEXT_REVIEW_CHARS) - (batch.textStart ?? 0)) * 0.6)
  } else if (batch.kind === 'image') {
    estimated += batch.files.length * 2_000
  } else if (batch.kind === 'video') {
    const totalBytes = batch.files.reduce((sum, file) => sum + file.bytes, 0)
    estimated += Math.min(80_000, Math.max(16_000, Math.ceil((totalBytes / 1_024) * 1.5)))
  } else if (batch.kind === 'audio') {
    const totalBytes = batch.files.reduce((sum, file) => sum + file.bytes, 0)
    estimated += Math.min(32_000, Math.max(4_000, Math.ceil(totalBytes / 1_024)))
  }
  return Math.min(analyzer.contextWindowTokens ?? 1_000_000, estimated)
}

function promptKnowledge(
  text: string,
  attachments: PromptChatAttachment[],
  model: ReturnType<typeof textModel>,
  mandatory: string,
  options?: { modelId?: string; liveSnapshot?: LivePromptBaseSnapshot | null },
): string {
  const remainingTokens = Math.max(0, (model.contextWindowTokens ?? 20_000)
    - assistantMaxOutputTokens(model) - estimateChatTokens(mandatory) - 1_000)
  const live = options?.liveSnapshot !== undefined ? options.liveSnapshot : (resolveActivePromptBaseSnapshot()?.snapshot ?? null)
  return buildAssistantKnowledge(text, {
    imageReferenceCount: attachments.filter(ref => ref.kind === 'image').length,
    maxChars: remainingTokens,
    ...(options?.modelId ? { modelId: options.modelId } : {}),
    ...(live ? { liveCards: live.cards, liveRevision: live.revision } : {}),
  }).text // one character per remaining token is a conservative optional-advice budget
}

/** Attach the server-resolved product original only to cards that actually
 * request that product.  Heroine/location/keyframe cards stay untouched.  A
 * selected product card receives the exact immutable folder path; ambiguous
 * and not-found cards retain a visible status/question but lose arbitrary
 * folder refs so they cannot launch with a guessed package. */
function attachOriginalSelectionToActions(actions: AssistantAction[], selection: OriginalSelection): AssistantAction[] {
  const original = toOriginalActionSelection(selection)
  return actions.map(action => {
    if (action.kind !== 'prepare-generation') return action
    // Video cards animating an existing board frame must not force-inject a
    // packaging original unless the card explicitly names a folder reference.
    if (action.mediaKind === 'video' && action.references.some(isBoardReference) && !action.references.some(reference => !isBoardReference(reference))) {
      return action
    }
    if (!isProductGenerationAction(action, selection)) return action
    if (selection.status !== 'selected' || !selection.selected) {
      return {
        ...action,
        references: action.references.filter(reference => isBoardReference(reference)),
        original,
      }
    }
    const selected = selection.selected
    const hasExactReference = action.references.some(reference => !isBoardReference(reference) && reference.path === selected.path)
    const references = hasExactReference
      ? action.references
      : [...action.references, { path: selected.path, kind: 'image' as const, role: 'verified product original' }]
    return { ...action, references, original }
  })
}

function originalSelectionStillInFolder(selection: OriginalSelection, media: readonly {
  path: string
  checksum: string
  kind: string
  provenance?: { type?: string }
}[]): boolean {
  if (selection.status === 'not-found') return false
  const candidates = selection.status === 'selected' && selection.selected ? [selection.selected] : selection.candidates
  return candidates.length > 0 && candidates.every(asset => media.some(file => file.kind === 'image'
    && file.provenance?.type === 'pptx-embedded' && file.path === asset.path && file.checksum === asset.checksum))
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
  const systemPrompt = typeof job.params?.system_prompt === 'string' ? job.params.system_prompt : ''
  const baseRules = promptChatInstructions()
  const rules = applyModeAndEffortRules(baseRules, request.assistantMode, request.effort, 'chat')
  const knowledge = promptKnowledge(request.text, request.attachments ?? [], model, rules + built.prompt + systemPrompt, {
    modelId: request.generationTarget?.modelId,
  })
  const prompt = `${rules}\n${knowledge}\n\n${built.prompt}`
  return {
    prompt,
    refs: attachmentRefs(request.attachments ?? []),
    estimatedInputTokens: estimateChatTokens(systemPrompt ? `${systemPrompt}\n${prompt}` : prompt),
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
  profileLoader = activeAssistantContext,
): Promise<string> {
  const [messages, context, active] = await Promise.all([
    repository.loadAll(input.projectId, input.conversationId),
    repository.loadContext(input.projectId, input.conversationId),
    profileLoader().catch(() => null),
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
  // The bundled workspace package receives this instruction as its user-turn
  // context. Keep the completion contract here as well as in the shared rules:
  // this bounded reminder survives rule truncation and reinforces the bundle's
  // final-envelope contract for text-only folder answers.
  const workspaceCompletionGuidance = [
    'Workspace completion guidance: answer with the concrete result first and one explicit recommended next step when a useful follow-up remains.',
    'For a completed turn, optionally include 2–3 contextual reply actions in the final JSON; the first is the recommendation and each text must be a complete user message that can be sent as-is. Omit actions when there is no useful follow-up or the user explicitly closed the task. Reply actions are suggestions only: text-only permission never authorizes generation, spending or publication.',
    'For file-report tasks, actions must be kind reply only; never emit prepare-generation, import-folder or inspect-board actions. Use short paragraphs or lists, one timestamp/event per line, and backticks around filenames, paths and commands; do not bold or italicize a whole paragraph.',
    'Only say that a draft is ready for Apply, or that files/canvas changed, after a corresponding write, patch, staged operation or canvas result actually succeeded. A text-only answer or read/check task has no draft to apply; do not repeat draft boilerplate.',
    'Final JSON may use this shape: {"answer":"...","actions":[{"kind":"reply","title":"...","text":"...","mode":"send"}],"toolCalls":[]}. Keep actions bounded and omit the field when not useful.',
  ].join(' ')
  const modeNote = applyModeAndEffortRules('', request.assistantMode, request.effort, 'workspace')
  const prefix = `${rules}${profile}\n\n${workspaceCompletionGuidance}${modeNote}\n\n`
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
    folderContextEnabled?: boolean
    projectMemoryEnabled?: boolean
    contextHash?: string
    projectLoader?: typeof loadProjectContext
    profileLoader?: typeof activeAssistantContext
    sourcesAvailable?: typeof projectSourcesAvailable
    generationTarget?: unknown
    assistantMode?: AssistantMode
    effort?: AssistantEffort
    promptBaseDir?: string
  } = {},
): Promise<PromptChatEstimate & WithChatPreparation> {
  const projectContextEnabled = options.enabled === true
  const folderContextEnabled = options.folderContextEnabled !== false
  const projectMemoryEnabled = projectContextEnabled && boardMemoryEnabled && options.projectMemoryEnabled === true
  const contextHash = options.contextHash
  const assistantMode: AssistantMode = options.assistantMode === 'plan' ? 'plan' : 'act'
  const effort: AssistantEffort = options.effort === 'low' || options.effort === 'high' ? options.effort : 'medium'
  const projectContextLoader = options.projectLoader ?? loadProjectContext
  const active = await (options.profileLoader ?? activeAssistantContext)()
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
      const imagePairId = resolved.pairId ?? selected.pairId
      const videoPairId = resolved.videoPairId ?? selected.videoPairId
      const imagePair = imagePairId && imagePairId !== resolved.id
        ? CATALOG.find(item => item.id === imagePairId && item.kind === resolved.kind)
        : undefined
      const videoPair = videoPairId && videoPairId !== resolved.id
        ? CATALOG.find(item => item.id === videoPairId && item.kind === resolved.kind)
        : undefined
      modelGuide = generationGuide(
        selectedGeneration,
        { ...resolved, params: resolved.params ?? [] },
        attachments.map(ref => ref.kind),
        {
          ...(imagePair ? { imagePair: { ...imagePair, params: imagePair.params ?? [] } } : {}),
          ...(videoPair ? { videoPair: { ...videoPair, params: videoPair.params ?? [] } } : {}),
        },
      )
    }
  } catch (error) { throw new GenerationContractError((error as Error).message) }
  const livePromptBase = resolveActivePromptBaseSnapshot(options.promptBaseDir)?.snapshot ?? null
  const binding = {
    projectId,
    conversationId,
    modelId,
    text,
    attachments,
    boardMemoryEnabled,
    projectContextEnabled,
    ...(folderContextEnabled === false ? { folderContextEnabled: false } : {}),
    ...(projectMemoryEnabled ? { projectMemoryEnabled: true } : {}),
    ...(assistantMode === 'plan' ? { assistantMode: 'plan' as const } : {}),
    ...(effort !== 'medium' ? { effort } : {}),
    ...(selectedGeneration ? { generationTarget: selectedGeneration, generationContract: modelGuide } : {}),
    ...(livePromptBase ? { promptBaseRevision: livePromptBase.revision } : {}),
  }
  if (contextHash && projectContextEnabled) {
    const prepared = resolveChatPreparation(contextHash, binding, profile)
    if (!await (options.sourcesAvailable ?? projectSourcesAvailable)(projectId, prepared.sources)) throw new ChatPreparationError()
    const model = textModel(prepared.modelId)
    const outputTokens = assistantMaxOutputTokens(model)
    return {
      modelId: prepared.modelId, inputTokens: prepared.estimatedInputTokens, outputTokens,
      costUsd: prepared.mediaCostUsd ?? estimateChatRequestCost(model, prepared.estimatedInputTokens, outputTokens), requiresConfirmation: Boolean(prepared.mediaReview),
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
    projectContextEnabled && boardMemoryEnabled
      ? projectContextLoader(projectId, text, undefined, undefined, { includeFolder: folderContextEnabled })
      : Promise.resolve({ text: '', sources: [] }),
  ])
  let projectContext = loadedProjectContext
  if (!folderContextEnabled) {
    const nonFolderSources = projectContext.sources.filter(source => source.scope !== 'folder')
    if (nonFolderSources.length !== projectContext.sources.length || ('folderMedia' in projectContext && projectContext.folderMedia?.length)) {
      projectContext = {
        ...projectContext,
        sources: nonFolderSources,
        ...('folderMedia' in projectContext ? { folderMedia: [] } : {}),
      }
    }
  }
  // Embedded PPTX originals are source bytes, not media-review inputs. Resolve
  // their immutable candidates before report reuse so a normal brief/video
  // turn can name exact files without triggering paid visual analysis.
  const loadedOriginalMedia = folderContextEnabled && 'folderMedia' in projectContext ? projectContext.folderMedia ?? [] : []
  let originalSelection: OriginalSelection | undefined = projectContextEnabled && boardMemoryEnabled && folderContextEnabled
    && isOriginalPreparationTurn(text) && loadedOriginalMedia.length > 0
    ? resolveOriginalAssets(loadedOriginalMedia, text)
    : undefined
  if (folderContextEnabled && 'folderMedia' in projectContext && projectContext.folderMedia?.length) {
    const finished = (history: PromptChatMessageV2[]) => history.filter(message => message.role === 'assistant' && message.status === 'done' && message.contextSources?.length).reverse().map(message => message.contextSources!)
    const snapshots = finished(messages)
    projectContext = reuseMediaObservations(projectContext, snapshots, text)
    if (projectContext.folderMedia?.length && boardMemoryEnabled) {
      const index = await repository.list(projectId)
      for (const chat of [...index.conversations].sort((a, b) => b.updatedAt - a.updatedAt).filter(chat => chat.id !== conversationId).slice(0, 8)) {
        snapshots.push(...finished(await repository.loadAll(projectId, chat.id).catch(() => [])))
      }
      projectContext = reuseMediaObservations(projectContext, snapshots, text)
    }
  }
  // A short approval follows the previous assistant's source-only proposal.
  // Reuse only that persisted verified selection; a new descriptive request is
  // always resolved afresh and never inherits an unrelated image.
  const isShortApproval = /^(?:да|давай|yes|ok|okay|ок|бер[её]м|подходит|подтверждаю|делаем|дальше)(?:[\s,!.]*$)/iu.test(text.trim())
  let inheritedOriginalSelection = false
  if (!originalSelection && projectContextEnabled && boardMemoryEnabled && folderContextEnabled && isShortApproval) {
    // Inspect only the latest assistant turn. If it is unrelated (or lacks a
    // persisted selection), do not walk farther back into stale choices.
    const latestAssistantIndex = messages.map(message => message.role).lastIndexOf('assistant')
    const message = latestAssistantIndex >= 0 ? messages[latestAssistantIndex] : undefined
    const prior = latestAssistantIndex >= 0 ? messages.slice(0, latestAssistantIndex).reverse().find(item => item.role === 'user') : undefined
    if (message?.originalSelection && prior && isOriginalPreparationTurn(prior.text)) {
      originalSelection = message.originalSelection
      inheritedOriginalSelection = true
    }
  } else if (originalSelection?.status === 'ambiguous' && projectContextEnabled && boardMemoryEnabled) {
    const latestOriginalTurn = [...messages].reverse().find(message => message.role === 'assistant' && message.originalSelection !== undefined)
    const priorSelection = latestOriginalTurn?.originalSelection
    if (priorSelection?.status === 'selected' && priorSelection.selected
      && originalSelectionStillInFolder(priorSelection, loadedOriginalMedia)
      && !hasExplicitOriginalConflict(text, priorSelection.selected, originalSelection.candidates)) {
      originalSelection = { ...priorSelection, query: text.trim().slice(0, 500) }
      inheritedOriginalSelection = true
    }
  }
  if (inheritedOriginalSelection && originalSelection && !originalSelectionStillInFolder(originalSelection, loadedOriginalMedia)) {
    originalSelection = undefined
    inheritedOriginalSelection = false
  }
  if (originalSelection) projectContext = withOriginalSelection(projectContext, originalSelection)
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
  const baseRules = `${promptChatInstructions()}\n${projectMemoryInstruction(projectMemoryEnabled)}\n${modelGuide}`
  const rules = applyModeAndEffortRules(baseRules, assistantMode, effort, 'chat')
  const knowledge = promptKnowledge(text, attachments, model, rules + built.prompt + (active?.systemPrompt ?? ''), {
    modelId: selectedGeneration?.modelId,
    liveSnapshot: livePromptBase,
  })
  const prompt = `${rules}\n${knowledge}\n\n${built.prompt}`
  const inputTokens = estimateChatTokens(active?.systemPrompt ? `${active.systemPrompt}\n${prompt}` : prompt)
  const outputTokens = assistantMaxOutputTokens(model)
  // Preparation/generation from exact originals is free.  Keep the existing
  // paid review path for folders without verified originals and explicit
  // visual-analysis requests.
  const folderMedia = folderContextEnabled && 'folderMedia' in projectContext ? projectContext.folderMedia ?? [] : []
  const hasVerifiedPptxOriginal = loadedOriginalMedia.some(file => file.kind === 'image' && file.provenance?.type === 'pptx-embedded')
  const isStaleShortApproval = isShortApproval && !inheritedOriginalSelection
  // Non-visual studio/audio/text questions inside a PPTX folder must stay free
  // unless an explicit paid visual review was requested or a stale short
  // approval lacks an active original proposal.
  const freeOriginalPreparation = hasVerifiedPptxOriginal
    && !asksForPaidMediaReview(text)
    && !isStaleShortApproval
  const mediaReview = freeOriginalPreparation
    ? undefined
    : planMediaReview(folderMedia, model.id, CATALOG)
  if (mediaReview && 'reusedReports' in projectContext) mediaReview.reused = projectContext.reusedReports
  if (mediaReview && 'folderTotalFiles' in projectContext) mediaReview.coverage = { totalFiles: projectContext.folderTotalFiles ?? 0, unprocessedFiles: projectContext.folderUnprocessedFiles ?? 0 }
  const mediaTokens = attachments.reduce((sum, ref) => (
    sum + (ref.kind === 'video' ? 32_768 : ref.kind === 'image' ? 16_384 : ref.kind === 'audio' ? 8_192 : 0)
  ), 0)
  const finalInputTokens = inputTokens
    + (mediaReview ? estimateChatTokens('я'.repeat(mediaReportsReserve(mediaReview))) + 2000 : 0)
    + mediaTokens
  if (finalInputTokens + outputTokens > (model.contextWindowTokens ?? 20_000)) {
    if (!mediaReview && mediaTokens > 0) {
      const hasNonImageMedia = attachments.some((ref) => ref.kind === 'video' || ref.kind === 'audio')
      throw new Error(hasNonImageMedia
        ? 'Attached media exceeds the selected model context. Remove some attachments or choose a larger-context model.'
        : 'Attached images exceed the selected model context. Remove some attachments or choose a larger-context model.')
    }
    throw new Error('Project media reports exceed the selected model context. Choose a larger-context model or a smaller folder.')
  }
  const mediaCostUsd = mediaReview ? mediaReview.batches.reduce((cost, batch) => {
    const analyzer = textModel(batch.modelId)
    const value = estimateChatRequestCost(analyzer, estimatedMediaBatchInputTokens(batch, analyzer), MEDIA_ANALYSIS_MAX_TOKENS)
    if (value === null) throw new Error('Project media analysis price is unavailable')
    return cost + value
  }, estimateChatRequestCost(model, finalInputTokens, outputTokens) ?? 0) : undefined
  const prepared = projectContextEnabled ? saveChatPreparation(binding, profile, {
    version: 1, prompt, refs: attachmentRefs(attachments), modelId: model.id,
    ...(active?.systemPrompt ? { systemPrompt: active.systemPrompt } : {}), estimatedInputTokens: inputTokens, sources: projectContext.sources,
    personalMemoryEnabled: 'personalMemoryEnabled' in projectContext && projectContext.personalMemoryEnabled === true,
    projectMemoryEnabled,
    ...(originalSelection ? { originalSelection } : {}),
    ...(mediaReview ? { mediaReview, mediaCostUsd } : {}),
  }) : null
  return {
    modelId: model.id,
    inputTokens,
    outputTokens,
    costUsd: mediaCostUsd ?? estimateChatRequestCost(model, inputTokens + mediaTokens, outputTokens),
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
    const planModeOnly = requestMessage.assistantMode === 'plan' || responseMessage.assistantMode === 'plan'
    const scenarioGeneration = (job.workspaceAgentTaskId || target.workspaceAgentTaskId)
      ? parseWorkspaceScenarioGeneration(job.result.scenarioGeneration, responseMessage.generationTarget)
      : undefined
    const durableActions = parseAssistantActions(job.result?.actions)
    const workspaceActions = durableActions
      .filter((action) => action.kind === 'reply')
      .slice(0, 3)
    const parsedPlanActions = (parsed.actions ?? [])
      .filter((action) => action.kind === 'reply')
      .slice(0, 3)
    const actions = fileReport
      ? workspaceActions
      : planModeOnly
        ? parsedPlanActions
        : parsed.actions ?? []
    // Keep the source-only choice attached to the persisted assistant turn so
    // a short follow-up can reuse the exact candidate.  Product generation
    // cards get the compact action-level wire; independent creative cards do
    // not inherit packaging references.
    const originalSelection = target.preparation?.originalSelection
    const actionsWithOriginal = originalSelection
      ? attachOriginalSelectionToActions(actions, originalSelection)
      : actions
    // A character-led multi-shot response is staged behind a real portrait.
    // Older model responses may also include unstructured `prompts`; keeping
    // those alongside staged cards would let a legacy launch path bypass the
    // portrait approval.  Suppress only the proven portrait+dependent shape;
    // ordinary one-off prompts, plans, files and workspace scenarios retain
    // their historical wire.
    const characterStages = characterStageForActions(actionsWithOriginal)
    const hasPortraitWorkflow = !fileReport && !planModeOnly
      && !scenarioGeneration
      && [...characterStages.values()].includes('portrait')
      && [...characterStages.values()].includes('uses-portrait')
    const persistedPrompts = hasPortraitWorkflow ? [] : parsed.prompts
    replacement = {
      ...responseMessage,
      status: 'done',
      completedAt: Date.now(),
      progressText: undefined,
      error: undefined,
      projectMemoryFailed: undefined,
      reply: parsed.reply,
      ...(parsed.truncated ? { truncated: true } : {}),
      prompts: planModeOnly ? [] : (scenarioGeneration?.prompts ?? (fileReport ? [] : persistedPrompts)),
      scenarioGeneration: planModeOnly ? undefined : scenarioGeneration,
      ...(scenarioGeneration && !planModeOnly ? { generationTarget: scenarioGeneration.generationTarget } : {}),
      referenceNotes: parsed.referenceNotes,
      actions: actionsWithOriginal.length ? actionsWithOriginal : undefined,
      ...(originalSelection ? { originalSelection } : {}),
      ...(target.preparation?.mediaReview ? { contextSources: target.preparation.sources } : {}),
      modelId: job.model ?? responseMessage.modelId ?? null,
      ...(job.workspaceAgentTaskId ? {
        workspaceAgent: true,
        agentTaskId: job.workspaceAgentTaskId,
        ...(responseMessage.workspaceTask ? { workspaceTask: { ...responseMessage.workspaceTask, state: 'succeeded' as const, canPause: false, canResume: false, canCancel: false, finishedAt: responseMessage.workspaceTask.finishedAt ?? Date.now() } } : {}),
        ...(Array.isArray(job.result.workspaceOperations) ? { workspaceOperations: job.result.workspaceOperations as PromptChatMessageV2['workspaceOperations'] } : {}),
      } : {}),
    }
  } else {
    replacement = {
      ...responseMessage,
      status: job.cancelled || job.error === 'Cancelled' || job.error === 'отменено' ? 'cancelled' : 'error',
      completedAt: Date.now(),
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
