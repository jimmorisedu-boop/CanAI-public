import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '../../i18n/context'
import { askConfirm } from '../../ui/confirmBus'
import { useDialogFocus } from '../../ui/dialogFocus'
import { IconClose, IconFolder, IconPlus, IconSearch } from '../../ui/icons'
import { systemErrorMessage } from '../../ui/systemMessage'
import { Tooltip } from '../../ui/Tooltip'
import { usePortalTarget } from '../../ui/usePortalTarget'
import { workspaceFiles, workspaceFolder, workspaceTransport } from './api'
import { WorkspaceFolderPanel } from './WorkspaceFolderPanel'
import { WorkspaceDocumentsPanel } from './WorkspaceDocumentsPanel'
import { PersonalMemoryPanel } from './PersonalMemoryPanel'
import { ProjectMemoryView } from './ProjectMemoryView'
import { projectMemoryFacts } from '../../../../packages/project-memory/contract'
import type { PersonalMemoryTransport } from './personalMemoryTransport'
import { subscribeWorkspaceDraft, subscribeWorkspaceFolder } from './draftBus'
import { WorkspaceStore } from './store'
import type { MaterialInput, WorkspaceMaterial, WorkspaceTransport, WorkspaceDocumentTransport } from './types'

const blank = (): MaterialInput => ({ title: '', kind: 'note', format: 'markdown', text: '' })

