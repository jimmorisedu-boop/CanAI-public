import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'

export type WorkspaceTaskAction = 'pause' | 'resume' | 'cancel'

/** States after which a task will never accept another lifecycle action. */
export const WORKSPACE_TASK_TERMINAL_STATES = new Set([
  'succeeded',
  'completed',
  'done',
  'failed',
  'error',
  'cancelled',
  'canceled',
])

/** A paused task is deliberately still polled: Continue must work after reload. */
export function shouldPollWorkspaceTask(state: string | undefined,cycleStatus?:WorkspaceChatTaskView['cycleStatus']): boolean {
  if(cycleStatus&&!['ready','stopped'].includes(cycleStatus))return true
  return !state || !WORKSPACE_TASK_TERMINAL_STATES.has(state)
}

export function isWorkspaceTaskTerminal(state: string | undefined): boolean {
  return Boolean(state && WORKSPACE_TASK_TERMINAL_STATES.has(state))
}

export function isWorkspaceTaskActive(state: string | undefined): boolean {
  return Boolean(state && !isWorkspaceTaskTerminal(state) && state !== 'paused')
}

export function isWorkspaceTaskPaused(state: string | undefined): boolean {
  return state === 'paused'
}

const PAUSABLE_STATES = new Set([
  'queued',
  'running',
  'awaiting_review',
  'awaiting_input',
  'awaiting_connection',
])

/**
 * Server flags are authoritative, but the state gate keeps a stale response
 * from briefly showing an impossible action while a control is settling.
 */
export function workspaceTaskActions(task: WorkspaceChatTaskView | null): Record<WorkspaceTaskAction, boolean> {
  if (!task || isWorkspaceTaskTerminal(task.state)) {
    return { pause: false, resume: false, cancel: false }
  }
  return {
    pause: task.canPause && PAUSABLE_STATES.has(task.state),
    resume: task.canResume && isWorkspaceTaskPaused(task.state),
    cancel: task.canCancel && (isWorkspaceTaskActive(task.state) || isWorkspaceTaskPaused(task.state)),
  }
}

const STATE_LABELS: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  awaiting_review: 'Awaiting review',
  awaiting_input: 'Awaiting input',
  awaiting_connection: 'Awaiting connection',
  pausing: 'Pausing',
  paused: 'Paused',
  cancelling: 'Cancelling',
  cancelled: 'Cancelled',
  canceled: 'Cancelled',
  succeeded: 'Completed',
  completed: 'Completed',
  done: 'Completed',
  failed: 'Failed',
  error: 'Failed',
  recovering: 'Recovering',
  uncertain: 'Recovering',
}

export function workspaceTaskStateLabelKey(state: string): string {
  return STATE_LABELS[state] ?? 'Task state: {0}'
}

export function retainWorkspaceTaskRequestId(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return true
  const status = (reason as { status?: unknown }).status
  return typeof status !== 'number' || status >= 500
}

export function workspaceTaskErrorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

