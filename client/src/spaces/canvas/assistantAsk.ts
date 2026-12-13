import { useCallback, useSyncExternalStore } from 'react'
import type { SelectionRef } from './konva/selection'
import { promptChatStore } from './promptChatStore'
import { browserSeenStorage, freshResultsFor, targetWithFreshResults } from './assistantFreshResults'
import { parseProjectKey } from '../../projects/projectRef'
import type { CanvasItem } from './konva/types'
import { t } from '../../i18n/translate'
import { isScenarioGenerationCommand } from './assistantIntent'

import type { AssistantEffort, AssistantMode, PromptChatAttachment, PromptChatMessage } from './promptChatTypes'
import type { ReplyAction } from '../../../../packages/prompt-chat/actions.js'

const EMPTY_MESSAGES: PromptChatMessage[] = []

// Отправка вопроса помощнику из ЕДИНОГО композера (промпт-бар). Раньше эта
// логика жила только внутри панели помощника; теперь поле ввода одно на всё
// приложение, поэтому она вынесена сюда и используется обеими сторонами.
export function attachmentFromSelection(ref: SelectionRef): PromptChatAttachment {
  return {
    shapeId: ref.shapeId,
    assetId: ref.assetId,
    kind: ref.kind,
    label: ref.label?.slice(0, 500),
    src: ref.src,
    text: ref.text,
    width: ref.w,
    height: ref.h,
  }
}

export function selectionFromAttachment(ref: PromptChatAttachment): SelectionRef {
  return {
    shapeId: ref.shapeId,
    assetId: ref.assetId,
    kind: ref.kind,
    label: ref.label,
    src: ref.src,
    text: ref.text,
    w: ref.width,
    h: ref.height,
  }
}

// Референсы замораживаются копией: последующее изменение выделения на канвасе
// не должно менять уже отправленное сообщение.
export async function askAssistant(
  projectId: string,
  text: string,
  refs: SelectionRef[],
  generationTarget?: import('../../../../packages/assistant-generation/contract.js').GenerationTarget | ((refs: SelectionRef[]) => import('../../../../packages/assistant-generation/contract.js').GenerationTarget | undefined),
  boardItems?: () => readonly CanvasItem[],
  workspaceAgent = false,
  assistantMode?: AssistantMode,
  effort?: AssistantEffort,
  conversationId?: string,
  options: {
    /** Do not discover or append fresh board results for an approved plan. */
    preserveReferences?: boolean
    folderContextEnabled?: boolean
  } = {},
): Promise<void> {
  const frozen = refs.slice(0, 8).map((ref) => ({ ...ref }))
  const requestedChat = conversationId ?? promptChatStore.getSnapshot(projectId).activeId
  // The prompt bar can spend time flushing a workspace board before it starts
  // the request.  Wait for the shared chat load here as well, so Send/Enter
  // pressed during the first paint cannot race an empty `activeId` snapshot.
  await promptChatStore.loadProject(projectId)
  // Pin the chat before frame capture/upload. The active chat can change while
  // a cloud video is being prepared; sending through the active-chat wrapper
  // after that await would put this question into the newly selected chat.
  const chat = promptChatStore.getSnapshot(projectId)
  const targetConversationId = requestedChat ?? chat.activeId
  if (!targetConversationId) throw new Error('No chat selected')
  const history = chat.active?.messages ?? EMPTY_MESSAGES
  const fresh = !options.preserveReferences && boardItems && !workspaceAgent && chat.activeId === targetConversationId && frozen.length < 8
    ? freshResultsFor({
      conversationId: targetConversationId,
      items: boardItems(),
      attached: new Set([...frozen.map((ref) => ref.shapeId), ...history.flatMap((message) => (message.attachments ?? []).map((ref) => ref.shapeId))]),
      hasHistory: history.length > 0,
      requireAsset: parseProjectKey(projectId).source === 'cloud',
      storage: browserSeenStorage(),
    })
    : null
  const asked = [...frozen, ...(fresh?.refs ?? [])].slice(0, 8)
  const prepared = asked
  const scenarioTarget = workspaceAgent && isScenarioGenerationCommand(text)
    ? typeof generationTarget === 'function' ? generationTarget(prepared) : generationTarget
    : undefined
  const outgoing = workspaceAgent
    ? { refs: prepared, target: scenarioTarget }
    : targetWithFreshResults(prepared, fresh?.refs ?? [], (list) =>
      typeof generationTarget === 'function' ? generationTarget(list) : generationTarget)
  await promptChatStore.sendToConversation(
    projectId,
    targetConversationId,
    text,
    outgoing.refs.map(attachmentFromSelection),
    undefined,
    outgoing.target,
    workspaceAgent,
    undefined,
    assistantMode,
    effort,
    options.folderContextEnabled,
  )
  fresh?.commit()
}

