import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { IconCopy, IconEdit, IconExact, IconGenerate, IconRefresh, IconToCanvas } from '../../ui/icons'
import { copyText } from '../../ui/ids'
import { AssistantFileActivity } from './AssistantFileActivity'
import { extractAssistantPromptSegments } from './assistantPromptSegments'
import { planSettingsError, resolvePlanVideoSettings } from './assistantCanvasLaunch'
import type { CatalogModel } from '../../types'
import { requestGenerationComposerFill } from './generationComposerBus'
import type { CanvasStore } from './konva/canvasStore'
import type { SelectionRef } from './konva/selection'
import { folderFileEntities } from './assistantEntityChips'
import { applyPlanCardEstimates, estimateMessagePlanCost } from './assistantPlanEstimate'
import { requestPromptChatDrop } from './promptChatDropBus'
import { formatPriceAmount } from '../../ui/quotePresentation'
import { promptChatStore } from './promptChatStore'
import {
  planExecutionContextForAssistantMessage,
  isApprovedPlanReplyAction,
  planRequiresGenerationTarget,
  type AssistantPlanExecutionContext,
} from './assistantAsk'
import { AssistantActionCards } from './AssistantActionCards'
import { isWorkspaceReport } from '../../../../packages/prompt-chat/fileTask'
import { isWorkspaceScenarioMessage } from '../../../../packages/prompt-chat/scenarioGeneration'
import { promptChatRetryDisabled } from './promptChatStatusModel'
import { systemErrorMessage } from '../../ui/systemMessage'
import type {
  AssistantCanvasPrompt,
  PromptChatMessage,
  PromptChatSuggestion,
} from './promptChatTypes'
import { characterStageForActions, replyActionMode, type PrepareGenerationAction, type ReplyAction } from '../../../../packages/prompt-chat/actions.js'
import { useLocale, useT, type Translate } from '../../i18n/context.js'
import { formatCount, PLURAL_UNITS } from '../../i18n/plural.js'
import { renderMarkdown, type EntityRenderContext } from './assistantMarkdown'

export function statusLabel(message: PromptChatMessage, elapsed: number, translate: Translate): string {
  if (message.progressText && (message.status === 'queued' || message.status === 'running')) {
    const label = translate(message.progressText)
    return elapsed > 0 && !/\d+\s*(?:s|с)\b/u.test(label) ? `${label} · ${elapsed} ${translate('sec')}` : label
  }
  if (message.status === 'submitting') return translate('Sending...')
  if (message.status === 'queued') return elapsed > 0 ? translate('Queued… · {0}s', { 0: elapsed }) : translate('Queued…')
  if (message.status === 'running') return translate('Writing prompt… · {0}s', { 0: elapsed })
  if (message.status === 'cancelled') return translate(promptChatRetryDisabled(message) ? 'Stopping…' : 'Stopped')
  if (message.status === 'error') return systemErrorMessage(message.error, translate('Failed to get response'))
  return ''
}

export function useElapsed(active: boolean, createdAt: number): number {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!active) {
      setElapsed(0)
      return
    }
    const update = () => {
      setElapsed(Math.max(0, Math.floor((Date.now() - createdAt) / 1_000)))
    }
    update()
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  }, [active, createdAt])
  return elapsed
}

