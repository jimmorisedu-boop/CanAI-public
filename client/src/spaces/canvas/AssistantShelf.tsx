import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import { IconChats, IconPlus } from '../../ui/icons'
import { InlineNotice } from '../../ui/InlineNotice'
import { useWorkspaceCanvasDelivery } from './useWorkspaceCanvasDelivery'
import type { CatalogModel } from '../../types'
import type { CanvasStore } from './konva/canvasStore'
import { itemToRef, type SelectionRef } from './konva/selection'
import { detectGenerationIntent } from './assistantIntent'
import type { StudioEntityTarget } from './assistantEntityChips'
import { requestAssistantInvoke } from './assistantInvokeBus'
import { requestGenerationFocus } from './generationFocusBus'
import {
  canRetryGeneration,
  getGenerationTasks,
  retryGeneration,
  subscribeGenerationTasks,
  type GenerationTask,
} from './generationRegistry'
import { requestPromptChatDrop } from './promptChatDropBus'
import { useStudioKit } from './studioKitStore'
import { BoardMemoryCache } from './boardMemoryCache'
import { useContentVersion } from './konva/useStore'
import { promptChatStore } from './promptChatStore'
import { PromptChatDrawer } from './PromptChatDrawer'
import { planRefPick } from './assistantRefPick'
import { requestAddPromptAsset } from './promptAssetBus'
import { showToast } from './toastBus'
import { PromptChatReferenceHistory } from './PromptChatReferenceHistory'
import {
  refsForAssistantMessage,
  selectionFromAttachment,
  type AssistantPlanExecutionContext,
} from './assistantAsk'
import { resolveScenarioGenerationRefs } from './scenarioGenerationRefs'
import { AssistantProjectSources } from '../../projects/workspace/AssistantProjectSources'
import { AssistantThreadSidebar } from './AssistantThreadSidebar'
import { workingContext } from '../../../../packages/prompt-chat/continuity'
import { isWorkspaceScenarioMessage } from '../../../../packages/prompt-chat/scenarioGeneration'
import { clampShelfHeight, resizeShelfHeight, SHELF_MIN_HEIGHT } from './assistantShelfHeight'
import { assistantModelOptions, modelSelectHint } from './assistantModelHint'
import { promptChatMemoryWarning } from './promptChatStatusModel'
import { modelTransitionMarkers } from './promptChatViewModel'
import type { AssistantCanvasPrompt, PromptChatMessage } from './promptChatTypes'
import { characterStageForActions, type PrepareGenerationAction } from '../../../../packages/prompt-chat/actions.js'
import { useT } from '../../i18n/context.js'
import { AssistantMessage } from './AssistantMessageItem'
import { renderMarkdown, type EntityRenderContext } from './assistantMarkdown'
import { summarizeBoardGenerationTasks } from './assistantPlanEstimate'


const EMPTY_GENERATION_TASKS: GenerationTask[] = []

