import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceCheckRunView, WorkspaceCheckStatus } from '../../../../packages/workspace-checks/contract.js'
import { api } from '../../api'
import { useT } from '../../i18n/context'
import { isWorkspaceTaskTerminal } from './AssistantWorkspaceTaskModel'
import type { PromptChatMessage } from './promptChatTypes'

/** Keep the checks journal quiet while a terminal check is settling. */
export const PROJECT_CHECKS_POLL_MS = 1_000

type WorkspaceProjectChecksApi = {
  workspaceProjectChecks?: (
    projectId: string,
    conversationId: string,
    messageId: string,
  ) => Promise<{ runs: WorkspaceCheckRunView[] }>
}

const CHECK_STATUS_LABELS: Record<WorkspaceCheckStatus, string> = {
  running: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
  interrupted: 'Interrupted',
}

/** Only local desktop boards may expose the project's filesystem checks. */
export function isLocalProjectChecksGate(projectId?: string): boolean {
  if (!projectId) return false
  // Cloud and tablet bridges are deliberately read-only for this endpoint.
  return !projectId.startsWith('cloud:') && !projectId.startsWith('tablet:')
}

export function hasProjectChecks(message: PromptChatMessage): boolean {
  return message.workspaceChecksEnabled === true
    || (message.workspaceOperations ?? []).some(operation => operation.tool === 'workspace.run_check')
}

export function shouldPollProjectChecks(taskState: string | undefined, runs: readonly WorkspaceCheckRunView[]): boolean {
  const durableTask = typeof taskState === 'string' && !isWorkspaceTaskTerminal(taskState)
  return durableTask || runs.some(run => run.status === 'running')
}

export function sortProjectCheckRuns(runs: readonly WorkspaceCheckRunView[]): WorkspaceCheckRunView[] {
  return [...runs].sort((left, right) => {
    const started = left.startedAt - right.startedAt
    if (started !== 0) return started
    const finished = (left.finishedAt ?? Number.POSITIVE_INFINITY) - (right.finishedAt ?? Number.POSITIVE_INFINITY)
    if (finished !== 0) return finished
    return `${left.runId}:${left.operationId}`.localeCompare(`${right.runId}:${right.operationId}`)
  })
}

/** API paths may return a project-relative path; normalize separators without
 * allowing an absolute host path to leak into the compact journal. */
export function displayProjectPath(value: string): string {
  const normalized = String(value || '.').replaceAll('\\', '/')
  if (normalized === '.') return normalized
  if (normalized.startsWith('./')) return normalized.slice(2) || '.'
  if (/^[A-Za-z]:\//u.test(normalized) || normalized.startsWith('/')) {
    const parts = normalized.split('/').filter(Boolean)
    return parts.slice(-2).join('/') || '.'
  }
  return normalized
}

