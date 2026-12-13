import { api, ApiError } from '../../api'
import type { Job, ProjectSource } from '../../types'
import { askConfirm } from '../../ui/confirmBus'
import {
  cancelGeneration,
  registerGenerationSink,
  trackGeneration,
  type GenerationSink,
  type GenerationTarget,
} from './generationRegistry'
import type {
  AppendHistoryMessagesInput,
  AppendHistoryMessagesResult,
  AssistantEffort,
  AssistantMode,
  BeginTurnInput,
  BeginTurnResult,
  ConversationPage,
  ConversationPatch,
  PromptChatAttachment,
  PromptChatDraft,
  PromptChatEstimate,
  PromptChatIndexEnvelope,
  PromptChatMessage,
  PromptChatMessageStatus,
  PromptChatMetaV2,
  PromptChatSummary,
  RecordUserMessageInput,
  RecordUserMessageResult,
} from './promptChatTypes'
import { newId } from '../../ui/ids'
import {
  createEditionPromptChatTransport,
  setBrowserCloudPromptChatTransport,
} from './promptChatEditionAdapter'
import { createPromptChatDelivery } from './promptChatDelivery'
import { assistantCostConfirmation } from './folderReviewConfirmation'
import { isScenarioGenerationRequest } from '../../../../packages/prompt-chat/scenarioGeneration'

const DRAFT_DEBOUNCE_MS = 300

export interface PromptChatProjectSnapshot {
  loadState: 'idle' | 'loading' | 'ready' | 'error'
  list: PromptChatSummary[]
  activeId: string | null
  active?: ConversationPage
  trash: PromptChatSummary[]
  drawerOpen: boolean
  localError?: string
  /** Transient source preparation, scoped to its originating conversation. */
  preparations?: Readonly<Record<string, string>>
  /** Board-scoped assistant context preference; legacy indexes default to true. */
  boardMemoryEnabled: boolean
  /** Only an acknowledged server capability enables the switch. */
  boardMemoryControlSupported: boolean
  projectContextSupported?: boolean
  automaticProjectMemorySupported?: boolean
  workspaceAgentSupported?: boolean
  boardMemorySaving: boolean
}

export type PromptChatSnapshot = PromptChatProjectSnapshot

export interface PromptChatStoreDeps {
  listPromptChats(projectId: string): Promise<PromptChatIndexEnvelope>
  createPromptChat(projectId: string, requestId: string): Promise<{ conversation: PromptChatMetaV2 }>
  loadPromptChatPage(projectId: string, conversationId: string, before?: string): Promise<ConversationPage>
  patchPromptChat(
    projectId: string,
    conversationId: string,
    requestId: string,
    patch: ConversationPatch,
  ): Promise<{ meta: PromptChatMetaV2 }>
  activatePromptChat(
    projectId: string,
    conversationId: string,
    requestId: string,
  ): Promise<{ meta: PromptChatMetaV2 }>
  estimatePromptChatMessage(
    projectId: string,
    conversationId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    projectContextEnabled?: boolean,
    projectMemoryEnabled?: boolean,
    generationTarget?: BeginTurnInput['generationTarget'],
    workspaceAgent?: boolean,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ): Promise<PromptChatEstimate>
  sendPromptChatMessage(
    projectId: string,
    conversationId: string,
    input: BeginTurnInput,
  ): Promise<BeginTurnResult>
  setPromptChatPreferences?(
    projectId: string,
    patch: { boardMemoryEnabled: boolean },
  ): Promise<PromptChatIndexEnvelope>
  recordPromptChatMessage(
    projectId: string,
    conversationId: string,
    input: RecordUserMessageInput,
  ): Promise<RecordUserMessageResult>
  appendPromptChatHistoryMessages(
    projectId: string,
    conversationId: string,
    input: AppendHistoryMessagesInput,
  ): Promise<AppendHistoryMessagesResult>
  rebuildPromptChatContext(
    projectId: string,
    conversationId: string,
    input?: import('../../../../packages/prompt-chat/memory').RebuildChatMemoryInput,
  ): Promise<import('../../../../packages/prompt-chat/memory').RebuildChatMemoryResult>
  trashPromptChat(projectId: string, conversationId: string, requestId: string): Promise<{ ok: true }>
  listPromptChatTrash(projectId: string): Promise<{ conversations: PromptChatSummary[] }>
  restorePromptChat(
    projectId: string,
    conversationId: string,
    requestId: string,
  ): Promise<{ conversation: PromptChatMetaV2 }>
  deletePromptChatPermanent(
    projectId: string,
    conversationId: string,
    requestId: string,
  ): Promise<{ ok: true }>
  cancelGeneration(jobId: string): Promise<void> | void
  trackGeneration(target: GenerationTarget, jobId: string): void
  registerSink(projectId: string, sink: GenerationSink): () => void
  confirmCost(estimate: PromptChatEstimate): Promise<boolean> | boolean
  schedule(callback: () => void, delayMs: number): unknown
  unschedule(timer: unknown): void
  id(): string
}

interface ProjectState {
  snapshot: PromptChatProjectSnapshot
  pages: Map<string, ConversationPage>
  listeners: Set<() => void>
  patchChains: Map<string, Promise<void>>
  /** Fields with an optimistic patch still in flight for each conversation. */
  pendingPatchFields: Map<string, Set<string>>
  draftTimers: Map<string, unknown>
  preparationRuns: Map<string, object>
  preparationTimers: Map<string, { timer: unknown; wake: () => void }>
  unregisterSink?: () => void
  loadAttempt: number
  /** Monotonic per-project user intent for active-chat navigation. */
  navigationAttempt: number
  /** User navigation operations that have not committed their UI yet. */
  pendingNavigations: Set<number>
  boardMemoryPreferenceSave?: Promise<void>
  boardMemoryPreferenceRevision: number
  /** Serializes server mutations that change the project's active chat. */
  chatMutationChain?: Promise<void>
  /** Идущая загрузка доски: вторая её ждёт, а не начинается рядом. */
  loading?: Promise<void>
}

export interface PromptChatStore {
  getSnapshot(projectId: string): PromptChatProjectSnapshot
  subscribe(projectId: string, listener: () => void): () => void
  loadProject(projectId: string, force?: boolean): Promise<void>
  refreshList(projectId: string): Promise<void>
  refreshConversation(projectId: string, conversationId: string, preserveDraft?: boolean): Promise<ConversationPage>
  createConversation(projectId: string): Promise<PromptChatMetaV2>
  selectConversation(projectId: string, conversationId: string): Promise<void>
  loadOlder(projectId: string): Promise<void>
  setModel(projectId: string, modelId: string): Promise<void>
  patchDraft(projectId: string, draft: PromptChatDraft): Promise<void>
  send(
    projectId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    generationTarget?: BeginTurnInput['generationTarget'],
    workspaceAgent?: boolean,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ): Promise<BeginTurnResult>
  /** Send to a conversation chosen before any asynchronous preparation. */
  sendToConversation(
    projectId: string,
    conversationId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    generationTarget?: BeginTurnInput['generationTarget'],
    workspaceAgent?: boolean,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ): Promise<BeginTurnResult>
  recordUserMessage(
    projectId: string,
    text: string,
    attachments: PromptChatAttachment[],
  ): Promise<void>
  estimate(
    projectId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    workspaceAgent?: boolean,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ): Promise<PromptChatEstimate>
  setBoardMemoryEnabled(projectId: string, enabled: boolean): Promise<void>
  waitForBoardMemoryPreference(projectId: string): Promise<void>
  rebuildContext(projectId: string): Promise<void>
  cancel(projectId: string, messageId: string): void
  retry(projectId: string, messageId: string): Promise<void>
  rename(projectId: string, conversationId: string, title: string): Promise<void>
  trash(projectId: string, conversationId: string): Promise<void>
  restore(projectId: string, conversationId: string): Promise<void>
  permanentDelete(projectId: string, conversationId: string): Promise<void>
  setDrawerOpen(projectId: string, open: boolean): void
  flush(projectId: string): Promise<void>

