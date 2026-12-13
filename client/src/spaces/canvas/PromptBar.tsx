import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { api, type Macro } from '../../api'
import type { JobKind, ProjectSource, ServerStatus } from '../../types'
import { IconArchive, IconAttach, IconCombine, IconCopy, IconEdit, IconImage, IconLLM, IconSound, IconStop, IconVideo, IconTrash, IconCollapse, IconMemory, IconPlus } from '../../ui/icons'
import { openArchive } from './archive/archiveBus'
import { usePromptCollapse } from './usePromptCollapse'
import { useT } from '../../i18n/context.js'
import { PriceBadge } from '../../ui/PriceBadge'
import { priceBadgeTitle } from '../../ui/quotePresentation'
import { useCompactLayout } from '../../ui/useCompactLayout'
import { onSettingsSaved, openSettings } from '../../settings/settingsBus'
import { onImageEditRequest } from './editorBus'
import { canGenerate, canStartGeneration } from './generationAvailability'
import { startServerStatusMonitor } from './serverStatusMonitor'
import { panelParams, useCatalogModels } from './genOptions'
import { isAutoModelId, selectableModelId } from './smartModelSelection'
import {
  registerGenerationComposer,
  type GenerationComposerRequest,
} from './generationComposerBus'
import { PromptComposerField } from './PromptComposerField'
import { promptPlaceholder } from './promptPlaceholder'
import { onAddPromptAsset } from './promptAssetBus'
import { onPromptFill } from './promptFillBus'
import { PromptMacros } from './PromptMacros'
import { AssistantShelf, AssistantShelfResizeGrip } from './AssistantShelf'
import { AssistantPreparationProgress } from './AssistantPreparationProgress'
import { ProjectMemoryNotice } from '../../projects/workspace/ProjectMemoryNotice'
import { AssistantPresets } from './AssistantPresets'
import { askAssistant, activeAssistantMessageId, approvedPlanExecutionText, planRequiresGenerationTarget, recordAssistantScenarioInput, type AssistantPlanExecutionContext } from './assistantAsk'
import { assistantScenarioInput } from './assistantScenarioInput'
import { clampShelfHeight, SHELF_DEFAULT_HEIGHT, WORKBENCH_DEFAULT_HEIGHT } from './assistantShelfHeight'
import { boardMemoryToggleShown, promptChatStore } from './promptChatStore'
import type { AssistantCanvasPrompt, AssistantEffort, AssistantMode, QueuedFollowUp } from './promptChatTypes'
import {
  enqueueQueuedFollowUp,
  queuedFollowUpsFor,
  removeQueuedFollowUp,
  shouldDispatchQueuedFollowUp,
  type QueuedFollowUpState,
} from './promptFollowUpQueue'
import { AssistantContextMeter } from './AssistantContextMeter'
import { computeContextMeter } from './contextMeterModel'
import { filterSlashCommands, matchExactSlashCommand, parseSlashCommandTrigger, type AssistantSlashCommand } from './assistantSlashCommands'
import { collectMentionCandidates, applyMentionInsertion, detectMentionTrigger, rankMentionCandidates, type MentionCandidate } from './assistantFileMentions'
import { registerAssistantInvokeHandler, type AssistantInvokeRequest } from './assistantInvokeBus'
import { openCompareViewer } from './compare/compareBus'
import { onMacrosChanged } from './macrosBus'
import { setActiveStudioKitProject, useStudioKit } from './studioKitStore'
import {
  allStudioRecipes,
  deleteCustomStudioRecipe,
  saveCustomStudioRecipe,
  type StudioRecipe,
} from './studioRecipes'
import { showToast } from './toastBus'
import { usePromptDraft } from './continuity/usePromptDraft'
import { draftModelCatalog } from './continuity/sessionDraftModel'
import {
  draftFromComposer,
  refsFromConversationDraft,
  resolvePromptEnterAction,
} from './promptChatComposer'
import { pendingDiscussDraftToRestore } from './promptChatDraftRestore'
import { registerPromptChatDropHandler } from './promptChatDropBus'
import { composerReferenceView } from './composerReferenceView'
import { PromptNotices } from './PromptNotices'
import { PromptSettingsRow } from './PromptSettingsRow'
import { PromptSettingsSection } from './PromptSettingsSection'
import { ReferenceChips } from './ReferenceChips'
import { shortText } from './RefChip'
import {
  clampMentionIndex,
  detectReferenceMention,
  insertReferenceTag,
  mediaReferences,
  referenceMentionCandidates,
  replaceComposerReference,
  removeComposerReference,
} from './referenceComposer'
import type { CanvasStore } from './konva/canvasStore'
import { isGifReference, itemToRef, type SelectionRef } from './konva/selection'
import type { Placeholder } from './konva/types'
import { assetToRef } from './konva/assetRef'
import { useSelectedItemIds, useSelectionRefs } from './konva/useStore'
import { PromptBarSeasonalAccent } from '../../ui/shaders'
import { getSketchTarget, onSketchTarget, setSketchTarget } from './sketchBus'
import { useExternalEdit } from './useExternalEdit'
import { useGeneration } from './useGeneration'
import { useAssistantPanel } from './useAssistantPanel'
import { useModelSelection } from './useModelSelection'
import { usePromptInputSize } from './usePromptInputSize'
import { usePromptTextHistory } from './usePromptTextHistory'
import { createPromptTargetHandlers, registerPromptOnboardingTargets, showOnboardingTarget } from './onboardingTargets'
import { announce } from '../../ui/announce'
import { reportOnboardingSuccess } from './onboardingEvents'
import { projectKey } from '../../projects/projectRef'
import {
  ActionDockModeTabs,
  actionDockCreateLabel,
  type ActionDockMode,
} from './ActionDock'
import type { ActionBatchMode } from './actionDockBatch'
import {
  dockLeadRefs,
  planDockLaunch,
  type DockLaunchState,
} from './actionDockLaunch'
import { planRevisionDraft, planSettingsError, resolvePlanVideoSettings, targetForAssistant } from './assistantCanvasLaunch'
import { zoomToBounds } from './konva/cameraOps'
import { animateCamera } from './konva/cameraAnimation'
import { useDockHelperRuns } from './useDockHelperRuns'
import {
  dockHelperEligibility,
  dockHelperHint,
  helperEstimateUsd,
} from './dockHelper'
import type { AssistantSelectionInfo } from './AssistantPresets'
import { executePromptBarSubmit } from './promptBarSubmit'
import { dispatchAssistantCanvasGeneration } from './assistantCanvasDispatch'


// Типы генерации на канвасе: картинка, видео и звук. Текста здесь нет — он
// уехал в помощника, и ветка kind === 'text' была недостижимой, поэтому тип
// сужен намеренно: такую ветку не даст написать компилятор. «other» (SAM и
// т.п.) живёт только в нодах.
type CanvasKind = 'image' | 'video' | 'audio'

import {
  buildPendingGenerationMetadata,
  handleSettledCanvasGeneration,
} from './canvasGenerationSettle'


// Реэкспорт ради прежних импортов: доставка результата переехала в свой
// модуль, чтобы ею мог пользоваться и планшет, где промпт-бара нет.
export {
  buildPendingGenerationMetadata,
  handleSettledCanvasGeneration,
  hasUsedGenerationReferences,
  settleCanvasGeneration,
} from './canvasGenerationSettle'


interface ReferenceReplacementSession {
  targetShapeId: string
  baseRefs: SelectionRef[]
  baselineSelectionKey: string
}

function readStoredAssistantMode(): AssistantMode {
  if (typeof window === 'undefined') return 'act'
  try {
    return window.localStorage.getItem('canai:assistant-mode') === 'plan' ? 'plan' : 'act'
  } catch {
    return 'act'
  }
}

function readStoredAssistantEffort(): AssistantEffort {
  if (typeof window === 'undefined') return 'medium'
  try {
    const raw = window.localStorage.getItem('canai:assistant-effort')
    return raw === 'low' || raw === 'high' ? raw : 'medium'
  } catch {
    return 'medium'
  }
}

