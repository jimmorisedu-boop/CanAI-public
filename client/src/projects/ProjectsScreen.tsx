import React, { useEffect, useRef, useState } from 'react'
import { api, isLocalServiceUnavailable, type ProjectMeta } from '../api'
import { BrandMark } from '../ui/BrandMark'
import { IconMenu, IconMoon, IconPin, IconPlus, IconSearch, IconSettings, IconSun, IconTrash, IconUpload, IconClose } from '../ui/icons'
import { TrashModal } from './TrashModal'
import { VersionsModal } from './VersionsModal'
import { InlineNotice } from '../ui/InlineNotice'
import { LocalRecoveryNotice } from '../ui/LocalRecoveryNotice'
import { openHelp } from '../help/helpBus'
import { showErrorToast } from '../spaces/canvas/toastBus'
import { registerProjectTrashSink } from '../spaces/canvas/projectTrashBus'
import { visibleProjects, type GallerySort } from './galleryProjectList'
import { importCanaiProject } from './canaiImport'
import { GallerySortControl } from './GallerySortControl'
import { projectKey } from './projectRef'
import type { ProjectRef } from '../types'
import { onSettingsSaved, openSettings } from '../settings/settingsBus'
import { canGenerate } from '../spaces/canvas/generationAvailability'
import { isGalleryServiceUnavailable, type GalleryFailure } from './galleryAvailability'
import { GalleryFailureState } from './GalleryFailureState'
import { ProjectMenuAnchor } from './ProjectMenuAnchor'
import { useT } from '../i18n/context.js'
import { getIntlLocale } from '../i18n/language.js'
import { GallerySeasonalBackdrop, ShaderFxControl } from '../ui/shaders'


function formatDate(ms: number): string {
  try { return new Date(ms).toLocaleDateString(getIntlLocale(), { day: '2-digit', month: 'short', year: 'numeric' }) } catch { return '' }
}
function boardUrl(ref: ProjectRef): string { return `?project=${encodeURIComponent(projectKey(ref))}` }
function openProjectInBackground(ref: ProjectRef): void {
  const win = window.open('about:blank', '_blank')
  if (win) { win.blur(); window.focus(); win.location.href = boardUrl(ref) }
}
function ProjectPreviewMedia({ preview }: { preview: ProjectMeta['preview'] }) {
  if (!preview) return <div className="project-thumb-empty" />
  if (preview.kind === 'video') return <video className="project-preview-media" src={preview.src} aria-hidden="true" muted playsInline preload="metadata" onLoadedData={(event) => event.currentTarget.classList.add('loaded')} onError={(event) => { event.currentTarget.style.display = 'none' }} />
  return <img className="project-preview-media" src={preview.src} alt="" loading="lazy" onLoad={(event) => event.currentTarget.classList.add('loaded')} onError={(event) => { event.currentTarget.style.display = 'none' }} />
}

