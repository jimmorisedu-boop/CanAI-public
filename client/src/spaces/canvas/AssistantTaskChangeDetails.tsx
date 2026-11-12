import type { WorkspaceFileChangeDiffLine, WorkspaceFileChangeView, WorkspaceChangeAction as ChangeAction } from '../../../../packages/workspace-changes/contract.js'
import type { WorkspaceTaskChangesView } from '../../../../packages/workspace-changes/taskContract.js'
import { useT } from '../../i18n/context'
const MAX_RENDERED_DIFF_LINES = 500
function changeBadge(change: WorkspaceFileChangeView, t: (message: string) => string): string {
  if (change.status === 'undone') return t('Undone')
  return change.kind === 'created' ? t('Created') : change.kind === 'deleted' ? t('Deleted') : t('Modified')
}

function lineLabel(
  line: WorkspaceFileChangeDiffLine,
  t: (message: string, params?: Readonly<Record<string | number, unknown>>) => string,
): string {
  const kind = line.kind === 'added' ? t('Added') : line.kind === 'removed' ? t('Removed') : t('Context')
  const oldLine = line.oldLine === undefined ? '—' : String(line.oldLine)
  const newLine = line.newLine === undefined ? '—' : String(line.newLine)
  return `${kind}, ${t('old line {0}', { 0: oldLine })}, ${t('new line {0}', { 0: newLine })}: ${line.text}`
}

function fileChangeDiff(change: WorkspaceFileChangeView, t: ReturnType<typeof useT>) {
  const lines = change.diff?.lines ?? []
  const visibleLines = lines.slice(0, MAX_RENDERED_DIFF_LINES)
  const diffWasBounded = visibleLines.length < lines.length
  return <section className="assistant-task-change-diff" aria-label={t('Line diff')}>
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
}

export function fileChangeView(change: WorkspaceFileChangeView, t: ReturnType<typeof useT>) {
  return <li key={`${change.changeId}-${change.path}`} className="assistant-task-change-file">
    <div className="assistant-file-change-head">
      <span className={`assistant-file-change-badge assistant-file-change-badge-${change.status === 'undone' ? 'undone' : change.kind}`}>
        {changeBadge(change, t)}
      </span>
      <code className="assistant-file-change-path">{change.path}</code>
    </div>
    <dl className="assistant-task-change-checksums">
      <div><dt>{t('Before checksum')}</dt><dd>{change.beforeChecksum ?? '—'}</dd></div>
      <div><dt>{t('After checksum')}</dt><dd>{change.afterChecksum ?? '—'}</dd></div>
    </dl>
    <div className="assistant-task-change-capabilities" aria-label={t('File change actions')}>
      <span>{change.canUndo ? t('Undo available') : t('Undo unavailable')}</span>
      <span>{change.canRedo ? t('Redo available') : t('Redo unavailable')}</span>
    </div>
    {fileChangeDiff(change, t)}
  </li>
}

export function historyView(view: WorkspaceTaskChangesView, t: ReturnType<typeof useT>) {
  return <section className="assistant-file-change-history" aria-label={t('Change history')}>
    <h4>{t('Change history')}</h4>
    {view.history.length > 0 ? <ol>
      {view.history.map(entry => <li key={`${entry.id}-${entry.action}-${entry.at}`}>
        <span>{t(entry.action === 'undo' ? 'Undo' : 'Redo')}</span>
        <span>{t(entry.status === 'done' ? 'Done' : 'Failed')}</span>
        <time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleString()}</time>
        {entry.message && <span>{entry.message}</span>}
      </li>)}
    </ol> : <p>{t('No undo or redo actions yet.')}</p>}
  </section>
}

export function actionDescription(action: ChangeAction, paths: readonly string[], t: ReturnType<typeof useT>): string {
  const pathRows = paths.length > 0 ? ` ${paths.join(', ')}` : ''
  return t(
    action === 'undo'
      ? 'Undo the saved files and canvas results from this task? Manual changes will be checked first.'
      : 'Restore the saved files and canvas results from this task? Manual changes will be checked first.',
    { 0: paths.length, 1: pathRows },
  )
}