/**
 * Frozen execution context for a completed plan.  The source question owns
 * the attachments; the current board selection is deliberately never used as
 * a fallback here.  Older/corrupt messages may have no target, in which case
 * the caller can refuse a media launch instead of silently choosing Image.
 */
export interface AssistantPlanExecutionContext {
  originalText: string
  /** Exact answer shown for the completed plan (usually `message.reply`). */
  approvedText: string
  refs: SelectionRef[]
  generationTarget?: PromptChatMessage['generationTarget']
  workspaceAgent?: boolean
}

/** Prompt-chat's server-side input limit. Keep the approved answer intact. */
export const ASSISTANT_TURN_TEXT_LIMIT = 12_000

/**
 * Build the explicit continuation sent when a user approves a plan. The
 * original request and the completed answer are included in the new turn so
 * this remains correct after paging/compaction, while the frozen attachments
 * and generation target travel separately through the normal request fields.
 * A plan that cannot fit is rejected by the caller instead of being silently
 * truncated or replaced with a shorter legacy instruction.
 */
export function approvedPlanExecutionText(
  context: AssistantPlanExecutionContext,
  actionText: string,
): string | null {
  const original = context.originalText
  const approved = context.approvedText
  const action = actionText
  if (!original.trim() || !approved.trim() || !action.trim()) return null
  const text = [
    `[${t('Original request')}]`,
    original,
    '',
    `[${t('Approved plan')}]`,
    approved,
    '',
    `[${t('Requested action')}]`,
    action,
  ].join('\n')
  return text.length <= ASSISTANT_TURN_TEXT_LIMIT ? text : null
}

/** Old plans may have lost target metadata; refuse a media-looking plan rather
 * than letting the current Image model become an accidental fallback. */
export function planRequiresGenerationTarget(context: AssistantPlanExecutionContext): boolean {
  return context.refs.some((ref) => ref.kind === 'image' || ref.kind === 'video')
    || /(?:^|[^\p{L}\p{N}])(?:виде\p{L}*|ролик\p{L}*|motion|video|клип\p{L}*|анимац\p{L}*|фото\p{L}*|картин\p{L}*|изображен\p{L}*|image|photo|picture)(?:$|[^\p{L}\p{N}])/iu.test(context.originalText)
}

/** Only the canonical approval action may run a saved plan. */
export function isApprovedPlanReplyAction(action: ReplyAction): boolean {
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase()
  const title = normalize(action.title)
  const text = normalize(action.text)
  const approval = /^(?:(?:run|execute|perform) (?:this |the )?(?:approved )?plan(?: above)?|(?:выполнить|выполни|запустить|запусти) (?:этот |согласованный |утверждённый )?план)[.!]?$/u
  return approval.test(title) || approval.test(text)
}

export function planExecutionContextForAssistantMessage(
  messages: readonly PromptChatMessage[],
  assistant: PromptChatMessage,
): AssistantPlanExecutionContext | null {
  const byId = assistant.requestMessageId
    ? messages.find((item) => item.id === assistant.requestMessageId)
    : undefined
  let request = byId
  if (!request && !assistant.requestMessageId) {
    const index = messages.findIndex((item) => item.id === assistant.id)
    for (let i = (index < 0 ? messages.length : index) - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        request = messages[i]
        break
      }
    }
  }
  if (!request || request.role !== 'user' || !request.text.trim()) return null
  const refs = refsForAssistantMessage(messages, assistant)
  const target = request.generationTarget ?? assistant.generationTarget
  const reply = [assistant.text, assistant.reply].filter(Boolean).join('\n\n')
  const steps = assistant.workspaceTask?.plan?.steps.map(step => step.title) ?? []
  const approvedText = steps.length && !steps.every(step => reply.includes(step))
    ? [reply, steps.map((step, index) => `${index + 1}. ${step}`).join('\n')].filter(Boolean).join('\n\n') : reply
  const context: AssistantPlanExecutionContext = {
    originalText: request.text,
    approvedText,
    refs,
    ...(target ? { generationTarget: target } : {}),
    ...((request.workspaceAgent ?? assistant.workspaceAgent) ? { workspaceAgent: true } : {}),
  }
  if (context.generationTarget && !planRequiresGenerationTarget(context)) {
    delete context.generationTarget
  }
  return context
}

