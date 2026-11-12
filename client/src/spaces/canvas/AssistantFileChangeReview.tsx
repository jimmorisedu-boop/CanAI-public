import React, { useCallback, useRef, useState } from 'react'
import type { WorkspaceFileChangeView } from '../../../../packages/workspace-changes/contract.js'
import { api } from '../../api'
import { askConfirm } from '../../ui/confirmBus'
import { newId } from '../../ui/ids'
import { useT } from '../../i18n/context'
import type { PromptChatMessage } from './promptChatTypes'

type FileOperation = NonNullable<PromptChatMessage['workspaceOperations']>[number]
type ChangeAction = 'undo' | 'redo'
type ReviewState = 'idle' | 'loading' | 'ready' | 'legacy'

const MAX_RENDERED_DIFF_LINES = 500

interface AssistantFileChangeReviewProps {
  projectId: string
  conversationId: string
  messageId: string
  operation: FileOperation
}

function reasonMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

function reasonStatus(reason: unknown): number | undefined {
  if (!reason || typeof reason !== 'object') return undefined
  const status = (reason as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

export function retainFileChangeRequestId(reason: unknown): boolean {
  const status = reasonStatus(reason)
  const code = reason && typeof reason === 'object' ? (reason as { code?: unknown }).code : undefined
  return status === undefined || status >= 500 || code === 'WORKSPACE_FILE_CHANGE_BUSY'
}

function changeBadge(change: WorkspaceFileChangeView, t: (message: string) => string): string {
  if (change.status === 'undone') return t('Undone')
  return change.kind === 'created' ? t('Created') : t('Modified')
}

function lineLabel(
  line: WorkspaceFileChangeView['diff']['lines'][number],
  t: (message: string, params?: Readonly<Record<string | number, unknown>>) => string,
): string {
  const kind = line.kind === 'added' ? t('Added') : line.kind === 'removed' ? t('Removed') : t('Context')
  const oldLine = line.oldLine === undefined ? '—' : String(line.oldLine)
  const newLine = line.newLine === undefined ? '—' : String(line.newLine)
  return `${kind}, ${t('old line {0}', { 0: oldLine })}, ${t('new line {0}', { 0: newLine })}: ${line.text}`
}

export function AssistantFileChangeReview({
  projectId,
  conversationId,
  messageId,
  operation,
}: AssistantFileChangeReviewProps) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const [state, setState] = useState<ReviewState>('idle')
  const [change, setChange] = useState<WorkspaceFileChangeView | null>(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState('')
  const [busy, setBusy] = useState<ChangeAction | 'loading' | null>(null)
  // Keep one id while an action is in flight, including a retry after a
  // transient network error. The server treats it as the idempotency key.
  const requestIds = useRef<Partial<Record<ChangeAction, string>>>({})

  const loadChange = useCallback(async () => {
    setState('loading')
    setBusy('loading')
    setError('')
    try {
      const result = await api.workspaceFileChange(projectId, conversationId, messageId, operation.operationId)
      if (!result?.change) {
        setChange(null)
        setState('legacy')
        return
      }
      setChange(result.change)
      setConflict(result.change.conflict ?? '')
      setState('ready')
    } catch (reason) {
      // A missing receipt means the write predates durable change tracking.
      if (reasonStatus(reason) === 404) {
        setChange(null)
        setConflict('')
        setError('')
        setState('legacy')
      } else {
        setState('idle')
        setError(reasonMessage(reason, t('Could not load the file change')))
      }
    } finally {
      setBusy((current) => current === 'loading' ? null : current)
    }
  }, [conversationId, messageId, operation.operationId, projectId, t])

  const toggleReview = () => {
    setExpanded((current) => {
      const next = !current
      if (next && !change && state !== 'loading') void loadChange()
      return next
    })
  }

  const runAction = async (action: ChangeAction) => {
    if (!change || busy || (action === 'undo' ? !change.canUndo : !change.canRedo)) return
    const requestId = requestIds.current[action] ?? (requestIds.current[action] = newId())
    let completed = false
    setBusy(action)
    setError('')
    setConflict('')
    try {
      const accepted = await askConfirm({
        title: t(action === 'undo' ? 'Undo this file change?' : 'Redo this file change?'),
        detail: t('CanAI checks the current file before changing it. Later human edits are preserved; a conflict stops without overwriting them.'),
        rows: [[t('Path'), change.path]],
        confirmLabel: t(action === 'undo' ? 'Undo change' : 'Redo change'),
        cancelLabel: t('Cancel'),
      })
      if (!accepted) {
        completed = true
        return
      }

      const result = await api.revertWorkspaceFileChange(
        projectId,
        conversationId,
        messageId,
        operation.operationId,
        action,
        requestId,
      )
      const next = result?.change
      if (!next) {
        setChange(null)
        setState('legacy')
        completed = true
        return
      }
      setChange(next)
      setState('ready')
      if (next.conflict) {
        setConflict(next.conflict)
        // The server may have appended a durable conflict record. Refresh so
        // the history and CAS flags reflect the state after that response.
        await loadChange()
      } else {
        setConflict('')
      }
      completed = true
    } catch (reason) {
      const message = reasonMessage(reason, t('Could not update the file change'))
      setError(message)
      if (reasonStatus(reason) === 409) {
        setConflict(message)
        await loadChange()
        setConflict((current) => current || message)
      }
      // A 5xx may follow a committed file change whose receipt could not be
      // persisted. Keep the key so a retry can recover that same transaction.
      completed = !retainFileChangeRequestId(reason)
    } finally {
      setBusy((current) => current === action ? null : current)
      if ((completed || !requestId) && requestIds.current[action] === requestId) {
        requestIds.current[action] = undefined
      }
    }
  }

  const diffLines = change?.diff?.lines ?? []
  const visibleLines = diffLines.slice(0, MAX_RENDERED_DIFF_LINES)
  const diffWasBounded = visibleLines.length < diffLines.length
  const displayError = error && state !== 'legacy' ? error : ''

  return <div className="assistant-file-change-review">
    <button
      type="button"
      className="ui-btn quiet assistant-file-change-toggle"
      aria-expanded={expanded}
      onClick={toggleReview}
    >
      {expanded ? t('Hide changes') : t('Review changes')}
    </button>
    {expanded && <div className="assistant-file-change-panel">
      {state === 'loading' && <p role="status">{t('Loading file change…')}</p>}
      {state === 'legacy' && <p className="assistant-file-change-legacy" role="status">{t('This file change is from an older task and cannot be reviewed.')}</p>}
      {displayError && <p className="assistant-file-change-error" role="alert">{displayError}</p>}
      {conflict && <p className="assistant-file-change-conflict" role="alert">{t('The file changed after this Assistant action. No overwrite was made.')} {conflict}</p>}
      {change && state === 'ready' && <>
        <div className="assistant-file-change-head">
          <span className={`assistant-file-change-badge assistant-file-change-badge-${change.status === 'undone' ? 'undone' : change.kind}`}>
            {changeBadge(change, t)}
          </span>
          <code className="assistant-file-change-path">{change.path}</code>
        </div>
        <div className="assistant-file-change-actions" role="group" aria-label={t('File change actions')}>
          <button
            type="button"
            className="ui-btn quiet"
            disabled={Boolean(busy) || !change.canUndo}
            onClick={() => { void runAction('undo') }}
          >
            {busy === 'undo' ? t('Working…') : t('Undo')}
          </button>
          <button
            type="button"
            className="ui-btn quiet"
            disabled={Boolean(busy) || !change.canRedo}
            onClick={() => { void runAction('redo') }}
          >
            {busy === 'redo' ? t('Working…') : t('Redo')}
          </button>
        </div>
        <section className="assistant-file-change-diff" aria-label={t('Line diff')}>
          <h4>{t('Line diff')}</h4>
          {visibleLines.length > 0 ? <ol className="assistant-file-diff-lines">
            {visibleLines.map((line, index) => <li
              key={`${line.kind}-${line.oldLine ?? 'x'}-${line.newLine ?? 'x'}-${index}`}
              className={`assistant-file-diff-line assistant-file-diff-${line.kind}`}
              aria-label={lineLabel(line, t)}
            >
              <span className="assistant-file-diff-mark" aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span>
              <span className="assistant-file-diff-number">{line.oldLine ?? ''}</span>
              <span className="assistant-file-diff-number">{line.newLine ?? ''}</span>
              <code>{line.text || ' '}</code>
            </li>)}
          </ol> : <p className="assistant-file-change-empty">{t(change.diff.binary ? 'Binary file: saved versions can be undone and restored.' : 'No textual diff is available.')}</p>}
          {(change.diff.truncated || diffWasBounded) && <p className="assistant-file-change-note" role="note">{t('This diff is truncated to keep the review readable.')}</p>}
        </section>
        <section className="assistant-file-change-history" aria-label={t('Change history')}>
          <h4>{t('Change history')}</h4>
          {change.history.length > 0 ? <ol>
            {change.history.map(entry => <li key={`${entry.id}-${entry.action}-${entry.at}`}>
              <span>{t(entry.action === 'write' ? 'Write' : entry.action === 'undo' ? 'Undo' : 'Redo')}</span>
              <span>{t(entry.status === 'done' ? 'Done' : 'Failed')}</span>
              <time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleString()}</time>
              {entry.message && <span>{entry.message}</span>}
            </li>)}
          </ol> : <p>{t('No undo or redo actions yet.')}</p>}
        </section>
      </>}
    </div>}
  </div>
}

export function isReviewableFileOperation(
  message: PromptChatMessage,
  operation: FileOperation,
  projectId?: string,
  conversationId?: string,
): boolean {
  const running = message.status === 'submitting' || message.status === 'queued' || message.status === 'running'
  const terminal = message.status === 'done' || message.status === 'error' || message.status === 'cancelled'
  return Boolean(
    projectId && !projectId.startsWith('cloud:') && conversationId && message.id && operation.changeId
      && ['workspace.write_text', 'workspace.patch_text', 'workspace.publish_output'].includes(operation.tool)
      && operation.status === 'done'
      && terminal
      && !running,
  )
}