export function PromptResult({
  suggestion,
  generationTarget,
  refs,
  store,
  onGenerate: _onGenerate,
  onError,
  onCanvasAction,
  transferError,
}: {
  suggestion: PromptChatSuggestion
  generationTarget?: PromptChatMessage['generationTarget']
  refs: SelectionRef[]
  store: CanvasStore
  onGenerate?(prompts: AssistantCanvasPrompt[], mediaKind?: 'image' | 'video', onSlotsPlaced?: (slotIds: string[]) => void): Promise<string[]> | string[] | void
  onError(message: string): void
  onCanvasAction?(): void
  transferError?: string
}) {
  const t = useT()
  async function copy(): Promise<void> {
    const ok = await copyText(suggestion.prompt)
    if (!ok) onError(t('Failed to copy prompt'))
  }

  function fill(): void {
    if (transferError) {
      onError(transferError)
      return
    }
    if (!requestGenerationComposerFill({ prompt: suggestion.prompt, refs, generationTarget })) {
      onError(t('Generation input is currently unavailable'))
    }
  }

  return (
    <section className="prompt-chat-result" aria-label={suggestion.title}>
      <div className="prompt-chat-result-title">{suggestion.title}</div>
      <p>{suggestion.prompt}</p>
      <div className="prompt-chat-result-actions">
        <button type="button" className="prompt-chat-action icon-tab primary" onClick={fill} title={t('Insert into the Prompt tab without generating')}>
          <IconEdit size={16} />  {t('Use prompt')}
        </button>
        <button type="button" className="prompt-chat-action icon-tab" onClick={() => void copy()}>
          <IconCopy size={16} />  {t('Copy')}
        </button>
        <button type="button"
          className="prompt-chat-action icon-tab"
          onClick={() => { store.placeText(suggestion.prompt); onCanvasAction?.() }}
          title={t('Add as text to canvas')}
        >
          <IconToCanvas size={16} />  {t('Add to canvas')}
        </button>
      </div>
    </section>
  )
}

