import React from 'react'
import type { WorkspaceDirectoryChangeView, WorkspacePathOperationView } from '../../../../packages/workspace-drafts/contract'
import { useT } from '../../i18n/context'

export function pathBelongsToOperation(name: string, operations: WorkspacePathOperationView[] = []): boolean {
  return operations.some(row => !row.kept && [row.source, ...(row.target ? [row.target] : [])].some(root => name === root || name.startsWith(root + '/')))
}
export function AssistantPathOperations({ operations = [], onKeep, busy = false }: { operations?: WorkspacePathOperationView[]; onKeep?(path: string): void; busy?: boolean }) {
  const t = useT()
  if (!operations.length) return null
  return <section className="assistant-path-changes" aria-label={t('Path operations')}>
    <h4>{t('Path operations')}</h4><ol className="assistant-task-changes-files">{operations.map(row => <li className="assistant-task-change-file" key={row.operationId}>
      <strong>{t(row.action === 'move' ? row.kind === 'directory' ? 'Move folder' : 'Rename or move file' : row.kind === 'directory' ? 'Delete folder' : 'Delete file')}</strong>
      <p><code>{row.source}</code>{row.target && <> → <code>{row.target}</code></>}</p>
      <span>{t('Files: {0}', { 0: row.entries })}{row.kept ? ` · ${t('Original paths kept')}` : ''}</span>
      {onKeep && !row.kept && <button type="button" className="ui-btn quiet" disabled={busy} onClick={() => onKeep(row.source)}>{t('Keep original paths')}</button>}
    </li>)}</ol>
  </section>
}
export function AssistantDirectoryChanges({ directories = [], operations, onKeep, busy = false }: { directories?: WorkspaceDirectoryChangeView[]; operations?: WorkspacePathOperationView[]; onKeep?(path: string): void; busy?: boolean }) {
  const t = useT()
  if (!directories.length) return null
  return <section className="assistant-directory-changes" aria-label={t('Folder changes')}>
    <h4>{t('Folders: {0}', { 0: directories.length })}</h4>
    <ul>{directories.map(row => <li key={row.path}><span>{t(row.status === 'undone' ? 'Undone' : row.kind === 'created' ? 'Created' : 'Deleted')}</span> <code>{row.path}/</code>
      {row.conflict && <p role="alert">{row.conflict}</p>}
      {onKeep && !pathBelongsToOperation(row.path, operations) && <button type="button" className="ui-btn quiet" disabled={busy} onClick={() => onKeep(row.path)}>{t('Keep original paths')}</button>}
    </li>)}</ul>
  </section>
}