  appendMessages(
    projectId: string,
    conversationId: string,
    messages: Array<Partial<PromptChatMessage> & { role: 'user' | 'assistant'; text: string }>,
  ): Promise<void>
}

function initialSnapshot(): PromptChatProjectSnapshot {
  return {
    loadState: 'idle',
    list: [],
    activeId: null,
    trash: [],
    drawerOpen: false,
    boardMemoryEnabled: true,
    // A local project still needs an explicit capability acknowledgement from
    // the loaded server. This keeps old running servers from exposing a
    // switch that would only look persistent.
    boardMemoryControlSupported: false,
    boardMemorySaving: false,
  }
}

/**
 * Выключатель памяти доски на сетевой доске показываем, только когда сервер
 * команды подтвердил, что память доски умеет.
 *
 * ⚠️ У прежнего сервера команды памяти доски нет вовсе, и мост отвечает
 * `boardMemoryControlSupported: false`. Кнопка там всегда была погашена, но
 * стиль включённой красил её акцентом — она выглядела рабочей и не нажималась
 * (жалоба 19.10.2026 «как будто кнопка памяти не работает»). Мёртвый
 * выключатель хуже отсутствующего. Своя доска память умеет всегда: там кнопка
 * видна и гаснет лишь на время загрузки — как раньше.
 */
export function boardMemoryToggleShown(source: ProjectSource, supported: boolean): boolean {
  return source !== 'cloud' || supported
}

function boardMemoryEnvelope(
  envelope: PromptChatIndexEnvelope,
): Pick<PromptChatProjectSnapshot, 'boardMemoryEnabled' | 'boardMemoryControlSupported' | 'projectContextSupported' | 'automaticProjectMemorySupported' | 'workspaceAgentSupported'> {
  // ⚠️ Прежде здесь стояло `&& !projectId.startsWith('cloud:')`, и сетевой доске
  // поддержку не давали, что бы ни ответил сервер. Теперь решает его ответ:
  // мост говорит «умею», только когда это подтвердил сервер команды.
  const boardMemoryControlSupported = envelope.boardMemoryControlSupported === true
  return {
    // Missing is intentionally enabled for legacy boards. This affects the
    // effective request only; the switch remains disabled without an explicit
    // capability acknowledgement (including old local servers).
    boardMemoryEnabled: boardMemoryControlSupported
      ? envelope.index.boardMemoryEnabled !== false
      : true,
    boardMemoryControlSupported,
    projectContextSupported: envelope.projectContextSupported === true,
    automaticProjectMemorySupported: envelope.automaticProjectMemorySupported === true,
    workspaceAgentSupported: envelope.workspaceAgentSupported === true,
  }
}

