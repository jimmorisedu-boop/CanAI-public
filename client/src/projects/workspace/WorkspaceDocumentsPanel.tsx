import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useT } from '../../i18n/context'
import { systemErrorMessage } from '../../ui/systemMessage'
import { hasCanvasFilePlacer, placeFileOnCanvas, subscribeCanvasFilePlacer } from './canvasPlaceBus'
import type { WorkspaceDocument, WorkspaceDocumentTransport } from './types'

function pagePreviewFileName(documentName: string, page: number, mime: string): string {
  const stem = documentName.replace(/\.[^.]+$/u, '').trim() || 'document'
  const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png'
  return `${stem}-page-${page}.${ext}`
}

export function WorkspaceDocumentsPanel({ transport, canEdit, onOpenText, compact = false, actions }: {
  transport: WorkspaceDocumentTransport; canEdit: boolean; onOpenText(id: string): void; compact?: boolean; actions?: ReactNode
}) {
  const t = useT()
  const picker = useRef<HTMLInputElement>(null)
  const [documents, setDocuments] = useState<WorkspaceDocument[]>([])
  const [busy, setBusy] = useState(false)
  const [placingKey, setPlacingKey] = useState<string | null>(null)
  const [placedKeys, setPlacedKeys] = useState<Record<string, boolean>>({})
  const [expandedPages, setExpandedPages] = useState<Record<string, boolean>>({})
  const [notice, setNotice] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const canPlaceToCanvas = useSyncExternalStore(subscribeCanvasFilePlacer, hasCanvasFilePlacer, () => false)
  const hasPending = documents.some((doc) => doc.state !== 'ready' && doc.state !== 'error')
  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const value = await transport.list()
        if (active) { setDocuments(value); setLoadError(null) }
      } catch (error) { if (active) setLoadError(systemErrorMessage(error, t('Could not load project documents'))) }
    }
    void load()
    return () => { active = false }
  }, [transport, t])
  useEffect(() => {
    if (!hasPending) return
    let active = true
    let reading = false
    const poll = async () => {
      if (reading) return
      reading = true
      try {
        const value = await transport.list()
        if (active) { setDocuments(value); setLoadError(null) }
      } catch (error) { if (active) setLoadError(systemErrorMessage(error, t('Could not load project documents'))) }
      finally { reading = false }
    }
    const timer = setInterval(() => { void poll() }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [transport, t, hasPending])
  const action = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setNotice(null)
    try { await work(); setDocuments(await transport.list()) }
    catch (error) { setNotice(systemErrorMessage(error, t('Could not load project documents'))) }
    finally { setBusy(false) }
  }
  async function upload(files: FileList | null) {
    if (!files || !canEdit || busy) return
    await action(async () => {
      for (const file of Array.from(files).slice(0, 20)) await transport.upload(file)
    })
    if (picker.current) picker.current.value = ''
  }
  async function placePage(document: WorkspaceDocument, page: number) {
    if (!transport.pageImage || !canEdit || !canPlaceToCanvas || placingKey) return
    const key = `${document.id}:${page}`
    setPlacingKey(key)
    setNotice(null)
    try {
      const blob = await transport.pageImage(document.id, page)
      const mime = blob.type || 'image/png'
      const file = new File([blob], pagePreviewFileName(document.name, page, mime), { type: mime })
      await placeFileOnCanvas(file)
      setPlacedKeys(prev => ({ ...prev, [key]: true }))
    } catch (error) {
      setNotice(systemErrorMessage(error, t('Failed to add file to canvas')))
    } finally {
      setPlacingKey(null)
    }
  }
  return <section className={`workspace-documents${compact ? ' is-compact' : ''}`} aria-label={t('PDF and image documents')}>
    <div className={compact ? 'workspace-actions' : 'workspace-documents-heading'}>
      {actions}
      {!compact && <span>{t('PDF and images')} <small>{documents.length || ''}</small></span>}
      <button className="ui-btn" type="button" disabled={!canEdit || busy} title={t('Text and scanned pages become searchable. Originals are preserved. Up to 32 MB and 80 pages per file.')} onClick={() => picker.current?.click()}>{busy ? t('Working…') : t('Import PDF or images')}</button>
      <input ref={picker} type="file" hidden multiple accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp" onChange={event => { void upload(event.target.files) }} />
    </div>
    <p className="workspace-documents-hint">{t('Text and scanned pages become searchable. Originals are preserved. Up to 32 MB and 80 pages per file.')}</p>
    {(notice || loadError) && <p role="alert" className="workspace-conflict">{notice || loadError}</p>}
    {documents.length > 0 && <ul className="workspace-document-files">{documents.map(document => {
      const previews = document.state === 'ready' && transport.pageImageUrl ? (document.pagePreviews ?? []) : []
      const showPages = expandedPages[document.id] ?? (previews.length > 0 && previews.length <= 4)
      return <li key={document.id}>
      <div><strong>{document.name}</strong><span role="status">{document.state === 'ready' ? t('{0} pages · text ready', { 0: document.pages ?? 1 }) : document.state === 'error' ? systemErrorMessage(new Error(document.error), t('Could not read document')) : t('Reading document…')}</span></div>
      <div className="workspace-document-file-actions">
        {document.state === 'ready' && document.materialId && <button type="button" className="ui-btn quiet" onClick={() => onOpenText(document.materialId!)}>{t('Open text')}</button>}
        {previews.length > 0 && <button type="button" className="ui-btn quiet" aria-expanded={showPages} onClick={() => setExpandedPages(prev => ({ ...prev, [document.id]: !showPages }))}>{t('Pages ({0})', { 0: previews.length })}</button>}
        {document.state === 'error' && <button type="button" className="ui-btn quiet" disabled={!canEdit || busy} onClick={() => { void action(() => transport.retry(document.id)) }}>{t('Retry')}</button>}
        <button type="button" className="ui-btn quiet" disabled={busy} onClick={() => { void action(async () => {
          const url = URL.createObjectURL(await transport.download(document.id))
          const link = window.document.createElement('a')
          link.href = url; link.download = document.name; link.click()
          setTimeout(() => URL.revokeObjectURL(url), 10_000)
        }) }}>{t('Original')}</button>
      </div>
      {showPages && previews.length > 0 && <div className="workspace-document-previews" aria-label={t('Page previews')}>
        {previews.map(page => {
          const key = `${document.id}:${page}`
          const isPlacing = placingKey === key
          const isPlaced = Boolean(placedKeys[key])
          return <div key={page} className="workspace-document-preview-card">
            <img src={transport.pageImageUrl!(document.id, page)} alt={t('{0} — page {1}', { 0: document.name, 1: page })} loading="lazy" />
            <div className="workspace-document-preview-meta">
              <span>{t('Page {0}', { 0: page })}</span>
              {canPlaceToCanvas && canEdit && transport.pageImage && <button type="button" className="ui-btn quiet" disabled={Boolean(placingKey) || busy} onClick={() => { void placePage(document, page) }}>
                {isPlacing ? t('Adding…') : isPlaced ? t('Added') : t('Add to canvas')}
              </button>}
            </div>
          </div>
        })}
      </div>}
    </li>
    })}</ul>}
  </section>
}
