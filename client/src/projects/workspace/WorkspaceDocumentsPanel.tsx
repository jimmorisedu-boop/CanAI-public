import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useT } from '../../i18n/context'
import { systemErrorMessage } from '../../ui/systemMessage'
import type { WorkspaceDocument, WorkspaceDocumentTransport } from './types'

export function WorkspaceDocumentsPanel({ transport, canEdit, onOpenText, compact = false, actions }: {
  transport: WorkspaceDocumentTransport; canEdit: boolean; onOpenText(id: string): void; compact?: boolean; actions?: ReactNode
}) {
  const t = useT()
  const picker = useRef<HTMLInputElement>(null)
  const [documents, setDocuments] = useState<WorkspaceDocument[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    let reading = false
    const load = async () => {
      if (reading) return
      reading = true
      try {
        const value = await transport.list()
        if (active) { setDocuments(value); setLoadError(null) }
      } catch (error) { if (active) setLoadError(systemErrorMessage(error, t('Could not load project documents'))) }
      finally { reading = false }
    }
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [transport, t])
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
  return <section className={`workspace-documents${compact ? ' is-compact' : ''}`} aria-label={t('PDF and image documents')}>
    <div className={compact ? 'workspace-actions' : 'workspace-documents-heading'}>
      {actions}
      {!compact && <span>{t('PDF and images')} <small>{documents.length || ''}</small></span>}
      <button className="ui-btn quiet" type="button" disabled={!canEdit || busy} title={t('Text and scanned pages become searchable. Originals are preserved. Up to 32 MB and 80 pages per file.')} onClick={() => picker.current?.click()}>{busy ? t('Working…') : t('Import PDF or images')}</button>
      <input ref={picker} type="file" hidden multiple accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp" onChange={event => { void upload(event.target.files) }} />
    </div>
    {!compact && <p className="workspace-documents-hint">{t('Text and scanned pages become searchable. Originals are preserved. Up to 32 MB and 80 pages per file.')}</p>}
    {(notice || loadError) && <p role="alert" className="workspace-conflict">{notice || loadError}</p>}
    {documents.length > 0 && <ul className="workspace-document-files">{documents.map(document => <li key={document.id}>
      <div><strong>{document.name}</strong><span role="status">{document.state === 'ready' ? t('{0} pages · text ready', { 0: document.pages ?? 1 }) : document.state === 'error' ? systemErrorMessage(new Error(document.error), t('Could not read document')) : t('Reading document…')}</span></div>
      <div className="workspace-document-file-actions">
        {document.state === 'ready' && document.materialId && <button type="button" className="ui-btn quiet" onClick={() => onOpenText(document.materialId!)}>{t('Open text')}</button>}
        {document.state === 'error' && <button type="button" className="ui-btn quiet" disabled={!canEdit || busy} onClick={() => { void action(() => transport.retry(document.id)) }}>{t('Retry')}</button>}
        <button type="button" className="ui-btn quiet" disabled={busy} onClick={() => { void action(async () => {
          const url = URL.createObjectURL(await transport.download(document.id))
          const link = window.document.createElement('a')
          link.href = url; link.download = document.name; link.click()
          setTimeout(() => URL.revokeObjectURL(url), 10_000)
        }) }}>{t('Original')}</button>
      </div>
    </li>)}</ul>}
  </section>
}