function usePromptChatSnapshot(projectId: string) {
  const subscribe = useCallback(
    (listener: () => void) => promptChatStore.subscribe(projectId, listener),
    [projectId],
  )
  const getSnapshot = useCallback(
    () => promptChatStore.getSnapshot(projectId),
    [projectId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}


export function collectHistoricalAssistantMessageIds(messages: PromptChatMessage[]): Set<string> {
  return new Set(
    messages
      // Legacy V1 turns may have no status at all.  They are still history;
      // otherwise a later render (or completion of a newly opened chat) could
      // mistake their prompts for a fresh generation order.  A response that
      // is currently in flight stays eligible so it can finish and dispatch
      // once; cancelled turns are terminal and must never restart.
      .filter((m) => m.role === 'assistant' && (
        m.status === undefined
        || m.status === 'done'
        || m.status === 'error'
        || m.status === 'cancelled'
      ))
      .map((m) => m.id),
  )
}

/**
 * Claims the one paid canvas dispatch allowed for an assistant response.
 *
 * The automatic path and the per-message button can run in the same render
 * window.  Keeping the claim in one synchronous helper makes the async
 * boundary harmless: the second caller sees the in-flight id and does not
 * create a duplicate paid generation.
 */
export function claimAssistantDispatch(
  messageId: string,
  inFlight: Set<string>,
  dispatched: Record<string, string[]>,
): boolean {
  if (inFlight.has(messageId) || Boolean(dispatched[messageId])) return false
  inFlight.add(messageId)
  return true
}

// Ручка живёт на верхней кромке промпт-бара, отдельно от ленты помощника.
export function AssistantShelfResizeGrip({ height, shelfRef, onHeightChange }: {
  height: number
  shelfRef: RefObject<HTMLElement>
  onHeightChange(height: number): void
}) {
  const t = useT()
  const resizeCleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => resizeCleanup.current?.(), [])
  const viewportHeight = typeof window === 'undefined' ? 720 : window.innerHeight

  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return
    event.preventDefault()
    resizeCleanup.current?.()
    const startY = event.clientY
    const startHeight = shelfRef.current?.getBoundingClientRect().height ?? height
    const pointerId = event.pointerId
    const handle = event.currentTarget
    try { handle.setPointerCapture(pointerId) } catch { /* window listeners still resize */ }
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return
      onHeightChange(resizeShelfHeight(startHeight, startY, next.clientY, window.innerHeight))
    }
    const stop = (next?: PointerEvent) => {
      if (next && next.pointerId !== pointerId) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      try { handle.releasePointerCapture(pointerId) } catch { /* capture is optional */ }
      resizeCleanup.current = null
    }
    resizeCleanup.current = stop
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  return (
    <div
      className="prompt-bar-grip"
      role="separator"
      aria-label={t('Change assistant window height')}
      aria-orientation="horizontal"
      aria-valuenow={Math.round(height)}
      aria-valuemin={SHELF_MIN_HEIGHT}
      aria-valuemax={clampShelfHeight(Number.MAX_SAFE_INTEGER, viewportHeight)}
      tabIndex={0}
      onPointerDown={startResize}
      onKeyDown={(event) => {
        const currentHeight = shelfRef.current?.getBoundingClientRect().height ?? height
        // Стрелки ручки не должны двигать выделенные объекты на холсте.
        const nextHeight = event.key === 'ArrowUp' ? currentHeight + 24
          : event.key === 'ArrowDown' ? currentHeight - 24
          : event.key === 'Home' ? SHELF_MIN_HEIGHT
          : null
        if (nextHeight === null) return
        event.preventDefault()
        event.stopPropagation()
        onHeightChange(clampShelfHeight(nextHeight, window.innerHeight))
      }}
    >
      <i aria-hidden="true" />
    </div>
  )
}