export function ProjectWorkspace({ projectId, canEdit, visible = true, transport, deviceFolder = false }: { projectId: string; canEdit: boolean; visible?: boolean; transport?: WorkspaceTransport; deviceFolder?: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [initialDraft, setInitialDraft] = useState<MaterialInput | undefined>()
  const [folderRequest, setFolderRequest] = useState(0)
  const [folderConnected, setFolderConnected] = useState(false)
  const triggerHost = usePortalTarget('top-bar-workspace-portal')
  const connection = useMemo(() => transport ?? workspaceTransport(projectId), [projectId, transport])
  const store = useMemo(() => new WorkspaceStore(projectId, connection), [projectId, connection])
  const refreshFolderStatus = useCallback(() => {
    if (!visible || !deviceFolder) {
      setFolderConnected(false)
      return
    }
    void workspaceFolder.status(projectId)
      .then((status) => setFolderConnected(Boolean(status?.connected)))
      .catch(() => setFolderConnected(false))
  }, [projectId, visible, deviceFolder])
  useEffect(() => {
    if (open) return
    refreshFolderStatus()
    window.addEventListener('focus', refreshFolderStatus)
    return () => window.removeEventListener('focus', refreshFolderStatus)
  }, [refreshFolderStatus, open])
  useEffect(() => subscribeWorkspaceDraft((id, draft) => {
    if (id !== projectId || open || !canEdit || !visible) return false
    setInitialDraft(draft)
    setOpen(true)
    return true
  }), [projectId, open, canEdit, visible])
  useEffect(() => subscribeWorkspaceFolder((id) => {
    if (id !== projectId || !visible || !deviceFolder) return false
    setInitialDraft(undefined)
    setFolderRequest(count => count + 1)
    setOpen(true)
    return true
  }), [projectId, visible, deviceFolder])
  return <>
    {visible && triggerHost && createPortal(
      <Tooltip
        title={deviceFolder ? (folderConnected ? t('Project folder connected') : t('Project folder')) : t('Project materials')}
        hint={deviceFolder ? (folderConnected ? t('Project folder is connected. Manage the folder or board materials.') : t('Choose a folder or manage this board’s materials.')) : t('Keep briefs and notes with this board.')}
      >
        <button type="button" className={`tab workspace-trigger icon-btn${folderConnected ? ' has-folder' : ''}`} onClick={() => setOpen(true)} aria-label={deviceFolder ? (folderConnected ? t('Project folder connected') : t('Project folder')) : t('Project materials')} aria-haspopup="dialog" aria-expanded={open}>
          <IconFolder size={18} weight={folderConnected ? 'fill' : 'regular'} aria-hidden="true" />
          {folderConnected && <span className="workspace-trigger-dot" aria-hidden="true" />}
        </button>
      </Tooltip>, triggerHost,
    )}
    {open && <WorkspaceDialog key={projectId} projectId={projectId} canEdit={canEdit} store={store} documents={connection.documents} personalMemory={connection.personalMemory} deviceFolder={deviceFolder} initialDraft={initialDraft} folderRequest={folderRequest} onFolderChange={refreshFolderStatus} onClose={() => { setOpen(false); setInitialDraft(undefined) }} />}
  </>
}

export function WorkspaceDialog({ projectId, canEdit, store, initialDraft, deviceFolder, documents, personalMemory, folderRequest = 0, onFolderChange, onClose }: {
  projectId: string; canEdit: boolean; store: WorkspaceStore; initialDraft?: MaterialInput; deviceFolder: boolean; documents?: WorkspaceDocumentTransport; personalMemory?: PersonalMemoryTransport; folderRequest?: number; onFolderChange?: () => void; onClose: () => void
}) {
  const t = useT()
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const dialog = useRef<HTMLElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<'materials' | 'memory'>('materials')
  const deferredQuery = useDeferredValue(query.trim().toLocaleLowerCase())
  const [base, setBase] = useState<WorkspaceMaterial | null>(null)
  const [draft, setDraft] = useState<MaterialInput>(() => initialDraft ?? blank())
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [saving, setSaving] = useState(false)
  const [folderBusy, setFolderBusy] = useState(false)
  const [folderView, setFolderView] = useState(deviceFolder && !initialDraft)
  useEffect(() => {
    if (folderRequest > 0 && deviceFolder) setFolderView(true)
  }, [folderRequest, deviceFolder])
  const [memoryEditing, setMemoryEditing] = useState(false)
  const memoryFacts = useMemo(() => draft.kind === 'memory' ? projectMemoryFacts(draft.text) : null, [draft.kind, draft.text])
  const [notice, setNotice] = useState<string | null>(null)
  const [saveConflict, setSaveConflict] = useState(false)
  const [versions, setVersions] = useState<WorkspaceMaterial[] | null>(null)
  const versionRequest = useRef(0)
  const available = !view.loading && !view.error
  const local = !projectId.startsWith('cloud:')
  const dirty = base
    ? draft.title !== base.title || draft.text !== base.text || draft.kind !== base.kind
    : Boolean(draft.title || draft.text)
  const current = base ? view.materials.find((material) => material.id === base.id) : undefined
  const changedElsewhere = Boolean(base && current && current.revision > base.revision)
  const visible = useMemo(() => view.materials.filter((item) => !deferredQuery
    || `${item.title}\n${item.text}`.toLocaleLowerCase().includes(deferredQuery)), [view.materials, deferredQuery])

  useEffect(() => {
    const close = store.connect()
    void store.load()
    return close
  }, [store])

  useEffect(() => {
    if (!view.accessDenied) return
    versionRequest.current++
    setBase(null)
    setDraft(blank())
    setVersions(null)
    setNotice(null)
    setQuery('')
    setSaveConflict(false)
  }, [view.accessDenied])

  const allowLeave = async () => view.accessDenied || !dirty || await askConfirm({
    title: t('Discard unsaved changes?'), detail: t('Your saved document will stay unchanged.'),
    confirmLabel: t('Discard changes'), cancelLabel: t('Keep editing'), danger: true,
  })
  const close = () => { if ((!saving && !folderBusy) || view.accessDenied) void allowLeave().then((allowed) => { if (allowed) onClose() }) }
  useDialogFocus(dialog, close)
  const showFolder = (next: boolean) => {
    setFolderView(next)
    dialog.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (!dirty || !canEdit || view.accessDenied) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, canEdit, view.accessDenied])

  const select = (material: WorkspaceMaterial | null) => {
    versionRequest.current += 1
    setBase(material)
    setDraft(material ? { title: material.title, kind: material.kind, format: material.format, text: material.text } : blank())
    setVersions(null)
    setNotice(null)
    setSaveConflict(false)
    setMemoryEditing(false)
  }
  const choose = (material: WorkspaceMaterial | null) => {
    if (saving || material?.id.startsWith('pending:')) return
    void allowLeave().then((allowed) => { if (allowed) select(material) })
  }

  async function save(copy = false): Promise<void> {
    if (saving || folderBusy || !canEdit || !draft.title.trim()) return
    const submitted = draft
    const input = { ...submitted, title: submitted.title.trim() }
    setSaving(true)
    setNotice(null)
    try {
      const saved = base && !copy
        ? await store.update(base, { title: input.title, text: input.text, kind: input.kind })
        : await store.create(input)
      setBase(saved)
      if (draftRef.current === submitted) setDraft({ title: saved.title, text: saved.text, kind: saved.kind, format: saved.format })
      setVersions(null)
      setSaveConflict(false)
    } catch (error) {
      const conflict = error && typeof error === 'object' && 'status' in error && error.status === 409
      setSaveConflict(Boolean(conflict))
      setNotice(conflict
        ? t('This document changed. Your draft is kept. Save a copy or load the latest version.')
        : systemErrorMessage(error, t('Could not save document')))
    } finally { setSaving(false) }
  }

  async function importFiles(files: FileList | null): Promise<void> {
    if (!files || saving || folderBusy || !canEdit) return
    setSaving(true)
    setNotice(null)
    try {
      for (const file of Array.from(files).slice(0, 20)) {
        if (!/\.(txt|md|markdown|json|csv|ya?ml)$/iu.test(file.name) || file.size > 4_000_000) throw new Error(t('Choose TXT, Markdown, JSON, CSV, or YAML files up to 4 MB.'))
        const text = await file.text()
        if (text.length > 1_000_000) throw new Error(t('A document can contain up to 1,000,000 characters.'))
        const saved = await store.create({ title: file.name.slice(0, 200), kind: 'note', format: /\.(md|markdown)$/iu.test(file.name) ? 'markdown' : 'text', text })
        select(saved)
      }
    } catch (error) { setNotice(systemErrorMessage(error, t('Could not import document'))) }
    finally { setSaving(false); if (picker.current) picker.current.value = '' }
  }

  const materialActions = <>
    <button type="button" className="ui-btn" disabled={!canEdit || saving || folderBusy || !available} onClick={() => choose(null)}><IconPlus size={16} />{t('New note')}</button>
    <button type="button" className="ui-btn" disabled={!canEdit || saving || folderBusy || !available} onClick={() => { void allowLeave().then((allowed) => { if (allowed) picker.current?.click() }) }}>{t('Import text files')}</button>
    <input ref={picker} type="file" accept=".txt,.md,.markdown,.json,.csv,.yaml,.yml,text/plain,text/markdown,application/json,text/csv" multiple hidden onChange={(event) => { void importFiles(event.target.files) }} />
    <span className="workspace-scope">{local ? t('On this computer') : t('Shared with this board')}</span>
  </>

  const handleFolderSynced = useCallback(async () => {
    await store.load()
    onFolderChange?.()
  }, [store, onFolderChange])

  return <div className="app-dialog-backdrop workspace-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) close() }}>
    <section ref={dialog} className={`app-dialog workspace-dialog${folderView ? ' is-folder' : ''}`} role="dialog" aria-modal="true" aria-labelledby="workspace-title" tabIndex={-1}>
      <header className="workspace-header">
        <IconFolder size={24} aria-hidden="true" />
        <div><h2 id="workspace-title">{folderView ? t('Project folder') : t('Project materials')}</h2>{folderView && <p>{local ? t('Keep this board’s files in a folder on this computer.') : t('Your private folder on this computer.')}</p>}</div>
        <button type="button" className="app-dialog-close" aria-label={t('Close')} onClick={close} disabled={(saving || folderBusy) && !view.accessDenied}><IconClose size={18} /></button>
      </header>
      {!view.accessDenied && deviceFolder && <WorkspaceFolderPanel projectId={projectId} disabled={saving} compact={!folderView} onManage={() => showFolder(true)} onBusyChange={setFolderBusy} onChoosing={() => showFolder(true)} onSynced={handleFolderSynced} />}
      {(notice || Boolean(view.error)) && <div className="workspace-notice" role="status">
        {notice || systemErrorMessage(view.error, t('Could not load project materials'))}
        {Boolean(view.error) && <button type="button" className="ui-btn quiet" onClick={() => { void store.load() }}>{t('Retry')}</button>}
      </div>}
      {folderView && !view.accessDenied && <footer className="workspace-folder-entry">
        <button type="button" className="ui-btn quiet" disabled={saving || folderBusy} onClick={() => showFolder(false)}>{t('Project materials')}</button>
      </footer>}
      {!folderView && <>
      {!view.accessDenied && personalMemory && <div className="workspace-tabs" role="tablist" aria-label={t('Project materials')} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const next = event.key === 'Home' ? 'materials' : event.key === 'End' ? 'memory' : tab === 'materials' ? 'memory' : 'materials'
        setTab(next); event.currentTarget.querySelector<HTMLButtonElement>(`#workspace-${next}-tab`)?.focus()
      }}>
        <button id="workspace-materials-tab" type="button" role="tab" aria-controls="workspace-materials-panel" aria-selected={tab === 'materials'} tabIndex={tab === 'materials' ? 0 : -1} onClick={() => setTab('materials')}>{t('Materials')}</button>
        <button id="workspace-memory-tab" type="button" role="tab" aria-controls="workspace-memory-panel" aria-selected={tab === 'memory'} tabIndex={tab === 'memory' ? 0 : -1} onClick={() => setTab('memory')}>{t('Personal memory')}</button>
      </div>}
      <div id="workspace-memory-panel" role="tabpanel" aria-labelledby="workspace-memory-tab" hidden={tab !== 'memory'}>{!view.accessDenied && tab === 'memory' && personalMemory && <PersonalMemoryPanel transport={personalMemory} />}</div>
      <div id="workspace-materials-panel" role="tabpanel" aria-labelledby="workspace-materials-tab" hidden={tab !== 'materials'}>
      {!view.accessDenied && available && documents ? <WorkspaceDocumentsPanel compact actions={materialActions} transport={documents} canEdit={canEdit} onOpenText={id => { void allowLeave().then(async allowed => {
          if (!allowed) return
          await store.load()
          const material = store.getSnapshot().materials.find(item => item.id === id)
          if (material) select(material)
        }) }} /> : <div className="workspace-actions">{materialActions}</div>}
      {!view.accessDenied && <div className={`workspace-body${memoryFacts !== null && !memoryEditing ? ' is-memory-reading' : ''}`}>
        <aside className="workspace-list" aria-label={t('Materials')}>
          <label className="workspace-search"><IconSearch size={16} /><input aria-label={t('Search project materials')} placeholder={t('Search materials')} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          {view.loading ? <p className="workspace-empty" role="status">{t('Loading materials…')}</p> : visible.length === 0
            ? <p className="workspace-empty">{query ? t('No matching documents') : t('Add a brief, reference notes, or a text file.')}</p>
            : <ul>{visible.slice(0, 100).map((material) => <li key={material.id}><button type="button" data-control-layout="stack" aria-current={base?.id === material.id ? 'true' : undefined} disabled={Boolean(material.saving)} onClick={() => choose(material)}>
              <strong>{material.title}</strong><span>{material.saving ? t('Saving…') : t('Version {0}', { 0: material.revision })}</span>
            </button></li>)}</ul>}
          {visible.length > 100 && <p className="workspace-empty">{t('Search to narrow the list.')}</p>}
        </aside>
        <div className="workspace-editor">
          <div className="workspace-editor-head">
          <input className="workspace-document-title" aria-label={t('Document title')} placeholder={t('Document title')} maxLength={200} value={draft.title} readOnly={!canEdit || saving} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
          <label className="workspace-kind"><span>{t('Type')}</span>
            <select aria-label={t('Document type')} value={draft.kind} disabled={!canEdit || saving} onChange={(event) => setDraft({ ...draft, kind: event.target.value as MaterialInput['kind'] })}>
              <option value="note">{t('Note')}</option><option value="brief">{t('Brief')}</option><option value="reference">{t('Reference notes')}</option>
              <option value="memory">{t('Project memory')}</option>
            </select>
          </label>
          {(memoryFacts !== null || memoryEditing) && draft.kind === 'memory' && <button type="button" className="ui-btn quiet workspace-memory-edit-toggle" disabled={saving} onClick={() => setMemoryEditing(!memoryEditing)}>{memoryEditing ? t('Read memory') : canEdit ? t('Edit source text') : t('View source text')}</button>}
          </div>
          {draft.kind === 'memory' && memoryFacts === null && !memoryEditing && <p className="workspace-memory-hint">{t('Keep a short list of confirmed facts and decisions. The Assistant includes project memory when board memory is on.')}</p>}
          {draft.kind === 'memory' && memoryEditing && canEdit && <p className="workspace-memory-hint">{t('Changing this text pauses automatic memory updates. Ask the Assistant to change project decisions instead.')}</p>}
          {memoryFacts !== null && !memoryEditing ? <ProjectMemoryView facts={memoryFacts} />
            : <textarea aria-label={t('Document text')} placeholder={t('Write the brief, requirements, or reference notes…')} maxLength={1_000_000} value={draft.text} readOnly={!canEdit || saving} onChange={(event) => setDraft({ ...draft, text: event.target.value })} />}
          {changedElsewhere && <div className="workspace-conflict" role="status">{t('A newer version is available. Your draft is kept.')}
            <button type="button" className="ui-btn quiet" disabled={saving} onClick={() => { if (current) void allowLeave().then((allowed) => { if (allowed) select(current) }) }}>{t('Load latest')}</button>
          </div>}
          <footer className="workspace-editor-footer">
            <span role="status">{saving ? t('Saving…') : dirty ? t('Unsaved changes') : base ? t('Saved') : t('Text and Markdown documents')}</span>
            {base && <button type="button" className="ui-btn quiet" disabled={saving} onClick={() => {
              const id = base.id
              const request = ++versionRequest.current
              void workspaceFiles.versions(projectId, id).then((result) => { if (request === versionRequest.current) setVersions(result.versions) }).catch((error) => { if (request === versionRequest.current) setNotice(systemErrorMessage(error, t('Could not load version history'))) })
            }}>{t('Versions')}</button>}
            {base && (changedElsewhere || saveConflict) && <button type="button" className="ui-btn" disabled={!canEdit || saving || !draft.title.trim() || !available} onClick={() => { void save(true) }}>{t('Save a copy')}</button>}
            <button type="button" className="ui-btn primary" disabled={!canEdit || saving || folderBusy || !dirty || !draft.title.trim() || view.loading || Boolean(view.error)} onClick={() => { void save() }}>{t('Save')}</button>
          </footer>
          {versions && <div className="workspace-versions" aria-label={t('Version history')}>{versions.map((version) => <button className="ui-btn quiet" type="button" key={version.revision} disabled={!canEdit || saving} onClick={() => { void allowLeave().then((allowed) => { if (allowed) { setDraft({ title: version.title, text: version.text, kind: version.kind, format: version.format }); setVersions(null) } }) }}>{t('Version {0}', { 0: version.revision })}</button>)}</div>}
        </div>
      </div>}
      </div>
      </>}
    </section>
  </div>
}