// Вход сценария становится обычным сообщением в истории, но не создаёт
// отдельный запрос к LLM: дальше его обработает сам граф сценария.
export async function recordAssistantScenarioInput(
  projectId: string,
  text: string,
  refs: SelectionRef[],
): Promise<void> {
  const frozen = refs.map((ref) => ({ ...ref }))
  await promptChatStore.recordUserMessage(
    projectId,
    text,
    frozen.map(attachmentFromSelection),
  )
}

// Активный (ещё не завершённый) ответ помощника — по нему кнопка «Спросить»
// превращается в «Стоп». Поле ввода при этом НЕ блокируется никогда:
// пользователь должен иметь возможность жать «Сгенерировать» сериями.
export function activeAssistantMessageId(projectId: string): string | null {
  const messages = promptChatStore.getSnapshot(projectId).active?.messages ?? EMPTY_MESSAGES
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'assistant') continue
    if (
      message.status === 'submitting' ||
      message.status === 'queued' ||
      message.status === 'running'
    ) {
      return message.id
    }
  }
  return null
}

// Лента сообщений для индикации на вкладке помощника.
export function useAssistantMessages(projectId: string): PromptChatMessage[] {
  const subscribe = useCallback(
    (listener: () => void) => promptChatStore.subscribe(projectId, listener),
    [projectId],
  )
  const getSnapshot = useCallback(
    () => promptChatStore.getSnapshot(projectId).active?.messages ?? EMPTY_MESSAGES,
    [projectId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

// Реактивная версия для промпт-бара: кнопка «Спросить» ↔ «Стоп».
export function useActiveAssistantMessageId(projectId: string): string | null {
  const subscribe = useCallback(
    (listener: () => void) => promptChatStore.subscribe(projectId, listener),
    [projectId],
  )
  const getSnapshot = useCallback(
    () => activeAssistantMessageId(projectId),
    [projectId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Референсы, к которым относится ответ помощника.
 *
 * ⚠️ Их надо брать у ВОПРОСА, а не у ответа. Кнопка «В строку» на готовом
 * промпте живёт в сообщении помощника, а вложения замораживаются в сообщение
 * пользователя (см. askAssistant) — у ответа их нет никогда. Из-за этого
 * «В строку» молча не переносила ни одного референса: `request.refs` приходил
 * пустым, и промпт-бар оставлял на месте то, что было раньше. Человек видел
 * либо своё старое выделение (в другом порядке — отсюда жалоба «поменялись
 * местами»), либо вообще ничего, если выделение он уже снял (жалоба 27.08.2026).
 *
 * Связь ответа с вопросом даёт `requestMessageId`; у старых историй его может
 * не быть — тогда берём ближайший вопрос выше.
 */
export function refsForAssistantMessage(
  messages: readonly PromptChatMessage[],
  assistant: PromptChatMessage,
): SelectionRef[] {
  const own = assistant.attachments ?? []

  const byId = assistant.requestMessageId
    ? messages.find((item) => item.id === assistant.requestMessageId)
    : undefined
  // An explicitly linked request is authoritative even when it deliberately
  // has no attachments. Never fall through to a later user turn's refs.
  if (byId) return (byId.attachments ?? []).map(selectionFromAttachment)
  // A stale link is not permission to borrow the current/nearest selection.
  // Keep only any refs durably copied onto the answer itself.
  if (assistant.requestMessageId) return own.map(selectionFromAttachment)

  const index = messages.findIndex((item) => item.id === assistant.id)
  for (let i = (index < 0 ? messages.length : index) - 1; i >= 0; i--) {
    const candidate = messages[i]
    if (candidate?.role !== 'user') continue
    const questionRefs = candidate.attachments ?? []
    if (questionRefs.length > 0) return questionRefs.map(selectionFromAttachment)
    break
  }
  // Некоторые адаптеры могут продублировать в ответ только последнее
  // вложение. Оно не должно заслонять полный набор связанного вопроса, но для
  // старой/повреждённой истории без исходного сообщения остаётся полезным
  // запасным источником.
  return own.map(selectionFromAttachment)
}
