import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../../api'
import { useT } from '../../i18n/context'
import { IconFolder } from '../../ui/icons'
import { systemErrorMessage } from '../../ui/systemMessage'
import { workspaceFolder, type WorkspaceFolderSelection, type WorkspaceFolderStatus } from './api'

const BIND_RETRY_MS = 500

export function workspaceFolderControlsState(folder: WorkspaceFolderStatus | null, controlsDisabled: boolean) {
  return {
    canOpen: !controlsDisabled && Boolean(folder?.connected && (folder.fileToolsReady ?? folder.status === 'ready')),
    canCheck: !controlsDisabled && Boolean(folder?.connected && !folder.syncing),
    canReconnect: !controlsDisabled && Boolean(folder?.connected && !folder.syncing && folder.status === 'error' && folder.fileToolsReady === false),
    canChange: !controlsDisabled && Boolean(folder?.supported),
  }
}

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
  const [pendingSelection, setSelection] = useState<WorkspaceFolderSelection | 'expired' | null>(null)
  const [busy, setBusy] = useState<'loading' | 'browse' | 'bind' | 'reconnect' | 'sync' | 'reveal' | 'resolve' | null>('loading')
  const [error, setError] = useState<string | null>(null)
  const [retryAt, setRetryAt] = useState<number | null>(null)
  const mounted = useRef(false)
  const pending = useRef(false)
  const bindRetry = useRef<ReturnType<typeof setTimeout>>()
  const onSyncedRef = useRef(onSynced)
  onSyncedRef.current = onSynced
  const confirmedSyncEditsRef = useRef<boolean | undefined>(undefined)
  const settingSeqRef = useRef(0)
  const settingInFlightRef = useRef(0)
  const settingQueueRef = useRef(Promise.resolve())
  const chooseAgain = pendingSelection === 'expired'
  const selection = chooseAgain ? null : pendingSelection
  const notice = error ?? (chooseAgain && !busy ? t('Choose the folder again to continue.') : null)

  const applyServerStatus = useCallback((next: WorkspaceFolderStatus) => {
    if (settingInFlightRef.current === 0) {
      confirmedSyncEditsRef.current = next.syncEdits
      setFolder(next)
      return
    }
    setFolder(curr => curr ? { ...next, syncEdits: curr.syncEdits } : next)
  }, [])

  useEffect(() => {
    let active = true
    mounted.current = true
    settingSeqRef.current += 1
    settingInFlightRef.current = 0
    void workspaceFolder.status(projectId).then(value => { if (active) applyServerStatus(value) })
      .catch(reason => { if (active) setError(systemErrorMessage(reason, t('Could not load project folder'))) })
      .finally(() => { if (active) setBusy(null) })
    return () => { active = false; mounted.current = false; onBusyChange(false) }
  }, [projectId, applyServerStatus, onBusyChange, t])

  useEffect(() => {
    if (!folder?.syncing) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await workspaceFolder.status(projectId)
        if (!active) return
        applyServerStatus(next)
        setError(null)
        if (!next.syncing) { await onSyncedRef.current(); return }
      } catch (reason) {
        if (active) setError(systemErrorMessage(reason, t('Could not load project folder')))
      }
      if (active) timer = setTimeout(poll, 2000)
    }
    timer = setTimeout(poll, 1000)
    return () => { active = false; clearTimeout(timer) }
  }, [projectId, folder?.syncing, applyServerStatus, t])

  const run = useCallback(async (action: NonNullable<typeof busy>, work: () => Promise<void>): Promise<void> => {
    if (pending.current || disabled) return
    pending.current = true
    setBusy(action)
    setError(null)
    onBusyChange(true)
    try { await work() }
    catch (reason) {
      if (!mounted.current) return
      if (action === 'bind') {
        if (reason instanceof ApiError && reason.code === 'WORKSPACE_FOLDER_BUSY') {
          setRetryAt(Date.now() + BIND_RETRY_MS)
          return
        }
        setRetryAt(null)
        if (reason instanceof ApiError && reason.code === 'WORKSPACE_FOLDER_SELECTION_INVALID') {
          setSelection('expired')
          return
        }
      }
      setError(systemErrorMessage(reason, t('Could not update project folder')))
    }
    finally {
      pending.current = false
      if (mounted.current) { setBusy(null); onBusyChange(false) }
    }
  }, [disabled, onBusyChange, t])

  const browse = () => void run('browse', async () => {
    onChoosing?.()
    const picked = await workspaceFolder.browse(projectId)
    if (mounted.current && !('cancelled' in picked)) setSelection(picked)
  })
  const bind = useCallback(() => {
    if (!selection) return
    const selected = selection
    void run('bind', async () => {
      const next = await workspaceFolder.bind(projectId, selected.selectionId)
      if (!mounted.current) return
      setRetryAt(null)
      applyServerStatus(next)
      setSelection(null)
      if (!next.syncing) await onSyncedRef.current()
    })
  }, [selection, run, projectId, applyServerStatus])

  useEffect(() => {
    if (retryAt === null || !selection || busy || disabled) return
    const selected = selection
    let active = true
    const timer = setTimeout(() => {
      if (!active || pending.current || disabled) return
      void workspaceFolder.bind(projectId, selected.selectionId)
        .then(async (next) => {
          if (!active || !mounted.current) return
          setRetryAt(null)
          applyServerStatus(next)
          setSelection(null)
          if (!next.syncing) await onSyncedRef.current()
        })
        .catch((reason) => {
          if (!active || !mounted.current) return
          if (reason instanceof ApiError && reason.code === 'WORKSPACE_FOLDER_BUSY') {
            setRetryAt(Date.now() + BIND_RETRY_MS)
            return
          }
          setRetryAt(null)
          if (reason instanceof ApiError && reason.code === 'WORKSPACE_FOLDER_SELECTION_INVALID') {
            setSelection('expired')
            return
          }
          setError(systemErrorMessage(reason, t('Could not update project folder')))
        })
    }, Math.max(0, retryAt - Date.now()))
    bindRetry.current = timer
    return () => { active = false; clearTimeout(timer) }
  }, [retryAt, selection, busy, disabled, projectId, applyServerStatus, t])

  const cancelSelection = () => {
    if (pending.current) return
    clearTimeout(bindRetry.current)
    setRetryAt(null)
    setSelection(null)
    setError(null)
  }
  const sync = () => void run('sync', async () => {
    const next = await workspaceFolder.sync(projectId)
    if (!mounted.current) return
    applyServerStatus(next)
    if (!next.offline && !next.syncing) await onSyncedRef.current()
  })
  const reconnect = () => void run('reconnect', async () => {
    const next = await workspaceFolder.reconnect(projectId)
    if (!mounted.current) return
    applyServerStatus(next)
    if (!next.syncing) await onSyncedRef.current()
  })
  const toggleSyncEdits = (enabled: boolean) => {
    if (disabled) return
    if (settingInFlightRef.current === 0) {
      confirmedSyncEditsRef.current = folder?.syncEdits
    }
    const seq = ++settingSeqRef.current
    settingInFlightRef.current += 1
    setError(null)
    setFolder(curr => curr ? { ...curr, syncEdits: enabled } : curr)
    const runToggle = async () => {
      try {
        const next = await workspaceFolder.setting(projectId, enabled)
        settingInFlightRef.current = Math.max(0, settingInFlightRef.current - 1)
        if (!mounted.current) return
        confirmedSyncEditsRef.current = next.syncEdits
        if (settingSeqRef.current === seq) {
          setFolder(next)
        }
      } catch (reason) {
        settingInFlightRef.current = Math.max(0, settingInFlightRef.current - 1)
        if (!mounted.current) return
        if (settingSeqRef.current === seq) {
          setFolder(curr => curr ? { ...curr, syncEdits: confirmedSyncEditsRef.current } : curr)
          setError(systemErrorMessage(reason, t('Could not update project folder')))
        }
      }
    }
    settingQueueRef.current = settingQueueRef.current.then(runToggle, runToggle)
  }
  const controlsDisabled = disabled || Boolean(busy)
  const controls = workspaceFolderControlsState(folder, controlsDisabled)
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
    {compact && notice && <span className="workspace-folder-error" role="alert">{notice}</span>}
    <section className="workspace-folder" aria-label={t('Project folder')} hidden={compact}>
    <IconFolder size={20} aria-hidden="true" />
    <div className="workspace-folder-details">
      <strong>{unavailable ? t('Project folder is managed on the computer') : label}</strong>
      {(selection?.path || folder?.path) && <span className="workspace-folder-path">{selection?.path ?? folder?.path}</span>}
      <span role="status">{busy === 'browse' ? t('Choose a folder in the system window…')
        : retryAt !== null ? t('The folder will connect after the current copy finishes.')
        : busy === 'bind' ? t('Connecting folder…')
        : busy === 'reconnect' ? t('Reconnecting folder…')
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
      {(notice ?? (folder?.status === 'error' && folder.notice ? t(folder.notice) : null)) && (
        <span className="workspace-folder-error" role="alert">{notice ?? t(folder!.notice!)}</span>
      )}
      {folder?.connected && folder.syncEdits !== undefined && <label className="workspace-memory-toggle"><input type="checkbox" checked={folder.syncEdits} disabled={disabled || busy === 'browse' || busy === 'bind' || busy === 'reconnect' || busy === 'resolve'} onChange={event => {
        toggleSyncEdits(event.target.checked)
      }} />{t('Sync edits to shared text files')}</label>}
      {(folder?.offline || Boolean(folder?.pendingEdits)) && <span role="status">{folder?.offline ? t('Offline. Local edits are kept and will sync after reconnecting.') : t('Waiting to sync edits · {0}', { 0: folder?.pendingEdits ?? 0 })}</span>}
      {folder?.conflicts?.map(conflict => <details key={conflict.materialId} className="workspace-folder-conflict"><summary>{t('Review conflict')} · {conflict.title}</summary>
        <div><strong>{t('Local file')}</strong><pre>{conflict.localText}</pre><strong>{t('Shared document')}</strong><pre>{conflict.remoteText}</pre></div>
        <p>{t('Choosing shared text keeps a backup of your local draft in the project folder.')}</p>
        {(['local', 'shared'] as const).map(choice => <button type="button" className="ui-btn quiet" key={choice} disabled={controlsDisabled || choice === 'local' && folder.syncEdits === false} onClick={() => void run('resolve', async () => {
          const next = await workspaceFolder.resolve(projectId, { materialId: conflict.materialId, localChecksum: conflict.localChecksum, remoteRevision: conflict.remoteRevision, choice }); if (mounted.current) applyServerStatus(next); if (!next.offline) await onSyncedRef.current()
        })}>{choice === 'local' ? t('Use local text') : t('Use shared text')}</button>)}
      </details>)}
    </div>
    <div className="workspace-folder-controls">
      {selection ? <>
        <button type="button" className="ui-btn primary" disabled={controlsDisabled || retryAt !== null} onClick={bind}>{t('Connect folder')}</button>
        <button type="button" className="ui-btn quiet" disabled={controlsDisabled} onClick={cancelSelection}>{t('Cancel')}</button>
      </> : unavailable ? null : folder?.supported ? <>
        {folder.connected && <>
          {controls.canReconnect && (
            <button type="button" className="ui-btn primary" disabled={!controls.canReconnect} onClick={reconnect}>{t('Reconnect folder')}</button>
          )}
          <button type="button" className="ui-btn quiet" disabled={!controls.canOpen} onClick={() => void run('reveal', async () => { await workspaceFolder.reveal(projectId) })}>{t('Open folder')}</button>
          <button type="button" className="ui-btn quiet" disabled={!controls.canCheck} onClick={sync}>{t('Check folder')}</button>
        </>}
        <button type="button" className={folder.connected && !chooseAgain ? 'ui-btn quiet' : 'ui-btn primary'} disabled={!controls.canChange} onClick={browse}>{chooseAgain ? t('Choose folder again') : folder.connected ? t('Change folder') : t('Choose folder')}</button>
      </> : !busy && <button type="button" className="ui-btn quiet" disabled={disabled} onClick={() => void run('loading', async () => { const next = await workspaceFolder.status(projectId); if (mounted.current) applyServerStatus(next) })}>{t('Retry')}</button>}
    </div>
  </section></div>
}