function clonePage(value: ConversationPage): ConversationPage {
  return structuredClone(value)
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function targetFor(
  projectId: string,
  conversationId: string,
  messageId: string,
): GenerationTarget {
  return { kind: 'prompt-chat', projectId, conversationId, messageId }
}

function mergeMessages(
  earlier: PromptChatMessage[],
  later: PromptChatMessage[],
): PromptChatMessage[] {
  const byId = new Map<string, PromptChatMessage>()
  for (const message of [...earlier, ...later]) byId.set(message.id, message)
  return [...byId.values()].sort((left, right) => (
    left.createdAt - right.createdAt || left.id.localeCompare(right.id)
  ))
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Apply only local fields that changed after a request began.  Unchanged
 * cached fields intentionally come from the fresh response so a background
 * refresh can still advance server state.
 */
function mergeChangedObject<T extends object>(
  fresh: T,
  current: T | undefined,
  requestStart: T | undefined,
  forcedKeys: Iterable<string> = [],
): T {
  const merged = structuredClone(fresh)
  if (!current) return merged
  const freshRecord = merged as Record<string, unknown>
  const currentRecord = current as Record<string, unknown>
  const startRecord = requestStart as Record<string, unknown> | undefined
  const forced = new Set(forcedKeys)
  const keys = new Set<string>([
    ...Object.keys(currentRecord),
    ...(startRecord ? Object.keys(startRecord) : []),
    ...forced,
  ])
  for (const key of keys) {
    const changed = (startRecord ? !sameValue(currentRecord[key], startRecord[key]) : false)
      || forced.has(key)
    if (!changed) continue
    if (Object.prototype.hasOwnProperty.call(currentRecord, key)) {
      freshRecord[key] = structuredClone(currentRecord[key])
    } else {
      delete freshRecord[key]
    }
  }
  return merged
}

const TERMINAL_MESSAGE_STATUSES = new Set<PromptChatMessageStatus>(['done', 'error', 'cancelled'])

function stripTransientProgressFields(message: PromptChatMessage): PromptChatMessage {
  if (message.streamingReply === undefined && message.progressSteps === undefined) return message
  const cleaned = { ...message }
  delete cleaned.streamingReply
  delete cleaned.progressSteps
  return cleaned
}

function mergeMessagesDuringRequest(
  fresh: PromptChatMessage[],
  current: PromptChatMessage[],
  requestStart: PromptChatMessage[] | undefined,
): PromptChatMessage[] {
  if (!requestStart) return mergeMessages(current, fresh)
  const startById = new Map(requestStart.map(message => [message.id, message]))
  const currentById = new Map(current.map(message => [message.id, message]))
  const mergedById = new Map(fresh.map(message => [message.id, structuredClone(message)]))

  // Preserve locally added/removed messages, and merge fields changed on a
  // message while leaving unrelated fresh server fields untouched.
  for (const [id, currentMessage] of currentById) {
    const started = startById.get(id)
    if (!started) {
      mergedById.set(id, structuredClone(currentMessage))
      continue
    }
    if (!sameValue(currentMessage, started)) {
      const freshMessage = mergedById.get(id)
      if (
        freshMessage
        && TERMINAL_MESSAGE_STATUSES.has(freshMessage.status ?? 'done')
        && !TERMINAL_MESSAGE_STATUSES.has(currentMessage.status ?? 'done')
      ) {
        continue
      }
      mergedById.set(id, mergeChangedObject(
        freshMessage ?? currentMessage,
        currentMessage,
        started,
      ))
    }
  }
  for (const id of startById.keys()) {
    if (!currentById.has(id)) mergedById.delete(id)
  }

  return [...mergedById.values()]
    .map((message) => (
      message.status === 'done' || message.status === 'error' || message.status === 'cancelled'
        ? stripTransientProgressFields(message)
        : message
    ))
    .sort((left, right) => (
      left.createdAt - right.createdAt || left.id.localeCompare(right.id)
    ))
}

export function createPromptChatStore(deps: PromptChatStoreDeps): PromptChatStore {
  function cancelPreparation(state: ProjectState, conversationId?: string): void {
    const keys = conversationId !== undefined
      ? [conversationId]
      : [...new Set([...state.preparationRuns.keys(), ...state.preparationTimers.keys()])]
    for (const id of keys) {
      state.preparationRuns.delete(id)
      const pendingTimer = state.preparationTimers.get(id)
      if (pendingTimer) {
        state.preparationTimers.delete(id)
        deps.unschedule(pendingTimer.timer)
        pendingTimer.wake()
      }
    }
  }

  async function preparedEstimate(...args: Parameters<PromptChatStoreDeps['estimatePromptChatMessage']>): Promise<PromptChatEstimate> {
    const deadline = Date.now() + 45 * 60_000
    const [projectId, conversationId] = args
    const state = stateFor(projectId)
    cancelPreparation(state, conversationId)
    const run = {}
    state.preparationRuns.set(conversationId, run)
    try {
      for (;;) {
        if (state.preparationRuns.get(conversationId) !== run) throw new Error('cancelled')
        try { return await deps.estimatePromptChatMessage(...args) }
        catch (error) {
          if (state.preparationRuns.get(conversationId) !== run) throw new Error('cancelled')
          if (!(error instanceof ApiError) || error.code !== 'PROMPT_CHAT_SOURCES_PREPARING' || Date.now() > deadline) throw error
          if (state.snapshot.preparations?.[conversationId] !== error.message) {
            notify(projectId, { preparations: { ...state.snapshot.preparations, [conversationId]: error.message } })
          }
          await new Promise<void>((resolve) => {
            const timer = deps.schedule(() => {
              state.preparationTimers.delete(conversationId)
              resolve()
            }, 1000)
            state.preparationTimers.set(conversationId, { timer, wake: resolve })
          })
          if (state.preparationRuns.get(conversationId) !== run) throw new Error('cancelled')
        }
      }
    } finally {
      // A previous attempt must not clear progress owned by a newer request.
      if (state.preparationRuns.get(conversationId) === run) {
        state.preparationRuns.delete(conversationId)
      }
      if (!state.preparationRuns.has(conversationId) && state.snapshot.preparations?.[conversationId]) {
        const preparations = { ...state.snapshot.preparations }
        delete preparations[conversationId]
        notify(projectId, { preparations })
      }
    }
  }
  const states = new Map<string, ProjectState>()
  const delivery = createPromptChatDelivery({
    read: (job, target) => handleJob(target.projectId, job, target),
    failed: (error, target) => {
      notify(target.projectId, { localError: errorText(error, "Failed to update helper response") })
      return !(error instanceof ApiError && (error.status === 404 || error.status === 410))
    },
    schedule: deps.schedule,
    unschedule: deps.unschedule,
  })
  // Кэш состояний ограничен: раньше Map проектов рос весь сеанс и держал
  // ВСЕ прочитанные беседы каждого проекта (pages дублируются structuredClone).
  // Map хранит порядок вставки — touch двигает проект в конец, выталкиваются
  // старейшие без подписчиков и незавершённых фоновых операций.
  const MAX_PROJECT_STATES = 8

  function stateFor(projectId: string): ProjectState {
    let state = states.get(projectId)
    if (!state) {
      state = {
        snapshot: initialSnapshot(),
        pages: new Map(),
        listeners: new Set(),
        patchChains: new Map(),
        pendingPatchFields: new Map(),
        draftTimers: new Map(),
        preparationRuns: new Map(),
        preparationTimers: new Map(),
        loadAttempt: 0,
        navigationAttempt: 0,
        pendingNavigations: new Set(),
        boardMemoryPreferenceRevision: 0,
      }
    }
    states.delete(projectId)
    states.set(projectId, state)
    evictStaleStates()
    return state
  }

  function evictStaleStates(): void {
    for (const [projectId, state] of states) {
      if (states.size <= MAX_PROJECT_STATES) return
      // Вытесняем только «спящий» проект: с активным UI, активными генерациями,
      // летящими патчами или черновиками на таймере ничего не делаем.
      const hasActiveJobs = [...state.pages.values()].some((page) => page.meta.activeJobIds.length > 0)
      if (
        state.listeners.size > 0
        || state.patchChains.size > 0
        || state.pendingPatchFields.size > 0
        || state.draftTimers.size > 0
        || state.preparationRuns.size > 0
        || state.chatMutationChain
        || state.loading
        || state.pendingNavigations.size > 0
        || hasActiveJobs
      ) continue
      cancelPreparation(state)
      state.unregisterSink?.()
      state.unregisterSink = undefined
      states.delete(projectId)
    }
  }

  function notify(projectId: string, patch: Partial<PromptChatProjectSnapshot> = {}): void {
    const state = stateFor(projectId)
    const next = { ...state.snapshot, ...patch }
    next.active = next.activeId ? state.pages.get(next.activeId) : undefined
    state.snapshot = next
    for (const listener of state.listeners) listener()
  }

  function beginNavigation(state: ProjectState): number {
    const attempt = ++state.navigationAttempt
    state.pendingNavigations.add(attempt)
    return attempt
  }

  function finishNavigation(state: ProjectState, attempt: number): void {
    state.pendingNavigations.delete(attempt)
  }

  function navigationIsCurrent(state: ProjectState, attempt: number): boolean {
    return state.navigationAttempt === attempt
  }

  /**
   * The local token protects the UI, while this chain protects the server's
   * project index. Without it, two activate requests could complete in the
   * opposite order and a later reload would resurrect the older chat.
   */
  function enqueueChatMutation<T>(state: ProjectState, operation: () => Promise<T>): Promise<T> {
    const previous = state.chatMutationChain ?? Promise.resolve()
    const next = previous.then(operation, operation)
    const settled = next.then(() => undefined, () => undefined)
    state.chatMutationChain = settled
    void settled.then(() => {
      if (state.chatMutationChain === settled) state.chatMutationChain = undefined
    })
    return next
  }

  interface PageRequestStart {
    page?: ConversationPage
    forcedMetaFields: Set<string>
  }

  function capturePageRequest(state: ProjectState, conversationId: string): PageRequestStart {
    const page = state.pages.get(conversationId)
    const forcedMetaFields = new Set(state.pendingPatchFields.get(conversationId) ?? [])
    if (state.draftTimers.has(conversationId)) forcedMetaFields.add('draft')
    return {
      page: page ? clonePage(page) : undefined,
      forcedMetaFields,
    }
  }

  /**
   * Merge a network page into a locally visible page without discarding work
   * that was added while the request was in flight. Unchanged cached fields
   * still come from the fresh response, while optimistic patches and local
   * message updates keep their fields until they settle.
   */
  function mergeLoadedPage(
    fresh: ConversationPage,
    current: ConversationPage | undefined,
    requestStart: PageRequestStart | undefined,
    preserveDraft = false,
  ): ConversationPage {
    if (!current) return clonePage(fresh)
    const merged = mergeChangedObject(fresh, current, requestStart?.page)
    merged.meta = mergeChangedObject(
      fresh.meta,
      current.meta,
      requestStart?.page?.meta,
      preserveDraft
        ? new Set([...requestStart?.forcedMetaFields ?? [], 'draft'])
        : requestStart?.forcedMetaFields,
    )
    merged.messages = mergeMessagesDuringRequest(
      fresh.messages,
      current.messages,
      requestStart?.page?.messages,
    )
    return merged
  }

  function setPage(projectId: string, value: ConversationPage): void {
    const state = stateFor(projectId)
    state.pages.set(value.meta.id, clonePage(value))
    notify(projectId)
  }

  function enqueuePatch(
    projectId: string,
    conversationId: string,
    patch: ConversationPatch,
  ): Promise<void> {
    const state = stateFor(projectId)
    const pendingFields = state.pendingPatchFields.get(conversationId) ?? new Set<string>()
    for (const field of Object.keys(patch)) pendingFields.add(field)
    state.pendingPatchFields.set(conversationId, pendingFields)
    const previous = state.patchChains.get(conversationId) ?? Promise.resolve()
    const run = async () => {
      notify(projectId, { localError: undefined })
      try {
        const { meta } = await deps.patchPromptChat(
          projectId,
          conversationId,
          deps.id(),
          structuredClone(patch),
        )
        const current = state.pages.get(conversationId)
        if (current) {
          const preserveDraft = patch.draft
            && JSON.stringify(current.meta.draft) !== JSON.stringify(patch.draft)
          current.meta = {
            ...meta,
            ...(preserveDraft ? { draft: current.meta.draft } : {}),
          }
        }
        notify(projectId)
      } catch (error) {
        notify(projectId, {
          localError: errorText(error, "Failed to save chat changes"),
        })
        throw error
      }
    }
    const next = previous.then(run, run)
    state.patchChains.set(conversationId, next)
    void next.finally(() => {
      if (state.patchChains.get(conversationId) === next) {
        state.patchChains.delete(conversationId)
        state.pendingPatchFields.delete(conversationId)
      }
    }).catch(() => {})
    return next
  }

  function registerJobs(projectId: string, value: ConversationPage): void {
    for (const jobId of value.meta.activeJobIds) {
      const messageId = value.messages.find((message) => message.jobId === jobId)?.id ?? jobId
      deps.trackGeneration(targetFor(projectId, value.meta.id, messageId), jobId)
    }
  }

  async function refreshList(projectId: string): Promise<void> {
    const [listed, deleted] = await Promise.all([
      deps.listPromptChats(projectId),
      deps.listPromptChatTrash(projectId),
    ])
    const state = stateFor(projectId)
    const { index } = listed
    const preference = state.snapshot.boardMemorySaving
      ? {}
      : boardMemoryEnvelope(listed)
    const list = index.conversations.map((item) => (
      item.id === state.snapshot.activeId && item.attention === 'unread'
        ? { ...item, attention: 'idle' as const }
        : item
    ))
    notify(projectId, { list, trash: deleted.conversations, ...preference })
  }

  async function refreshConversation(
    projectId: string,
    conversationId: string,
    preserveDraft = false,
  ): Promise<ConversationPage> {
    const state = stateFor(projectId)
    const requestStart = capturePageRequest(state, conversationId)
    const fresh = await deps.loadPromptChatPage(projectId, conversationId)
    const cached = state.pages.get(conversationId)
    const merged = mergeLoadedPage(fresh, cached, requestStart, preserveDraft)
    setPage(projectId, merged)
    registerJobs(projectId, merged)
    return clonePage(merged)
  }

  async function handleJob(projectId: string, job: Job, target: GenerationTarget): Promise<void> {
    if (target.kind !== 'prompt-chat') return
    if (job.status !== 'done' && job.status !== 'error') return
    let page = await refreshConversation(projectId, target.conversationId)
    let response = page.messages.find((message) => message.id === target.messageId || message.jobId === job.id)
    if (job.status === 'done' && response && ['submitting', 'queued', 'running'].includes(response.status ?? '')) {
      for (const delayMs of [200, 400, 800, 1_200]) {
        await new Promise<void>(resolve => { deps.schedule(resolve, delayMs) })
        page = await refreshConversation(projectId, target.conversationId)
        response = page.messages.find((message) => message.id === target.messageId || message.jobId === job.id)
        if (!response || !['submitting', 'queued', 'running'].includes(response.status ?? '')) break
      }
    }
    if (response && ['submitting', 'queued', 'running'].includes(response.status ?? '')) {
      if (job.status === 'error') {
        response.status = 'error'
        response.error = job.error ?? "Failed to get response"
        delete response.streamingReply
        delete response.progressSteps
        setPage(projectId, page)
      } else throw new Error("The response is being prepared for delivery. Let's check again...")
    } else if (response?.status === 'error' && job.status === 'error' && !response.error && job.error) {
      // Older Cloud conversation responses omit the reason even though polling
      // has it. Keep that cause instead of letting the generic UI fallback win.
      response.error = job.error
      setPage(projectId, page)
    }
    await refreshList(projectId)
    notify(projectId, { localError: undefined })
    const state = stateFor(projectId)
    if (state.snapshot.activeId !== target.conversationId) {
      const attention = job.status === 'done' ? 'unread' : 'error'
      notify(projectId, {
        list: state.snapshot.list.map((item) => (
          item.id === target.conversationId ? { ...item, attention } : item
        )),
      })
    }
  }

  // ⚠️ Одна загрузка на доску разом. Две подряд (окно помощника и полка просят
  // диалоги одновременно; в разработке — двойной запуск эффектов) обе видели
  // пустой список и обе заводили первый диалог: на новой доске оказывались два
  // «Новых диалога». Вторая ждёт первую и берёт её итог.
  async function loadProject(projectId: string, force = false): Promise<void> {
    const state = stateFor(projectId)
    while (state.loading) await state.loading
    if (state.snapshot.loadState === 'ready' && !force) return
    const run = loadProjectNow(projectId, state)
    state.loading = run
    try {
      await run
    } finally {
      if (state.loading === run) state.loading = undefined
    }
  }

  function applyJobProgress(projectId: string, job: Job, target: GenerationTarget): void {
    if (target.kind !== 'prompt-chat') return
    if (job.status !== 'queued' && job.status !== 'running') return
    const state = stateFor(projectId)
    const page = state.pages.get(target.conversationId)
    if (!page) return
    let changed = false
    const messages = page.messages.map((message) => {
      if (message.id !== target.messageId && message.jobId !== job.id) return message
      if (message.status !== 'submitting' && message.status !== 'queued' && message.status !== 'running') {
        return message
      }
      const nextStatus = job.status
      const keepStopping = message.progressText === 'Stopping…' && job.progressText !== 'cancelling…'
      const nextProgressText = keepStopping ? 'Stopping…' : job.progressText
      const nextSteps = job.progressSteps
      const nextStreamingReply = job.partialReply
      if (
        message.status === nextStatus
        && message.progressText === nextProgressText
        && sameValue(message.progressSteps, nextSteps)
        && message.streamingReply === nextStreamingReply
      ) {
        return message
      }
      changed = true
      const nextMessage: PromptChatMessage = {
        ...message,
        status: nextStatus,
      }
      if (nextProgressText !== undefined) nextMessage.progressText = nextProgressText
      else delete nextMessage.progressText
      if (nextSteps !== undefined) nextMessage.progressSteps = structuredClone(nextSteps)
      else delete nextMessage.progressSteps
      if (nextStreamingReply !== undefined) nextMessage.streamingReply = nextStreamingReply
      else delete nextMessage.streamingReply
      return nextMessage
    })
    if (!changed) return
    setPage(projectId, { ...page, messages })
  }

  function handleSinkEvent(projectId: string): GenerationSink {
    return (job, target) => {
      if (target.kind === 'prompt-chat' && (job.status === 'queued' || job.status === 'running')) {
        applyJobProgress(projectId, job, target)
        return
      }
      return delivery.deliver(job, target)
    }
  }

  // Подписка на результаты заводится один раз: после сбоя загрузки её мог ещё не
  // завести никто, а оживший помощник (выбрали другой диалог, завели новый) без
  // неё не получил бы ни одного ответа.
  function ensureSink(projectId: string, state: ProjectState): void {
    if (!state.unregisterSink) {
      state.unregisterSink = deps.registerSink(projectId, handleSinkEvent(projectId))
    }
  }

  // ⚠️ Плашка «Диалог не загрузился» висела над уже работающим диалогом, пока не
  // нажмёшь «Повторить»: открыть другой диалог или завести новый — это и есть
  // успешная загрузка, просто другим путём. Из 'loading' ничего не трогаем:
  // идущая загрузка сама скажет итог.
  function recoveredFromLoadError(
    projectId: string,
    state: ProjectState,
  ): Partial<PromptChatProjectSnapshot> {
    if (state.snapshot.loadState !== 'error') return {}
    ensureSink(projectId, state)
    return { loadState: 'ready', localError: undefined }
  }

  async function loadProjectNow(projectId: string, state: ProjectState): Promise<void> {
    const attempt = ++state.loadAttempt
    // Reloads are background reads. They observe the latest user navigation
    // token but must not advance it or cancel a create/select already in flight.
    const navigationAttempt = state.navigationAttempt
    const userNavigationPendingAtStart = state.pendingNavigations.size > 0
    notify(projectId, { loadState: 'loading', localError: undefined })
    // Что уже получено до сбоя: список — это дорога к исправным диалогам, и
    // выбрасывать его из-за одной негодной страницы нельзя.
    let known: { list: PromptChatSummary[]; trash: PromptChatSummary[] } | null = null
    try {
      let [listed, deleted] = await Promise.all([
        deps.listPromptChats(projectId),
        deps.listPromptChatTrash(projectId),
      ])
      let { index } = listed
      if (index.conversations.length === 0) {
        await enqueueChatMutation(state, () => deps.createPromptChat(projectId, deps.id()))
        listed = await deps.listPromptChats(projectId)
        ;({ index } = listed)
      }
      if (attempt !== state.loadAttempt) return
      known = { list: index.conversations, trash: deleted.conversations }
      const currentActiveId = state.snapshot.activeId
      const activeId = currentActiveId && index.conversations.some((item) => item.id === currentActiveId)
        ? currentActiveId
        : index.activeConversationId ?? index.conversations[0]?.id ?? null
      state.unregisterSink?.()
      state.unregisterSink = deps.registerSink(projectId, handleSinkEvent(projectId))

      const idsToLoad = new Set(
        index.conversations
          .filter((item) => item.id === activeId || item.attention === 'running')
          .map((item) => item.id),
      )
      const requestStarts = new Map<string, PageRequestStart>(
        [...idsToLoad].map(id => [id, capturePageRequest(state, id)]),
      )
      const pages = await Promise.all(
        [...idsToLoad].map((id) => deps.loadPromptChatPage(projectId, id)),
      )
      if (attempt !== state.loadAttempt) return
      for (const loaded of pages) {
        const merged = mergeLoadedPage(
          loaded,
          state.pages.get(loaded.meta.id),
          requestStarts.get(loaded.meta.id),
        )
        state.pages.set(loaded.meta.id, merged)
        registerJobs(projectId, merged)
      }
      if (activeId) {
        const meta = await enqueueChatMutation(state, async () => {
          if (userNavigationPendingAtStart || !navigationIsCurrent(state, navigationAttempt)) return null
          const result = await deps.activatePromptChat(projectId, activeId, deps.id())
          return result.meta
        })
        const loaded = state.pages.get(activeId)
        if (meta && loaded && navigationIsCurrent(state, navigationAttempt)) {
          loaded.meta = mergeChangedObject(
            structuredClone(meta),
            loaded.meta,
            requestStarts.get(activeId)?.page?.meta,
            requestStarts.get(activeId)?.forcedMetaFields,
          )
        }
      }
      if (attempt !== state.loadAttempt) return
      const canCommitNavigation = !userNavigationPendingAtStart
        && navigationIsCurrent(state, navigationAttempt)
      notify(projectId, {
        loadState: 'ready',
        ...(canCommitNavigation ? {
          list: index.conversations.map((item) => (
            item.id === activeId && item.attention === 'unread'
              ? { ...item, attention: 'idle' as const }
              : item
          )),
          activeId,
          trash: deleted.conversations,
        } : {}),
        localError: undefined,
        ...(state.snapshot.boardMemorySaving ? {} : boardMemoryEnvelope(listed)),
      })
    } catch (error) {
      if (attempt !== state.loadAttempt) return
      if (!navigationIsCurrent(state, navigationAttempt)) {
        // A newer select/create owns the visible state.  Do not let a stale
        // reload replace it with an error (or leave the loading banner stuck).
        notify(projectId, {
          loadState: 'ready',
          localError: undefined,
        })
        return
      }
      if (userNavigationPendingAtStart) {
        notify(projectId, {
          loadState: 'ready',
          localError: undefined,
        })
        return
      }
      notify(projectId, {
        loadState: 'error',
        localError: errorText(error, "Failed to load chats"),
        // Список получен, а страница активного диалога нет: в ящике должны
        // остаться остальные диалоги и корзина, иначе кроме «+» выхода нет.
        ...(known ?? {}),
      })
    }
  }

  async function selectConversation(projectId: string, conversationId: string): Promise<void> {
    const state = stateFor(projectId)
    // The drawer can issue a selection while the first project load is still
    // resolving. Wait for that shared load instead of rejecting against its
    // temporary empty list; once it completes, the normal navigation token
    // ordering below applies to all queued selections.
    if (!state.snapshot.list.some((item) => item.id === conversationId) && state.loading) {
      await state.loading
    }
    const navigationAttempt = beginNavigation(state)
    try {
      const requestStart = capturePageRequest(state, conversationId)
      if (!state.snapshot.list.some((item) => item.id === conversationId)) {
        throw new Error("Chat not found")
      }
      if (!state.pages.has(conversationId)) {
        try {
          const loaded = await deps.loadPromptChatPage(projectId, conversationId)
          const merged = mergeLoadedPage(loaded, state.pages.get(conversationId), requestStart)
          state.pages.set(conversationId, merged)
          registerJobs(projectId, merged)
        } catch (error) {
          // A late failure for a selection the user has already superseded is
          // irrelevant and must not replace the newer chat/error state.
          if (!navigationIsCurrent(state, navigationAttempt)) return
          throw error
        }
      }
      if (!navigationIsCurrent(state, navigationAttempt)) return
      let meta: PromptChatMetaV2
      try {
        const activated = await enqueueChatMutation(state, async () => {
          if (!navigationIsCurrent(state, navigationAttempt)) return null
          const result = await deps.activatePromptChat(projectId, conversationId, deps.id())
          return result.meta
        })
        if (!activated) return
        meta = activated
      } catch (error) {
        if (!navigationIsCurrent(state, navigationAttempt)) return
        throw error
      }
      if (!navigationIsCurrent(state, navigationAttempt)) return
      const page = state.pages.get(conversationId)
      if (page) {
        page.meta = mergeChangedObject(
          meta,
          page.meta,
          requestStart.page?.meta,
          requestStart.forcedMetaFields,
        )
      }
      notify(projectId, {
        ...recoveredFromLoadError(projectId, state),
        ...(state.snapshot.loadState === 'loading' ? { loadState: 'ready', localError: undefined } : {}),
        activeId: conversationId,
        list: state.snapshot.list.map((item) => (
          item.id === conversationId && item.attention === 'unread'
            ? { ...item, attention: 'idle' as const }
            : item
        )),
      })
    } finally {
      finishNavigation(state, navigationAttempt)
    }
  }

  async function createConversation(projectId: string): Promise<PromptChatMetaV2> {
    const state = stateFor(projectId)
    const navigationAttempt = beginNavigation(state)
    const requestId = deps.id()
    try {
      const { conversation } = await enqueueChatMutation(state, async () => {
        await flush(projectId)
        return deps.createPromptChat(projectId, requestId)
      })
      const requestStart = capturePageRequest(state, conversation.id)
      const loaded = await deps.loadPromptChatPage(projectId, conversation.id)
      const merged = mergeLoadedPage(loaded, state.pages.get(conversation.id), requestStart)
      state.pages.set(conversation.id, merged)
      registerJobs(projectId, merged)
      await refreshList(projectId)
      if (!navigationIsCurrent(state, navigationAttempt)) return structuredClone(conversation)
      notify(projectId, {
        ...recoveredFromLoadError(projectId, state),
        ...(state.snapshot.loadState === 'loading' ? { loadState: 'ready', localError: undefined } : {}),
        activeId: conversation.id,
      })
      return structuredClone(conversation)
    } finally {
      finishNavigation(state, navigationAttempt)
    }
  }

  async function loadOlder(projectId: string): Promise<void> {
    const state = stateFor(projectId)
    const active = state.snapshot.active
    if (!active?.before) return
    const conversationId = active.meta.id
    const requestStart = capturePageRequest(state, conversationId)
    const older = await deps.loadPromptChatPage(projectId, conversationId, active.before)
    const current = state.pages.get(conversationId)
    if (!current) return
    const merged = mergeLoadedPage(
      {
        ...older,
        messages: mergeMessages(older.messages, current.messages),
      },
      current,
      requestStart,
    )
    setPage(projectId, merged)
  }

  async function setModel(projectId: string, modelId: string): Promise<void> {
    const state = stateFor(projectId)
    const active = state.snapshot.active
    if (!active) throw new Error("No chat selected")
    const conversationId = active.meta.id
    const previousModelId = active.meta.selectedModelId
    setPage(projectId, {
      ...active,
      meta: { ...active.meta, selectedModelId: modelId },
    })
    try {
      await enqueuePatch(projectId, conversationId, { selectedModelId: modelId })
    } catch (error) {
      const current = state.pages.get(conversationId)
      if (current && current.meta.selectedModelId === modelId) {
        setPage(projectId, {
          ...current,
          meta: { ...current.meta, selectedModelId: previousModelId },
        })
      }
      throw error
    }
  }

  async function patchDraft(projectId: string, draft: PromptChatDraft): Promise<void> {
    const state = stateFor(projectId)
    const active = state.snapshot.active
    if (!active) throw new Error("No chat selected")
    const conversationId = active.meta.id
    setPage(projectId, {
      ...active,
      meta: { ...active.meta, draft: structuredClone(draft) },
    })
    const oldTimer = state.draftTimers.get(conversationId)
    if (oldTimer !== undefined) deps.unschedule(oldTimer)
    const timer = deps.schedule(() => {
      state.draftTimers.delete(conversationId)
      void enqueuePatch(projectId, conversationId, {
        draft: structuredClone(state.pages.get(conversationId)?.meta.draft ?? draft),
      }).catch(() => {})
    }, DRAFT_DEBOUNCE_MS)
    state.draftTimers.set(conversationId, timer)
  }

  async function waitForBoardMemoryPreference(projectId: string): Promise<void> {
    const pending = stateFor(projectId).boardMemoryPreferenceSave
    if (pending) await pending
  }

  async function setBoardMemoryEnabled(projectId: string, enabled: boolean): Promise<void> {
    const state = stateFor(projectId)
    if (!state.snapshot.boardMemoryControlSupported) {
      throw new Error("This server does not support board memory switch")
    }
    const previousEnabled = state.snapshot.boardMemoryEnabled
    const sequence = ++state.boardMemoryPreferenceRevision
    const previous = state.boardMemoryPreferenceSave ?? Promise.resolve()
    // Optimistic UI is safe here because send/estimate wait for this chain;
    // the frozen request is never sent while the server still stores the old
    // value.
    notify(projectId, { boardMemoryEnabled: enabled, boardMemorySaving: true, localError: undefined })
    const run = previous.catch(() => {}).then(async () => {
      try {
        if (!deps.setPromptChatPreferences) {
          throw new Error("This server does not support board memory switch")
        }
        const response = await deps.setPromptChatPreferences(projectId, { boardMemoryEnabled: enabled })
        const preference = boardMemoryEnvelope(response)
        if (!preference.boardMemoryControlSupported) {
          throw new Error("This server has not confirmed board memory retention")
        }
        if (state.boardMemoryPreferenceRevision === sequence) {
          notify(projectId, { ...preference, boardMemorySaving: false })
        }
      } catch (error) {
        // A failed PATCH may have reached the server. Re-read the index before
        // rolling back so the UI never claims an unacknowledged local value.
        if (state.boardMemoryPreferenceRevision === sequence) {
          try {
            const latest = await deps.listPromptChats(projectId)
            const preference = boardMemoryEnvelope(latest)
            notify(projectId, { ...preference, boardMemorySaving: false })
          } catch {
            notify(projectId, { boardMemoryEnabled: previousEnabled, boardMemorySaving: false })
          }
        }
        throw error
      }
    })
    state.boardMemoryPreferenceSave = run
    void run.finally(() => {
      if (state.boardMemoryPreferenceSave === run) {
        state.boardMemoryPreferenceSave = undefined
        if (state.snapshot.boardMemorySaving && state.boardMemoryPreferenceRevision === sequence) {
          notify(projectId, { boardMemorySaving: false })
        }
      }
    }).catch(() => {})
    await run
  }

  async function estimate(
    projectId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    workspaceAgent?: boolean,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ): Promise<PromptChatEstimate> {
    await waitForBoardMemoryPreference(projectId)
    const activeId = stateFor(projectId).snapshot.activeId
    if (!activeId) throw new Error("No chat selected")
    const enabled = boardMemoryEnabled ?? stateFor(projectId).snapshot.boardMemoryEnabled
    // Quote the normal reply while typing, without scanning, hashing or uploading
    // the private folder. Only explicit send prepares sources and confirms any
    // additional media review; server capability alone does not imply a review.
    return deps.estimatePromptChatMessage(projectId, activeId, text, structuredClone(attachments), enabled,
      stateFor(projectId).snapshot.projectContextSupported ? false : undefined,
      undefined, undefined, workspaceAgent || undefined, packageRefinement, assistantMode, effort,
      ...(folderContextEnabled === false ? [false] as const : []))
  }

  async function sendToConversation(
    projectId: string,
    conversationId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    generationTarget?: BeginTurnInput['generationTarget'],
    workspaceAgent = false,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ): Promise<BeginTurnResult> {
    await waitForBoardMemoryPreference(projectId)
    const state = stateFor(projectId)
    const active = state.pages.get(conversationId)
    if (!active || !state.snapshot.list.some((item) => item.id === conversationId)) {
      throw new Error("The selected chat is no longer available")
    }
    const trimmed = text.trim()
    if (!trimmed) throw new Error("Message is empty")
    const requestId = deps.id()
    const isPlanMode = assistantMode === 'plan'
    const scenarioGeneration = workspaceAgent && !isPlanMode && isScenarioGenerationRequest(trimmed)
    const workspaceGenerationTarget = scenarioGeneration ? generationTarget : undefined
    const input: BeginTurnInput = {
      requestId,
      text: trimmed,
      ...(packageRefinement&&!isPlanMode?{packageRefinement}:{}),
      attachments: structuredClone(attachments),
      ...(workspaceAgent ? { workspaceAgent: true } : {}),
      ...(assistantMode ? { assistantMode } : {}),
      ...(effort ? { effort } : {}),
      ...(folderContextEnabled === false ? { folderContextEnabled: false } : {}),
      // A normal Plan turn is read-only, but its selected media target is
      // durable plan metadata.  Keep it on the user message so a later
      // explicit approval can execute the same kind/model/params even after
      // the composer selection changed.  Workspace plans remain text/file
      // plans and intentionally do not carry a generation target.
      ...(generationTarget && (!workspaceAgent || scenarioGeneration) ? { generationTarget: structuredClone(generationTarget) } : {}),
      boardMemoryEnabled: boardMemoryEnabled ?? state.snapshot.boardMemoryEnabled,
    }
    if (!workspaceAgent && state.snapshot.automaticProjectMemorySupported && input.boardMemoryEnabled) input.projectMemoryEnabled = true
    if (workspaceAgent) {
      const estimate = await preparedEstimate(projectId, active.meta.id, trimmed,
        structuredClone(attachments), input.boardMemoryEnabled, false, false, workspaceGenerationTarget, true, isPlanMode ? undefined : packageRefinement, assistantMode, effort,
        ...(folderContextEnabled === false ? [false] as const : []))
      if (!estimate.workspaceAgent?.quoteId || estimate.costUsd === null) throw new Error('File tasks are not available for the selected model.')
      // A continuation quote is a Host-proven residue of the original
      // approval.  It is still sent with its opaque quoteId and revalidated on
      // the server; only the confirmation dialog is omitted.  A forged client
      // flag cannot bypass the server-side quote/lineage checks.
      if (estimate.workspaceAgent.continuation?.approved !== true) {
        if (!await deps.confirmCost(estimate)) throw new Error('File task was cancelled')
        input.confirmedCostUsd = estimate.costUsd
      }
      input.workspaceAgentQuoteId = estimate.workspaceAgent.quoteId
    } else if (state.snapshot.projectContextSupported) {
      const estimate = await preparedEstimate(projectId, active.meta.id, trimmed,
        structuredClone(attachments), input.boardMemoryEnabled, true, input.projectMemoryEnabled, input.generationTarget, input.workspaceAgent, undefined, assistantMode, effort,
        ...(folderContextEnabled === false ? [false] as const : []))
      if (!estimate.contextHash) throw new Error('Could not prepare the project sources. Try sending again.')
      input.projectContextEnabled = true
      input.contextHash = estimate.contextHash
      if ((estimate.mediaReview || estimate.workspaceAgent) && estimate.costUsd !== null) {
        if (!await deps.confirmCost(estimate)) throw new Error('Project media analysis was cancelled')
        input.confirmedCostUsd = estimate.costUsd
      }
    }
    let result: BeginTurnResult
    try {
      result = await deps.sendPromptChatMessage(projectId, active.meta.id, input)
    } catch (error) {
      if (
        error instanceof ApiError
        && error.code === 'PROMPT_CHAT_COST_CONFIRM_REQUIRED'
        && error.estimate
        && error.estimate.costUsd !== null
        && error.estimate.workspaceAgent?.continuation?.approved !== true
        && await deps.confirmCost(error.estimate)
      ) {
        result = await deps.sendPromptChatMessage(projectId, active.meta.id, {
          ...input,
          ...(input.projectContextEnabled && error.estimate.contextHash ? { contextHash: error.estimate.contextHash } : {}),
          confirmedCostUsd: error.estimate.costUsd,
        })
      } else {
        throw error
      }
    }
    const current = state.pages.get(active.meta.id)
    if (current) {
      const draftStillMatchesSent =
        current.meta.draft.text.trim() === trimmed
        && JSON.stringify(current.meta.draft.attachments) === JSON.stringify(attachments)
      const userMessage: PromptChatMessage = folderContextEnabled === false
        ? { ...result.userMessage, folderContextEnabled: false }
        : result.userMessage
      setPage(projectId, {
        ...current,
        messages: mergeMessages(current.messages, [userMessage, result.assistantMessage]),
        meta: {
          ...current.meta,
          revision: result.revision,
          // Кто ответит, решает сервер (на сетевой доске — включённый помощник):
          // в шапке диалога обязана стоять модель, которой вопрос ушёл на деле.
          ...(result.modelId ? { selectedModelId: result.modelId } : {}),
          activeJobIds: [result.jobId],
          ...(draftStillMatchesSent
            ? {
                draft: {
                  text: '',
                  attachments: [],
                  selectionStart: 0,
                  selectionEnd: 0,
                },
              }
            : {}),
        },
      })
    }
    deps.trackGeneration(
      targetFor(projectId, active.meta.id, result.assistantMessage.id),
      result.jobId,
    )
    return result
  }

  async function send(
    projectId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    generationTarget?: BeginTurnInput['generationTarget'],
    workspaceAgent = false,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ): Promise<BeginTurnResult> {
    // Pin the active conversation before waiting for a preference save. The
    // assistant uses sendToConversation directly because frame preparation can
    // add another asynchronous gap before this call.
    const conversationId = stateFor(projectId).snapshot.activeId
    if (!conversationId) throw new Error("No chat selected")
    return sendToConversation(projectId, conversationId, text, attachments, boardMemoryEnabled, generationTarget, workspaceAgent, packageRefinement, assistantMode, effort, folderContextEnabled)
  }

  async function recordUserMessage(
    projectId: string,
    text: string,
    attachments: PromptChatAttachment[],
  ): Promise<void> {
    const state = stateFor(projectId)
    const active = state.snapshot.active
    if (!active) throw new Error("No chat selected")
    const trimmed = text.trim()
    if (!trimmed) throw new Error("Message is empty")
    const result = await deps.recordPromptChatMessage(projectId, active.meta.id, {
      requestId: deps.id(),
      text: trimmed,
      attachments: structuredClone(attachments),
    })
    const current = state.pages.get(active.meta.id)
    if (!current) return
    current.messages = mergeMessages(current.messages, [result.userMessage])
    const keptDraft = structuredClone(current.meta.draft)
    current.meta = structuredClone(result.meta)
    current.meta.draft = keptDraft
    // Recording context is not sending the composer. Preserve even a draft
    // typed while the history request was pending, and persist it server-side.
    if (keptDraft.text || keptDraft.attachments.length) void enqueuePatch(projectId, current.meta.id, { draft: keptDraft }).catch(error => {
      notify(projectId, { localError: error instanceof Error ? error.message : 'Could not save draft' })
    })
    setPage(projectId, current)
    notify(projectId, {
      list: state.snapshot.list.map((item) => (
        item.id === current.meta.id
          ? {
              ...item,
              title: current.meta.title,
              updatedAt: current.meta.updatedAt,
              preview: result.userMessage.text,
            }
          : item
      )),
    })
  }

  async function rebuildContext(projectId: string): Promise<void> {
    const active = stateFor(projectId).snapshot.active
    if (!active) throw new Error("No chat selected")
    const result = await deps.rebuildPromptChatContext(projectId, active.meta.id)
    if (result.status === 'confirmation-required') {
      const price = result.memoryUpdate?.estimatedCostUsd, modelId = result.memoryUpdate?.modelId
      if (price === undefined || !modelId) throw new Error('Could not estimate the chat memory update. Refresh the chat.')
      if (!await deps.confirmCost({ modelId, inputTokens: 0, outputTokens: 4096, costUsd: price, requiresConfirmation: true, contextHealth: 'stale' })) return
      await deps.rebuildPromptChatContext(projectId, active.meta.id, { confirmedCostUsd: price, modelId })
    }
    await refreshConversation(projectId, active.meta.id)
  }

  function cancel(projectId: string, messageId: string): void {
    const state = stateFor(projectId)
    const active = state.snapshot.active
    if (!active) return
    cancelPreparation(state, active.meta.id)
    const message = active.messages.find((item) => item.id === messageId)
    if (!message?.jobId) return
    // Keep polling until in-flight file commits and their receipts settle.
    const nextMessage: PromptChatMessage = message.agentTaskId
      ? { ...message, progressText: 'Stopping…', error: 'Stopping…' }
      : { ...message, status: 'cancelled', error: 'Stopping…' }
    setPage(projectId, {
      ...active,
      messages: active.messages.map((item) => (item.id === messageId ? nextMessage : item)),
    })
    void Promise.resolve(deps.cancelGeneration(message.jobId)).catch((error) => {
      notify(projectId, {
        localError: errorText(error, "Failed to stop reply"),
      })
    })
  }

  async function retry(projectId: string, messageId: string): Promise<void> {
    const snapshot = stateFor(projectId).snapshot
    const workspaceSupported = snapshot.workspaceAgentSupported === true
    const active = snapshot.active
    const assistant = active?.messages.find((item) => item.id === messageId)
    const user = active?.messages.find((item) => item.id === assistant?.requestMessageId)
    if (!user) throw new Error("Original request not found")
    await send(projectId, user.text, user.attachments ?? [], user.boardMemoryEnabled ?? assistant?.boardMemoryEnabled,
      user.generationTarget ?? assistant?.generationTarget, workspaceSupported ? (user.workspaceAgent ?? assistant?.workspaceAgent) : false,
      undefined, user.assistantMode ?? assistant?.assistantMode ?? assistant?.workspaceTask?.assistantMode,
      user.effort ?? assistant?.effort ?? assistant?.workspaceTask?.effort,
      workspaceSupported ? (user.folderContextEnabled ?? assistant?.folderContextEnabled) : false)
  }

  async function rename(
    projectId: string,
    conversationId: string,
    title: string,
  ): Promise<void> {
    const state = stateFor(projectId)
    const current = state.pages.get(conversationId)
    if (current) {
      setPage(projectId, {
        ...current,
        meta: { ...current.meta, title: title.trim() },
      })
    }
    notify(projectId, {
      list: state.snapshot.list.map((item) => (
        item.id === conversationId ? { ...item, title: title.trim() } : item
      )),
    })
    await enqueuePatch(projectId, conversationId, { title })
  }

  async function trashConversation(projectId: string, conversationId: string): Promise<void> {
    await flush(projectId)
    const stateBeforeTrash = stateFor(projectId)
    cancelPreparation(stateBeforeTrash, conversationId)
    await deps.trashPromptChat(projectId, conversationId, deps.id())
    delivery.cancel(projectId, conversationId)
    const state = stateFor(projectId)
    state.pages.delete(conversationId)
    await refreshList(projectId)
    if (state.snapshot.activeId === conversationId) {
      const nextId = state.snapshot.list[0]?.id ?? null
      if (nextId) await selectConversation(projectId, nextId)
      else {
        const created = await createConversation(projectId)
        notify(projectId, { activeId: created.id })
      }
    }
  }

  async function restore(projectId: string, conversationId: string): Promise<void> {
    const state = stateFor(projectId)
    const navigationAttempt = beginNavigation(state)
    try {
      // Restoring a chat changes the same server-side activeConversationId as
      // selecting one. Queue it with the other active-chat mutations so a
      // restore cannot race a newer selection and later resurrect itself on
      // the next reload.
      const { conversation } = await enqueueChatMutation(state, () => (
        deps.restorePromptChat(projectId, conversationId, deps.id())
      ))
      const requestStart = capturePageRequest(state, conversation.id)
      const loaded = await deps.loadPromptChatPage(projectId, conversation.id)
      // A newer selection may have loaded and mutated this page while the
      // restore read was in flight. Its page is authoritative; do not replace
      // it with the stale restore response (the merge below handles ordinary
      // cached-page races when this restore still owns navigation).
      if (navigationIsCurrent(state, navigationAttempt)) {
        const merged = mergeLoadedPage(loaded, state.pages.get(conversation.id), requestStart)
        state.pages.set(conversation.id, merged)
        registerJobs(projectId, merged)
      }
      await refreshList(projectId)
      if (!navigationIsCurrent(state, navigationAttempt)) return
      notify(projectId, { activeId: conversation.id })
    } finally {
      finishNavigation(state, navigationAttempt)
    }
  }

  async function permanentDelete(projectId: string, conversationId: string): Promise<void> {
    await deps.deletePromptChatPermanent(projectId, conversationId, deps.id())
    delivery.cancel(projectId, conversationId)
    await refreshList(projectId)
  }

  function setDrawerOpen(projectId: string, open: boolean): void {
    notify(projectId, { drawerOpen: open })
  }

  async function flush(projectId: string): Promise<void> {
    const state = stateFor(projectId)
    for (const [conversationId, timer] of [...state.draftTimers]) {
      deps.unschedule(timer)
      state.draftTimers.delete(conversationId)
      const draft = state.pages.get(conversationId)?.meta.draft
      if (draft) await enqueuePatch(projectId, conversationId, { draft: structuredClone(draft) })
    }
    await Promise.all([...state.patchChains.values()])
  }

  return {
    getSnapshot: (projectId) => stateFor(projectId).snapshot,
    subscribe(projectId, listener) {
      const state = stateFor(projectId)
      state.listeners.add(listener)
      return () => {
        state.listeners.delete(listener)
        if (state.listeners.size === 0) evictStaleStates()
      }
    },
    loadProject,
    refreshList,
    refreshConversation,
    createConversation,
    selectConversation,
    loadOlder,
    setModel,
    patchDraft,
    send,
    sendToConversation,
    recordUserMessage,
    estimate,
    setBoardMemoryEnabled,
    waitForBoardMemoryPreference,
    rebuildContext,
    cancel,
    retry,
    rename,
    trash: trashConversation,
    restore,
    permanentDelete,
    setDrawerOpen,
    flush,
    async appendMessages(projectId, conversationId, messages): Promise<void> {
      const state = stateFor(projectId)
      const conversation = state.pages.get(conversationId)
      if (!conversation) return
      const input: AppendHistoryMessagesInput = {
        requestId: deps.id(),
        messages: messages.map((message) => ({
          role: message.role,
          text: message.text,
          ...(message.role === 'assistant' ? { reply: message.reply ?? '' } : {}),
        })),
      }
      const result = await deps.appendPromptChatHistoryMessages(
        projectId,
        conversationId,
        input,
      )
      const current = state.pages.get(conversationId)
      if (!current) return
      current.messages = mergeMessages(current.messages, result.messages)
      current.meta = structuredClone(result.meta)
      setPage(projectId, current)
      await refreshList(projectId)
    },
  }
}

export { setBrowserCloudPromptChatTransport }

const promptTransport = createEditionPromptChatTransport(api)

const browserDeps: PromptChatStoreDeps = {
  ...promptTransport,
  cancelGeneration,
  trackGeneration: (target, jobId) => trackGeneration(target, jobId, 'text'),
  registerSink: (projectId, sink) => registerGenerationSink('prompt-chat', projectId, sink),
  // порог здесь серверный: он сам присылает PROMPT_CHAT_COST_CONFIRM_REQUIRED,
  // когда ответ дороже настройки
  confirmCost: (estimate) => askConfirm(assistantCostConfirmation(estimate)),
  schedule: (callback, delayMs) => window.setTimeout(callback, delayMs),
  unschedule: (timer) => window.clearTimeout(timer as number),
  id: () => newId(),
}

export const promptChatStore = createPromptChatStore(browserDeps)
