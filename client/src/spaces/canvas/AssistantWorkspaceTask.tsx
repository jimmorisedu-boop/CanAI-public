import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'
import { api } from '../../api'
import { askConfirm } from '../../ui/confirmBus'
import { newId } from '../../ui/ids'
import { useT } from '../../i18n/context'
import { AssistantWorkspacePlan } from './AssistantWorkspacePlan'
import { useWorkspaceBudget } from './useWorkspaceBudget'
import {
  isWorkspaceTaskTerminal,
  retainWorkspaceTaskRequestId,
  shouldPollWorkspaceTask,
  workspaceTaskActions,
  workspaceTaskErrorText,
  workspaceTaskStateLabelKey,
  type WorkspaceTaskAction,
} from './AssistantWorkspaceTaskModel'

const POLL_MS = 1_000

export interface AssistantWorkspaceTaskRuntime {
  task: WorkspaceChatTaskView | null
  statusError: string
  controlError: string
  busy: WorkspaceTaskAction | 'extend' | null
  enabled: boolean
  control(action: WorkspaceTaskAction): void
  extendBudget(): void
}

export interface UseAssistantWorkspaceTaskOptions {
  projectId?: string
  conversationId?: string
  messageId: string
  taskId?: string
  initialTask?: WorkspaceChatTaskView
}

function isLocalProject(projectId?: string): boolean {
  return Boolean(projectId && !projectId.startsWith('tablet:'))
}

/**
 * Read the durable task view without sending a chat message or starting a
 * model call. Paused and recovering tasks stay in the poll loop so reopening
 * the board reflects the server's authority.
 */
