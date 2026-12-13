import { useEffect, useState } from 'react'
import { useT } from '../../i18n/context'
import { previewFolderReference } from './folderActionClient'
import { FolderReferencePreview } from './FolderReferencePreview'

export function FolderSourceImageButton({ projectId, path, checksum, label, className, onMention, thumbnail = false }: {
  projectId: string; path: string; checksum: string; label: string; className: string; onMention?(): void; thumbnail?: boolean
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')
  const role = t('Project folder')
  const load = open || thumbnail
  useEffect(() => {
    if (!load) return
    const request = new AbortController()
    let url = ''
    void previewFolderReference(projectId, { path, kind: 'image', role, checksum }, request.signal)
      .then(blob => {
        if (request.signal.aborted) return
        url = URL.createObjectURL(blob)
        setSrc(url)
      })
      .catch(() => { if (!request.signal.aborted) setError(t('The original image is unavailable. Check the connected folder and file version.')) })
    return () => { request.abort(); if (url) URL.revokeObjectURL(url) }
  }, [load, projectId, path, checksum, role, t])
  return <>
    <button type="button" className={className} title={t('Preview {0}', { 0: path })} aria-haspopup="dialog"
      aria-label={thumbnail ? t('Preview {0}', { 0: path }) : undefined}
      onClick={() => {
        if (!thumbnail) { setSrc(''); setError('') }
        setOpen(true)
      }}>
      {thumbnail && src ? <img src={src} alt={label} loading="lazy" decoding="async" /> : label}</button>
    {open && <FolderReferencePreview references={[{ path, role, kind: 'image' }]} previews={[src]} index={0}
      onIndex={() => {}} onClose={() => setOpen(false)} status={error || (!src ? t('Loading preview…') : undefined)}
      onMention={onMention && (() => { setOpen(false); onMention() })} />}
  </>
}