export function AssistantMessage({
  message,
  latest,
  actionContext,
  refs,
  store,
  entityCtx,
  dispatchedSlots,
  preferredModelLabel,
  onGenerate,
  onFocusSlots,
  onRetry,
  onError,
  onCanvasAction,
  onRunPlan,
  onRevisePlan,
}: {
  message: PromptChatMessage
  latest: boolean
  actionContext?: { projectId: string; conversationId: string; models: CatalogModel[] }
  // ⚠️ Референсы ВОПРОСА, а не ответа: у ответа вложений не бывает (см.
  // refsForAssistantMessage). Считает их родитель — только он видит всю ленту.
  refs: SelectionRef[]
  store: CanvasStore
  entityCtx?: EntityRenderContext
  dispatchedSlots?: string[]
  // Метка основной модели доски — считает родитель один раз по contentVersion,
  // а не каждый ответ (память доски не должна пересчитываться на тик таймера).
  preferredModelLabel?: string
  onGenerate?(prompts: AssistantCanvasPrompt[], mediaKind?: 'image' | 'video', onSlotsPlaced?: (slotIds: string[]) => void): Promise<string[]> | string[] | void
  onFocusSlots?(slotIds: string[]): void
  onRetry(message: PromptChatMessage): void
  onError(message: string): void
  onCanvasAction?(): void
  onRunPlan?(context: AssistantPlanExecutionContext & { instruction?: string }): void
  onRevisePlan?(context: AssistantPlanExecutionContext): void
}) {
  const t = useT()
  const locale = useLocale()
  const active =
    message.workspaceTask?.state !== 'paused' && (message.status === 'submitting' ||
    message.status === 'queued' ||
    message.status === 'running')
  const elapsed = useElapsed(active, message.createdAt)
  const isDispatched = Boolean(dispatchedSlots && dispatchedSlots.length > 0)
  const fileReport = isWorkspaceReport(message)
  const isPlanTurn = message.assistantMode === 'plan' || message.workspaceTask?.assistantMode === 'plan'
  const generationActions = (message.actions ?? []).filter((action): action is PrepareGenerationAction => action.kind === 'prepare-generation')
  const characterStages = useMemo(() => characterStageForActions(generationActions), [generationActions])
  const stagedGeneration = generationActions.some(action => {
    const stage = characterStages.get(action)
    return stage === 'portrait' || stage === 'uses-portrait'
  })
  // Staged character sets must go through their explicit portrait/shot cards.
  // Hiding legacy prompt chips here prevents a generic “Generate all” path
  // from paying for shots before the approved portrait gate is satisfied.
  const prompts = isPlanTurn || stagedGeneration ? [] : isWorkspaceScenarioMessage(message) ? message.scenarioGeneration.prompts : fileReport ? [] : message.prompts ?? []
  const messageEntities = useMemo<EntityRenderContext | undefined>(() => {
    if (!entityCtx && !(message.contextSources?.length)) return undefined
    const fileEntities = folderFileEntities(message.contextSources ?? [])
    return {
      projectId: actionContext?.projectId,
      entities: [...(entityCtx?.entities ?? []), ...fileEntities],
      onHoverBoard: entityCtx?.onHoverBoard ?? (() => {}),
      onRevealBoard: entityCtx?.onRevealBoard ?? (() => {}),
      onPickFile: entityCtx?.onPickFile ?? (() => {}),
    }
  }, [entityCtx, message.contextSources, actionContext?.projectId])
  const planCost = useMemo(
    () => (message.status === 'done' && actionContext ? estimateMessagePlanCost(message, actionContext.models) : null),
    [message, actionContext],
  )
  const [cardEstimates, setCardEstimates] = useState<Record<number, number | null>>({})
  useEffect(() => {
    setCardEstimates({})
  }, [message.id])
  const handleCardEstimateChange = useCallback((actionIndex: number, usd: number | null) => {
    setCardEstimates((prev) => (prev[actionIndex] === usd ? prev : { ...prev, [actionIndex]: usd }))
  }, [])
  const livePlanCost = useMemo(
    () => (planCost ? applyPlanCardEstimates(planCost, cardEstimates) : null),
    [planCost, cardEstimates],
  )
  const planExecution = useMemo(
    () => isPlanTurn ? planExecutionContextForAssistantMessage(
      actionContext ? (promptChatStore.getSnapshot(actionContext.projectId).active?.messages ?? [message]) : [message],
      message,
    ) : null,
    [actionContext, isPlanTurn, message],
  )
  const missingMediaTarget = isPlanTurn && (!planExecution || planRequiresGenerationTarget(planExecution) && !planExecution.generationTarget)
  const resolved = planExecution && resolvePlanVideoSettings(planExecution.generationTarget, actionContext?.models ?? [], planExecution.originalText)
  const transferError = missingMediaTarget ? t('The saved plan has no media settings. Ask Assistant to prepare the plan again before running it.')
    : resolved && 'refusal' in resolved ? planSettingsError(resolved.refusal, t) : undefined
  const planTarget = resolved && 'target' in resolved ? resolved.target : undefined
  // Prose prompts are text transfers only. They never enter the generation
  // proposals below, and legacy suggestions in file reports remain ignored.
  const reply = message.reply ?? ''
  const streamingReply = active && !reply ? (message.streamingReply ?? '') : ''
  const progressSteps = active ? (message.progressSteps ?? []) : []
  const segments = (message.status ?? 'done') === 'done' ? extractAssistantPromptSegments(reply) : []
  const replyParts: ReactNode[] = []
  let cursor = 0
  for (const segment of segments) {
    replyParts.push(<div key={`prose-${cursor}`}>{renderMarkdown(reply.slice(cursor, segment.start), store, refs, onError, t, onCanvasAction, false, messageEntities)}</div>)
    if (!prompts.some(prompt => prompt.prompt.trim() === segment.prompt.trim())) {
      replyParts.push(<PromptResult key={`prompt-${segment.start}`} suggestion={{ title: segment.title || t('Prompt'), prompt: segment.prompt }}
        generationTarget={fileReport ? undefined : isPlanTurn ? planTarget : message.generationTarget} refs={refs} store={store} onError={onError} onCanvasAction={onCanvasAction} transferError={transferError} />)
    }
    cursor = segment.end
  }
  replyParts.push(<div key={`prose-${cursor}`}>{renderMarkdown(reply.slice(cursor), store, refs, onError, t, onCanvasAction, false, messageEntities)}</div>)
  const visibleActions = fileReport
    ? (message.actions?.filter(action => action.kind === 'reply') ?? [])
    : (message.actions ?? [])
  const hasRunChoice = latest && actionContext && visibleActions.some(action =>
    action.kind === 'reply' && replyActionMode(action) === 'send' && isApprovedPlanReplyAction(action))
  const runPlan = (instruction?: string): void => {
    if (!onRunPlan) return
    if (!planExecution) {
      onError(t('The approved plan is no longer available. Ask Assistant to prepare it again.'))
      return
    }
    onRunPlan({ ...planExecution, ...(instruction ? { instruction } : {}) })
  }
  const revisePlan = onRevisePlan ? () => {
    if (planExecution) onRevisePlan(planExecution)
    else onError(t('The approved plan is no longer available. Ask Assistant to prepare it again.'))
  } : undefined
  const handleReplyAction = (action: ReplyAction): void => {
    if (replyActionMode(action) === 'send' && isApprovedPlanReplyAction(action)) {
      runPlan(action.text)
      return
    }
    requestPromptChatDrop({ kind: replyActionMode(action) === 'draft' ? 'text' : 'send', text: action.text })
  }

  return (
    <div className={`prompt-chat-message assistant ${message.status ?? ''}`}>
      {reply && <div className="prompt-chat-reply">{replyParts}</div>}
      {streamingReply && (
        <div className="prompt-chat-reply prompt-chat-streaming-reply" aria-live="polite">
          {renderMarkdown(streamingReply, store, refs, onError, t, onCanvasAction, false, messageEntities)}
          <span className="prompt-chat-stream-caret" aria-hidden="true" />
        </div>
      )}
      {livePlanCost && livePlanCost.itemCount > 0 && (
        <div className="codex-plan-cost-bar" aria-label={t('Estimated plan cost')}>
          <span className="codex-plan-cost-title">
            {livePlanCost.knownCount > 0 && livePlanCost.knownCount < livePlanCost.itemCount
              ? t('Planned cards: {0} ({1} priced)', { 0: livePlanCost.itemCount, 1: livePlanCost.knownCount })
              : t('Planned cards: {0}', { 0: livePlanCost.itemCount })}
          </span>
          <span className="codex-plan-cost-amount">
            {livePlanCost.totalUsd !== null
              ? `≈ ${formatPriceAmount(livePlanCost.totalUsd)}`
              : t('Price shown before launch')}
          </span>
        </div>
      )}
      {visibleActions.length > 0 && actionContext && message.status === 'done' ? <AssistantActionCards actions={visibleActions} latest={latest} messageId={message.id}
        {...actionContext} store={store} frozenAssets={refs.flatMap(ref => ref.assetId ? [ref.assetId] : [])} onShowBoard={onCanvasAction} sources={message.contextSources ?? []} generationTarget={message.generationTarget}
        onCardEstimateChange={handleCardEstimateChange}
        onReplyAction={isPlanTurn && onRunPlan ? handleReplyAction : undefined}
        onGenerateAll={onGenerate && !isPlanTurn ? async (prompts, mediaKind, onSlotsPlaced) => onGenerate(prompts, mediaKind, onSlotsPlaced) : undefined} /> : null}
      <AssistantFileActivity message={message} projectId={actionContext?.projectId} conversationId={actionContext?.conversationId} onRevealCanvasItems={ids => { store.revealItems(ids); onCanvasAction?.() }} onRunPlan={onRunPlan && !hasRunChoice ? () => runPlan() : undefined} onRevisePlan={revisePlan} />
      {isPlanTurn && !message.workspaceAgent && message.status === 'done' && latest && (onRunPlan || onRevisePlan) && (
        <div className="codex-plan-actions">
          {onRunPlan && !hasRunChoice && (
            <button type="button" className="codex-plan-run-btn" onClick={() => runPlan(t('Execute the approved plan above.'))}>
              {t('Run this plan')}
            </button>
          )}
          {onRevisePlan && (
            <button type="button" className="ui-btn quiet" onClick={revisePlan}>
              {t('Revise plan')}
            </button>
          )}
        </div>
      )}

      {/* Панель запуска на холсте: статус запуска или кнопка пакетной генерации */}
      {prompts.length > 0 && (
        <div className="prompt-chat-batch-action-bar">
          {isDispatched ? (
            <div className="prompt-chat-dispatched-row">
              <span className="prompt-chat-dispatched-badge">
                <IconGenerate size={14} /> {t('Generation started on canvas ({0})', { 0: dispatchedSlots!.length })}
              </span>
              {onFocusSlots && (
                <button
                  type="button"
                  className="ui-btn quiet prompt-chat-focus-btn"
                  onClick={() => { onFocusSlots(dispatchedSlots!); onCanvasAction?.() }}
                  title={t('Show generated results on the canvas')}
                >
                  <IconExact size={14} />  {t('Show on canvas')}
                </button>
              )}
            </div>
          ) : onGenerate ? (
            <div className="prompt-chat-batch-pending-row">
              <span className="prompt-chat-batch-title">
                {prompts.length > 1
                  ? t('Prepared {0}', { 0: formatCount(locale, prompts.length, PLURAL_UNITS.variant) })
                  : t('Ready to generate on canvas')}
                {preferredModelLabel && (
                  <span
                    className="prompt-chat-board-memory-tag"
                    title={t('Assistant uses {0} (the main model on this board)', { 0: preferredModelLabel })}
                  >
                    ★ {preferredModelLabel}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="ui-btn primary prompt-chat-batch-btn"
                onClick={() => onGenerate(prompts)}
                title={t('Generate on canvas and focus the results')}
              >
                <IconGenerate size={14} />
                {prompts.length > 1
                  ? t('Generate all ({0})', { 0: prompts.length })
                  : t('Generate on canvas')}
              </button>
            </div>
          ) : null}
        </div>

      )}

      {prompts.map((suggestion, index) => (
        <PromptResult
          key={`${message.id}:${index}`}
          suggestion={suggestion}
          generationTarget={isPlanTurn ? planTarget : message.generationTarget}
          refs={refs}
          store={store}
          onError={onError}
          onCanvasAction={onCanvasAction}
          transferError={transferError}
        />
      ))}
      {active && (
        <>
          <div className="prompt-chat-progress" role="status">
            <span className="prompt-chat-spinner" aria-hidden="true" />
            <span>{statusLabel(message, elapsed, t)}</span>
          </div>
          {progressSteps.length > 1 && (
            <ul className="prompt-chat-steps" aria-label={t('Progress steps')}>
              {progressSteps.map((step, index) => (
                <li
                  key={`${index}:${step.label}`}
                  className={`prompt-chat-step ${step.status}`}
                >
                  <span className="prompt-chat-step-mark" aria-hidden="true">
                    {step.status === 'done' ? '✓' : '·'}
                  </span>
                  <span>{t(step.label)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {message.status === 'done' && message.truncated && (
        <div className="prompt-chat-message-state error" role="alert">
          <span>{t('The model hit the response length limit before finishing action cards. Retry or split the request.')}</span>
          <button
            type="button"
            className="prompt-chat-inline-action icon-tab"
            onClick={() => onRetry(message)}
          >
            <IconRefresh size={14} />  {t('Retry')}
          </button>
        </div>
      )}
      {(message.status === 'error' || message.status === 'cancelled') && (
        <div className={`prompt-chat-message-state ${message.status}`} role="alert">
          <span>{statusLabel(message, elapsed, t)}</span>
          <button type="button"
            className="prompt-chat-inline-action icon-tab"
            disabled={promptChatRetryDisabled(message)}
            title={promptChatRetryDisabled(message) ? t('Stopping…') : undefined}
            onClick={() => onRetry(message)}
          >
            <IconRefresh size={14} />  {t('Retry')}
          </button>
        </div>
      )}
    </div>
  )
}
