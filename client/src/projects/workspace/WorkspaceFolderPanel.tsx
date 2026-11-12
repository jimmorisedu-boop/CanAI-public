import { useEffect, useRef, useState } from 'react'
import { useT } from '../../i18n/context'
import { IconFolder } from '../../ui/icons'
import { systemErrorMessage } from '../../ui/systemMessage'
import { workspaceFolder, type WorkspaceFolderSelection, type WorkspaceFolderStatus } from './api'

export function WorkspaceFolderPanel({ projectId, disabled, compact = false, onManage, onBusyChange, onChoosing, onSynced }: {
  projectId: string
  disabled: boolean
  compact?: boolean
  onManage?(): void
  onBusyChange(busy: boolean): void
  onChoosing?(): void
  onSynced(): Promise<void>
}) {
  const t = useT()
  const [folder, setFolder] = useState<WorkspaceFolderStatus | null>(null)
  const [selection, setSelection] = useState<WorkspaceFolderSelection | null>(null)
  const [busy, setBusy] = useState<'loading' | 'browse' | 'bind' | 'sync' | 'reveal' | 'settings' | 'resolve' | null>('loading')
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(false)
  const pending = useRef(false)

  useEffect(() => {
    let active = true
    mounted.current = true
    void workspaceFolder.status(projectId).then(value => { if (active) setFolder(value) })
      .catch(reason => { if (active) setError(systemErrorMessage(reason, t('Could not load project folder'))) })
      .finally(() => { if (active) setBusy(null) })
    return () => { active = false; mounted.current = false; onBusyChange(false) }
  }, [projectId, onBusyChange, t])

  useEffect(() => {
    if (!folder?.syncing) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await workspaceFolder.status(projectId)
        if (!active) return
        setFolder(next)
        setError(null)
        if (!next.syncing) { await onSynced(); return }
      } catch (reason) {
        if (active) setError(systemErrorMessage(reason, t('Could not load project folder')))
      }
      if (active) timer = setTimeout(poll, 2000)
    }
    timer = setTimeout(poll, 1000)
    return () => { active = false; clearTimeout(timer) }
  }, [projectId, folder?.syncing, onSynced, t])

  async function run(action: NonNullable<typeof busy>, work: () => Promise<void>): Promise<void> {
    if (pending.current || disabled) return
    pending.current = true
    setBusy(action)
    setError(null)
    onBusyChange(true)
    try { await work() }
    catch (reason) { if (mounted.current) setError(systemErrorMessage(reason, t('Could not update project folder'))) }
    finally {
      pending.current = false
      if (mounted.current) { setBusy(null); onBusyChange(false) }
    }
  }

  const browse = () => void run('browse', async () => {
    onChoosing?.()
    const picked = await workspaceFolder.browse(projectId)
    if (mounted.current && !('cancelled' in picked)) setSelection(picked)
  })
  const bind = () => {
    if (!selection) return
    const selected = selection
    void run('bind', async () => {
      const next = await workspaceFolder.bind(projectId, selected.selectionId)
      if (!mounted.current) return
      setFolder(next)
      setSelection(null)
      if (!next.syncing) await onSynced()
    })
  }
  const sync = () => void run('sync', async () => {
    const next = await workspaceFolder.sync(projectId)
    if (!mounted.current) return
    setFolder(next)
    if (!next.offline && !next.syncing) await onSynced()
  })
  const controlsDisabled = disabled || Boolean(busy)
  const unavailable = folder?.supported === false
  const label = selection ? t('Connect this folder?') : folder?.connected
    ? folder.status === 'ready' ? t('Project folder connected') : t('Project folder needs attention')
    : t('Choose a project folder')

  return <div className="workspace-folder-panel">
    {compact && <button type="button" className="workspace-folder-summary" aria-label={t('Project folder')} onClick={onManage} disabled={controlsDisabled}>
      <IconFolder size={16} aria-hidden="true" /><strong>{t('Project folder')}</strong>
      <span title={folder?.path}>{folder?.connected ? folder.path ?? folder.displayName : t('No folder selected')}</span>
      <small>{folder?.connected && folder.status !== 'ready' ? t('Needs attention') : t('Manage')}</small>
    </button>}
    {compact && error && <span className="workspace-folder-error" role="alert">{error}</span>}
    <section className="workspace-folder" aria-label={t('Project folder')} hidden={compact}>
    <IconFolder size={20} aria-hidden="true" />
    <div className="workspace-folder-details">
      <strong>{unavailable ? t('Project folder is managed on the computer') : label}</strong>
      {(selection?.path || folder?.path) && <span className="workspace-folder-path">{selection?.path ?? folder?.path}</span>}
      <span role="status">{busy === 'browse' ? t('Choose a folder in the system window…')
        : busy === 'bind' ? t('Connecting folder…')
        : busy === 'sync' ? t('Checking project folder…')
        : busy === 'loading' ? t('Loading project folder…')
        : folder?.syncing ? t('Copying project files… You can close this window.')
        : unavailable ? t('Use the computer to connect a local copy. Shared materials stay with the board.')
        : folder?.status === 'missing' ? t('The folder is unavailable. Saved documents are kept. Reconnect the drive or choose another folder.')
        : folder?.status === 'error' ? t('The folder could not be synced. Saved documents are kept. Check the folder and try again.')
        : selection ? t('Existing files and your editor draft will be kept.')
        : folder?.connected ? projectId.startsWith('cloud:')
          ? folder.syncEdits ? t('Tracked text edits sync to the board. New files stay private until you import them.') : t('Personal copy. Local edits stay here; publish shared changes through Project materials.')
          : t('Changes to text files are imported automatically. References, results and private chats are copied here.')
        : t('Choose where to keep this board’s materials, references, results and conversations.')}</span>
      {error && <span className="workspace-folder-error" role="alert">{error}</span>}
      {folder?.connected && folder.syncEdits !== undefined && <label className="workspace-memory-toggle"><input type="checkbox" checked={folder.syncEdits} disabled={controlsDisabled} onChange={event => {
        const enabled = event.target.checked
        void run('settings', async () => { const next = await workspaceFolder.setting(projectId, enabled); if (mounted.current) setFolder(next) })
      }} />{t('Sync edits to shared text files')}</label>}
      {(folder?.offline || Boolean(folder?.pendingEdits)) && <span role="status">{folder?.offline ? t('Offline. Local edits are kept and will sync after reconnecting.') : t('Waiting to sync edits · {0}', { 0: folder?.pendingEdits ?? 0 })}</span>}
      {folder?.conflicts?.map(conflict => <details key={conflict.materialId} className="workspace-folder-conflict"><summary>{t('Review conflict')} · {conflict.title}</summary>
        <div><strong>{t('Local file')}</strong><pre>{conflict.localText}</pre><strong>{t('Shared document')}</strong><pre>{conflict.remoteText}</pre></div>
        <p>{t('Choosing shared text keeps a backup of your local draft in the project folder.')}</p>
        {(['local', 'shared'] as const).map(choice => <button type="button" className="ui-btn quiet" key={choice} disabled={controlsDisabled || choice === 'local' && folder.syncEdits === false} onClick={() => void run('resolve', async () => {
          const next = await workspaceFolder.resolve(projectId, { materialId: conflict.materialId, localChecksum: conflict.localChecksum, remoteRevision: conflict.remoteRevision, choice }); if (mounted.current) setFolder(next); if (!next.offline) await onSynced()
        })}>{choice === 'local' ? t('Use local text') : t('Use shared text')}</button>)}
      </details>)}
    </div>
    <div className="workspace-folder-controls">
      {selection ? <>
        <button type="button" className="ui-btn primary" disabled={controlsDisabled} onClick={bind}>{t('Connect folder')}</button>
        <button type="button" className="ui-btn quiet" disabled={controlsDisabled} onClick={() => setSelection(null)}>{t('Cancel')}</button>
      </> : unavailable ? null : folder?.supported ? <>
        {folder.connected && <>
          <button type="button" className="ui-btn quiet" disabled={controlsDisabled || folder.status !== 'ready'} onClick={() => void run('reveal', async () => { await workspaceFolder.reveal(projectId) })}>{t('Open folder')}</button>
          <button type="button" className="ui-btn quiet" disabled={controlsDisabled || folder.syncing} onClick={sync}>{t('Check folder')}</button>
        </>}
        <button type="button" className={folder.connected ? 'ui-btn quiet' : 'ui-btn primary'} disabled={controlsDisabled || folder.syncing} onClick={browse}>{folder.connected ? t('Change folder') : t('Choose folder')}</button>
      </> : !busy && <button type="button" className="ui-btn quiet" disabled={disabled} onClick={() => void run('loading', async () => { const next = await workspaceFolder.status(projectId); if (mounted.current) setFolder(next) })}>{t('Retry')}</button>}
    </div>
  </section></div>
}
