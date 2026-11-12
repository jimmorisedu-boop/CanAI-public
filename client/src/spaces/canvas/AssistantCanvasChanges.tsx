import type { WorkspaceTaskChangesView } from '../../../../packages/workspace-changes/taskContract'
import { useT } from '../../i18n/context'
import { AssistantImageComparison } from './AssistantImageComparison'

export function AssistantCanvasChanges({ changes }: { changes: NonNullable<WorkspaceTaskChangesView['canvas']> }) {
  const t = useT()
  if (!changes.length) return null
  return <section className="assistant-canvas-changes" aria-label={t('Canvas changes')}>
    <h4>{t('Canvas objects: {0}', { 0: changes.length })}</h4>
    <ol className="assistant-task-changes-files">{changes.map(change => <li className="assistant-task-change-file" key={change.itemId}>
      <div className="assistant-file-change-head"><strong>{change.name}</strong><span>{t(change.status === 'undone' ? 'Undone' : change.status === 'conflict' ? 'Conflict' : change.before ? 'Modified' : 'Created')}</span></div>
      {change.linkedPath && <p>{t('Linked file')}: <code>{change.linkedPath}</code></p>}
      {change.kind === 'image' && <AssistantImageComparison before={change.before} after={change.after} />}
      {change.kind === 'text' && <div><p>{t('Before')}</p><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{String(change.before?.text ?? '')}</pre><p>{t('After')}</p><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{String(change.after.text ?? '')}</pre></div>}
      <code>{change.itemId}</code>
      <p>{change.kind} · {String(change.after.w)} × {String(change.after.h)} · x={String(change.after.x)}, y={String(change.after.y)}</p>
      {change.conflict && <p role="alert">{change.conflict}</p>}
      <details><summary>{t('Saved object version')}</summary><pre>{JSON.stringify(change.after, null, 2)}</pre></details>
    </li>)}</ol>
  </section>
}
