import type { CatalogModel } from '../types'
import { planSettingsError, resolvePlanVideoSettings } from '../spaces/canvas/assistantCanvasLaunch'
import { assistantActionChoices } from '../spaces/canvas/assistantActionModel'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { InlineNotice } from '../ui/InlineNotice'
import { IconCopy, IconMagic, IconRefresh, IconToCanvas } from '../ui/icons'
import type { CanvasStore } from '../spaces/canvas/konva/canvasStore'
import { itemToRef, type SelectionRef } from '../spaces/canvas/konva/selection'
import {
  attachmentFromSelection,
  planExecutionContextForAssistantMessage,
  isApprovedPlanReplyAction,
  planRequiresGenerationTarget,
  useActiveAssistantMessageId,
  useAssistantMessages,
  refsForAssistantMessage,
  type AssistantPlanExecutionContext,
} from '../spaces/canvas/assistantAsk'
import { promptChatStore } from '../spaces/canvas/promptChatStore'
import { promptChatRetryDisabled } from '../spaces/canvas/promptChatStatusModel'
import type { PromptChatMessage, PromptChatSuggestion } from '../spaces/canvas/promptChatTypes'
import {
  characterStageForActions,
  isBoardReference,
  replyActionMode,
  type ActionReference,
  type InspectBoardAction,
  type PrepareGenerationAction,
  type ReplyAction,
} from '../../../packages/prompt-chat/actions.js'
import { notify } from '../spaces/canvas/notifications'
import { copyText } from '../ui/ids'
import { isReadingLatest } from './assistantReading'
import { isWorkspaceReport } from '../../../packages/prompt-chat/fileTask'
import { isWorkspaceScenarioMessage } from '../../../packages/prompt-chat/scenarioGeneration'
import { extractAssistantPromptSegments, type AssistantPromptSegment } from '../spaces/canvas/assistantPromptSegments'
import { tabletSystemMessage } from './tabletSystemMessage'
import { AssistantProjectSources } from '../projects/workspace/AssistantProjectSources'
import { ProjectMemoryNotice } from '../projects/workspace/ProjectMemoryNotice'
import { useT } from '../i18n/context.js'
import { AssistantPreparationProgress } from '../spaces/canvas/AssistantPreparationProgress'

/** Copy text and report honest success/failure (copyText resolves boolean, never rejects). */
export async function copyTabletText(
  text: string,
  successMessage: string,
  errorMessage: string,
  deps: { copy?: (value: string) => Promise<boolean>; report?: typeof notify } = {},
): Promise<boolean> {
  const copy = deps.copy ?? copyText
  const report = deps.report ?? notify
  const ok = await copy(text).catch(() => false)
  if (ok) report({ kind: 'success', message: successMessage })
  else report({ kind: 'error', message: errorMessage })
  return ok
}

export function runTabletGenerationAction({
  action,
  target,
  store,
  onUsePrompt,
  t,
  report = notify,
}: {
  action: PrepareGenerationAction
  target?: import('../../../packages/assistant-generation/contract.js').GenerationTarget
  store: CanvasStore
  onUsePrompt(text: string, target?: import('../../../packages/assistant-generation/contract.js').GenerationTarget, refs?: SelectionRef[]): void
  t(key: string): string
  report?: typeof notify
}): boolean {
  if (action.original !== undefined && action.original.status !== 'selected') {
    report({ kind: 'error', message: t('A confirmed product original is required before this card can run.') })
    return false
  }
  const boardRefs = action.references.filter(isBoardReference)
  const resolvedRefs = resolveTabletBoardRefs(action.references, store)
  if (boardRefs.length > 0 && resolvedRefs.length === 0) {
    report({ kind: 'error', message: t('Referenced items are no longer on the board.') })
    return false
  }
  onUsePrompt(action.prompt, target, action.references.length === 0 ? [] : resolvedRefs)
  return true
}

export function runTabletInspectAction({
  projectId,
  action,
  store,
  t,
  report = notify,
  send = promptChatStore.send.bind(promptChatStore),
}: {
  projectId: string
  action: InspectBoardAction
  store: CanvasStore
  t(key: string): string
  report?: typeof notify
  send?: (
    projectId: string,
    text: string,
    attachments: import('../spaces/canvas/promptChatTypes').PromptChatAttachment[],
  ) => Promise<unknown>
}): boolean {
  const boardRefs = action.references.filter(isBoardReference)
  const resolved = resolveTabletBoardRefs(action.references, store)
  if (boardRefs.length > 0 && resolved.length === 0) {
    report({ kind: 'error', message: t('Referenced items are no longer on the board.') })
    return false
  }
  const refs = resolved.map(attachmentFromSelection)
  void send(projectId, action.question, refs)
    .catch((error) => report({ kind: 'error', message: tabletSystemMessage(error, t('The assistant did not respond')) }))
  return true
}