export function useAssistantWorkspaceTask({
  projectId,
  conversationId,
  messageId,
  taskId,
  initialTask,
}: UseAssistantWorkspaceTaskOptions): AssistantWorkspaceTaskRuntime {
  const t = useT()
  const enabled = Boolean(isLocalProject(projectId) && conversationId && taskId)
  const [task, setTask] = useState<WorkspaceChatTaskView | null>(initialTask ?? null)
  const [statusError, setStatusError] = useState('')
  const [controlError, setControlError] = useState('')
  const [busy, setBusy] = useState<WorkspaceTaskAction | null>(null)
  const currentTaskRef = useRef<WorkspaceChatTaskView | null>(initialTask ?? null)
  const requestIds = useRef<Partial<Record<WorkspaceTaskAction, string>>>({})

  // Message refreshes may carry a newer durable view before the next poll.
  useEffect(() => {
    const next = initialTask && initialTask.taskId === taskId ? initialTask : null
    currentTaskRef.current = next
    setTask(next)
  }, [initialTask, taskId])

  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let stream: EventSource | undefined

    if (!enabled || !projectId || !conversationId || !taskId) {
      return () => { disposed = true; if (timer) clearTimeout(timer); stream?.close() }
    }

    const schedule = () => {
      if (!disposed) timer = setTimeout(() => { void refresh() }, POLL_MS)
    }

    const applyTask = (next: WorkspaceChatTaskView) => {
      currentTaskRef.current = next
      setTask(next)
      setStatusError('')
    }

    const startStream = () => {
      if (disposed || stream || typeof EventSource === 'undefined' || projectId.startsWith('cloud:')) return false
      try {
        const source = new EventSource(api.workspaceTaskStreamUrl(projectId, conversationId, messageId))
        stream = source
        source.onmessage = (event) => {
          if (disposed) return
          try {
            const parsed = JSON.parse(event.data) as { task?: WorkspaceChatTaskView }
            if (parsed?.task && parsed.task.taskId === taskId) {
              applyTask(parsed.task)
              if (!shouldPollWorkspaceTask(parsed.task.state, parsed.task.cycleStatus)) {
                source.close()
                if (stream === source) stream = undefined
              }
            }
          } catch {
            // Keep stream open if one frame cannot be decoded.
          }
        }
        source.onerror = () => {
          source.close()
          if (stream === source) stream = undefined
          if (!disposed && shouldPollWorkspaceTask(currentTaskRef.current?.state, currentTaskRef.current?.cycleStatus)) {
            schedule()
          }
        }
        return true
      } catch {
        stream = undefined
        return false
      }
    }

    const refresh = async (): Promise<void> => {
      if (disposed) return
      try {
        const response = await api.workspaceTask(projectId, conversationId, messageId)
        if (disposed) return
        const next = response.task
        applyTask(next)
        if (shouldPollWorkspaceTask(next.state, next.cycleStatus)) {
          if (!startStream()) schedule()
        } else {
          stream?.close()
          stream = undefined
        }
      } catch (reason) {
        if (disposed) return
        setStatusError(workspaceTaskErrorText(reason, t('Could not refresh task status')))
        // Keep the log and controls usable during a temporary network or
        // stale-folder error. A terminal view will stop the loop on success.
        if (shouldPollWorkspaceTask(currentTaskRef.current?.state, currentTaskRef.current?.cycleStatus)) schedule()
      }
    }

    // A saved failed view may have become resumable during Host recovery.
    // Fetch once on mount; active tasks upgrade to SSE with polling fallback.
    void refresh()
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      stream?.close()
      stream = undefined
    }
  }, [conversationId, enabled, messageId, projectId, t, taskId])

  const updateBudgetTask = useCallback((next: WorkspaceChatTaskView) => {
    currentTaskRef.current = next
    setTask(next)
    setStatusError('')
    setControlError('')
  }, [])
  const budget = useWorkspaceBudget({ projectId, conversationId, messageId, taskId,
    enabled: enabled && task?.state === 'paused' && task.canExtendBudget === true, onTask: updateBudgetTask })

  const control = useCallback(async (action: WorkspaceTaskAction): Promise<void> => {
    if (!enabled || !projectId || !conversationId || !taskId || busy || budget.busy) return
    const available = workspaceTaskActions(currentTaskRef.current ?? task)
    if (!available[action]) return

    setBusy(action)
    setControlError('')
    try {
      if (action === 'cancel') {
        const confirmed = await askConfirm({
          title: t('Cancel this file task?'),
          detail: t('Pause is resumable. Cancel ends this task and keeps the existing file log.'),
          confirmLabel: t('Cancel task'),
          cancelLabel: t('Keep task'),
          danger: true,
        })
        if (!confirmed) return
      }

      const requestId = requestIds.current[action] ?? newId()
      requestIds.current[action] = requestId
      const response = await api.controlWorkspaceTask(
        projectId,
        conversationId,
        messageId,
        action,
        requestId,
      )
      currentTaskRef.current = response.task
      setTask(response.task)
      setStatusError('')
      delete requestIds.current[action]
    } catch (reason) {
      setControlError(workspaceTaskErrorText(reason, t('Could not update task state')))
      if (!retainWorkspaceTaskRequestId(reason)) delete requestIds.current[action]
    } finally {
      setBusy(null)
    }
  }, [budget.busy, busy, conversationId, enabled, messageId, projectId, t, task, taskId])

  return useMemo(() => ({
    task,
    statusError,
    controlError: controlError || budget.error,
    busy: budget.busy ? 'extend' as const : busy,
    enabled,
    control: (action: WorkspaceTaskAction) => { void control(action) },
    extendBudget: budget.extend,
  }), [budget.busy, budget.error, budget.extend, busy, control, controlError, enabled, statusError, task])
}

export interface AssistantWorkspaceTaskControlsProps {
  task: WorkspaceChatTaskView | null
  statusError?: string
  controlError?: string
  busy?: WorkspaceTaskAction | 'extend' | null
  enabled?: boolean
  onAction(action: WorkspaceTaskAction): void
  onExtendBudget?(): void
  onRunPlan?(): void
  onRevisePlan?(): void
}