export function ProjectsScreen({ onOpen, onSettings, theme, setTheme }: { onOpen: (ref: ProjectRef, project: ProjectMeta) => void; onSettings: () => void; theme: 'light' | 'dark' | 'system'; setTheme: (theme: 'light' | 'dark' | 'system') => void }) {
  const t = useT()
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null)
  const [failure, setFailure] = useState<GalleryFailure>(null)
  const [keyMissing, setKeyMissing] = useState(false)
  const [recoveryNeedsReview, setRecoveryNeedsReview] = useState(false)
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<GallerySort>('recent')
  const [busy, setBusy] = useState(false)
  const [menuId, setMenuId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [trashOpen, setTrashOpen] = useState(false)
  const [versionsProject, setVersionsProject] = useState<ProjectMeta | null>(null)
  const [undoProject, setUndoProject] = useState<ProjectMeta | null>(null)
  const importRef = useRef<HTMLInputElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const reload = async () => {
    try { setProjects((await api.listProjects()).projects); setFailure(null) }
    catch (cause) {
      setKeyMissing(false)
      setFailure(isLocalServiceUnavailable(cause) ? { kind: 'service-unavailable' } : { kind: 'load-error', message: cause instanceof Error ? cause.message : 'Could not load boards' })
    }
  }
  useEffect(() => { void reload() }, [])
  useEffect(() => onSettingsSaved(() => void reload()), [])
  useEffect(() => {
    if (!menuId) return
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.project-menu-wrap, .project-menu-positioner')) setMenuId(null)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuId(null)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [menuId])
  useEffect(() => {
    let active = true
    const checkRecovery = () => {
      void api.status()
        .then((status) => {
          if (active) {
            setKeyMissing(!canGenerate(status))
            setRecoveryNeedsReview(status.recoveryNeedsReview === true)
          }
        })
        .catch(() => {
          if (active) {
            setKeyMissing(false)
            setRecoveryNeedsReview(false)
          }
        })
    }
    checkRecovery()
    const stop = onSettingsSaved(checkRecovery)
    return () => {
      active = false
      stop()
    }
  }, [])
  useEffect(() => registerProjectTrashSink((_request) => { setTrashOpen(true); void reload() }), [])
  const list = projects ? visibleProjects(projects, query, sort) : []
  const serviceUnavailable = isGalleryServiceUnavailable(failure)
  const create = async () => {
    setBusy(true)
    try { const { project } = await api.createProject(t('Untitled')); onOpen({ source: 'local', id: project.id }, project) }
    catch (cause) { showErrorToast(cause instanceof Error ? cause.message : 'Could not create board') }
    finally { setBusy(false) }
  }
  const importProject = (file: File) => {
    setBusy(true)
    void importCanaiProject(file).then((project) => onOpen({ source: 'local', id: project.id }, project)).catch((cause) => showErrorToast(cause instanceof Error ? cause.message : 'Could not import project')).finally(() => setBusy(false))
  }
  const startRename = (project: ProjectMeta) => { setMenuId(null); setRenamingId(project.id); setRenameValue(project.name) }
  const commitRename = async (project: ProjectMeta) => {
    const name = renameValue.trim()
    if (!name || name === project.name) { setRenamingId(null); return }
    setBusy(true)
    try { const result = await api.renameProject(project.id, name); setProjects((current) => current?.map((item) => item.id === project.id ? result.project : item) ?? null); setRenamingId(null) }
    catch (cause) { showErrorToast(cause instanceof Error ? cause.message : 'Could not rename board') }
    finally { setBusy(false) }
  }
  const togglePin = async (project: ProjectMeta) => {
    setBusy(true)
    try { const result = await api.updateProject(project.id, { pinned: !project.pinned }); setProjects((current) => current?.map((item) => item.id === project.id ? result.project : item) ?? null) }
    catch (cause) { showErrorToast(cause instanceof Error ? cause.message : 'Could not update pin') }
    finally { setBusy(false); setMenuId(null) }
  }
  const remove = async (project: ProjectMeta) => {
    setBusy(true)
    try { await api.deleteProject(project.id); setProjects((current) => current?.filter((item) => item.id !== project.id) ?? null); setUndoProject(project) }
    catch (cause) { showErrorToast(cause instanceof Error ? cause.message : 'Could not move board to trash') }
    finally { setBusy(false); setMenuId(null) }
  }
  const undo = async () => {
    const project = undoProject
    if (!project) return
    setBusy(true)
    try { const result = await api.restoreTrashedProject(project.id); setProjects((current) => [result.project, ...(current ?? [])]); setUndoProject(null) }
    catch (cause) { showErrorToast(cause instanceof Error ? cause.message : 'Could not restore board') }
    finally { setBusy(false) }
  }
  return <div className="gallery-view">
    <header className="gallery-topbar"><span className="brand"><BrandMark size={20} />CanAI</span><button type="button" className="tab settings-button icon-btn" title={t('Settings')} aria-label={t('Settings')} onClick={onSettings}><IconSettings size={18} aria-hidden="true" /></button><ShaderFxControl /><button type="button" className="tab icon-btn" title={t('Toggle theme')} aria-label={t('Toggle theme')} onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <IconSun size={18} /> : <IconMoon size={18} />}</button></header>
    <div className="gallery-scroll"><GallerySeasonalBackdrop theme={theme} /><div className="gallery-inner"><h1 className="gallery-title">{t('Your boards')}</h1><p className="gallery-subtitle">{t('Pick up where you left off or start something new.')}</p>
      <LocalRecoveryNotice needsReview={recoveryNeedsReview} className="gallery-key-banner" onHelp={() => openHelp('recovery')} />
      {keyMissing && (
        <InlineNotice
          className="gallery-key-banner"
          tone="warning"
          title={t('A fal.ai key is required to generate')}
          detail={t('The key stays on this computer and is sent only to fal.ai. Boards, the canvas, and Trash work without it.')}
          action={{
            label: t('Add key'),
            onClick: () => openSettings(t('Add your fal.ai key to enable generation. No restart required.'), 'generation'),
          }}
        />
      )}
      {failure && <GalleryFailureState failure={failure} retrying={false} onRetry={() => void reload()} />}
      <div className="gallery-toolbar"><div className="gallery-toolbar-actions"><button type="button" className="gallery-new" disabled={busy || serviceUnavailable} onClick={() => void create()}><IconPlus size={18} weight="bold" />  {t('New board')}</button><button type="button" className="gallery-import" disabled={busy || serviceUnavailable} onClick={() => importRef.current?.click()}><IconUpload size={17} />  {t('Import')}</button><input ref={importRef} hidden type="file" accept=".canai,application/zip" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) importProject(file) }} /><button type="button" className="gallery-trash icon-tab" disabled={serviceUnavailable} onClick={() => setTrashOpen(true)}><IconTrash size={17} />  {t('Trash')}</button><div className="gallery-search"><IconSearch className="gallery-search-icon" size={17} /><input ref={searchRef} className="gallery-search-input" value={query} placeholder={t('Search boards')} aria-label={t('Search boards')} onChange={(event) => setQuery(event.target.value)} /></div></div><div className="gallery-toolbar-filters"><GallerySortControl value={sort} onChange={setSort} /></div></div>
      {!projects && !failure && <div className="gallery-empty">{t('Loading…')}</div>}{projects && list.length === 0 && <div className="gallery-empty">{query ? t('No boards match your search.') : t('No boards yet — create your first one.')}</div>}
      <div className="project-grid">{list.map((project) => (
        <article
          className={`project-card ${menuId === project.id ? 'is-menu-open' : ''}`}
          key={project.id}
        >
          <button
            type="button"
            className="project-card-open"
            disabled={serviceUnavailable}
            aria-disabled={serviceUnavailable || undefined}
            tabIndex={renamingId === project.id ? -1 : undefined}
            aria-label={t('Open board “{0}”', { 0: project.name })}
            onClick={(event) => {
              if (serviceUnavailable || renamingId === project.id) return
              if (event.ctrlKey || event.metaKey) openProjectInBackground({ source: 'local', id: project.id })
              else onOpen({ source: 'local', id: project.id }, project)
            }}
          />
          <div className="project-thumb"><ProjectPreviewMedia preview={project.preview ?? null} /></div>
          <div className="project-meta">
            <div className="project-name-row">
              {renamingId === project.id ? (
                <input
                  className="project-rename"
                  aria-label={t('Board name')}
                  autoFocus
                  value={renameValue}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void commitRename(project)
                    if (event.key === 'Escape') setRenamingId(null)
                  }}
                  onBlur={() => void commitRename(project)}
                />
              ) : <>
                <div className="project-name" title={project.name}>{project.name}</div>
                {project.pinned && <span className="project-pin-marker is-pinned" role="img" aria-label={t('Pinned')}><IconPin size={15} /></span>}
              </>}
            </div>
            <div className="project-card-actions">
              <ProjectMenuAnchor
                button={(
                  <button
                    type="button"
                    className="project-menu-btn icon-btn"
                    title={t('Actions')}
                    aria-label={t('Actions for “{0}”', { 0: project.name })}
                    aria-haspopup="menu"
                    aria-expanded={menuId === project.id}
                    disabled={serviceUnavailable}
                    onClick={(event) => {
                      event.stopPropagation()
                      setMenuId(menuId === project.id ? null : project.id)
                    }}
                  ><IconMenu size={18} /></button>
                )}
                menu={menuId === project.id ? (
                  <div className="project-menu" role="menu" onClick={(event) => event.stopPropagation()}>
                    <button type="button" role="menuitem" onClick={() => { setMenuId(null); openProjectInBackground({ source: 'local', id: project.id }) }}>{t('Open in new tab')}</button>
                    <button type="button" role="menuitem" onClick={() => startRename(project)}>{t('Rename')}</button>
                    <button type="button" role="menuitem" disabled={busy} onClick={() => void togglePin(project)}>{project.pinned ? t('Unpin') : t('Pin')}</button>
                    <button type="button" role="menuitem" onClick={() => { setVersionsProject(project); setMenuId(null) }}>{t('Versions')}</button>
                    <button type="button" role="menuitem" className="danger" onClick={() => void remove(project)}>{t('Move to Trash')}</button>
                  </div>
                ) : null}
              />
            </div>
            <div className="project-card-subline">
              <div className="project-date">{formatDate(project.updatedAt)}</div>
              <span className="gallery-source-badge">{t('Local')}</span>
            </div>
          </div>
        </article>
      ))}</div>
    </div></div>
    {undoProject && <div className="undo-toast" role="status">{t('“{0}” was moved to Trash.', { 0: undoProject.name })}<button type="button" onClick={() => void undo()} disabled={busy}>{t('Undo')}</button><button type="button" className="icon-btn" aria-label={t('Close')} onClick={() => setUndoProject(null)}><IconClose size={16} /></button></div>}
    {trashOpen && <TrashModal onClose={() => setTrashOpen(false)} onChanged={() => void reload()} onRestored={() => void reload()} onServiceUnavailable={() => setFailure({ kind: 'service-unavailable' })} />}
    {versionsProject && <VersionsModal project={versionsProject} onClose={() => setVersionsProject(null)} onRestored={(project) => { setProjects((current) => current?.map((item) => item.id === project.id ? project : item) ?? null); setVersionsProject(null) }} onServiceUnavailable={() => setFailure({ kind: 'service-unavailable' })} />}
  </div>
}

export function GallerySearchEmpty({ query, onReset }: { query: string; onReset: () => void }) {
  const t = useT()
  return <div className="gallery-search-empty" role="status"><h2>{t('No results')}</h2><p>{t('No boards match “{0}”.', { 0: query })}</p><button type="button" onClick={onReset}>{t('Clear search')}</button></div>
}
export function GalleryPinMarker({ pinned }: { pinned: boolean }) {
  const t = useT()
  return <span className={`project-pin-marker ${pinned ? 'is-pinned' : ''}`} role="img" aria-label={pinned ? t('Pinned') : t('Not pinned')}><IconPin size={15} /></span>
}