function resolveTabletBoardRefs(
  references: readonly ActionReference[],
  store: CanvasStore,
): SelectionRef[] {
  const out: SelectionRef[] = []
  for (const ref of references) {
    if (!isBoardReference(ref)) continue
    const item = store.getItem(ref.itemId) ?? store.getItems().find((entry) => entry.assetId === ref.itemId)
    if (!item) continue
    const converted = itemToRef(item)
    if (converted) out.push(converted)
  }
  return out
}

// Лента разговора с помощником.
//
// Вторая вкладка того же поля ввода, что и промпт, — так же, как на
// компьютере: поле ввода в приложении ОДНО. Готовый промпт приходит карточкой
// с четырьмя действиями, и «Сгенерировать» среди них платное только по
// нажатию: сам помощник картинок не заказывает.

export function TabletAssistant({
  models,
  store,
  projectId,
  onUsePrompt,
  onGenerateScenario,
  onRunPlan,
  onReplyAction,
  onRevisePlan,
  onDraftReply,
}: {
  models: CatalogModel[]
  store: CanvasStore
  projectId: string
  /** Подставить готовый промпт в поле ввода (вкладка «Промпт»). */
  onUsePrompt(text: string, target?: import('../../../packages/assistant-generation/contract.js').GenerationTarget, refs?: SelectionRef[]): void
  onGenerateScenario?(message: PromptChatMessage, refs: SelectionRef[]): Promise<boolean>
  onRunPlan?(context: AssistantPlanExecutionContext & { instruction?: string }): void
  onReplyAction?(action: ReplyAction, context: AssistantPlanExecutionContext): void
  onRevisePlan?(context: AssistantPlanExecutionContext): void
  /** Put a reply draft into the assistant composer without sending. */
  onDraftReply?(text: string): void
}) {
  const t = useT()
  const messages = useAssistantMessages(projectId)
  const active = useActiveAssistantMessageId(projectId)
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const [unread, setUnread] = useState(false)
  const generationHistory = useRef<{ scope: string; seen: Set<string> }>({ scope: '', seen: new Set() })
  const generationClaims = useRef(new Set<string>())
  const [generating, setGenerating] = useState<string | null>(null)
  const showLatest = () => {
    const view = scrollRef.current
    if (view) view.scrollTop = view.scrollHeight
    followLatest.current = true
    setUnread(false)
  }
  const chat = useSyncExternalStore(
    useCallback((listener: () => void) => promptChatStore.subscribe(projectId, listener), [projectId]),
    useCallback(() => promptChatStore.getSnapshot(projectId), [projectId]),
  )
  async function generateScenario(message: PromptChatMessage) {
    if (!onGenerateScenario || generationClaims.current.has(message.id)) return
    generationClaims.current.add(message.id)
    setGenerating(message.id)
    try {
      if (!await onGenerateScenario(message, refsForAssistantMessage(messages, message))) generationClaims.current.delete(message.id)
    } catch (error) {
      generationClaims.current.delete(message.id)
      notify({ kind: 'error', message: error instanceof Error ? error.message : t('Could not start generation') })
    } finally { setGenerating(null) }
  }
  useEffect(() => {
    if (chat.loadState !== 'ready' || !chat.activeId) return
    const scope = `${projectId}:${chat.activeId}`
    if (generationHistory.current.scope !== scope) {
      generationHistory.current = { scope, seen: new Set(messages.filter(row => row.role === 'assistant' && !['submitting', 'queued', 'running'].includes(row.status ?? 'done')).map(row => row.id)) }
      return
    }
    const latest = messages.at(-1)
    if (!latest || latest.role !== 'assistant' || latest.status !== 'done' || !isWorkspaceScenarioMessage(latest) || generationHistory.current.seen.has(latest.id)) return
    generationHistory.current.seen.add(latest.id)
    void generateScenario(latest)
  }, [messages, chat.activeId, chat.loadState, projectId, onGenerateScenario])
  // ⚠️ Не загрузившийся диалог обязан предлагать повтор, как на компьютере:
  // без него вопрос уходил в никуда («Диалог не выбран»), а лента молчала —
  // со стороны это и есть «помощник не реагирует» (14.09.2026).
  const errorNotice = chat.loadState === 'error'
    ? (
      <InlineNotice
        tone="error"
        title={t('Conversation did not load')}
        detail={chat.localError ? tabletSystemMessage(chat.localError) : undefined}
        action={{ label: t('Retry'), onClick: () => void promptChatStore.loadProject(projectId, true) }}
      />
    )
    : chat.localError
      ? <InlineNotice tone="error" title={tabletSystemMessage(chat.localError)} />
      : null

  useEffect(() => {
    void promptChatStore.loadProject(projectId)
  }, [projectId])

  useLayoutEffect(() => {
    if (followLatest.current) showLatest()
    else setUnread(true)
  }, [messages, active])
  useEffect(() => {
    followLatest.current = true
    showLatest()
  }, [projectId])
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !scrollRef.current || !contentRef.current) return
    const observer = new ResizeObserver(() => { if (followLatest.current) showLatest() })
    observer.observe(scrollRef.current)
    observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [])

  return (
    <div className="tablet-assistant-reading">
    <div className={`tablet-assistant ${messages.length === 0 ? 'empty' : ''}`} ref={scrollRef} onScroll={() => {
      if (!scrollRef.current) return
      followLatest.current = isReadingLatest(scrollRef.current)
      if (followLatest.current) setUnread(false)
    }}>
      <div className="tablet-assistant-messages" ref={contentRef}>
      {errorNotice}
      {chat.automaticProjectMemorySupported && chat.boardMemoryEnabled && <ProjectMemoryNotice shared={projectId.startsWith('cloud:')} />}
      {messages.length === 0 && <><IconMagic size={22} /><p>{t('Ask about lighting, angle, or composition. The assistant answers in words and suggests ready prompts only when asked.')}</p></>}
      {messages.map((message) => (
        <TabletAssistantMessage
          key={message.id}
          message={message}
          models={models}
          projectId={projectId}
          store={store}
          fallbackRefs={refsForAssistantMessage(messages, message)}
          generating={generating === message.id}
          onRetry={() => {
            void promptChatStore.retry(projectId, message.id)
              .catch((error) => notify({ kind: 'error', message: tabletSystemMessage(error, t('Could not retry')) }))
          }}
          onDraftReply={onDraftReply}
          onGenerateScenario={onGenerateScenario ? () => { void generateScenario(message) } : undefined}
          onRunPlan={onRunPlan ? (instruction) => {
            const context = planExecutionContextForAssistantMessage(messages, message)
            if (context) onRunPlan({ ...context, ...(instruction ? { instruction } : {}) })
            else notify({ kind: 'error', message: t('The approved plan is no longer available. Ask Assistant to prepare it again.') })
          } : undefined}
          onReplyAction={onReplyAction ? (action) => {
            const context = planExecutionContextForAssistantMessage(messages, message)
            if (context) onReplyAction(action, context)
            else notify({ kind: 'error', message: t('The approved plan is no longer available. Ask Assistant to prepare it again.') })
          } : undefined}
          onRevisePlan={onRevisePlan ? () => {
            const context = planExecutionContextForAssistantMessage(messages, message)
            if (context) onRevisePlan(context)
            else notify({ kind: 'error', message: t('The approved plan is no longer available. Ask Assistant to prepare it again.') })
          } : undefined}
          onUsePrompt={(text, target, explicitRefs) => {
            if (message.assistantMode === 'plan') {
              const context = planExecutionContextForAssistantMessage(messages, message)
              if (!context || (planRequiresGenerationTarget(context) && !context.generationTarget)) {
                notify({ kind: 'error', message: t('The saved plan has no media settings. Ask Assistant to prepare the plan again before running it.') })
                return
              }
              const resolved = resolvePlanVideoSettings(context.generationTarget, models, context.originalText)
              if ('refusal' in resolved) {
                notify({ kind: 'error', message: planSettingsError(resolved.refusal, t) })
                return
              }
              onUsePrompt(text, resolved.target, explicitRefs ?? context.refs)
              return
            }
            onUsePrompt(text, target ?? message.generationTarget, explicitRefs ?? refsForAssistantMessage(messages, message))
          }}
        />
      ))}
      </div>
    </div>
    {unread && <button className="ui-btn tablet-assistant-unread" type="button" onClick={showLatest}>{t('New response ↓')}</button>}
    <AssistantPreparationProgress message={chat.activeId ? chat.preparations?.[chat.activeId] : undefined} />
    </div>
  )
}