export function formatCheckDuration(durationMs?: number): string {
  if (!Number.isFinite(durationMs) || durationMs == null) return '—'
  if (durationMs < 1_000) return `${Math.max(0, Math.round(durationMs))} ms`
  const seconds = durationMs / 1_000
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)} s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${Math.round(seconds % 60)}s`
}

function checkStatusLabel(t: ReturnType<typeof useT>, status: WorkspaceCheckStatus): string {
  return t(CHECK_STATUS_LABELS[status])
}

function terminalReason(t: ReturnType<typeof useT>, run: WorkspaceCheckRunView): string | null {
  if (run.status === 'interrupted') return t('Interrupted; this check was not restarted automatically.')
  if (run.status === 'timed_out') return t('Timed out; this check was stopped before it finished.')
  if (run.status === 'cancelled') return t('Cancelled before completion.')
  return null
}

function outputDetails(t: ReturnType<typeof useT>, label: 'stdout' | 'stderr', output: string) {
  if (!output) return null
  return (
    <details className={`assistant-project-check-output assistant-project-check-output-${label}`}>
      <summary>{t(label === 'stdout' ? 'stdout' : 'stderr')}</summary>
      <pre>{output}</pre>
    </details>
  )
}

export function AssistantProjectCheckRow({ run, t }: { run: WorkspaceCheckRunView; t: ReturnType<typeof useT> }) {
  const reason = terminalReason(t, run)
  const statusClass = run.status.replace(/[^a-z0-9]+/giu, '-')
  return (
    <li className={`assistant-project-check assistant-project-check-${statusClass}`} data-check={run.check}>
      <div className="assistant-project-check-head">
        <span className="assistant-project-check-command"><code>{run.commandLabel}</code></span>
        <span className={`assistant-project-check-status assistant-project-check-status-${statusClass}`} role="status">
          {checkStatusLabel(t, run.status)}
        </span>
      </div>
      <div className="assistant-project-check-meta">
        <code className="assistant-project-check-path">{displayProjectPath(run.projectPath)}</code>
        <span>{t('Exit code: {0}', { 0: run.exitCode == null ? '—' : String(run.exitCode) })}</span>
        <span>{t('Duration: {0}', { 0: formatCheckDuration(run.durationMs) })}</span>
      </div>
      {reason && <p className="assistant-project-check-note">{reason}</p>}
      {run.error && <p className="assistant-project-check-error" role="alert">{run.error}</p>}
      {run.truncated && <p className="assistant-project-check-note">{t('Output truncated to keep the check log bounded.')}</p>}
      <div className="assistant-project-check-output-list">
        {outputDetails(t, 'stdout', run.stdout)}
        {outputDetails(t, 'stderr', run.stderr)}
      </div>
    </li>
  )
}

export interface AssistantProjectChecksProps {
  message: PromptChatMessage
  projectId?: string
  conversationId?: string
  /** Durable task state is supplied by the existing task poller. */
  taskState?: string
}

/** Read-only project-check journal. It never starts a command from the UI. */
export function AssistantProjectChecks({ message, projectId, conversationId, taskState }: AssistantProjectChecksProps) {
  const t = useT()
  const enabled = Boolean(projectId && conversationId && isLocalProjectChecksGate(projectId) && hasProjectChecks(message))
  const [runs, setRuns] = useState<WorkspaceCheckRunView[]>([])
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const currentRunsRef = useRef<WorkspaceCheckRunView[]>([])
  const disposedRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const loadVersionRef = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    if (!enabled || !projectId || !conversationId) return
    const version = ++loadVersionRef.current
    setRefreshing(true)
    try {
      const method = (api as unknown as WorkspaceProjectChecksApi).workspaceProjectChecks
      if (!method) throw new Error('Project checks are unavailable')
      const response = await method(projectId, conversationId, message.id)
      if (disposedRef.current || version !== loadVersionRef.current) return
      const next = sortProjectCheckRuns(Array.isArray(response.runs) ? response.runs : [])
      currentRunsRef.current = next
      setRuns(next)
      setError('')
    } catch (reason) {
      if (disposedRef.current || version !== loadVersionRef.current) return
      // A transport error is kept separate from run.status: a lost request
      // must not turn a previously passed test into a failed one.
      setError(reason instanceof Error && reason.message ? reason.message : t('Could not refresh project checks'))
    } finally {
      if (!disposedRef.current && version === loadVersionRef.current) setRefreshing(false)
    }
  }, [conversationId, enabled, message.id, projectId, t])

  useEffect(() => {
    disposedRef.current = false
    if (!enabled) {
      currentRunsRef.current = []
      setRuns([])
      setError('')
      return () => { disposedRef.current = true }
    }

    const schedule = () => {
      if (disposedRef.current || timerRef.current !== undefined) return
      if (!shouldPollProjectChecks(taskState, currentRunsRef.current)) return
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined
        void load().finally(schedule)
      }, PROJECT_CHECKS_POLL_MS)
    }

    void load().finally(schedule)
    return () => {
      disposedRef.current = true
      loadVersionRef.current += 1
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
  }, [enabled, load, taskState])

  const orderedRuns = useMemo(() => sortProjectCheckRuns(runs), [runs])
  if (!enabled) return null

  const defaultOpen = Boolean(taskState && !isWorkspaceTaskTerminal(taskState)) || orderedRuns.some(run => run.status === 'running')
  return (
    <details
      className="assistant-project-checks"
      open={defaultOpen || undefined}
      onToggle={(event) => {
        if ((event.currentTarget as HTMLDetailsElement).open) void load()
      }}
    >
      <summary>{t('Project checks')}{orderedRuns.length ? ` · ${orderedRuns.length}` : ''}</summary>
      {refreshing && orderedRuns.length === 0 && <p className="assistant-project-checks-progress" role="status">{t('Loading project checks…')}</p>}
      {error && <p className="assistant-project-checks-error" role="alert">{error}</p>}
      {orderedRuns.length > 0 ? (
        <ol className="assistant-project-check-list">
          {orderedRuns.map(run => <AssistantProjectCheckRow key={`${run.runId}-${run.operationId}`} run={run} t={t} />)}
        </ol>
      ) : !error && !refreshing ? (
        <p className="assistant-project-checks-empty">{t('No project checks recorded yet.')}</p>
      ) : null}
    </details>
  )
}