export function PromptBar({
  store,
  projectId,
  projectSource = 'local',
  projectName,
  ready,
  chatOpen,
  onChatOpenChange,
  onBeforeWorkspaceTask,
}: {
  store: CanvasStore
  projectId: string
  projectSource?: ProjectSource
  /** Имя доски: у командной сеанс внешней правки берёт его только отсюда. */
  projectName?: string
  ready: boolean
  chatOpen: boolean
  onChatOpenChange(open: boolean): void
  onBeforeWorkspaceTask?(): Promise<unknown>
}) {
  const t = useT()
  const promptChatProjectId = projectKey({ source: projectSource, id: projectId })
  const compact = useCompactLayout()
  const [mode, setMode] = useState<ActionDockMode>(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('dockMode') === 'discuss') return 'discuss'
    return chatOpen ? 'discuss' : 'make'
  })
  const [assistantMode, setAssistantMode] = useState<AssistantMode>(readStoredAssistantMode)
  const [assistantEffort, setAssistantEffort] = useState<AssistantEffort>(readStoredAssistantEffort)
  const [workbenchOpen, setWorkbenchOpen] = useState(false)
  const [compactShelfHeight, setCompactShelfHeight] = useState<number | null>(null)
  const [workbenchHeight, setWorkbenchHeight] = useState(WORKBENCH_DEFAULT_HEIGHT)
  const assistantShelfRef = useRef<HTMLElement>(null)
  const requestedShelfHeight = workbenchOpen ? workbenchHeight : compactShelfHeight ?? SHELF_DEFAULT_HEIGHT
  const shelfHeight = typeof window === 'undefined'
    ? requestedShelfHeight
    : clampShelfHeight(requestedShelfHeight, window.innerHeight)
  // Follow-ups belong to the conversation that was busy when they were
  // entered. Keep a FIFO per chat so switching threads cannot replace (or
  // accidentally release) another chat's pending question.
  const [queuedFollowUps, setQueuedFollowUps] = useState<QueuedFollowUpState>({})
  const queuedDispatchRef = useRef<QueuedFollowUp | null>(null)
  const pendingAutoSendRef = useRef<{
    text: string
    refs: SelectionRef[]
    assistantMode?: AssistantMode
    /** Pin an invocation to the chat visible when it was requested. */
    conversationId: string | null
  } | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const [fileMentionIndex, setFileMentionIndex] = useState(0)
  const [compactingMemory, setCompactingMemory] = useState(false)
  function chooseAssistantMode(next: AssistantMode): void {
    setAssistantMode(next)
    if (typeof window !== 'undefined') {
      try { window.localStorage.setItem('canai:assistant-mode', next) } catch { /* Ignore storage quota errors. */ }
    }
  }
  function chooseAssistantEffort(next: AssistantEffort): void {
    setAssistantEffort(next)
    if (typeof window !== 'undefined') {
      try { window.localStorage.setItem('canai:assistant-effort', next) } catch { /* Ignore storage quota errors. */ }
    }
  }
  const discussOpen = mode === 'discuss'
  const modeRef = useRef<ActionDockMode>(mode)
  const askingRef = useRef(false)
  modeRef.current = mode
  useEffect(() => {
    const next: ActionDockMode = chatOpen ? 'discuss' : 'make'
    if (modeRef.current !== next) {
      modeRef.current = next
      setMode(next)
      if (next !== 'discuss') setWorkbenchOpen(false)
    }
  }, [chatOpen])
  function changeMode(next: ActionDockMode): void {
    modeRef.current = next
    setMode(next)
    if (next !== 'discuss') setWorkbenchOpen(false)
    onChatOpenChange(next === 'discuss')
  }
  const [compactSettingsOpen, setCompactSettingsOpen] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [kind, setKind] = useState<CanvasKind>('image')
  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null)
  // null means «проверка ещё не завершилась», not «server is down». Keep the
  // first paint quiet until the monitor has either confirmed a response or
  // exhausted its retry grace window.
  const [serverStatusReady, setServerStatusReady] = useState(false)
  const generationAvailable = canGenerate(serverStatus, projectSource)
  const [localError, setLocalError] = useState<string | null>(null)
  const [sketchTarget, setSketchTargetState] = useState<string | null>(getSketchTarget())
  const subscribePromptChat = useCallback(
    (listener: () => void) => promptChatStore.subscribe(promptChatProjectId, listener),
    [promptChatProjectId],
  )
  const getPromptChatSnapshot = useCallback(
    () => promptChatStore.getSnapshot(promptChatProjectId),
    [promptChatProjectId],
  )
  const promptChatSnapshot = useSyncExternalStore(
    subscribePromptChat,
    getPromptChatSnapshot,
    getPromptChatSnapshot,
  )
  const preparationMessage = promptChatSnapshot.activeId
    ? promptChatSnapshot.preparations?.[promptChatSnapshot.activeId]
    : undefined

  // опции генерации: модель, размер/пропорции, количество (как в Krea/Mixboard)
  const {
    models,
    defaults,
    catalogError,
    catalogErrorReason,
    catalogLoading,
    retryCatalog,
  } = useCatalogModels(projectSource)
  // Never launch against an empty or source-stale catalogue. The prompt and
  // references remain untouched while the selector recovers.
  const generationReady = !catalogLoading && canStartGeneration(serverStatus, models.length > 0, projectSource)
  const [count, setCount] = useState(1)
  const [batchMode, setBatchMode] = useState<ActionBatchMode>('together')
  const [confirmCostAboveUsd, setConfirmCostAboveUsd] = useState(1)
  // автокомплит inline-ссылок на референсы: печать «@» открывает список
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const promptDockRef = useRef<HTMLDivElement>(null)
  const { collapsed: panelCollapsed, toggle: togglePanel, expand: expandPanel } = usePromptCollapse(promptDockRef)
  const referenceChipsRef = useRef<HTMLDivElement>(null)
  const [mention, setMention] = useState<{
    query: string
    index: number
    start: number
  } | null>(null)

  // История поля для Ctrl+Z / Ctrl+Y живёт отдельным модулем (чистая логика +
  // тонкая обвязка): здесь она занимала полсотни строк посреди всего прочего.
  const { push: pushPromptHistory, undo: handleUndo, redo: handleRedo } =
    usePromptTextHistory(setPrompt)

  // размер поля (автовысота + тяга за верхнюю кромку) — отдельный хук
  const { isFocused, setIsFocused, startResize: startPromptResize, adjustHeight } =
    usePromptInputSize({ textareaRef, prompt, chatOpen: discussOpen })


  useEffect(() => {
    const statusMonitor = startServerStatusMonitor({
      read: api.status,
      publish: setServerStatus,
      onReady: () => setServerStatusReady(true),
    })
    window.addEventListener('online', statusMonitor.refresh)
    window.addEventListener('focus', statusMonitor.refresh)
    api.getSettings().then((settings) => setConfirmCostAboveUsd(settings.confirmCostAboveUsd)).catch(() => {})
    // после сохранения настроек статус перечитывается — баннер мок-режима
    // гаснет сразу после ввода ключа, без перезагрузки страницы
    const unsubscribe = onSettingsSaved(() => {
      statusMonitor.refresh()
      api.getSettings().then((settings) => setConfirmCostAboveUsd(settings.confirmCostAboveUsd)).catch(() => {})
    })
    return () => {
      unsubscribe()
      statusMonitor.dispose()
      window.removeEventListener('online', statusMonitor.refresh)
      window.removeEventListener('focus', statusMonitor.refresh)
    }
  }, [])

  useEffect(() => onSketchTarget(setSketchTargetState), [])

  // референсы = выделение канваса + вручную добавленные из полки ассетов
  const selRefs = useSelectionRefs(store)
  const selectedItemIds = useSelectedItemIds(store)
  const [manualRefs, setManualRefs] = useState<SelectionRef[]>([])
  const manualRefsRef = useRef<SelectionRef[]>([])
  manualRefsRef.current = manualRefs
  const [replacementSession, setReplacementSessionState] = useState<ReferenceReplacementSession | null>(null)
  const replacementSessionRef = useRef<ReferenceReplacementSession | null>(null)
  const promptAssetHandlerRef = useRef<(ref: SelectionRef) => void>(() => {})
  function setReplacementSession(next: ReferenceReplacementSession | null): void {
    replacementSessionRef.current = next
    setReplacementSessionState(next)
  }
  const canvasComposerRef = useRef<{
    projectId: string
    prompt: string
    refs: SelectionRef[]
  }>({ projectId, prompt: '', refs: [] })
  // Discuss can open before the first local conversation finishes loading.
  // Keep edits made in that small window until an active conversation exists;
  // otherwise the empty server draft would overwrite the visible composer.
  const pendingDiscussDraftRef = useRef<ReturnType<typeof draftFromComposer> | null>(null)
  const pendingInvokeRef = useRef<AssistantInvokeRequest | null>(null)
  const pendingInvokeConversationRef = useRef<string | null>(null)
  const applyInvokeRef = useRef<(
    request: AssistantInvokeRequest,
    baseText: string,
    baseRefs: SelectionRef[],
    conversationId?: string | null,
  ) => void>(() => {})
  const previousChatOpenRef = useRef(false)
  const previousConversationRef = useRef<string | null>(null)
  useEffect(() => {
    onAddPromptAsset((ref) => promptAssetHandlerRef.current(ref))
    return () => onAddPromptAsset(null)
  }, [])

  // При смене проекта очищаем ручные референсы и текст промпта
  useEffect(() => {
    setPrompt('')
    setManualRefs([])
    setBatchMode('together')
    setQueuedFollowUps({})
    queuedDispatchRef.current = null
    setReplacementSession(null)
    canvasComposerRef.current = { projectId, prompt: '', refs: [] }
    pendingDiscussDraftRef.current = null
    pendingInvokeRef.current = null
    pendingInvokeConversationRef.current = null
  }, [projectId, projectSource])

  useEffect(() => {
    const activeId = promptChatSnapshot.activeId
    const wasOpen = previousChatOpenRef.current
    const previousId = previousConversationRef.current
    const pending = promptChatSnapshot.active
      ? pendingDiscussDraftToRestore({
          pending: pendingDiscussDraftRef.current,
          wasOpen,
          previousConversationId: previousId,
          activeConversationId: activeId,
        })
      : null
    if (pending) {
      pendingDiscussDraftRef.current = null
      void promptChatStore.patchDraft(promptChatProjectId, pending).catch((error) => {
        setLocalError(error instanceof Error ? error.message : "Failed to save draft")
      })
    }
    if (discussOpen) {
      setReplacementSession(null)
      if (!wasOpen) {
        canvasComposerRef.current = {
          projectId,
          prompt,
          refs: manualRefs.map((ref) => ({ ...ref })),
        }
      }
      const draftRestoring = (!wasOpen || previousId !== activeId) && Boolean(promptChatSnapshot.active)
      const draft = draftRestoring && promptChatSnapshot.active
        ? (pending ?? promptChatSnapshot.active.meta.draft)
        : null
      const pendingInvoke = pendingInvokeRef.current
      const pendingInvokeConversation = pendingInvokeConversationRef.current
      // Do not consume an invocation while another chat is selected.
      if (pendingInvoke && (!pendingInvokeConversation || activeId === pendingInvokeConversation)) {
        pendingInvokeRef.current = null
        const pendingConversationId = pendingInvokeConversationRef.current
        pendingInvokeConversationRef.current = null
        applyInvokeRef.current(
          pendingInvoke,
          draft ? draft.text : (!wasOpen ? '' : promptRef.current),
          draft ? refsFromConversationDraft(draft) : (!wasOpen ? [] : manualRefsRef.current),
          pendingConversationId,
        )
      } else if (draft) {
        setPrompt(draft.text)
        setManualRefs(refsFromConversationDraft(draft))
        requestAnimationFrame(() => {
          const textarea = textareaRef.current
          if (!textarea) return
          textarea.focus()
          textarea.setSelectionRange(draft.selectionStart, draft.selectionEnd)
        })
      }
    } else if (wasOpen) {
      const saved = canvasComposerRef.current.projectId === projectId
        ? canvasComposerRef.current
        : { projectId, prompt: '', refs: [] }
      setPrompt(saved.prompt)
      setManualRefs(saved.refs.map((ref) => ({ ...ref })))
    }
    previousChatOpenRef.current = discussOpen
    previousConversationRef.current = activeId
  }, [discussOpen, promptChatSnapshot.activeId, projectId, projectSource])

  // Храним хронологический порядок выделения/добавления shapeId
  const orderedIdsRef = useRef<string[]>([])
  const lastProjectIdRef = useRef(projectId)
  if (lastProjectIdRef.current !== projectId) {
    lastProjectIdRef.current = projectId
    orderedIdsRef.current = []
  }

  // Что показываем чипами и отправляем на сервер — чистая функция с тестами:
  // порядок @-ссылок обязан совпадать с раскладкой image_urls на сервере, а во
  // время точечной замены чипы не должны шевелиться от нового выделения.
  const {
    order,
    refs,
    composerRefs,
    composerRefsKey,
    mediaRefs,
    textRefs,
    replacementTarget,
    replacementMediaNumber,
  } = composerReferenceView({
    chatOpen: discussOpen,
    selRefs,
    manualRefs,
    previousOrder: orderedIdsRef.current,
    replacement: replacementSession,
    // In image/every mode each selected shape is an independent source even
    // when two cards happen to reuse one media URL. Together mode keeps the
    // historical content de-duplication so one source is not sent twice.
    preserveContentDuplicates: kind === 'image',
  })
  orderedIdsRef.current = order
  const refsRef = useRef(composerRefs)
  refsRef.current = composerRefs
  const imageRefCount = mediaRefs.length


  // хук сам следит за текстом и своими состояниями; снаружи остаются только
  // причины, от которых меняется высота БАРА вокруг поля
  useEffect(() => {
    adjustHeight()
  }, [kind, mediaRefs.length, adjustHeight])

  /**
   * ⚠️ Текст, который человек НАПИСАЛ САМ, переписывает ровно одно действие —
   * снятие чипа (см. removeRef). Раньше это делал эффект по составу
   * референсов: пропал медиа-референс — @-ссылки в промпте молча
   * перенумеровывались. Но набор чипов зеркалит выделение канваса, а оно
   * пропадает не только по воле человека: сетевая доска перечитывает снимок
   * при каждом переподключении (store.loadDoc сбрасывает выделение), и клик
   * по пустому месту тоже снимает всё. Жалоба 08.09.2026: промпт «сделай фото
   * @1 в профиль, нос возьми от сюда @2» ушёл в оплаченную генерацию как
   * «сделай фото в профиль, нос возьми от сюда @1» — чипы к тому моменту были
   * на месте, и понять, что случилось, со стороны нельзя вовсе.
   * Дословный @-тег без своего референса безвреден: сервер его либо
   * переведёт, либо уберёт (applyRefTags).
   */

  function beginReferenceReplacement(ref: SelectionRef): void {
    if (discussOpen) return
    setLocalError(null)
    setReplacementSession({
      targetShapeId: ref.shapeId,
      baseRefs: refsRef.current.map((item) => ({ ...item })),
      baselineSelectionKey: selRefs.map((item) => item.shapeId).join(','),
    })
  }

  function cancelReferenceReplacement(): void {
    setReplacementSession(null)
    setLocalError(null)
  }

  function finishReferenceReplacement(nextRefs: SelectionRef[]): void {
    // Смена shapeId в первом слоте иначе выглядит для syncActiveReferences как
    // «старый удалён, новый добавлен» и новый уезжает в конец. Фиксируем слоты
    // явно: @1 обязана остаться @1, поменялся только объект под ней.
    orderedIdsRef.current = nextRefs.map((ref) => ref.shapeId)
    autoFilledIdRef.current = null
    autoFilledPromptRef.current = ''
    setManualRefs(nextRefs.map((ref) => ({ ...ref })))
    setReplacementSession(null)
    store.clearSelection()
    setLocalError(null)
  }

  function commitReferenceReplacement(replacement: SelectionRef): void {
    const session = replacementSessionRef.current
    if (!session) return
    const result = replaceComposerReference(
      session.baseRefs,
      session.targetShapeId,
      replacement,
    )
    if (result.status === 'missing') {
      setReplacementSession(null)
      setLocalError("The reference to replace is no longer available.")
      return
    }
    if (result.status === 'kind-mismatch') {
      setLocalError(
        replacement.kind === 'text'
          ? "A media reference can only be replaced with an image or video."
          : "A text reference can only be replaced with another text reference.",
      )
      return
    }
    if (result.status === 'duplicate') {
      const duplicate = result.refs[result.duplicateIndex]
      const duplicateNumber = duplicate.kind === 'text'
        ? null
        : mediaReferences(result.refs.slice(0, result.duplicateIndex + 1)).length
      setLocalError(
        duplicateNumber
          ? `This object is already used as a reference ${duplicateNumber}.`
          : "This text is already used as a reference.",
      )
      return
    }
    finishReferenceReplacement(result.refs)
  }

  promptAssetHandlerRef.current = (ref) => {
    if (replacementSessionRef.current) {
      commitReferenceReplacement(ref)
      return
    }
    setManualRefs((prev) => (
      prev.some((current) => current.shapeId === ref.shapeId) || prev.length >= 8
        ? prev
        : [...prev, ref]
    ))
  }

  useEffect(() => {
    if (!replacementSession) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return
      event.preventDefault()
      cancelReferenceReplacement()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replacementSession])

  function persistChatDraft(
    text: string,
    nextRefs: SelectionRef[],
    selectionStart = text.length,
    selectionEnd = selectionStart,
  ): void {
    if (!discussOpen) return
    const draft = draftFromComposer(text, nextRefs, selectionStart, selectionEnd)
    if (!promptChatSnapshot.active) {
      pendingDiscussDraftRef.current = draft
      return
    }
    pendingDiscussDraftRef.current = null
    void promptChatStore.patchDraft(
      promptChatProjectId,
      draft,
    ).catch((error) => {
      setLocalError(error instanceof Error ? error.message : "Failed to save draft")
    })
  }

  function handleClearAll(): void {
    setReplacementSession(null)
    setPrompt('')
    setManualRefs([])
    if (discussOpen) {
      persistChatDraft('', [], 0, 0)
      setMention(null)
      return
    }
    store.clearSelection()
    autoFilledIdRef.current = null
    autoFilledPromptRef.current = ''
  }

  function handleClearAllPermanent(e: React.MouseEvent): void {
    e.preventDefault()
    setReplacementSession(null)
    setPrompt('')
    setManualRefs([])
    if (discussOpen) {
      persistChatDraft('', [], 0, 0)
      setMention(null)
      return
    }
    const selectedIds = store.getSelectedIds()
    for (const id of selectedIds) {
      if (!id.startsWith('asset:')) {
        store.updateItem(id, { prompt: undefined, referenceIds: undefined })
      }
    }
  }

  function removeRef(shapeId: string): void {
    if (replacementSessionRef.current?.targetShapeId === shapeId) {
      setReplacementSession(null)
    }
    // Человек убрал референс — значит @-ссылки на него в тексте больше не о
    // чем: убираем её и сдвигаем следующие. Это единственное место, где
    // приложение правит написанное человеком.
    const renumbered = removeComposerReference(refsRef.current, prompt, shapeId).text
    if (renumbered !== prompt) {
      setPrompt(renumbered)
      pushPromptHistory(renumbered, true)
    }
    if (discussOpen) {
      const nextRefs = manualRefs.filter((ref) => ref.shapeId !== shapeId)
      setManualRefs(nextRefs)
      const textarea = textareaRef.current
      persistChatDraft(
        renumbered,
        nextRefs,
        textarea?.selectionStart ?? renumbered.length,
        textarea?.selectionEnd ?? renumbered.length,
      )
      return
    }
    // Чип может держаться сразу двумя источниками: ручным списком (ассет с
    // полки или объект, бро́шенный на бар) и выделением на канвасе. Убираем из
    // обоих, иначе крестик «не срабатывает»: чип тут же возвращается из второго.
    if (manualRefs.some((ref) => ref.shapeId === shapeId)) {
      setManualRefs((prev) => prev.filter((r) => r.shapeId !== shapeId))
    }
    if (store.getSelectedIds().has(shapeId)) {
      store.setSelection([...store.getSelectedIds()].filter((id) => id !== shapeId))
    }
  }

  function insertTag(num: number): void {
    const textarea = textareaRef.current
    if (textarea) {
      const next = insertReferenceTag(
        textarea.value,
        textarea.selectionStart,
        textarea.selectionEnd,
        num,
      )
      setPrompt(next.text)
      pushPromptHistory(next.text, true)
      persistChatDraft(next.text, manualRefs, next.caret, next.caret)
      window.setTimeout(() => {
        textarea.focus()
        textarea.setSelectionRange(next.caret, next.caret)
      }, 0)
    } else {
      const current = promptRef.current
      const next = insertReferenceTag(current, current.length, current.length, num)
      setPrompt(next.text)
      pushPromptHistory(next.text, true)
      persistChatDraft(next.text, manualRefsRef.current, next.caret, next.caret)
    }
  }

  const { start, prepare, approvePreparedGenerationQuotes } = useGeneration(projectId, ready, (job, context) => {
    handleSettledCanvasGeneration(job, store, setLocalError, context)
  }, projectSource)

  // помощник: поле ввода одно на всё приложение, поэтому вопрос уходит отсюда же.
  // discussOpen === окно «Обсудить» вместо строки генерации.
  const folderContextEnabled = false
  const {
    dropActive,
    setDropActive,
    estimate: chatEstimate,
    activeAssistantId,
    signal,
    signalLabel,
  } = useAssistantPanel({
    projectId: promptChatProjectId,
    chatOpen: discussOpen,
    prompt,
    composerRefs,
    composerRefsKey,
    activeConversationId: promptChatSnapshot.activeId,
    selectedModelId: promptChatSnapshot.active?.meta.selectedModelId,
    hasConversation: Boolean(promptChatSnapshot.active),
    boardMemoryEnabled: promptChatSnapshot.boardMemoryEnabled,
    boardMemorySaving: promptChatSnapshot.boardMemorySaving,
    workspaceAgent: false,
    folderContextEnabled,
    preparing: Boolean(preparationMessage),
    assistantMode,
    effort: assistantEffort,
    textareaRef,
  })

  const activeMessages = promptChatSnapshot.active?.messages ?? []
  const activeQueuedFollowUps = queuedFollowUpsFor(queuedFollowUps, promptChatSnapshot.activeId)
  const queuedFollowUp = activeQueuedFollowUps[0] ?? null
  const studioKit = useStudioKit(promptChatProjectId)
  const [assistantMacros, setAssistantMacros] = useState<Macro[]>([])
  const [recipesOpen, setRecipesOpen] = useState(false)
  const [recipeName, setRecipeName] = useState('')
  const [recipesVersion, setRecipesVersion] = useState(0)
  const [profileSyncSeq, setProfileSyncSeq] = useState(0)
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null)
  const studioRecipesList = useMemo(() => allStudioRecipes(), [recipesVersion, recipesOpen])

  useEffect(() => {
    setActiveStudioKitProject(promptChatProjectId)
  }, [promptChatProjectId])

  useEffect(() => {
    if (!discussOpen || projectSource === 'cloud') return
    let active = true
    const reloadMacros = () => {
      api.listMacros()
        .then(({ macros }) => { if (active) setAssistantMacros(macros) })
        .catch(() => {})
    }
    reloadMacros()
    const off = onMacrosChanged(reloadMacros)
    return () => { active = false; off() }
  }, [discussOpen, projectSource])

  const slashTrigger = discussOpen ? parseSlashCommandTrigger(prompt) : { active: false, query: '' }
  const slashCommands = slashTrigger.active ? filterSlashCommands(slashTrigger.query) : []
  const fileMentionCandidates: MentionCandidate[] = useMemo(() => {
    if (!discussOpen) return []
    return collectMentionCandidates({
      studioKit,
      boardItems: store.getItems(),
      macros: assistantMacros,
    })
  }, [discussOpen, studioKit, assistantMacros, store, promptChatSnapshot.activeId])
  const caretPos = textareaRef.current?.selectionStart ?? prompt.length
  const rawFileMentionTrigger = discussOpen && !mention && !slashTrigger.active
    ? detectMentionTrigger(prompt, caretPos)
    : null
  const fileMentionKey = rawFileMentionTrigger ? `${rawFileMentionTrigger.start}:${rawFileMentionTrigger.query}` : null
  const fileMentionTrigger = rawFileMentionTrigger && fileMentionKey !== dismissedMentionKey
    ? rawFileMentionTrigger
    : null
  const fileMentions = fileMentionTrigger
    ? rankMentionCandidates(fileMentionCandidates, fileMentionTrigger.query, 8)
    : []
  const activeChatModel = models.find((m) => m.id === promptChatSnapshot.active?.meta.selectedModelId)
  const contextMeterReading = computeContextMeter({
    messages: activeMessages,
    draftText: prompt,
    attachmentsCount: composerRefs.length,
    summaryPresent: promptChatSnapshot.active?.contextHealth === 'stale',
    contextWindowTokens: activeChatModel?.contextWindowTokens,
  })

  useEffect(() => {
    if (!discussOpen || !workbenchOpen) return
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !mention && !recipesOpen && slashCommands.length === 0 && fileMentions.length === 0) {
        setWorkbenchOpen(false)
      }
    }
    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
  }, [discussOpen, workbenchOpen, mention, recipesOpen, slashCommands.length, fileMentions.length])

  // sessions/stopSession здесь больше не нужны: сообщения о внешних правках
  // ушли в общий угол (ExternalEditStatusHost), над холстом их больше нет
  const { notice, setNotice, startEdit } = useExternalEdit(projectId, projectSource, projectName)
  const startEditRef = useRef(startEdit)
  startEditRef.current = startEdit

  // двойной клик по картинке на канвасе (мостик через editorBus)
  useEffect(() => {
    onImageEditRequest((request) => void startEditRef.current(request))
    return () => onImageEditRequest(null)
  }, [])

  // F2 — открыть выделенную картинку во внешнем редакторе
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F2') return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      e.preventDefault()
      const image = refsRef.current.find((r) => r.kind === 'image' && r.src)
      if (image?.src) {
        void startEditRef.current({ shapeId: image.shapeId, src: image.src, name: image.label })
      } else {
        setNotice("Select the picture on the canvas and press F2 to open it in the editor.")
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Параметры зависят от того, есть ли медиа-референс: выделение, ручной чип
  // или активный скетч (там референс собирается при отправке).
  const hasMediaRefs = refs.some((r) => r.kind !== 'text') || Boolean(sketchTarget)
  const mediaRefKey = refs.filter((r) => r.kind !== 'text').map((r) => r.shapeId).join(',')
  // Подбор модели видит референсы ПЕРВОГО запроса — те же, по которым ниже
  // строятся предпросмотр и запуск. Иначе в «Изменить каждое» ручки сверялись
  // бы под модель всего набора, а запускалась бы модель одного исходника.
  const leadRefsFor = useCallback(
    (nextKind: JobKind) => dockLeadRefs({ batchMode, refs: refsRef.current, sketchTarget }, nextKind),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [composerRefsKey, batchMode, sketchTarget],
  )

  // модель, её ручки и память настроек — отдельный хук
  const {
    modelId,
    setModelId,
    params,
    updateParams,
    chooseModel,
    resetForKind,
  } = useModelSelection({
    models,
    defaults,
    kind,
    hasMediaRefs,
    mediaRefKey,
    promptAspectSession: true,
    virtualAspectAuto: projectSource === 'cloud',
    smartAuto: { refsFor: leadRefsFor },
  })
  const [selectedAssistant, setSelectedAssistant] = useState<AssistantSelectionInfo>({
    id: null,
    versionId: null,
    name: "Universal",
    modelId: null,
  })
  const handleAssistantSelectionChanged = useCallback((selection: AssistantSelectionInfo) => {
    setSelectedAssistant(selection)
  }, [])

  const helperRuns = useDockHelperRuns({
    projectId,
    projectSource,
    mode,
  })

  const helperEligibility = dockHelperEligibility({
    kind,
    assistantId: selectedAssistant.id,
    imageRefsCount: composerRefs.filter((r) => r.kind === 'image' || !r.kind).length,
    hasPreparationCapability: generationAvailable,
  })
  const helperEstimate = helperEstimateUsd(models, selectedAssistant.modelId)
  const helperHint = dockHelperHint(mode, helperEligibility, helperEstimate)

  // Состояние дока для плана запуска. Предпросмотр и submit() строят план ОДНОЙ
  // функцией (planDockLaunch): ряд настроек, цена, согласие и платный запрос
  // говорят об одной и той же модели и одном числе задач. submit подставляет
  // сюда только замороженные копии того, что могло измениться за время запуска.
  const dockState: DockLaunchState = {
    projectRef: { source: projectSource, id: projectId },
    kind,
    models,
    defaults,
    modelId,
    batchMode,
    refs: composerRefs,
    prompt,
    count,
    params,
    sketchTarget,
    itemById: (id) => store.getItem(id),
    textPreparation: helperEligibility.eligible && selectedAssistant.id ? {
      assistantId: selectedAssistant.id,
      versionId: selectedAssistant.versionId ?? undefined,
    } : undefined,
  }
  const dockPreview = planDockLaunch(dockState)
  const actionBatchPreview = dockPreview.batch
  const displayRequest = actionBatchPreview.requests[0]
  // Показана модель первого запроса плана. Плана нет (набор не проходит) — на
  // виду остаются ручки модели из подбора, а цены нет: запускать нечего.
  const displayModel = displayRequest?.plan.model ?? dockPreview.selection.panelModel
  const displayPanel = panelParams(displayModel, hasMediaRefs, true, projectSource === 'cloud')
  const displayedGenerationPrice = actionBatchPreview.totalCost
  const createLabel = actionDockCreateLabel(kind, batchMode, sketchTarget ? 0 : actionBatchPreview.admission.imageCount)

  // Почему модель не берёт выбранный набор, видно ДО нажатия — тем же
  // сообщением, что и после него. Пока запускать нечего (промпта нет), молчим:
  // выделение ради раскладки объектов не должно зажигать ошибку под полем.
  const modelRefusal = mode === 'make' && ready && models.length > 0
    && (Boolean(prompt.trim()) || textRefs.length > 0)
    ? dockPreview.selection.error
    : null
  const [dismissedModelRefusal, setDismissedModelRefusal] = useState<string | null>(null)
  useEffect(() => {
    if (!modelRefusal) setDismissedModelRefusal(null)
  }, [modelRefusal])
  const shownError = localError ?? (modelRefusal !== dismissedModelRefusal ? modelRefusal : null)
  // Черновик сеанса сверяет сохранённую модель с каталогом этого устройства.
  const draftCatalog = useMemo(() => draftModelCatalog(models, defaults), [models, defaults])

  // смена типа подтягивает модель по умолчанию и её запомненные настройки
  function switchKind(next: CanvasKind): void {
    if (next === kind) return
    setKind(next)
    resetForKind(next)
    setCount(1)
  }

  // Черновик сеанса: набранный промпт, модель, параметры, счётчик и
  // референсы переезжают между устройствами вместе с доской. Всё, что для
  // этого нужно, — отдать хуку текущее состояние и способ его вернуть.
  usePromptDraft({
    projectId,
    projectSource,
    ready,
    canWrite: ready,
    modelsReady: models.length > 0,
    catalog: draftCatalog,
    state: {
      prompt,
      kind,
      modelId,
      params,
      count,
      pane: discussOpen ? 'assistant' : 'prompt',
      selection: selectedItemIds,
      manualRefs,
    },
    apply: {
      setPrompt,
      applyKind: switchKind,
      setCount,
      chooseModel,
      setManualRefs,
      setSelection: (ids) => store.setSelection(ids),
    },
  })

  // при выделении видео на канвасе тип генерации сам переключается на «Видео»
  // (запрос пользователя) — только вперёд: убрал видео из выделения — тип
  // остаётся, где был (не дёргаем интерфейс на каждое снятие выделения)
  const selectionHasVideo = selRefs.some((r) => r.kind === 'video')
  useEffect(() => {
    if (selectionHasVideo) switchKind('video')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionHasVideo])

  // Гейт авто-заполнения: запоминаем для какого объекта заполняли промпт и какой текст,
  // чтобы сбросить именно его при снятии выделения (не затирать то, что юзер сам набрал)
  const autoFilledIdRef = useRef<string | null>(null)
  const autoFilledPromptRef = useRef('')
  const promptRef = useRef(prompt)
  promptRef.current = prompt
  const lastFillAtRef = useRef(0)

  // Подписка на явный запрос «заполни промпт» (двойной клик по объекту на канвасе).
  // Авто-заполнение при обычном выделении УБРАНО: промпт меняется только
  // по явному намерению пользователя (дабл-клик), не при каждом клике по объекту.
  useEffect(() => {
    return onPromptFill((request) => {
      lastFillAtRef.current = Date.now()
      const item = store.getItem(request.shapeId) || store.getPending().find((p) => p.id === request.shapeId)
      if (!item || !request.prompt) return
      autoFilledIdRef.current = request.shapeId
      autoFilledPromptRef.current = request.prompt
      setPrompt(request.prompt)
      if (request.modelId) {
        // На объекте мог остаться номер варианта («…-edit»): в списке его нет,
        // а запуск по нему без референса ушёл бы в ручку правки без входной
        // картинки. В док возвращается базовая модель.
        const restoredId = selectableModelId(models, request.modelId)
        const foundModel = restoredId ? models.find((m) => m.id === restoredId) : undefined
        // текстовые и служебные модели тумблера на канвасе не имеют — молча
        // переключаться в невидимый режим нельзя
        if (foundModel && (foundModel.kind === 'image' || foundModel.kind === 'video')) {
          setKind(foundModel.kind)
          setModelId(foundModel.id)
        }
      }
      if (request.referenceIds) {
        const assets = store.getAssets()
        const restoredRefs: SelectionRef[] = []
        for (const refId of request.referenceIds) {
          if (refId.startsWith('asset:')) {
            const slotStr = refId.split(':')[1]
            const slot = parseInt(slotStr, 10)
            if (!isNaN(slot)) {
              const asset = assets.find((a) => a.slot === slot)
              if (asset) {
                restoredRefs.push(assetToRef(asset))
              }
            }
          }
        }
        setManualRefs(restoredRefs)
      } else {
        setManualRefs([])
      }
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, models])

  // Сброс авто-заполненного промпта при РЕАЛЬНОМ изменении выделения.
  // useSelectionRefs возвращает новый массив каждый рендер → useEffect([selRefs]) стреляет
  // при каждом рендере. Поэтому зависимость — стабильная СТРОКА из id-шников.
  // Временная метка lastFillAtRef: dblclick заполняет промпт и тут же снимает выделение
  // в одном батче. Если с момента fill прошло < 200ms — это dblclick, не сбрасываем.
  const selKey = selRefs.map((r) => r.shapeId).join(',')

  useEffect(() => {
    if (replacementSessionRef.current) return
    // Если с момента dblclick-заполнения прошло меньше 200ms — не сбрасываем промпт,
    // в том числе при наличии нескольких референсов (selKey содержит запятую)
    if (Date.now() - lastFillAtRef.current <= 200) {
      return
    }
    if (!selKey || selKey.includes(',')) {
      if (autoFilledIdRef.current && promptRef.current === autoFilledPromptRef.current) {
        setPrompt('')
      }
      autoFilledIdRef.current = null
      autoFilledPromptRef.current = ''
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey])

  useEffect(() => {
    const session = replacementSessionRef.current
    if (!session || selKey === session.baselineSelectionKey || selRefs.length === 0) return
    if (selRefs.length !== 1) {
      setLocalError("Select one object for a targeted replacement.")
      return
    }
    commitReferenceReplacement(selRefs[0])
    // selRefs создаётся заново на каждом рендере; достаточно стабильного ключа.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey])


  async function submit(override?: GenerationComposerRequest): Promise<void> {
    return executePromptBarSubmit(
      {
        getMode: () => modeRef.current,
        getCurrentProjectId: () => lastProjectIdRef.current,
        ready,
        generationAvailable,
        generationReady,
        projectId,
        projectSource,
        kind,
        dockState,
        composerRefs,
        prompt,
        params,
        sketchTarget,
        modelRefusal,
        serverStatus,
        confirmCostAboveUsd,
        compact,
        selectedAssistant,
        helperEligibility,
        helperEstimate,
        helperRuns,
        store,
        prepare,
        approvePreparedGenerationQuotes,
        start,
        setLocalError,
        setDismissedModelRefusal,
        setCompactSettingsOpen,
      },
      override,
    )
  }


  // Запуск цепочки помощника. На чём она пойдёт, решает assistantScenarioInput
  // (там же его тесты) — здесь остаются только запись входа и сам прогон.

  // «Спросить» — бесплатный вопрос помощнику из того же поля. Кнопка НИКОГДА
  // не блокирует поле и «Сгенерировать»: пока идёт ответ, она просто становится
  // «Стоп» (инвариант — серия платных запусков не должна страдать).

  const handleCompactMemory = useCallback(async () => {
    const activeId = promptChatSnapshot.activeId
    if (!activeId || compactingMemory) return
    setCompactingMemory(true)
    setLocalError(null)
    try {
      await promptChatStore.rebuildContext(promptChatProjectId)
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : t('Could not compact chat memory'))
    } finally {
      setCompactingMemory(false)
    }
  }, [compactingMemory, promptChatProjectId, promptChatSnapshot.activeId, t])

  const runSlashCommand = useCallback(async (command: AssistantSlashCommand) => {
    setSlashIndex(0)
    setPrompt('')
    promptRef.current = ''
    pushPromptHistory('', true)
    switch (command.id) {
      case 'plan':
        chooseAssistantMode('plan')
        return
      case 'work':
        chooseAssistantMode('act')
        return
      case 'new':
        await promptChatStore.createConversation(promptChatProjectId).catch((err) => {
          setLocalError(err instanceof Error ? err.message : t('Failed to create chat'))
        })
        return
      case 'compact':
        await handleCompactMemory()
        return
      case 'memory':
        if (promptChatSnapshot.boardMemoryControlSupported && !promptChatSnapshot.boardMemorySaving) {
          await promptChatStore.setBoardMemoryEnabled(promptChatProjectId, !promptChatSnapshot.boardMemoryEnabled).catch((err) => {
            setLocalError(err instanceof Error ? err.message : t('Failed to save board memory'))
          })
        }
        return
      case 'attach':
        if (selRefs.length > 0 && !activeAssistantId) {
          setManualRefs((current) => [...new Map([...current, ...selRefs.map((ref) => ({ ...ref }))].map((ref) => [ref.shapeId, ref])).values()].slice(0, 8))
        }
        return
      case 'expand':
        setWorkbenchOpen((open) => !open)
        return
      case 'profile': {
        if (projectSource === 'cloud') {
          showToast(t('Use Manage profiles to switch team profiles'))
          return
        }
        try {
          const state = await api.listAssistants()
          const sorted = [...state.presets].sort((a, b) => a.slot - b.slot)
          if (sorted.length === 0) {
            showToast(t('No saved studio profiles yet'))
            return
          }
          const idx = state.activeId ? sorted.findIndex((p) => p.id === state.activeId) : -1
          const nextPreset = idx >= 0 && idx + 1 < sorted.length ? sorted[idx + 1] : idx === sorted.length - 1 ? null : sorted[0]
          await api.setActiveAssistant(nextPreset?.id ?? null)
          setSelectedAssistant({
            id: nextPreset?.id ?? null,
            versionId: null,
            name: nextPreset?.name ?? t('Universal'),
            modelId: nextPreset?.modelId ?? null,
          })
          setProfileSyncSeq((s) => s + 1)
          showToast(t('Active profile: {0}', { 0: nextPreset?.name ?? t('Universal') }))
        } catch (err) {
          setLocalError(err instanceof Error ? err.message : t('Failed to switch profile'))
        }
        return
      }
      case 'macro':
        setPrompt('@macro:')
        promptRef.current = '@macro:'
        requestAnimationFrame(() => {
          textareaRef.current?.focus()
          textareaRef.current?.setSelectionRange(7, 7)
        })
        return
      case 'compare': {
        const visuals = selRefs.filter((ref) => (ref.kind === 'image' || ref.kind === 'video') && Boolean(ref.src))
        if (visuals.length < 2) {
          showToast(t('Select at least 2 images or videos on the board to compare'))
          return
        }
        openCompareViewer(visuals[0]!.shapeId, visuals.slice(1).map((ref) => ref.shapeId))
        return
      }
      case 'qa': {
        const qaRefs = selRefs.filter((ref) => ref.kind === 'image' && Boolean(ref.src)).slice(0, 6)
        if (!qaRefs.length) {
          showToast(t('Select generated image cards on the board to run Brief QA'))
          return
        }
        await askRef.current(
          t('Review these attached results against the brief: highlight strengths, list defects, and suggest fixes.'),
          qaRefs,
          'act',
          assistantEffort,
        )
        return
      }
      case 'recipe':
        setRecipesOpen((open) => !open)
        return
      case 'clear':
        setManualRefs([])
        setRecipesOpen(false)
        return
    }
  }, [activeAssistantId, assistantEffort, handleCompactMemory, projectSource, promptChatProjectId, promptChatSnapshot.boardMemoryControlSupported, promptChatSnapshot.boardMemoryEnabled, promptChatSnapshot.boardMemorySaving, selRefs, t])

  async function ask(
    textOverride?: string,
    refsOverride?: SelectionRef[],
    modeOverride?: AssistantMode,
    effortOverride?: AssistantEffort,
    conversationIdOverride?: string,
    executionOverride?: {
      generationTarget?: AssistantPlanExecutionContext['generationTarget']
      preserveReferences?: boolean
      workspaceAgent?: boolean
    },
  ): Promise<boolean> {
    // A queued dispatch is retried when Discuss is visible again. Do not
    // consume it merely because the panel was hidden between two frames.
    if (modeRef.current !== 'discuss') return false
    if (!generationAvailable) {
      setLocalError(projectSource === 'cloud'
        ? "The assistant is unavailable: connect to the team server in settings."
        : "Assistant not available: add fal.ai key in settings.")
      return false
    }
    if (!generationReady) {
      setLocalError("The assistant is not available: wait for the model catalog or click “Retry”.")
      return false
    }
    const text = (textOverride ?? prompt).trim()
    if (!text) return false
    // A manual Send/Enter supersedes an auto-send that was waiting for the
    // initial chat/catalogue load.
    if (conversationIdOverride === undefined) pendingAutoSendRef.current = null
    if (textOverride === undefined) {
      const exactSlash = matchExactSlashCommand(text)
      if (exactSlash) {
        await runSlashCommand(exactSlash)
        return true
      }
    }
    const effectiveMode = modeOverride ?? assistantMode
    const effectiveEffort = effortOverride ?? assistantEffort
    const sentRefs = (refsOverride ?? composerRefs).slice(0, 8).map((ref) => ({ ...ref }))
    // ⚠️ Вопрос с роликом на сетевой доске уходит не сразу: сначала снимается
    // и заливается кадр. «Стоп» появляется только после ответа сервера, и
    // повторный клик в эти секунды отправил бы второй ОПЛАЧЕННЫЙ вопрос.
    // Замок синхронный и только на отправку вопроса: поле и «Создать» свободны.
    if (askingRef.current) return false
    askingRef.current = true
    setLocalError(null)
    onChatOpenChange(true)
    const sentRefsKey = JSON.stringify(sentRefs)
    try {
      // The first render may still have an empty chat snapshot.  Wait for the
      // shared load before deciding whether this is a follow-up or a new turn.
      await promptChatStore.loadProject(promptChatProjectId)
      const sentChat = promptChatStore.getSnapshot(promptChatProjectId)
      const sentConversationId = conversationIdOverride ?? sentChat.activeId
      if (!sentConversationId) throw new Error('No chat selected')
      // A queued/auto-sent request may only run while its originating chat is
      // still selected. This prevents a hidden Discuss panel from redirecting
      // the request into whichever chat the user opened in the meantime.
      if (
        conversationIdOverride !== undefined
        && promptChatStore.getSnapshot(promptChatProjectId).activeId !== sentConversationId
      ) return false
      if (conversationIdOverride !== undefined && modeRef.current !== 'discuss') return false
      const sentBoardMemoryEnabled = sentChat.boardMemoryEnabled
      const activeId = activeAssistantMessageId(promptChatProjectId)
      // If Assistant is busy, queue the follow-up cleanly just like Codex
      // instead of rejecting the user's message.  Store the conversation and
      // response ids so changing chats cannot redirect or release this queue.
      if (activeId) {
        const draftNow = draftFromComposer(
          text,
          sentRefs,
          text.length,
          text.length,
        )
        const queuedItem: QueuedFollowUp = {
          text,
          attachments: draftNow.attachments,
          refs: sentRefs.map((ref) => ({ ...ref })),
          ...(executionOverride?.generationTarget ? { generationTarget: executionOverride.generationTarget } : {}),
          ...(executionOverride?.preserveReferences !== undefined ? { preserveReferences: executionOverride.preserveReferences } : {}),
          ...(executionOverride?.workspaceAgent !== undefined ? { workspaceAgent: executionOverride.workspaceAgent } : {}),
          assistantMode: effectiveMode,
          effort: effectiveEffort,
          createdAt: Date.now(),
          conversationId: sentConversationId,
          assistantMessageId: activeId,
        }
        setQueuedFollowUps((previous) => enqueueQueuedFollowUp(previous, queuedItem))
        if (textOverride === undefined) {
          setPrompt('')
          setManualRefs([])
          pushPromptHistory('', true)
          setMention(null)
        }
        return false
      }
      // Capture the board-memory choice together with the chat id. The
      // workspace preflight below may activate another chat before the request
      // starts, but it must not change this turn's destination or context.
      const useWorkspaceAgent = false
      const requestedVideo = /видео|ролик|motion|video|клип|анимац/iu.test(text)
      if (conversationIdOverride !== undefined && modeRef.current !== 'discuss') return false
      await askAssistant(
        promptChatProjectId,
        text,
        sentRefs,
        executionOverride
          ? executionOverride.generationTarget
          : (prepared) => targetForAssistant({
            projectRef: { source: projectSource, id: projectId },
            kind: requestedVideo || kind === 'video' ? 'video' : 'image',
            models, defaults, modelId, params, refs: prepared, prompt: text, count: 1, batchMode: 'together',
            sketchTarget: null, itemById: id => store.getItem(id), items: store.getItems(),
            boardMemoryEnabled: sentBoardMemoryEnabled,
          }, effectiveMode === 'plan' && requestedVideo ? 'video' : undefined),
        () => store.getItems(),
        useWorkspaceAgent,
        effectiveMode,
        effectiveEffort,
        sentConversationId,
        { preserveReferences: executionOverride?.preserveReferences, folderContextEnabled },
      )
      if (
        promptChatStore.getSnapshot(promptChatProjectId).activeId === sentConversationId
        && promptRef.current.trim() === text
        && JSON.stringify(refsRef.current) === sentRefsKey
      ) {
        setPrompt('')
        setManualRefs([])
        pushPromptHistory('', true)
        setMention(null)
      }
      return true
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Failed to send question to assistant")
      return false
    } finally {
      askingRef.current = false
    }
  }

  const focusOnPendingSlots = useCallback((slotIds: string[]) => {
    const allPending = store.getPending()
    const matching = slotIds
      .map((id) => allPending.find((p) => p.id === id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p))

    if (matching.length === 0) return

    const minX = Math.min(...matching.map((s) => s.x))
    const minY = Math.min(...matching.map((s) => s.y))
    const maxX = Math.max(...matching.map((s) => s.x + s.w))
    const maxY = Math.max(...matching.map((s) => s.y + s.h))

    const targetBounds = {
      x: minX,
      y: minY,
      w: maxX - minX,
      h: maxY - minY,
    }

    const targetCamera = zoomToBounds(
      store.getCamera(),
      targetBounds,
      { w: window.innerWidth, h: window.innerHeight },
      140,
    )

    animateCamera(store.getCamera(), targetCamera, {
      durationMs: 450,
      reducedMotion: false,
      onFrame: (nextCam) => store.setCamera(nextCam),
    })
  }, [store])

  const handleGenerateFromAssistant = useCallback(async (
    promptsToRun: AssistantCanvasPrompt[],
    requestedKind?: 'image' | 'video',
    sourceRefs: SelectionRef[] = [],
    requestBoardMemoryEnabled?: boolean,
    requestedTarget?: import('../../../../packages/assistant-generation/contract.js').GenerationTarget,
    onSlotsPlaced?: (slotIds: string[]) => void,
  ): Promise<string[]> => {
    return dispatchAssistantCanvasGeneration(
      {
        getMode: () => modeRef.current,
        ready,
        generationAvailable,
        generationReady,
        projectId,
        projectSource,
        models,
        defaults,
        modelId,
        params,
        store,
        serverStatus,
        confirmCostAboveUsd,
        boardMemoryEnabled: promptChatSnapshot.boardMemoryEnabled,
        prepare,
        approvePreparedGenerationQuotes,
        start,
        focusOnPendingSlots,
        setLocalError,
        t,
      },
      {
        promptsToRun,
        requestedKind,
        sourceRefs,
        requestBoardMemoryEnabled,
        requestedTarget,
        onSlotsPlaced,
      },
    )
  }, [ready, generationAvailable, generationReady, projectSource, models, defaults, modelId, params, projectId, store, start, prepare, approvePreparedGenerationQuotes, serverStatus, confirmCostAboveUsd, focusOnPendingSlots, promptChatSnapshot.boardMemoryEnabled, t])

  // объект с канваса, брошенный на промпт-бар, становится ручным референсом.
  // Регистрируем обработчик только пока открыто окно помощника — при закрытом
  // бар не должен перехватывать перетаскивание по холсту.
  const askRef = useRef(ask)
  askRef.current = ask
  applyInvokeRef.current = (request, baseText, baseRefs, conversationIdOverride) => {
    const merged = baseRefs.slice(0, 8)
    if (request.refs?.length) {
      const seen = new Set(merged.map((ref) => ref.shapeId))
      for (const ref of request.refs) {
        if (seen.has(ref.shapeId) || merged.length >= 8) continue
        seen.add(ref.shapeId)
        merged.push({ ...ref })
      }
    }
    manualRefsRef.current = merged
    setManualRefs(merged)

    const nextText = request.text !== undefined ? request.text : baseText
    if (request.autoSend && nextText.trim()) {
      const textToSend = nextText.trim()
      // Invocations can arrive while the board/chat and model catalogue are
      // still loading. Keep the exact request until both are ready instead of
      // letting the first auto-send disappear behind the initial snapshot.
      const autoSend = {
        text: textToSend,
        refs: merged.map((ref) => ({ ...ref })),
        assistantMode: request.assistantMode,
        conversationId: conversationIdOverride ?? promptChatSnapshot.activeId,
      }
      if (
        !generationAvailable
        || !generationReady
        || promptChatSnapshot.loadState !== 'ready'
        || !promptChatSnapshot.activeId
      ) {
        pendingAutoSendRef.current = autoSend
        promptRef.current = nextText
        setPrompt(nextText)
        pendingDiscussDraftRef.current = draftFromComposer(nextText, merged, nextText.length, nextText.length)
        return
      }
      pendingAutoSendRef.current = null
      pendingDiscussDraftRef.current = null
      window.requestAnimationFrame(() => {
        if (
          modeRef.current !== 'discuss'
          || promptChatStore.getSnapshot(promptChatProjectId).activeId !== autoSend.conversationId
        ) {
          pendingAutoSendRef.current = autoSend
          return
        }
        void askRef.current(
          textToSend,
          merged.length ? merged : undefined,
          request.assistantMode,
          undefined,
          autoSend.conversationId ?? undefined,
        )
      })
      return
    }

    promptRef.current = nextText
    setPrompt(nextText)
    const draft = draftFromComposer(nextText, merged, nextText.length, nextText.length)
    if (!promptChatSnapshot.active) {
      pendingDiscussDraftRef.current = draft
    } else {
      pendingDiscussDraftRef.current = null
      void promptChatStore.patchDraft(promptChatProjectId, draft).catch((error) => {
        setLocalError(error instanceof Error ? error.message : "Failed to save draft")
      })
    }
    if (request.focusComposer !== false) {
      window.requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus({ preventScroll: true })
        el.setSelectionRange(nextText.length, nextText.length)
      })
    }
  }
  useEffect(() => {
    const pending = pendingAutoSendRef.current
    const activeConversationId = promptChatSnapshot.activeId
    if (
      !pending
      || !discussOpen
      || !generationAvailable
      || !generationReady
      || promptChatSnapshot.loadState !== 'ready'
      || !activeConversationId
      || (pending.conversationId !== null && pending.conversationId !== activeConversationId)
    ) return
    // If the request arrived before the first conversation became ready, pin
    // it to that first ready conversation. A later chat switch must not steal
    // the invocation while Discuss is hidden.
    const pinned = pending.conversationId === null
      ? { ...pending, conversationId: activeConversationId }
      : pending
    pendingAutoSendRef.current = null
    pendingDiscussDraftRef.current = null
    window.requestAnimationFrame(() => {
      if (
        modeRef.current !== 'discuss'
        || promptChatStore.getSnapshot(promptChatProjectId).activeId !== pinned.conversationId
      ) {
        pendingAutoSendRef.current = pinned
        return
      }
      void askRef.current(
        pinned.text,
        pinned.refs,
        pinned.assistantMode,
        undefined,
        pinned.conversationId ?? undefined,
      )
    })
  }, [discussOpen, generationAvailable, generationReady, promptChatSnapshot.activeId, promptChatSnapshot.loadState])
  useEffect(() => {
    return registerAssistantInvokeHandler((request) => {
      setLocalError(null)
      if (request.assistantMode) chooseAssistantMode(request.assistantMode)
      expandPanel()
      if (modeRef.current !== 'discuss') {
        pendingInvokeRef.current = request
        pendingInvokeConversationRef.current = promptChatSnapshot.activeId
        changeMode('discuss')
        return
      }
      pendingInvokeConversationRef.current = null
      applyInvokeRef.current(request, promptRef.current, manualRefsRef.current)
    })
  }, [promptChatProjectId, promptChatSnapshot.activeId])
  useEffect(() => {
    if (!discussOpen) return
    return registerPromptChatDropHandler({
      hover: setDropActive,
      drop: (event) => {
        setDropActive(false)
        if (event.kind === 'error') {
          setLocalError(event.message)
          return
        }
        setLocalError(null)
        if (event.kind === 'send') {
          void askRef.current(event.text, event.refs)
          return
        }
        if (event.kind === 'text') {
          if (event.deduplicate && promptRef.current.includes(event.text.trim())) return
          const next = [promptRef.current.trim(), event.text.trim()].filter(Boolean).join('\n')
          setPrompt(next)
          promptRef.current = next
          persistChatDraft(next, manualRefsRef.current, next.length, next.length)
          requestAnimationFrame(() => { textareaRef.current?.focus(); textareaRef.current?.setSelectionRange(next.length, next.length) })
          return
        }
        const current = manualRefsRef.current
        const incoming = event.kind === 'references' ? event.refs : [event.ref]
        const known = new Set(current.map((ref) => ref.shapeId))
        const next = [...current]
        for (const ref of incoming) {
          if (known.has(ref.shapeId) || next.length >= 8) continue
          known.add(ref.shapeId)
          next.push(ref)
        }
        manualRefsRef.current = next
        setManualRefs(next)
        const textarea = textareaRef.current
        persistChatDraft(
          promptRef.current,
          next,
          textarea?.selectionStart ?? promptRef.current.length,
          textarea?.selectionEnd ?? promptRef.current.length,
        )
      },
    })
  }, [discussOpen, promptChatProjectId, promptChatSnapshot.activeId, Boolean(promptChatSnapshot.active)])

  const submitRef = useRef(submit)
  submitRef.current = submit
  const closeChatRef = useRef(() => changeMode('make'))
  closeChatRef.current = () => {
    expandPanel()
    changeMode('make')
  }
  useEffect(() => {
    const handlers = createPromptTargetHandlers({
      switchToPrompt: () => onChatOpenChange(false),
      defer: (run) => window.requestAnimationFrame(run),
      focusPrompt: () => textareaRef.current?.focus({ preventScroll: true }),
      pulsePrompt: () => showOnboardingTarget(promptDockRef.current, {
        message: t('Enter a description and click “Generate” or Shift+Enter.'),
      }),
      firstCanvasReference: () => store.getItems().find((candidate) => (
        candidate.kind === 'image' || candidate.kind === 'video' || candidate.kind === 'text'
      )) ?? null,
      focusCanvasReference: (reference) => store.focusOnboardingItem(reference.id),
      pulseReferences: () => showOnboardingTarget(referenceChipsRef.current, {
        message: t('Select an object on the canvas to use it as a reference.'),
      }),
      announce,
      product: { generate: () => { void submitRef.current() } },
    })
    return registerPromptOnboardingTargets(handlers)
  }, [onChatOpenChange, store, t])

  useEffect(() => {
    return registerGenerationComposer({
      fill(request) {
        if (request.generationTarget) {
          const target = request.generationTarget
          const restoredId = selectableModelId(models, target.modelId)
          if (!restoredId) { setLocalError(t('The prepared model is unavailable. Ask Assistant to review the prompt for another model.')); return }
          setLocalError(null)
          setKind(target.kind)
          chooseModel(restoredId, target.params, target.kind)
        }
        // Референсы забираем ТОЛЬКО если подсказка их принесла. Иначе «В строку»
        // молча стирало то, что пользователь выделил на холсте: подсказка без
        // вложений сбрасывала выделение и обнуляла ручные чипы. Сохранённый
        // набор канваса лежит в canvasComposerRef с момента открытия чата —
        // его и оставляем, чтобы возврат на вкладку «Промпт» ничего не потерял.
        const takeOverRefs = request.refs.length > 0 || Boolean(request.generationTarget)
        canvasComposerRef.current = {
          projectId,
          prompt: request.prompt,
          refs: takeOverRefs
            ? request.refs.map((ref) => ({ ...ref }))
            : canvasComposerRef.current.refs.map((ref) => ({ ...ref })),
        }
        if (request.singleResult) { setCount(1); setBatchMode('together') }
        setPrompt(request.prompt)
        pushPromptHistory(request.prompt, true)
        if (takeOverRefs) {
          store.clearSelection()
          setManualRefs(canvasComposerRef.current.refs.map((ref) => ({ ...ref })))
          // ⚠️ Порядок задаёт ПОДСКАЗКА, а не память промпт-бара. В окне
          // помощника чипы показывают ручной набор (порядок, в котором объекты
          // туда бросили), а orderedIdsRef всё это время считался и по
          // выделению канваса — то есть помнил ДРУГОЙ порядок. После «В строку»
          // выигрывала эта память, и рефы менялись местами (жалоба 26.08.2026).
          // Это не косметика: промпт говорит «перенеси с изображения 1 на
          // изображение 2», и перестановка даёт обратный результат за те же
          // деньги.
          orderedIdsRef.current = canvasComposerRef.current.refs.map((ref) => ref.shapeId)
        }
        // «В строку» — текст ушёл в поле генерации, показываем именно его
        closeChatRef.current()
        requestAnimationFrame(() => textareaRef.current?.focus())
      },
      async generate(request) {
        // запуск из окна помощника: возвращаем пользователя к холсту, иначе
        // карточки-заглушки встают ровно за открытой панелью и кажется,
        // что клик ничего не сделал
        closeChatRef.current()
        return submitRef.current(request)
      },
    })
  }, [store, models, chooseModel])

  // ── автокомплит @-ссылок на референсы ──
  const mentionList = mention
    ? referenceMentionCandidates(composerRefs, mention.query)
    : []

  // пересчитать состояние «@…» по тексту до курсора (последний @ без пробела)
  function syncMention(value: string, caret: number): void {
    const next = detectReferenceMention(value, caret)
    if (next && mediaRefs.length > 0) {
      const candidateCount = referenceMentionCandidates(composerRefs, next.query).length
      setMention((prev) => ({
        ...next,
        index: clampMentionIndex(prev?.index ?? 0, candidateCount),
      }))
    }
    else setMention(null)
  }

  // вставить @n (n = номер референса в mediaRefs) вместо набранного «@query»
  function insertMention(ref: SelectionRef): void {
    const el = textareaRef.current
    if (!el) return
    const caret = el.selectionStart ?? prompt.length
    const activeMention = detectReferenceMention(prompt, caret)
    if (!activeMention) return
    const n = mediaRefs.findIndex((r) => r.shapeId === ref.shapeId) + 1
    const next = insertReferenceTag(
      prompt,
      caret,
      caret,
      n,
      activeMention.start,
    )
    setPrompt(next.text)
    pushPromptHistory(next.text, true)
    persistChatDraft(next.text, manualRefs, next.caret, next.caret)
    setMention(null)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
  }

  useEffect(() => {
    if (!queuedFollowUp) return
    const completed = activeMessages.find((message) => (
      message.id === queuedFollowUp.assistantMessageId
      && message.role === 'assistant'
      && message.status === 'done'
    ))
    if (!shouldDispatchQueuedFollowUp({
      item: queuedFollowUp,
      discussOpen,
      activeConversationId: promptChatSnapshot.activeId,
      activeAssistantId,
      completedAssistantMessageId: completed?.id ?? null,
    })) return
    // The effect can run again while the asynchronous frame capture/upload is
    // in progress. Claim the object for dispatch, but remove it only after a
    // successful send so closing Discuss cannot silently lose the queue.
    if (queuedDispatchRef.current === queuedFollowUp) return
    queuedDispatchRef.current = queuedFollowUp
    void askRef.current(
      queuedFollowUp.text,
      queuedFollowUp.refs.map((ref) => ({ ...ref })),
      queuedFollowUp.assistantMode,
      queuedFollowUp.effort,
      queuedFollowUp.conversationId,
      (queuedFollowUp.generationTarget || queuedFollowUp.preserveReferences !== undefined || queuedFollowUp.workspaceAgent !== undefined)
        ? {
            generationTarget: queuedFollowUp.generationTarget,
            preserveReferences: queuedFollowUp.preserveReferences,
            workspaceAgent: queuedFollowUp.workspaceAgent,
          }
        : undefined,
    ).then((sent) => {
      if (sent) {
        setQueuedFollowUps((previous) => removeQueuedFollowUp(previous, queuedFollowUp.conversationId, queuedFollowUp))
      }
      if (queuedDispatchRef.current === queuedFollowUp) queuedDispatchRef.current = null
    }).catch(() => {
      if (queuedDispatchRef.current === queuedFollowUp) queuedDispatchRef.current = null
    })
  }, [activeAssistantId, activeMessages, discussOpen, promptChatSnapshot.activeId, queuedFollowUp])

  function insertFileMention(candidate: MentionCandidate): void {
    const el = textareaRef.current
    const caret = el?.selectionStart ?? prompt.length
    const trigger = detectMentionTrigger(prompt, caret)
    if (!trigger) return
    const next = applyMentionInsertion(prompt, trigger, candidate)
    let nextRefs = manualRefsRef.current
    if (candidate.itemId && (candidate.kind === 'kit' || candidate.kind === 'board')) {
      const boardItem = store.getItem(candidate.itemId)
      const boardRef = boardItem ? itemToRef(boardItem) : null
      if (boardRef && !nextRefs.some((ref) => ref.shapeId === boardRef.shapeId) && nextRefs.length < 8) {
        nextRefs = [...nextRefs, boardRef]
        manualRefsRef.current = nextRefs
        setManualRefs(nextRefs)
      }
    }
    setPrompt(next.text)
    promptRef.current = next.text
    pushPromptHistory(next.text, true)
    persistChatDraft(next.text, nextRefs, next.cursor, next.cursor)
    setFileMentionIndex(0)
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(next.cursor, next.cursor)
    })
  }

  function onPromptKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (mention && mentionList.length > 0) {
      if (e.key === 'ArrowDown') return e.preventDefault(), setMention({ ...mention, index: (mention.index + 1) % mentionList.length })
      if (e.key === 'ArrowUp') return e.preventDefault(), setMention({ ...mention, index: (mention.index - 1 + mentionList.length) % mentionList.length })
      if (e.key === 'Enter' || e.key === 'Tab') return e.preventDefault(), insertMention(mentionList[mention.index])
      if (e.key === 'Escape') return e.preventDefault(), setMention(null)
    }
    if (discussOpen && slashCommands.length > 0 && !mention) {
      if (e.key === 'ArrowDown') return e.preventDefault(), setSlashIndex((i) => (i + 1) % slashCommands.length)
      if (e.key === 'ArrowUp') return e.preventDefault(), setSlashIndex((i) => (i - 1 + slashCommands.length) % slashCommands.length)
      if (e.key === 'Enter' || e.key === 'Tab') {
        const picked = slashCommands[Math.min(slashIndex, slashCommands.length - 1)]
        if (picked) return e.preventDefault(), void runSlashCommand(picked)
      }
      if (e.key === 'Escape') return e.preventDefault(), setPrompt('')
    }
    if (discussOpen && recipesOpen && e.key === 'Escape') {
      e.preventDefault()
      setRecipesOpen(false)
      return
    }
    if (discussOpen && fileMentions.length > 0 && !mention) {
      if (e.key === 'ArrowDown') return e.preventDefault(), setFileMentionIndex((i) => (i + 1) % fileMentions.length)
      if (e.key === 'ArrowUp') return e.preventDefault(), setFileMentionIndex((i) => (i - 1 + fileMentions.length) % fileMentions.length)
      if (e.key === 'Enter' || e.key === 'Tab') {
        const picked = fileMentions[Math.min(fileMentionIndex, fileMentions.length - 1)]
        if (picked) return e.preventDefault(), insertFileMention(picked)
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedMentionKey(fileMentionKey)
        setFileMentionIndex(0)
        return
      }
    }

    // Перехватываем Ctrl+Z / Ctrl+Y для текстового поля
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const key = e.key.toLowerCase()
      if (key === 'z' || key === 'я') {
        e.preventDefault()
        if (e.shiftKey) {
          handleRedo()
        } else {
          handleUndo()
        }
        return
      }
      if (key === 'y' || key === 'н') {
        e.preventDefault()
        handleRedo()
        return
      }
    }

    const enterAction = resolvePromptEnterAction(e, discussOpen)
    if (enterAction) {
      e.preventDefault()
      if (enterAction === 'ask') void ask()
      else void submit()
    }
  }

  return (
    <>
    <div ref={promptDockRef} className={`prompt-dock${discussOpen ? ' has-assistant' : ''}${discussOpen && workbenchOpen ? ' is-workbench' : ''}${panelCollapsed ? ' is-collapsed' : ''}`}>
      {panelCollapsed && (
        <button type="button" className="prompt-dock-restore" aria-label={t('Expand prompt panel')} aria-expanded={false} title={t('Expand prompt panel · S')} onClick={togglePanel}>
          <span aria-hidden="true" />
        </button>
      )}
      {/* .prompt-dock — column-reverse: в DOM бар идёт первым, а эхо и шторка
          ниже по разметке, поэтому визуально они встают НАД баром */}
      {/* dropzone ТОЛЬКО в окне помощника: иначе бар навсегда становится
          мёртвой зоной — объект, отпущенный над ним, отскакивает назад вместо
          того чтобы лечь в нижнюю часть холста */}
      <div
        className={`prompt-bar ${isFocused ? 'is-focused' : ''} ${dropActive ? 'is-drop-target' : ''} ${discussOpen ? 'is-assistant' : ''}`}
        data-canvas-safe-edge="bottom"
        {...(discussOpen ? { 'data-prompt-chat-dropzone': true } : {})}
      >
        <PromptBarSeasonalAccent active={Boolean(activeAssistantId) || dropActive} focused={isFocused} />
        {discussOpen && dropActive && (
          <div className="assistant-reference-drop-hint" role="status">
            <span><IconPlus size={20} />{t('Release to attach references')}</span>
          </div>
        )}
        {discussOpen ? (
          <AssistantShelfResizeGrip
            height={shelfHeight}
            shelfRef={assistantShelfRef}
            onHeightChange={workbenchOpen ? setWorkbenchHeight : setCompactShelfHeight}
          />
        ) : (
          <div
            className="prompt-bar-grip"
            role="separator"
            aria-label={t('Change the maximum prompt height')}
            onPointerDown={startPromptResize}
          >
            <i aria-hidden="true" />
          </div>
        )}
        <ActionDockModeTabs
          mode={mode}
          onChange={changeMode}
          signal={signal}
          signalLabel={signalLabel ?? undefined}
        />

        {/* окно помощника: лента разговора над общим полем ввода.
            Смонтировано ВСЕГДА (прячется стилем внутри) — иначе переключение
            вкладок «Промпт ↔ Чат» пересоздавало DOM ленты и сбрасывало
            прокрутку на низ (жалоба пользователя: чат «прыгал» при возврате) */}
        <AssistantShelf
          projectId={promptChatProjectId}
          store={store}
          models={models}
          height={shelfHeight}
          shelfRef={assistantShelfRef}
          fitHistory={!workbenchOpen && compactShelfHeight === null}
          hidden={!discussOpen}
          workbenchOpen={workbenchOpen}
          folderConnected={false}
          onToggleWorkbench={() => setWorkbenchOpen((open) => !open)}
          onRunPlan={(context) => {
            if (planRequiresGenerationTarget(context) && !context.generationTarget) {
              setLocalError(t('The saved plan has no media settings. Ask Assistant to prepare the plan again before running it.'))
              return
            }
            const executionText = approvedPlanExecutionText(context, context.instruction ?? t('Execute the approved plan above.'))
            if (!executionText) {
              setLocalError(t('The approved plan is unavailable or too long to send. Ask Assistant to prepare a shorter plan again.'))
              return
            }
            const resolved = resolvePlanVideoSettings(context.generationTarget, models, context.originalText)
            if ('refusal' in resolved) {
              setLocalError(planSettingsError(resolved.refusal, t))
              return
            }
            if (resolved.pickerModelId) {
              setKind('video')
              chooseModel(resolved.pickerModelId, resolved.target.params, 'video')
            }
            chooseAssistantMode('act')
            void askRef.current(
              executionText,
              context.refs,
              'act',
              assistantEffort,
              undefined,
              {
                generationTarget: resolved.target,
                preserveReferences: true,
                workspaceAgent: false,
              },
            )
          }}
          onRevisePlan={(context) => {
            const draft = planRevisionDraft(context, models)
            chooseAssistantMode('plan')
            setLocalError(null)
            if (draft.model) {
              setKind(draft.model.kind)
              chooseModel(draft.model.pickerId, draft.model.params, draft.model.kind)
            }
            orderedIdsRef.current = draft.refs.map(ref => ref.shapeId)
            manualRefsRef.current = draft.refs
            setManualRefs(draft.refs)
            setPrompt(draft.text)
            promptRef.current = draft.text
            persistChatDraft(draft.text, draft.refs)
            requestAnimationFrame(() => textareaRef.current?.focus())
          }}
          onGenerateOnCanvas={handleGenerateFromAssistant}
          onFocusSlots={focusOnPendingSlots}
          onCanvasAction={() => closeChatRef.current()}
        />
        {discussOpen && <AssistantPreparationProgress message={preparationMessage} />}

        <div className="prompt-header-actions">
          <button type="button" className="prompt-archive-btn prompt-collapse-btn" aria-label={t('Archive')} title={t('Archive')} data-archive-dropzone="" onClick={openArchive}>
            <IconArchive size={16} />
          </button>
          {!discussOpen && (prompt.trim() || composerRefs.length > 0 || sketchTarget) && (
            <button
              className="prompt-clear-btn"
              title={t('Clear prompt. Right-click to also clear prompts saved on selected images.')}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleClearAll}
              onContextMenu={handleClearAllPermanent}
            >
              <IconTrash size={15} />
            </button>
          )}
          {mode === 'make' && (
            <div className="prompt-header-batch-toggle ui-toggle" role="group" aria-label={t('Reference usage')}>
              <button
                type="button"
                className={batchMode === 'together' ? 'on' : ''}
                aria-pressed={batchMode === 'together'}
                title={t('Use references together for one prompt')}
                aria-label={t('Use references together for one prompt')}
                onClick={() => setBatchMode('together')}
                disabled={!ready || kind !== 'image'}
              >
                <IconCombine size={15} />
              </button>
              <button
                type="button"
                className={batchMode === 'each' ? 'on' : ''}
                aria-pressed={batchMode === 'each'}
                title={kind === 'image' ? t('Use each reference separately') : t('Available for images only')}
                aria-label={t('Use each reference separately')}
                onClick={() => setBatchMode('each')}
                disabled={!ready || kind !== 'image'}
              >
                <IconCopy size={15} />
              </button>
            </div>
          )}
          {discussOpen && <button type="button" className="prompt-collapse-btn assistant-attach-selection" title={t('Attach selection')} aria-label={t('Attach selection')} disabled={!selRefs.length || Boolean(activeAssistantId)} onClick={async () => {
            try {
              await onBeforeWorkspaceTask?.()
              setManualRefs(current => [...new Map([...current, ...selRefs.map(ref => ({ ...ref }))].map(ref => [ref.shapeId, ref])).values()].slice(0, 8))
            } catch (reason) { setLocalError(reason instanceof Error ? reason.message : t('Could not attach selection')) }
          }}><IconAttach size={16} aria-hidden="true" /></button>}
          {discussOpen && boardMemoryToggleShown(projectSource, promptChatSnapshot.boardMemoryControlSupported) && (
            <button
              type="button"
              role="switch"
              className="prompt-collapse-btn assistant-context-toggle assistant-memory-toggle"
              aria-label={t('Board context')}
              aria-checked={promptChatSnapshot.boardMemoryEnabled}
              aria-busy={promptChatSnapshot.boardMemorySaving}
              disabled={!promptChatSnapshot.boardMemoryControlSupported || promptChatSnapshot.loadState !== 'ready' || promptChatSnapshot.boardMemorySaving}
              title={promptChatSnapshot.boardMemoryControlSupported
                ? t('Board context')
                : `${t('Board context')}. ${t('The board memory cannot be changed: the server has not confirmed support for this setting.')}`}
              onClick={() => {
                setLocalError(null)
                void promptChatStore.setBoardMemoryEnabled(promptChatProjectId, !promptChatSnapshot.boardMemoryEnabled).catch((error) => {
                  setLocalError(error instanceof Error ? error.message : "Failed to save board memory")
                })
              }}
            >
              <IconMemory size={16} weight={promptChatSnapshot.boardMemoryEnabled ? 'fill' : 'regular'} />
            </button>
          )}
          <button type="button" className="prompt-collapse-btn" aria-label={t('Collapse prompt panel')} aria-expanded={true} title={t('Collapse prompt panel · S')} onClick={togglePanel}>
            <IconCollapse size={16} />
          </button>
        </div>
        <div className="assistant-composer" style={discussOpen ? undefined : { display: 'contents' }}>
          {discussOpen && promptChatSnapshot.automaticProjectMemorySupported && promptChatSnapshot.boardMemoryEnabled && (
            <ProjectMemoryNotice shared={projectSource === 'cloud'} />
          )}
          {discussOpen && queuedFollowUp && promptChatSnapshot.activeId === queuedFollowUp.conversationId && (
            <div className="codex-queued-strip" role="status">
              <span className="codex-queued-label">{t('Queued follow-up')}</span>
              <span className="codex-queued-text">{queuedFollowUp.text}</span>
              {activeQueuedFollowUps.length > 1 && (
                <span className="codex-queued-count">+{activeQueuedFollowUps.length - 1}</span>
              )}
              <div className="codex-queued-actions">
                <button
                  type="button"
                  onClick={() => {
                    setPrompt(queuedFollowUp.text)
                    promptRef.current = queuedFollowUp.text
                    setManualRefs(queuedFollowUp.refs.map((ref) => ({ ...ref })))
                    chooseAssistantMode(queuedFollowUp.assistantMode)
                    chooseAssistantEffort(queuedFollowUp.effort)
                    setQueuedFollowUps((previous) => removeQueuedFollowUp(previous, queuedFollowUp.conversationId, queuedFollowUp))
                    requestAnimationFrame(() => textareaRef.current?.focus())
                  }}
                >
                  {t('Edit')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setQueuedFollowUps((previous) => removeQueuedFollowUp(previous, queuedFollowUp.conversationId, queuedFollowUp))
                  }}
                >
                  {t('Remove')}
                </button>
              </div>
            </div>
          )}
          {discussOpen && recipesOpen && (
            <div className="codex-recipe-popover" role="dialog" aria-label={t('Studio recipes')}>
              <div className="codex-recipe-head">
                <strong>{t('Studio recipes')}</strong>
                <button type="button" className="codex-queue-btn" onClick={() => setRecipesOpen(false)}>×</button>
              </div>
              <div className="codex-recipe-list">
                {studioRecipesList.map((recipe: StudioRecipe) => (
                  <div key={recipe.id} className="codex-recipe-row">
                    <button
                      type="button"
                      className="codex-recipe-apply"
                      onClick={() => {
                        chooseAssistantMode(recipe.assistantMode)
                        chooseAssistantEffort(recipe.effort)
                        setPrompt(recipe.prompt)
                        promptRef.current = recipe.prompt
                        setRecipesOpen(false)
                        requestAnimationFrame(() => textareaRef.current?.focus())
                      }}
                    >
                      <span className="codex-recipe-title">{t(recipe.name)}</span>
                      <span className="codex-recipe-desc">{t(recipe.description)}</span>
                    </button>
                    {!recipe.builtIn && (
                      <button
                        type="button"
                        className="codex-recipe-del"
                        aria-label={t('Delete')}
                        onClick={() => {
                          deleteCustomStudioRecipe(recipe.id)
                          setRecipesVersion((v) => v + 1)
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>
              {prompt.trim() && (
                <div className="codex-recipe-save">
                  <input
                    type="text"
                    className="codex-sidebar-search"
                    value={recipeName}
                    onChange={(e) => setRecipeName(e.target.value)}
                    placeholder={t('Recipe name…')}
                    aria-label={t('Recipe name…')}
                  />
                  <button
                    type="button"
                    className="codex-queue-btn"
                    onClick={() => {
                      const title = recipeName.trim() || prompt.trim().slice(0, 32)
                      saveCustomStudioRecipe({ name: title, prompt: prompt.trim(), assistantMode, effort: assistantEffort })
                      setRecipeName('')
                      setRecipesVersion((v) => v + 1)
                      showToast(t('Saved recipe "{0}"', { 0: title }))
                    }}
                  >
                    {t('Save draft')}
                  </button>
                </div>
              )}
            </div>
          )}
        <div ref={referenceChipsRef} className="onboarding-reference-target">
          <ReferenceChips
            refs={composerRefs}
            onRemove={(ref) => removeRef(ref.shapeId)}
            onTag={(_, number) => insertTag(number)}
            onReplace={discussOpen ? undefined : beginReferenceReplacement}
            replacingShapeId={replacementSession?.targetShapeId}
            gifUsage={discussOpen && projectSource === 'cloud' ? 'unsupported' : 'frame'}
          />
        </div>
        <PromptComposerField
          textareaRef={textareaRef}
          value={prompt}
          ariaLabel={discussOpen ? t('Message assistant') : t('Prompt for generation')}
          placeholder={t(promptPlaceholder({
            chatOpen: discussOpen,
            sketchTarget,
            textRefCount: textRefs.length,
            mediaRefCount: mediaRefs.length,
          }))}
          mention={mention}
          mentionList={mentionList}
          mediaRefs={mediaRefs}
          slashCommands={discussOpen ? slashCommands : undefined}
          slashIndex={slashIndex}
          onSlashPick={(cmd) => void runSlashCommand(cmd)}
          fileMentions={discussOpen ? fileMentions : undefined}
          fileMentionIndex={fileMentionIndex}
          onFileMentionPick={insertFileMention}
          onChange={(value: string, start: number, end: number) => {
            setPrompt(value)
            setSlashIndex(0)
            setFileMentionIndex(0)
            setDismissedMentionKey(null)
            pushPromptHistory(value)
            persistChatDraft(value, manualRefs, start, end)
            syncMention(value, start)
          }}
          onCaretMove={(value: string, start: number, end: number) => {
            syncMention(value, start)
            persistChatDraft(value, manualRefs, start, end)
          }}
          onFocus={() => setIsFocused(true)}
          onBlur={(field: HTMLTextAreaElement) => {
            setTimeout(() => setMention(null), 120)
            setTimeout(() => {
              const active = document.activeElement
              const inside = active && field.closest('.prompt-bar')?.contains(active)
              if (!inside) setIsFocused(false)
            }, 200)
          }}
          onKeyDown={onPromptKeyDown}
          onMentionHover={(index: number) => setMention((prev) => (prev ? { ...prev, index } : prev))}
          onMentionPick={insertMention}
        />
        {/* ряд действий: в окне промпта — тип, макросы и «Сгенерировать»,
            в окне помощника — режим, глубина, контекст и «Отправить»/«Стоп» */}
        <div className="prompt-actions">
          <div className="gen-controls">
            {discussOpen && (prompt.trim() || composerRefs.length > 0) && (
              <button
                type="button"
                className="prompt-clear-btn"
                aria-label={t('Clear message')}
                title={t('Clear message and attachments')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={handleClearAll}
              >
                <IconTrash size={15} />
              </button>
            )}
            {discussOpen && (
              <div className="codex-composer-controls">
                <div className="codex-segmented-toggle codex-mode-toggle" role="group" aria-label={t('Collaboration mode')}>
                  <button
                    type="button"
                    className={assistantMode === 'act' ? 'is-active' : ''}
                    aria-pressed={assistantMode === 'act'}
                    onClick={() => chooseAssistantMode('act')}
                  >
                    {t('Work')}
                  </button>
                  <button
                    type="button"
                    className={assistantMode === 'plan' ? 'is-active' : ''}
                    aria-pressed={assistantMode === 'plan'}
                    onClick={() => chooseAssistantMode('plan')}
                  >
                    {t('Plan')}
                  </button>
                </div>
                <div className="codex-segmented-toggle codex-effort-toggle" role="group" aria-label={t('Reasoning depth')}>
                  <button
                    type="button"
                    className={assistantEffort === 'low' ? 'is-active' : ''}
                    aria-pressed={assistantEffort === 'low'}
                    onClick={() => chooseAssistantEffort('low')}
                  >
                    {t('Fast')}
                  </button>
                  <button
                    type="button"
                    className={assistantEffort === 'medium' ? 'is-active' : ''}
                    aria-pressed={assistantEffort === 'medium'}
                    onClick={() => chooseAssistantEffort('medium')}
                  >
                    {t('Balanced')}
                  </button>
                  <button
                    type="button"
                    className={assistantEffort === 'high' ? 'is-active' : ''}
                    aria-pressed={assistantEffort === 'high'}
                    onClick={() => chooseAssistantEffort('high')}
                  >
                    {t('Deep')}
                  </button>
                </div>
                <AssistantContextMeter
                  reading={contextMeterReading}
                  compacting={compactingMemory}
                  onCompact={promptChatSnapshot.activeId && !activeAssistantId ? () => void handleCompactMemory() : undefined}
                />
              </div>
            )}
            {mode === 'make' && (
              <div className="kind-toggle">
                <button
                  type="button"
                  className={kind === 'image' ? 'on' : ''}
                  title={t('Image')}
                  aria-label={t('Image')}
                  aria-pressed={kind === 'image'}
                  onClick={() => switchKind('image')}
                >
                  <IconImage size={15} />
                  {compact && <span>{t('Image')}</span>}
                </button>
                <button
                  type="button"
                  className={kind === 'video' ? 'on' : ''}
                  title={t('Video')}
                  aria-label={t('Video')}
                  aria-pressed={kind === 'video'}
                  onClick={() => switchKind('video')}
                >
                  <IconVideo size={15} />
                  {compact && <span>{t('Video')}</span>}
                </button>
                <button
                  type="button"
                  className={kind === 'audio' ? 'on' : ''}
                  title={t('Audio')}
                  aria-label={t('Audio')}
                  aria-pressed={kind === 'audio'}
                  onClick={() => switchKind('audio')}
                >
                  <IconSound size={15} />
                  {compact && <span>{t('Audio')}</span>}
                </button>
              </div>
            )}
          </div>
          <div className="prompt-actions-right">
            {mode === 'make' && !compact && (
              <PromptMacros
                store={store}
                projectId={projectId}
                projectSource={projectSource}
                models={models}
                confirmCostAboveUsd={confirmCostAboveUsd}
                falConfigured={serverStatus?.falConfigured ?? false}
                generationAvailable={generationReady}
              />
            )}
            {mode === 'discuss' && (
              <AssistantPresets
                key={profileSyncSeq}
                models={models}
                variant="shelf"
                projectSource={projectSource}
                onSelectionChanged={handleAssistantSelectionChanged}
                onCloudAssistantChanged={() => {
                  const activeId = promptChatStore.getSnapshot(promptChatProjectId).activeId
                  if (activeId) void promptChatStore.refreshConversation(promptChatProjectId, activeId).catch(() => {})
                }}
              />
            )}
            {mode === 'discuss' && activeAssistantId && (
              <>
                {Boolean(prompt.trim()) && (
                  <button
                    type="button"
                    className="codex-queue-btn"
                    title={t('Queue follow-up for after this reply')}
                    onClick={() => void ask()}
                  >
                    {t('Queue')}
                  </button>
                )}
                <button
                  className="ask stop"
                  type="button"
                  title={t('Stop assistant')}
                  onClick={() => promptChatStore.cancel(promptChatProjectId, activeAssistantId)}
                >
                  <IconStop size={16} /> {t('Stop')}
                </button>
              </>
            )}
            {mode === 'discuss' && !activeAssistantId && (
                <button
                  className="ask paid-action"
                  type="button"
                  disabled={!ready || !generationReady || promptChatSnapshot.boardMemorySaving || Boolean(preparationMessage) || !prompt.trim()}
                  title={t('Send to assistant: it returns ready prompts; explicit commands create a board result and ask for confirmation before an expensive batch (Shift+↵)')}
                  onClick={() => void ask()}
                >
                  <IconLLM size={16} />
                  <span className="paid-action-label">{t('Send')}</span>
                  {Boolean(prompt.trim()) && <PriceBadge
                    amount={chatEstimate?.costUsd ?? null}
                    precision={3}
                    title={t('Approximate cost of response')}
                    variant="action"
                  />}
                </button>
            )}
            {mode === 'make' && (
            <button
              className="generate paid-action"
              disabled={!ready || !generationReady || (!prompt.trim() && textRefs.length === 0)}
              title={displayedGenerationPrice == null && displayModel?.pricingNote
                ? t('Generate (Shift+Enter). Click again to run another generation in parallel. {0}', { 0: displayModel.pricingNote })
                : t('Generate (Shift+Enter). Click again to run another generation in parallel')}
              onClick={() => void submit()}
            >
              <span className="paid-action-label">{createLabel === 'Generate' ? t('Generate') : createLabel}</span>
              {displayedGenerationPrice != null && (
                <PriceBadge
                  amount={displayedGenerationPrice}
                  precision={2}
                  title={priceBadgeTitle(displayModel)}
                  pricingMode={displayModel?.pricingMode}
                  meteredUncapped={displayModel?.meteredUncapped}
                  variant="action"
                />
              )}
            </button>
            )}
          </div>
        </div>
        </div>
        {/* нижний компактный ряд: модель, количество, параметры модели —
            только в окне промпта: в разговоре они не к чему относиться */}
        {mode === 'make' && (
        <PromptSettingsSection
            compact={compact}
            open={compactSettingsOpen}
            attention={Boolean(shownError)}
            onOpenChange={setCompactSettingsOpen}
          >
            <PromptSettingsRow
              models={models}
              kind={kind}
              modelId={modelId}
              onModelChange={chooseModel}
              count={count}
              onCountChange={setCount}
              panel={displayPanel}
              params={params}
              onParamsChange={updateParams}
              hasMediaRefs={hasMediaRefs}
              hasGifRef={composerRefs.some(isGifReference)}
              projectSource={projectSource}
              autoEnabled
              autoModelName={isAutoModelId(modelId)
                ? (displayRequest?.baseModel ?? dockPreview.selection.baseModel)?.name ?? null
                : null}
              modelTitle={displayRequest?.plan.model
                ? t('Model: {0}', { 0: displayRequest.plan.model.name })
                : dockPreview.selection.error ?? undefined}
              imageReferenceCount={
                sketchTarget
                  ? 1
                  : kind === 'image'
                    ? imageRefCount
                    : composerRefs.filter((ref) => ref.kind === 'image').length
              }
              layout={compact ? 'stacked' : 'inline'}
            />
            {compact && (
              <PromptMacros
                store={store}
                projectId={projectId}
                projectSource={projectSource}
                models={models}
                confirmCostAboveUsd={confirmCostAboveUsd}
                falConfigured={serverStatus?.falConfigured ?? false}
                generationAvailable={generationReady}
              />
            )}
          </PromptSettingsSection>
        )}
      </div>

      <PromptNotices
        projectSource={projectSource}
        serverStatus={serverStatus}
        serverStatusReady={serverStatusReady}
        catalogEmpty={models.length === 0}
        catalogError={catalogError}
        catalogErrorReason={catalogErrorReason}
        catalogLoading={catalogLoading}
        onRetryCatalog={retryCatalog}
        replacementNumber={
          replacementSession && replacementTarget ? replacementMediaNumber : undefined
        }
        onCancelReplacement={cancelReferenceReplacement}
        localError={shownError}
        onDismissLocalError={() => {
          setLocalError(null)
          setDismissedModelRefusal(modelRefusal)
        }}
        editorNotice={notice}
        onDismissEditorNotice={() => setNotice(null)}
      />
    </div>
    </>
  )
}