function stateLabel(t: ReturnType<typeof useT>, state: string): string {
  const key = workspaceTaskStateLabelKey(state)
  return key === 'Task state: {0}' ? t(key, { 0: state }) : t(key)
}

/** Pure presentation of the durable task metadata and lifecycle controls. */
export function AssistantWorkspaceTaskControls({
  task,
  statusError = '',
  controlError = '',
  busy = null,
  enabled = true,
  onAction,
  onExtendBudget,
  onRunPlan,
  onRevisePlan,
}: AssistantWorkspaceTaskControlsProps) {
  const t = useT()
  if (!task && !statusError && !controlError) return null
  const actions = workspaceTaskActions(task)
  const terminal = isWorkspaceTaskTerminal(task?.state)
  const state = task?.state ?? 'recovering'

  return <section className="assistant-workspace-task" aria-label={t('Workspace task status')}>
    {task && <>
      <div className="assistant-workspace-task-head">
        <span className={`assistant-workspace-task-state assistant-workspace-task-state-${state.replace(/[^a-z0-9]+/giu, '-')}`} role="status">
          {state==='succeeded'&&task.cycleStatus&&!['ready','stopped'].includes(task.cycleStatus)?t('Preparation completed'):stateLabel(t, state)}
        </span>
        {task.recoveryCount > 0 && (
          <span className="assistant-workspace-task-recovered" title={task.lastRecoveryAt ? t('Recovered after restart') : undefined}>
            {t('Recovered · {0}', { 0: task.recoveryCount })}
          </span>
        )}
      </div>
      <div className="assistant-workspace-task-metrics" aria-label={t('Workspace task progress')}>
        <span>{t('Completed operations: {0}', { 0: task.completedOperations })}</span>
        <span>{t('Model calls: {0} / {1}', { 0: task.modelCallsUsed, 1: task.modelCallsLimit })}</span>
      </div>
      {task.progressText && <p className="assistant-workspace-task-progress" role="status">{t(task.progressText)}</p>}
      <AssistantWorkspacePlan task={task} onRunPlan={onRunPlan} onRevisePlan={onRevisePlan} />
      {task.error && <p className="assistant-workspace-task-error" role="alert">{task.error}</p>}
      {task.budgetExhausted && !terminal && <p className="assistant-workspace-task-note" role="status">{t('The approved budget is used up. Progress is saved; review a new estimate to continue.')}</p>}
      {!terminal && enabled && <div className="assistant-workspace-task-actions">
        {actions.pause && <button type="button" className="ui-btn quiet" disabled={busy !== null} onClick={() => onAction('pause')}>
          {busy === 'pause' ? t('Pausing…') : t('Pause task')}
        </button>}
        {actions.resume && !task.budgetExhausted && <button type="button" className="ui-btn quiet" disabled={busy !== null} onClick={() => onAction('resume')}>
          {busy === 'resume' ? t('Continuing…') : t('Continue task')}
        </button>}
        {task.state === 'paused' && task.canExtendBudget && onExtendBudget && <button type="button" className="ui-btn quiet" disabled={busy !== null} onClick={onExtendBudget}>
          {busy === 'extend' ? t('Estimating continuation…') : t('Review continuation estimate')}
        </button>}
        {actions.cancel && <button type="button" className="ui-btn quiet danger" disabled={busy !== null} onClick={() => onAction('cancel')}>
          {busy === 'cancel' ? t('Cancelling…') : t('Cancel task')}
        </button>}
      </div>}
      {!terminal && enabled && (actions.pause || actions.resume) && (
        <p className="assistant-workspace-task-note">{t('Pause keeps progress; Stop ends this task.')}</p>
      )}
    </>}
    {statusError && <p className="assistant-workspace-task-error" role="alert">{statusError}</p>}
    {controlError && <p className="assistant-workspace-task-error" role="alert">{controlError}</p>}
  </section>
}

