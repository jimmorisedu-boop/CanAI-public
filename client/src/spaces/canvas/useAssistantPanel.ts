import { useEffect, useState, type RefObject } from 'react'
import type { SelectionRef } from './konva/selection'
import {
  useActiveAssistantMessageId,
  useAssistantMessages,
} from './assistantAsk'
import {
  assistantSignal,
  assistantSignalLabel,
  latestAssistantId,
  type AssistantSignal,
} from './assistantUnseen'
import { draftFromComposer } from './promptChatComposer'
import { promptChatStore } from './promptChatStore'
import type { AssistantEffort, AssistantMode, PromptChatEstimate } from './promptChatTypes'

const ESTIMATE_DEBOUNCE_MS = 300

// Состояние окна помощника: подсветка при перетаскивании,
// индикатор непрочитанного ответа, оценка цены вопроса и запущенная цепочка.
export function useAssistantPanel(input: {
  projectId: string
  chatOpen: boolean
  prompt: string
  composerRefs: SelectionRef[]
  // стабильный ключ состава референсов: сами массивы создаются каждый рендер
  composerRefsKey: string
  activeConversationId: string | null
  selectedModelId?: string
  hasConversation: boolean
  boardMemoryEnabled: boolean
  boardMemorySaving: boolean
  workspaceAgent?: boolean
  folderContextEnabled?: boolean
  preparing?: boolean
  assistantMode?: AssistantMode
  effort?: AssistantEffort
  textareaRef: RefObject<HTMLTextAreaElement>
}) {
  const {
    projectId,
    chatOpen,
    prompt,
    composerRefs,
    composerRefsKey,
    activeConversationId,
    selectedModelId,
    hasConversation,
    boardMemoryEnabled,
    boardMemorySaving,
    workspaceAgent,
    folderContextEnabled,
    preparing = false,
    assistantMode,
    effort,
    textareaRef,
  } = input

  const [dropActive, setDropActive] = useState(false)
  const [estimate, setEstimate] = useState<PromptChatEstimate | null>(null)
  // какой ответ пользователь уже видел — чтобы «ответил» не горел вечно
  const [seenAssistantId, setSeenAssistantId] = useState<string | null>(null)

  useEffect(() => {
    if (!chatOpen) setDropActive(false)
  }, [chatOpen])

  const activeAssistantId = useActiveAssistantMessageId(projectId)
  const messages = useAssistantMessages(projectId)
  const signal: AssistantSignal = assistantSignal(messages, seenAssistantId, chatOpen)
  const signalLabel = assistantSignalLabel(signal)

  // пока окно помощника открыто, свежий ответ сразу считается просмотренным
  useEffect(() => {
    if (!chatOpen) return
    setSeenAssistantId(latestAssistantId(messages))
  }, [chatOpen, messages])


  // цена вопроса считается с задержкой: набор текста не должен слать запрос
  // на каждый символ
  useEffect(() => {
    setEstimate(null)
    if (!chatOpen || !hasConversation || activeAssistantId || preparing || boardMemorySaving || !prompt.trim()) {
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      const draft = draftFromComposer(
        prompt,
        composerRefs,
        textareaRef.current?.selectionStart ?? prompt.length,
        textareaRef.current?.selectionEnd ?? prompt.length,
      )
      void promptChatStore
        .estimate(projectId, prompt, draft.attachments, undefined, workspaceAgent, undefined, assistantMode, effort, folderContextEnabled)
        .then((next) => {
          if (alive) setEstimate(next)
        })
        .catch(() => {
          if (alive) setEstimate(null)
        })
    }, ESTIMATE_DEBOUNCE_MS)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAssistantId, assistantMode, boardMemoryEnabled, boardMemorySaving, workspaceAgent, folderContextEnabled, preparing, chatOpen, composerRefsKey, effort, projectId, prompt, activeConversationId, hasConversation, selectedModelId])

  // уход с доски и размонтирование не должны оставить цепочку висеть

  return {
    dropActive,
    setDropActive,
    estimate,
    activeAssistantId,
    signal,
    signalLabel,
  }
}
