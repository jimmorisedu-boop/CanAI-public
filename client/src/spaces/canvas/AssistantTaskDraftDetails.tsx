import React from 'react'
import type { WorkspaceDraftView } from '../../../../packages/workspace-drafts/contract'
import { useT } from '../../i18n/context'
import { AssistantDirectoryChanges, AssistantPathOperations, pathBelongsToOperation } from './AssistantPathChanges'
import { AssistantImageComparison } from './AssistantImageComparison'

export function DraftDetails({ view, busy, onKeep, editable = true }: { view: WorkspaceDraftView; busy: boolean; onKeep(path: string): void; editable?: boolean }) {
  const t = useT()
  const lineStats = view.files.reduce(
    (acc, file) => {
      for (const line of file.diff.lines) {
        if (line.kind === 'added') acc.added += 1
        else if (line.kind === 'removed') acc.removed += 1
      }
      return acc
    },
    { added: 0, removed: 0 },
  )
  return <div className="assistant-draft-details">
    <p className="codex-draft-summary-row">
      <span>{t('Files changed: {0}', { 0: view.files.length })} · {t('Canvas objects')}: {view.canvas.length}</span>
      {(lineStats.added > 0 || lineStats.removed > 0) && (
        <span className="codex-diff-counts" aria-label={t('Diff summary')}>
          <span className="codex-diff-added">+{lineStats.added}</span>
          <span className="codex-diff-removed">−{lineStats.removed}</span>
        </span>
      )}
    </p>
    <AssistantPathOperations operations={view.pathOperations} busy={busy} onKeep={editable && !view.pendingRequestId && view.status !== 'applied' ? onKeep : undefined} />
    <AssistantDirectoryChanges directories={view.directories} operations={view.pathOperations} busy={busy} onKeep={editable && !view.pendingRequestId && view.status !== 'applied' ? onKeep : undefined} />
    <ol className="assistant-task-changes-files">{view.files.map(file => <li key={file.path} className="assistant-task-change-file">
      <div className="assistant-file-change-head"><span>{t(file.kind === 'created' ? 'Created' : file.kind === 'deleted' ? 'Deleted' : 'Modified')}</span><code>{file.path}</code></div>
      {file.conflict && <p role="alert">{file.conflict}</p>}
      {editable && !view.pendingRequestId && view.status !== 'applied' && !pathBelongsToOperation(file.path, view.pathOperations) && <button type="button" className="ui-btn quiet" disabled={busy} onClick={() => onKeep(file.path)}>{t(file.conflict ? 'Keep my version' : file.kind === 'created' ? 'Exclude file' : 'Keep original file')}</button>}
      <details><summary>{t('Line diff')}</summary><ol className="assistant-file-diff-lines">{file.diff.lines.slice(0, 500).map((line, index) => <li key={index} className={`assistant-file-diff-line assistant-file-diff-${line.kind}`}>
        <span aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span><span>{line.oldLine ?? ''}</span><span>{line.newLine ?? ''}</span><code>{line.text || ' '}</code>
      </li>)}</ol>{file.diff.binary && <p>{t('No textual diff is available.')}</p>}{file.diff.truncated && <p>{t('This diff is truncated to keep the review readable.')}</p>}</details>
    </li>)}</ol>
    {view.canvas.length > 0 && <details open><summary>{t('Canvas objects')}</summary><ol>{view.canvas.map(item => <li key={item.itemId}>
      <strong>{item.name}</strong> · {t(item.before ? 'Modified' : 'Created')}
      {item.linkedPath && <p>{t('Linked file')}: <code>{item.linkedPath}</code></p>}
      {item.kind === 'image' && <AssistantImageComparison before={item.before} after={item.snapshot} />}
      {item.before && <><p>{t('Before')}</p><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{String(item.before.text ?? '')}</pre><p>{t('After')}</p></>}
      <p className="assistant-draft-text" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{typeof item.snapshot.text === 'string' ? item.snapshot.text : t('Media result')}</p>{item.conflict && <p role="alert">{item.conflict}</p>}
    </li>)}</ol></details>}
  </div>
}