export function TabletAssistantMessage({
  message,
  models,
  projectId,
  store,
  fallbackRefs: _fallbackRefs,
  onUsePrompt,
  onGenerateScenario,
  onRunPlan,
  onReplyAction,
  onRevisePlan,
  onDraftReply,
  onRetry,
  generating,
}: {
  message: PromptChatMessage
  models: CatalogModel[]
  projectId: string
  store: CanvasStore
  fallbackRefs: SelectionRef[]
  onUsePrompt(text: string, target?: import('../../../packages/assistant-generation/contract.js').GenerationTarget, refs?: SelectionRef[]): void
  onGenerateScenario?(): void
  onRunPlan?(instruction?: string): void
  onReplyAction?(action: ReplyAction): void
  onRevisePlan?(): void
  onDraftReply?(text: string): void
  onRetry(): void
  generating?: boolean
}) {
  const t = useT()
  const mine = message.role === 'user'
  const working = message.status === 'submitting' || message.status === 'queued' || message.status === 'running'
  const answer = [message.text, message.reply].filter(Boolean).join('\n\n')
  const streamingReply = !mine && working && !answer ? (message.streamingReply ?? '') : ''
  const progressSteps = !mine && working ? (message.progressSteps ?? []) : []
  const workingLabel = message.progressText
    ? t(message.progressText)
    : message.status === 'submitting'
      ? t('Sending...')
      : message.status === 'queued'
        ? t('Queued…')
        : t('Formulating…')
  const scenario = isWorkspaceScenarioMessage(message) ? message.scenarioGeneration : undefined
  const fileReport = isWorkspaceReport(message)
  const isPlanTurn = !mine && message.assistantMode === 'plan' && !message.workspaceAgent && message.status === 'done'
  const doneAssistant = !mine && !working && (message.status ?? 'done') === 'done'
  const replyActions = isPlanTurn
    ? (message.actions ?? []).filter((action): action is ReplyAction => action.kind === 'reply')
    : []
  const generationActions = doneAssistant && !fileReport
    ? (message.actions ?? []).filter((action): action is PrepareGenerationAction => action.kind === 'prepare-generation')
    : []
  const characterStages = characterStageForActions(generationActions)
  const inspectActions = doneAssistant && !fileReport
    ? (message.actions ?? []).filter((action): action is InspectBoardAction => action.kind === 'inspect-board')
    : []
  const generalReplyActions = doneAssistant && !isPlanTurn
    ? (message.actions ?? []).filter((action): action is ReplyAction => action.kind === 'reply')
    : []
  // Workspace reports may carry legacy cached `message.prompts`; those were
  // generated from the whole report and are not safe to offer as prompts. The
  // explicit markdown blocks in the report itself are still usable.
  const structuredSuggestions = scenario?.prompts
    ?? (!fileReport && message.prompts?.length ? message.prompts : [])
  const segments = doneAssistant ? extractAssistantPromptSegments(answer) : []
  const inlineSegments = structuredSuggestions.length > 0
    ? segments.filter((segment) => !structuredSuggestions.some((suggestion) => samePrompt(suggestion.prompt, segment.prompt)))
    : segments
  const hasPromptCards = structuredSuggestions.length > 0 || inlineSegments.length > 0 || generationActions.length > 0
  const retryDisabled = promptChatRetryDisabled(message)

  return (
    <div className={`tablet-msg ${mine ? 'me' : 'ai'}`}>
      <span className="tablet-msg-who">{mine ? 'I' : <IconMagic size={14} />}</span>
      <div className="tablet-msg-body">
        {segments.length > 0
          ? renderAssistantAnswer(answer, segments, structuredSuggestions, store, (text) => onUsePrompt(text, message.generationTarget))
          : <>
            {message.text && <p>{message.text}</p>}
            {message.reply && <p>{message.reply}</p>}
          </>}
        {streamingReply && (
          <p className="tablet-msg-streaming" aria-live="polite">{streamingReply}</p>
        )}
        {scenario && !working && onGenerateScenario && <button className="ui-btn primary" type="button" disabled={generating} onClick={onGenerateScenario}>{t('Generate on canvas')}</button>}
        {isPlanTurn && !working && (onRunPlan || onRevisePlan) && <div className="tablet-plan-actions">
          {replyActions.map((action, index) => (
            <button key={`plan-reply-${index}`} className="ui-btn primary" type="button" onClick={() => {
              if (onReplyAction) onReplyAction(action)
              else if (isApprovedPlanReplyAction(action)) onRunPlan?.(action.text)
              else onUsePrompt(action.text)
            }}>{action.title}</button>
          ))}
          {onRunPlan && !replyActions.some(action => replyActionMode(action) === 'send' && isApprovedPlanReplyAction(action)) && (
            <button className="ui-btn primary" type="button" onClick={() => onRunPlan()}>{t('Run this plan')}</button>
          )}
          {onRevisePlan && <button className="ui-btn" type="button" onClick={onRevisePlan}>{t('Revise plan')}</button>}
        </div>}
        {!mine && <AssistantProjectSources projectId={projectId} message={message} />}
        {working && (
          <>
            <p className="tablet-msg-status" role="status">{workingLabel}</p>
            {progressSteps.length > 1 && (
              <ul className="tablet-msg-steps" aria-label={t('Progress steps')}>
                {progressSteps.map((step, index) => (
                  <li key={`${index}:${step.label}`} className={`tablet-msg-step ${step.status}`}>
                    <span aria-hidden="true">{step.status === 'done' ? '✓' : '·'}</span>{' '}
                    <span>{t(step.label)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {!mine && message.status === 'done' && message.truncated && (
          <div className="tablet-msg-error" role="alert">
            <p>{t('The model hit the response length limit before finishing action cards. Retry or split the request.')}</p>
            <button type="button" className="ui-btn" onClick={onRetry}>
              <IconRefresh size={14} />  {t('Retry')}
            </button>
          </div>
        )}
        {!mine && message.status === 'cancelled' && (
          <div className="tablet-msg-status" role="alert">
            <span>{t(retryDisabled ? 'Stopping…' : 'Stopped')}</span>
            <button
              type="button"
              className="ui-btn"
              disabled={retryDisabled}
              title={retryDisabled ? t('Stopping…') : undefined}
              onClick={onRetry}
            >
              <IconRefresh size={14} />  {t('Retry')}
            </button>
          </div>
        )}
        {!mine && message.status === 'error' && (
          <div className="tablet-msg-error" role="alert">
            <p>{tabletSystemMessage(message.error, t('Could not get a response'))}</p>
            <button type="button" className="ui-btn" onClick={onRetry}>
              <IconRefresh size={14} />  {t('Retry')}
            </button>
          </div>
        )}
        {generationActions.map((action, index) => {
          const priorTarget = message.generationTarget?.kind === action.mediaKind ? message.generationTarget : undefined
          const choices = assistantActionChoices(action, models, priorTarget)
          const target = choices.find((choice) => choice.preferred && choice.target)?.target
            ?? choices.find((choice) => choice.target)?.target
            ?? priorTarget
          const stage = characterStages.get(action)
          const metaParts = [
            action.aspectRatio,
            action.durationSeconds !== undefined ? `${action.durationSeconds}s` : undefined,
          ].filter(Boolean)
          return (
            <div key={`gen-action-${index}`} className="tablet-prompt-card">
              <strong>{action.title}</strong>
              {stage === 'uses-portrait' && <span className="tablet-prompt-card-meta">{t('Needs approved portrait')}</span>}
              {metaParts.length > 0 && <span className="tablet-prompt-card-meta">{metaParts.join(' · ')}</span>}
              <p>{action.prompt}</p>
              <div className="tablet-prompt-card-actions">
                <button
                  type="button"
                  className="ui-btn"
                  onClick={() => runTabletGenerationAction({ action, target, store, onUsePrompt, t })}
                  title={t('Insert into the Prompt tab without generating')}
                >
                  {t('Use prompt')}
                </button>
                <button
                  type="button"
                  className="ui-btn"
                  onClick={() => { void copyTabletText(action.prompt, t('Prompt copied'), t('Could not copy')) }}
                >
                  <IconCopy size={16} />  {t('Copy')}
                </button>
                <button
                  type="button"
                  className="ui-btn"
                  onClick={() => {
                    const id = store.placeText(action.prompt)
                    store.setSelection([id])
                    notify({ kind: 'success', message: t('Text added to canvas') })
                  }}
                >
                  <IconToCanvas size={16} />  {t('To canvas')}
                </button>
              </div>
            </div>
          )
        })}
        {inspectActions.length > 0 && (
          <div className="tablet-plan-actions">
            {inspectActions.map((action, index) => (
              <button
                key={`inspect-${index}`}
                type="button"
                className="ui-btn"
                onClick={() => runTabletInspectAction({ projectId, action, store, t })}
              >
                {action.title}
              </button>
            ))}
          </div>
        )}
        {generalReplyActions.length > 0 && (
          <div className="tablet-plan-actions">
            {generalReplyActions.map((action, index) => (
              <button
                key={`reply-action-${index}`}
                type="button"
                className="ui-btn"
                onClick={() => {
                  if (replyActionMode(action) === 'draft') {
                    if (onDraftReply) onDraftReply(action.text)
                    else onUsePrompt(action.text)
                    return
                  }
                  void promptChatStore.send(projectId, action.text, [])
                    .catch((error) => notify({ kind: 'error', message: tabletSystemMessage(error, t('The assistant did not respond')) }))
                }}
              >
                {action.title}
              </button>
            ))}
          </div>
        )}
        {!mine && structuredSuggestions.map((suggestion, index) => (
          <PromptCard
            key={`structured-${index}`}
            suggestion={suggestion}
            store={store}
            onUsePrompt={(text) => onUsePrompt(text, message.generationTarget)}
          />
        ))}
        {!mine && !working && answer && <div className="tablet-prompt-card-actions">
          {!hasPromptCards && <button className="ui-btn" type="button" onClick={() => onUsePrompt(answer)}>{t('To prompt')}</button>}
          <button className="ui-btn" type="button" onClick={() => {
            void copyTabletText(answer, t('Response copied'), t('Could not copy'))
          }}><IconCopy size={16} />  {t('Copy')}</button>
        </div>}
      </div>
    </div>
  )
}

function normalizePrompt(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase()
}

function samePrompt(left: string, right: string): boolean {
  return normalizePrompt(left) === normalizePrompt(right)
}

/** Render marked prompt blocks in place of their source markdown. */
function renderAssistantAnswer(
  answer: string,
  segments: AssistantPromptSegment[],
  structuredSuggestions: PromptChatSuggestion[],
  store: CanvasStore,
  onUsePrompt: (text: string) => void,
): ReactNode {
  const children: ReactNode[] = []
  let cursor = 0
  const appendText = (text: string, key: string) => {
    if (text.trim()) children.push(<p key={key}>{text}</p>)
  }

  segments.forEach((segment, index) => {
    const start = Math.max(cursor, Math.min(answer.length, segment.start))
    const end = Math.max(start, Math.min(answer.length, segment.end))
    appendText(answer.slice(cursor, start), `answer-${index}-before`)
    if (!structuredSuggestions.some((suggestion) => samePrompt(suggestion.prompt, segment.prompt))) {
      children.push(
        <PromptCard
          key={`inline-${index}`}
          suggestion={{ title: segment.title ?? `Variant ${index + 1}`, prompt: segment.prompt }}
          store={store}
          onUsePrompt={onUsePrompt}
        />,
      )
    }
    cursor = end
  })

  appendText(answer.slice(cursor), 'answer-after-prompts')
  return <>{children}</>
}

function PromptCard({
  suggestion,
  store,
  onUsePrompt,
}: {
  suggestion: PromptChatSuggestion
  store: CanvasStore
  onUsePrompt(text: string, target?: import('../../../packages/assistant-generation/contract.js').GenerationTarget, refs?: import('../spaces/canvas/konva/selection').SelectionRef[]): void
}) {
  const t = useT()
  return (
    <div className="tablet-prompt-card">
      {suggestion.title && <strong>{suggestion.title}</strong>}
      <p>{suggestion.prompt}</p>
      <div className="tablet-prompt-card-actions">
        <button type="button" className="ui-btn" onClick={() => onUsePrompt(suggestion.prompt)} title={t('Insert into the Prompt tab without generating')}>
          {t('Use prompt')}
        </button>
        <button
          type="button"
          className="ui-btn"
          onClick={() => {
            void copyTabletText(suggestion.prompt, t('Prompt copied'), t('Could not copy'))
          }}
        >
          <IconCopy size={16} />  {t('Copy')}
        </button>
        <button
          type="button"
          className="ui-btn"
          onClick={() => {
            const id = store.placeText(suggestion.prompt)
            store.setSelection([id])
            notify({ kind: 'success', message: t('Text added to canvas') })
          }}
        >
          <IconToCanvas size={16} />  {t('To canvas')}
        </button>
      </div>
    </div>
  )
}