// Лента всегда смонтирована: переключение режима сохраняет её прокрутку.
export function AssistantShelf({
  projectId,
  store,
  models,
  refs,
  height,
  shelfRef,
  fitHistory = false,
  pause,
  hidden = false,
  workbenchOpen = false,
  folderName = null,
  folderConnected = false,
  onToggleWorkbench,
  onRunPlan,
  onRevisePlan,
  onGenerateOnCanvas,
  onFocusSlots,
  onCanvasAction,
}: {
  projectId: string
  store: CanvasStore
  models: CatalogModel[]
  refs?: readonly SelectionRef[]
  height: number
  shelfRef?: RefObject<HTMLElement>
  fitHistory?: boolean
  // плашка активной паузы рисуется владельцем (PromptBar),
  // потому что ответ на паузу вводится в общее поле под лентой
  pause?: ReactNode
  // прячем стилем, а не размонтированием: окно всегда смонтировано, чтобы
  // scrollTop ленты не сбрасывался при переключении вкладок «Промпт ↔ Чат»
  hidden?: boolean
  workbenchOpen?: boolean
  folderName?: string | null
  folderConnected?: boolean
  onToggleWorkbench?(): void
  onRunPlan?(context: AssistantPlanExecutionContext & { instruction?: string }): void
  onRevisePlan?(context: AssistantPlanExecutionContext): void
  onGenerateOnCanvas?(
    prompts: AssistantCanvasPrompt[],
    mediaKind?: 'image' | 'video',
    refs?: SelectionRef[],
    boardMemoryEnabled?: boolean,
    generationTarget?: PromptChatMessage['generationTarget'],
    onSlotsPlaced?: (slotIds: string[]) => void,
  ): Promise<string[]>
  onFocusSlots?(slotIds: string[]): void
  onCanvasAction?(): void
}) {
  const t = useT()
  const snapshot = usePromptChatSnapshot(projectId)
  useWorkspaceCanvasDelivery(store, projectId)
  const [localError, setLocalError] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [threadSearch, setThreadSearch] = useState('')
  const [dispatchedMessages, setDispatchedMessages] = useState<Record<string, string[]>>({})
  const currentConversationId = snapshot.active?.meta.id ?? null
  const workspaceTaskId = snapshot.active?.messages.find(message => message.agentTaskId
    && (message.status === 'queued' || message.status === 'running'))?.agentTaskId
  useEffect(() => {
    if (hidden || !workspaceTaskId || !currentConversationId) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try { await promptChatStore.refreshConversation(projectId, currentConversationId, true) }
      catch { /* The normal job delivery path owns connection errors and retries. */ }
      if (active) timer = setTimeout(() => { void refresh() }, 1000)
    }
    timer = setTimeout(() => { void refresh() }, 500)
    return () => { active = false; clearTimeout(timer) }
  }, [projectId, currentConversationId, workspaceTaskId, hidden])
  const seenHistoricalIdsRef = useRef<Set<string> | null>(null)
  const lastConversationIdRef = useRef<string | null>(null)
  const inFlightDispatchesRef = useRef<Set<string>>(new Set())

  // Память доски считаем на один шельф ОДИН раз на изменение холста
  // (contentVersion), а не в каждом ответе/тике таймера сообщения. Общий
  // BoardMemoryCache — memo/incremental selector: полный обход items случается
  // только при реальной смене содержимого; пан/зум/выделение и ре-рендер ленты
  // версию не трогают, поэтому обхода не бывает (счётчик recomputeCount читают
  // регрессионные тесты, план строки 574/665).
  const contentVersion = useContentVersion(store)
  const boardMemoryCacheRef = useRef<BoardMemoryCache | null>(null)
  if (boardMemoryCacheRef.current === null) {
    boardMemoryCacheRef.current = new BoardMemoryCache()
  }
  const boardMemory = snapshot.boardMemoryEnabled
    ? boardMemoryCacheRef.current.get(store.getItems(), contentVersion)
    : null
  const studioKit = useStudioKit(projectId)
  const boardTasks = useSyncExternalStore(subscribeGenerationTasks, getGenerationTasks, () => EMPTY_GENERATION_TASKS)
  const boardJobs = useMemo(
    () => summarizeBoardGenerationTasks(boardTasks, projectId),
    [boardTasks, projectId],
  )
  const retryableJobIds = useMemo(
    () => boardJobs.failedJobIds.filter((id) => canRetryGeneration(id)),
    [boardJobs.failedJobIds],
  )
  const entityCtx = useMemo<EntityRenderContext>(() => {
    const kitAliasesByItem = new Map<string, string[]>()
    for (const asset of studioKit) {
      const list = kitAliasesByItem.get(asset.itemId) ?? []
      list.push(asset.alias)
      kitAliasesByItem.set(asset.itemId, list)
    }
    const items = store.getItems()
    const entities: StudioEntityTarget[] = items.map((item) => ({
      kind: 'board',
      id: item.id,
      label: item.name || item.text?.slice(0, 32) || item.id,
      aliases: kitAliasesByItem.get(item.id),
    }))
    return {
      entities,
      onHoverBoard: (itemId) => store.focusOnboardingItem(itemId, 1600),
      onRevealBoard: (itemId) => {
        store.revealItems([itemId])
        onCanvasAction?.()
      },
      onPickFile: (filePath) => {
        requestPromptChatDrop({ kind: 'text', text: `@${filePath}`, deduplicate: true })
      },
    }
  }, [store, contentVersion, studioKit, onCanvasAction])

  function requestBoardMemoryEnabled(message: PromptChatMessage): boolean {
    // Current board OFF is authoritative for late/manual clicks. A response
    // created while OFF keeps its frozen false choice after re-enabling.
    return snapshot.boardMemoryEnabled && message.boardMemoryEnabled !== false
  }

  // При переключении диалога сбрасываем снимок исторических сообщений
  if (lastConversationIdRef.current !== currentConversationId) {
    lastConversationIdRef.current = currentConversationId
    seenHistoricalIdsRef.current = null
  }

  const collapsed = height <= SHELF_MIN_HEIGHT

  // Автоматический запуск на холсте, если пользователь давал прямое поручение
  // («сделай 10 фото или видео») и помощник подготовил готовые промпты.
  // ⚠️ Старые сообщения из истории никогда не запускаются повторно при загрузке страницы!
  useEffect(() => {
    if (!onGenerateOnCanvas) return
    // A preference write freezes the request contract. Wait for its durable
    // result before any automatic response launch can reach the canvas.
    if (snapshot.boardMemorySaving) return
    const msgs = snapshot.active?.messages
    if (!msgs || msgs.length === 0) return

    // При первой инициализации списка сообщений в этом диалоге
    // помечаем ВСЕ существующие сообщения со статусом 'done' / 'error' как исторические,
    // чтобы они никогда не запускались автоматически при открытии диалога или страницы!
    if (seenHistoricalIdsRef.current === null) {
      seenHistoricalIdsRef.current = collectHistoricalAssistantMessageIds(msgs)
      return
    }

    const lastMsg = msgs[msgs.length - 1]
    if (lastMsg.role !== 'assistant') return
    if (lastMsg.assistantMode === 'plan') return
    if (lastMsg.status === 'running' || lastMsg.status === 'submitting' || lastMsg.status === 'queued') return
    const scenarioPrompts = isWorkspaceScenarioMessage(lastMsg) ? lastMsg.scenarioGeneration.prompts : lastMsg.prompts ?? []
    const stagedActions = (lastMsg.actions ?? []).filter((action): action is PrepareGenerationAction => action.kind === 'prepare-generation')
    const stagedStages = characterStageForActions(stagedActions)
    if (stagedActions.some(action => {
      const stage = stagedStages.get(action)
      return stage === 'portrait' || stage === 'uses-portrait'
    })) return
    if (scenarioPrompts.length === 0) return
    if (seenHistoricalIdsRef.current.has(lastMsg.id)) return
    if (inFlightDispatchesRef.current.has(lastMsg.id)) return
    if (dispatchedMessages[lastMsg.id]) return

    const intent = detectGenerationIntent(msgs, msgs.length - 1)
    if (intent.isGenerationOrder) {
      // Синхронно блокируем повторный запуск в этом же сеансе
      if (!claimAssistantDispatch(lastMsg.id, inFlightDispatchesRef.current, dispatchedMessages)) return
      seenHistoricalIdsRef.current.add(lastMsg.id)

      void (async () => {
        try {
          const sourceRefs = refsForAssistantMessage(msgs, lastMsg)
          const resolvedRefs = await resolveScenarioGenerationRefs({
            projectId,
            conversationId: currentConversationId ?? '',
            message: lastMsg,
            refs: sourceRefs,
          })
          const slots = await onGenerateOnCanvas(
            scenarioPrompts,
            // A saved target is an admission contract.  The intent detector
            // only sees the user's prose and may infer "video" from words in
            // a brief even when the assistant response was quoted for an
            // image target.  Never let that heuristic override the frozen
            // target carried by the response.
            lastMsg.generationTarget?.kind ?? intent.mediaKind,
            resolvedRefs,
            requestBoardMemoryEnabled(lastMsg),
            lastMsg.generationTarget,
          )
          if (slots && slots.length > 0) {
            setDispatchedMessages((prev) => ({ ...prev, [lastMsg.id]: slots }))
          } else {
            inFlightDispatchesRef.current.delete(lastMsg.id)
          }
        } catch (error) {
          setLocalError(error instanceof Error ? error.message : t('Could not start generation'))
          inFlightDispatchesRef.current.delete(lastMsg.id)
        }
      })()
    }
  }, [snapshot.active?.messages, snapshot.boardMemorySaving, onGenerateOnCanvas, dispatchedMessages])

  /** Клик по миниатюре в ленте: объект возвращается в работу. Выделение на
   *  доске и есть добавление в референсы — чипы промпт-бара его зеркалят. */
  function pickHistoryRef(ref: SelectionRef, additive: boolean): void {
    const action = planRefPick(ref, {
      onBoard: Boolean(store.getItem(ref.shapeId)),
      additive,
      selected: [...store.getSelectedIds()],
    })
    if (action.kind === 'select') {
      store.setSelection(action.ids)
      return
    }
    if (action.kind === 'manual') {
      // Объекта на доске уже нет — кладём ручным чипом по ссылке, как с полки.
      requestAddPromptAsset(action.ref)
      showToast(t('The object is not on the board - added a reference via the link'))
    }
  }

  const [rebuildingContext, setRebuildingContext] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const followBottomRef = useRef(true)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const messages = snapshot.active?.messages ?? []
  useEffect(() => {
    followBottomRef.current = true
    setAwayFromLatest(false)
    const list = listRef.current
    if (list) list.scrollTop = list.scrollHeight
    if (!list || typeof ResizeObserver === 'undefined') return
    // Width changes reflow a long answer. Keep the latest reply in view only
    // while following it; resizing must not interrupt reading older messages.
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (frame) window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (followBottomRef.current) list.scrollTop = list.scrollHeight
      })
    })
    observer.observe(list)
    return () => {
      observer.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [snapshot.activeId])
  const transitionMarkers = modelTransitionMarkers(messages)
  const memoryWarning = promptChatMemoryWarning(snapshot.active?.contextHealth ?? 'ready')
  const memoryUpdate = snapshot.active?.memoryUpdate
  const memoryUpdating = memoryUpdate?.status === 'queued' || memoryUpdate?.status === 'running'
  const memoryConfirmation = memoryUpdate?.status === 'confirmation-required'
  const memoryConversationId = snapshot.active?.meta.id
  useEffect(() => {
    if (!memoryUpdating || !memoryConversationId) return
    let stopped = false, failures = 0
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try { await promptChatStore.refreshConversation(projectId, memoryConversationId, true); failures = 0 }
      catch { failures++; if (!stopped && failures >= 5) setLocalError('Could not refresh chat memory status. Reopen the chat to continue checking.') }
      if (!stopped && failures < 5) timer = setTimeout(() => void poll(), 1500)
    }
    timer = setTimeout(() => void poll(), 1500)
    return () => { stopped = true; clearTimeout(timer) }
  }, [projectId, memoryConversationId, memoryUpdating])
  const modelNames = new Map(models.map((model) => [model.id, model.name]))

  useEffect(() => {
    const list = listRef.current
    if (!list || !followBottomRef.current) return
    list.scrollTop = list.scrollHeight
  }, [messages])

  async function retry(message: PromptChatMessage): Promise<void> {
    setLocalError(null)
    try {
      await promptChatStore.retry(projectId, message.id)
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "Failed to retry request")
    }
  }

  async function loadOlder(): Promise<void> {
    const list = listRef.current
    if (!list || loadingOlder || !snapshot.active?.before) return
    const previousHeight = list.scrollHeight
    setLoadingOlder(true)
    try {
      await promptChatStore.loadOlder(projectId)
      requestAnimationFrame(() => {
        const current = listRef.current
        if (current) current.scrollTop += current.scrollHeight - previousHeight
      })
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "Failed to load earlier messages")
    } finally {
      setLoadingOlder(false)
    }
  }

  async function rebuildContext(): Promise<void> {
    if (rebuildingContext) return
    setRebuildingContext(true)
    setLocalError(null)
    try {
      await promptChatStore.rebuildContext(projectId)
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "Failed to update memory")
    } finally {
      setRebuildingContext(false)
    }
  }

  const shelfBody = (
    <>
      <header className="assistant-shelf-head">
        <button type="button"
          className="icon-btn"
          aria-label={t('Chats')}
          aria-expanded={snapshot.drawerOpen}
          onClick={() => promptChatStore.setDrawerOpen(projectId, !snapshot.drawerOpen)}
        >
          <IconChats size={18} />
        </button>
        <strong title={snapshot.active?.meta.title === 'New chat' ? t('New chat') : snapshot.active?.meta.title}>
          {snapshot.active?.meta.title?.startsWith('[WORKING CONTEXT]')
            ? workingContext(snapshot.active.messages)?.stage || t('New chat')
            : snapshot.active?.meta.title && snapshot.active.meta.title !== 'New chat'
              ? snapshot.active.meta.title
              : t('New chat')}
        </strong>
        <select
          aria-label={t('Chat model')}
          title={snapshot.active ? undefined : modelSelectHint(snapshot.loadState)}
          value={snapshot.active?.meta.selectedModelId ?? ''}
          disabled={!snapshot.active}
          onChange={(event) => {
            setLocalError(null)
            void promptChatStore.setModel(projectId, event.target.value).catch((error) => {
              setLocalError(error instanceof Error ? error.message : "Failed to change model")
            })
          }}
        >
          {assistantModelOptions({
            models,
            selectedModelId: snapshot.active?.meta.selectedModelId,
            chatLoadState: snapshot.loadState,
            refs,
          }).map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled} title={option.title}>
              {option.label}
            </option>
          ))}
        </select>
        {onToggleWorkbench && (
          <button
            type="button"
            className={`icon-btn codex-workbench-toggle${workbenchOpen ? ' is-open' : ''}`}
            aria-label={workbenchOpen ? t('Compact panel') : t('Expand workbench')}
            aria-pressed={workbenchOpen}
            title={workbenchOpen ? t('Compact panel') : t('Expand workbench')}
            onClick={onToggleWorkbench}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              {workbenchOpen
                ? <path d="M6 2.5H2.5V6M10 13.5h3.5V10M2.5 2.5L6.5 6.5M13.5 13.5L9.5 9.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                : <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />}
            </svg>
          </button>
        )}
        <button type="button"
          className="icon-btn"
          aria-label={t('New chat')}
          onClick={() => {
            setLocalError(null)
            void promptChatStore.createConversation(projectId).catch((error) => {
              setLocalError(error instanceof Error ? error.message : "Failed to create chat")
            })
          }}
        >
          <IconPlus size={18} />
        </button>
      </header>

      <PromptChatDrawer
        open={snapshot.drawerOpen}
        conversations={snapshot.list}
        activeId={snapshot.activeId}
        trash={snapshot.trash}
        onClose={() => promptChatStore.setDrawerOpen(projectId, false)}
        onCreate={() => {
          void promptChatStore.createConversation(projectId).catch((error) => {
            setLocalError(error instanceof Error ? error.message : "Failed to create chat")
          })
        }}
        onSelect={(id) => {
          void promptChatStore.selectConversation(projectId, id).catch((error) => {
            setLocalError(error instanceof Error ? error.message : "Failed to open chat")
          })
        }}
        onRename={(id, title) => {
          void promptChatStore.rename(projectId, id, title).catch((error) => {
          setLocalError(error instanceof Error ? error.message : "Failed to rename chat")
          })
        }}
        onTrash={(id) => promptChatStore.trash(projectId, id).then(() => true, (error) => {
          setLocalError(error instanceof Error ? error.message : "Failed to delete chat")
          return false
        })}
        onRestore={(id) => promptChatStore.restore(projectId, id).catch((error) => {
          setLocalError(error instanceof Error ? error.message : "Failed to restore chat")
        })}
        onPermanentDelete={(id) => promptChatStore.permanentDelete(projectId, id).catch((error) => {
          setLocalError(error instanceof Error ? error.message : "Failed to delete the chat permanently")
        })}
      />

      {snapshot.loadState === 'loading' && (
        <InlineNotice
          className="prompt-chat-inline-notice"
          tone="info"
          title={t('Loading chat...')}
        />
      )}
      {snapshot.loadState === 'error' && (
        <InlineNotice
          className="prompt-chat-inline-notice"
          tone="error"
          title={t('Chat didn\'t load')}
          detail={snapshot.localError || undefined}
          action={{
            label: "Retry",
            onClick: () => void promptChatStore.loadProject(projectId, true),
          }}
        />
      )}
      {(memoryWarning || memoryUpdating || memoryConfirmation) && (
        <InlineNotice
          className="prompt-chat-inline-notice"
          tone="warning"
          title={t(memoryUpdating ? 'Updating chat memory' : memoryConfirmation ? 'Chat memory needs confirmation' : 'Chat memory is out of date')}
          detail={memoryUpdating ? 'Saved requests continue after restart. Your chat history stays available.'
            : memoryConfirmation ? 'Review the selected chat model and memory update price before continuing.'
            : memoryUpdate?.error ?? memoryWarning ?? undefined}
          action={{
            label: rebuildingContext || memoryUpdating ? "Updating..." : memoryConfirmation ? 'Review cost' : "Retry",
            disabled: rebuildingContext || memoryUpdating,
            onClick: () => void rebuildContext(),
          }}
        />
      )}

      {(boardJobs.active > 0 || boardJobs.failed > 0 || (boardJobs.done > 0 && boardJobs.donePlaceholderIds.length > 0)) && !collapsed && (
        <div className="codex-live-jobs-bar" role="status" aria-label={t('Board generation progress')}>
          <span className="codex-live-jobs-summary">
            {[
              boardJobs.active > 0 ? t('{0} running', { 0: boardJobs.active }) : '',
              boardJobs.done > 0 ? t('{0} ready', { 0: boardJobs.done }) : '',
              boardJobs.failed > 0 ? t('{0} failed', { 0: boardJobs.failed }) : '',
            ].filter(Boolean).join(' · ')}
          </span>
          <div className="codex-live-jobs-actions">
            {(boardJobs.active > 0 || boardJobs.done > 0) && (
              <button
                type="button"
                className="codex-queue-btn"
                onClick={() => {
                  requestGenerationFocus({ projectId, jobIds: [...boardJobs.activeJobIds, ...boardJobs.doneJobIds] })
                  onCanvasAction?.()
                }}
              >
                {t('Focus on board')}
              </button>
            )}
            {retryableJobIds.length > 0 && (
              <button
                type="button"
                className="codex-queue-btn"
                onClick={() => {
                  void Promise.allSettled(retryableJobIds.map((id) => retryGeneration(id)))
                }}
              >
                {t('Retry failed')}
              </button>
            )}
            {boardJobs.done > 0 && (
              <button
                type="button"
                className="codex-queue-btn"
                onClick={() => {
                  const idSet = new Set(boardJobs.donePlaceholderIds)
                  const refs = store.getItems()
                    .filter((item) => idSet.has(item.id) || (item.sourceJobId ? boardJobs.doneJobIds.includes(item.sourceJobId) : false))
                    .map((item) => itemToRef(item))
                    .filter((ref): ref is SelectionRef => ref !== null && ref.kind === 'image')
                    .slice(0, 6)
                  requestAssistantInvoke({
                    text: t('Review these attached results against the brief: highlight strengths, list defects, and suggest fixes.'),
                    refs,
                    assistantMode: 'act',
                    autoSend: true,
                  })
                }}
              >
                {t('Check results against brief')}
              </button>
            )}
          </div>
        </div>
      )}

      <div
        className="prompt-chat-messages"
        style={{ display: collapsed ? 'none' : undefined }}
        ref={listRef}
        role="log"
        aria-label={t('Conversation')}
        tabIndex={collapsed ? -1 : 0}
        aria-live="polite"
        onScroll={(event) => {
          const element = event.currentTarget
          followBottomRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 80
          setAwayFromLatest(!followBottomRef.current)
          if (element.scrollTop <= 24 && snapshot.active?.before && !loadingOlder) {
            void loadOlder()
          }
        }}
      >
        {snapshot.active?.before && (
          <button
            type="button"
            className="prompt-chat-load-older"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {loadingOlder ? t('Loading…') : t('Show earlier messages')}
          </button>
        )}
        {snapshot.loadState === 'ready' && messages.length === 0 && (
          <div className="prompt-chat-empty">
            <strong>{t('Where do we start?')}</strong>
            <p>{t('Discuss an idea, write a prompt, or create something on the board.')}</p>
          </div>
        )}
        {messages.map((message, messageIndex) => {
          const isSystem = message.role === 'user' && message.text.startsWith('▶')
          return message.role === 'user' ? (
            <div key={message.id} className={`prompt-chat-message user ${isSystem ? 'system-action' : ''}`}>
              {(message.assistantMode === 'plan' || (message.effort && message.effort !== 'medium')) && (
                <div className="codex-user-pills">
                  {message.assistantMode === 'plan' && <span className="codex-turn-pill is-plan">{t('Plan')}</span>}
                  {message.effort === 'high' && <span className="codex-turn-pill">{t('Deep')}</span>}
                  {message.effort === 'low' && <span className="codex-turn-pill">{t('Fast')}</span>}
                </div>
              )}
              {workingContext([message]) ? <p>{t('Conversation context')}: {workingContext([message])!.stage} · {workingContext([message])!.scope}</p> : isSystem ? <p>{message.text}</p> : renderMarkdown(message.text, store, [], setLocalError, t)}
              {message.attachments && message.attachments.length > 0 && (
                <PromptChatReferenceHistory
                  refs={message.attachments.map(selectionFromAttachment)}
                  onPick={(ref, additive) => pickHistoryRef(ref, additive)}
                />
              )}
            </div>
          ) : (
            <div key={message.id} className="prompt-chat-assistant-turn">
              {transitionMarkers[messageIndex] && (
                <div className="prompt-chat-model-marker">
                  {modelNames.get(message.modelId ?? '') ?? message.modelId ?? "Model"}
                </div>
              )}
              <AssistantMessage
                message={message}
                latest={messageIndex === messages.length - 1}
                actionContext={currentConversationId ? { projectId, conversationId: currentConversationId, models } : undefined}
                refs={refsForAssistantMessage(messages, message)}
                store={store}
                entityCtx={entityCtx}
                dispatchedSlots={dispatchedMessages[message.id]}
                preferredModelLabel={boardMemory?.preferredImageModel?.modelName}
                onRunPlan={onRunPlan}
                onRevisePlan={onRevisePlan}
                onGenerate={onGenerateOnCanvas && !snapshot.boardMemorySaving && message.assistantMode !== 'plan' ? (prompts, requestedKind, onSlotsPlaced) => {
                  // Staged character sets intentionally have two paid phases:
                  // the portrait, then the shots after approval. Keep those
                  // claims separate; ordinary assistant responses retain the
                  // historical one-dispatch guard.
                  const staged = prompts.find(prompt => prompt.portraitAction?.stage === 'portrait' || prompt.portraitAction?.stage === 'uses-portrait')?.portraitAction?.stage
                  const dispatchKey = staged ? `${message.id}:${staged === 'portrait' ? 'portrait' : 'shots'}` : message.id
                  if (!claimAssistantDispatch(dispatchKey, inFlightDispatchesRef.current, dispatchedMessages)) return Promise.resolve([])
                  const sourceRefs = refsForAssistantMessage(messages, message)
                  return (async () => {
                    const resolvedRefs = await resolveScenarioGenerationRefs({
                      projectId,
                      conversationId: currentConversationId ?? '',
                      message,
                      refs: sourceRefs,
                    })
                    const hasPerCardKinds = prompts.some(prompt => prompt.mediaKind !== undefined)
                    const frozenTarget = hasPerCardKinds && requestedKind && message.generationTarget?.kind !== requestedKind
                      ? undefined
                      : message.generationTarget
                    return onGenerateOnCanvas(
                      prompts,
                      // Keep the response's frozen target authoritative.  A
                      // textual "video" mention in the originating request
                      // must not reject an admitted image batch.
                      requestedKind ?? message.generationTarget?.kind ?? detectGenerationIntent(messages, messageIndex).mediaKind,
                      resolvedRefs,
                      requestBoardMemoryEnabled(message),
                      frozenTarget,
                      onSlotsPlaced,
                    )
                  })().then((slots) => {
                    if (slots && slots.length > 0 && !staged) {
                      setDispatchedMessages((prev) => ({ ...prev, [message.id]: slots }))
                      onCanvasAction?.()
                    } else if (slots && slots.length > 0 && staged === 'portrait') {
                      // The card persists the exact slot/launch before this
                      // promise resolves. Release only this phase's in-memory
                      // claim so a failed portrait can be retried; its pending
                      // launch record still blocks a duplicate while running.
                      inFlightDispatchesRef.current.delete(dispatchKey)
                    } else if (slots && slots.length > 0) {
                      // Keep the stage-specific claim while allowing the next
                      // staged phase to run from the same Assistant response.
                      setDispatchedMessages((prev) => ({ ...prev, [dispatchKey]: slots }))
                    } else {
                      inFlightDispatchesRef.current.delete(dispatchKey)
                    }
                    return slots
                  }).catch((error) => {
                    setLocalError(error instanceof Error ? error.message : t('Could not start generation'))
                    inFlightDispatchesRef.current.delete(dispatchKey)
                    return []
                  })
                } : undefined}
                onFocusSlots={onFocusSlots}
                onRetry={(target) => void retry(target)}
                onError={setLocalError}
                onCanvasAction={onCanvasAction}
              />
              <AssistantProjectSources projectId={projectId} message={message} previewFolderImages />
            </div>
          )
        })}
      </div>

      {!collapsed && awayFromLatest && <button type="button" className="prompt-chat-latest ui-btn quiet" onClick={() => {
        const list = listRef.current
        if (list) list.scrollTop = list.scrollHeight
        followBottomRef.current = true
        setAwayFromLatest(false)
      }}>{t('Back to latest reply')}</button>}

      {pause}

      {(localError || (snapshot.loadState === 'ready' ? snapshot.localError : null)) && (
        <InlineNotice
          className="prompt-chat-inline-notice prompt-chat-local-notice"
          tone="error"
          title={t('Action failed')}
          detail={localError || snapshot.localError || undefined}
          onDismiss={localError ? () => setLocalError(null) : undefined}
        />
      )}
    </>
  )

  return (
    <section
      ref={shelfRef}
      className={`assistant-shelf${collapsed ? ' is-collapsed' : ''}${workbenchOpen ? ' is-workbench' : ''}${fitHistory ? ' fits-history' : ''}`}
      style={{ height: fitHistory ? undefined : height, maxHeight: fitHistory ? height : undefined, display: hidden ? 'none' : 'flex' }}
      aria-label={t('Assistant')}
      aria-hidden={hidden}
    >
      {workbenchOpen && !hidden ? (
        <div className="codex-workbench-shell">
          <AssistantThreadSidebar
            conversations={snapshot.list}
            activeId={snapshot.activeId}
            search={threadSearch}
            onSearchChange={setThreadSearch}
            onSelect={(id) => {
              void promptChatStore.selectConversation(projectId, id).catch((error) => {
                setLocalError(error instanceof Error ? error.message : 'Failed to open chat')
              })
            }}
            onCreate={() => {
              void promptChatStore.createConversation(projectId).catch((error) => {
                setLocalError(error instanceof Error ? error.message : 'Failed to create chat')
              })
            }}
            onTrash={(id) => {
              void promptChatStore.trash(projectId, id).catch((error) => {
                setLocalError(error instanceof Error ? error.message : 'Failed to delete chat')
              })
            }}
            onOpenTrash={() => promptChatStore.setDrawerOpen(projectId, !snapshot.drawerOpen)}
            projectId={projectId}
            onAttachKitItem={(itemId) => {
              const item = store.getItem(itemId)
              const ref = item ? itemToRef(item) : null
              if (ref) requestPromptChatDrop({ kind: 'reference', ref })
              else showToast(t('Pinned card is no longer on the board'))
            }}
            onRevealKitItem={(itemId) => {
              store.revealItems([itemId])
              onCanvasAction?.()
            }}
            folderName={folderName}
            folderConnected={folderConnected}
          />
          <div className="codex-workbench-main">{shelfBody}</div>
        </div>
      ) : shelfBody}
    </section>
  )
}
