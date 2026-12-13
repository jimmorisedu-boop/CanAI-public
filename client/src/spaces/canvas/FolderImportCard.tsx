import React, { useEffect, useRef, useState } from 'react'
import type { FolderActionReference } from '../../../../packages/prompt-chat/actions.js'
import { checkedActionReferences } from '../../../../packages/prompt-chat/actions.js'
import type { ProjectContextSource } from './promptChatTypes'
import { prepareFolderReferences, previewFolderReference } from './folderActionClient'
import { getActiveCanvasStore } from './activeCanvasStore'
import type { CanvasStore } from './konva/canvasStore'
import { layoutMediaGrid } from './konva/mediaGridLayout'
import type { SelectionRef } from './konva/selection'
import { useT } from '../../i18n/context'
import { InlineNotice } from '../../ui/InlineNotice'
import { pasteCanvasItems } from './konva/clipboard'
import { parseProjectKey } from '../../projects/projectRef'
import { IconImage, IconSound, IconVideo } from '../../ui/icons'
import { FolderReferencePreview } from './FolderReferencePreview'

function FolderReferenceThumbnail({ reference, src, loading, indexLabel, onOpen }: { reference: FolderActionReference; src?: string; loading: boolean; indexLabel?: string; onOpen(): void }) {
  const t = useT()
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [src])
  const name = reference.path.split('/').at(-1) || reference.path
  const Icon = reference.kind === 'video' ? IconVideo : reference.kind === 'audio' ? IconSound : IconImage
  return <li title={`${reference.path}\n${reference.role}`}>
    <figure>
      <button type="button" className="assistant-folder-reference-image" onClick={onOpen} disabled={!src || failed}
        aria-label={`${t('Preview {0}', { 0: name })}. ${reference.path}. ${reference.role}`} aria-haspopup="dialog">
        {src && !failed && reference.kind === 'image'
          ? <img src={src} alt={name} loading="lazy" decoding="async" onError={() => setFailed(true)} />
          : src && !failed && reference.kind === 'video'
            ? <video src={src} aria-label={name} muted playsInline preload="metadata" onError={() => setFailed(true)} />
            : <span role="img" aria-label={src && reference.kind === 'audio' ? t('Audio') : t(loading && !failed ? 'Loading references…' : 'Preview unavailable')}>
              <Icon size={24} aria-hidden="true" />
            </span>}
        {indexLabel && <span className="assistant-ref-index" aria-hidden="true">{indexLabel}</span>}
      </button>
      <figcaption>{name}</figcaption>
    </figure>
  </li>
}

export function FolderReferenceGallery({ references, previews, loading = false, showIndices = false }: {
  references: FolderActionReference[]; previews: readonly (string | undefined)[]; loading?: boolean; showIndices?: boolean
}) {
  const t = useT()
  const [selected, setSelected] = useState<number | null>(null)
  return <>
    <ul className="assistant-folder-reference-grid" aria-label={t('Reference previews')}>
      {references.map((reference, index) => <FolderReferenceThumbnail key={`${reference.path}:${index}`} reference={reference} src={previews[index]} loading={loading} indexLabel={showIndices ? `@${index + 1}` : undefined} onOpen={() => setSelected(index)} />)}
    </ul>
    {selected !== null && references[selected] && previews[selected] && <FolderReferencePreview references={references} previews={previews} index={selected} onIndex={setSelected} onClose={() => setSelected(null)} />}
  </>
}

/** Only original media and asset identities: no generation metadata or re-encoding. */
export async function placeFolderFiles(store: CanvasStore, refs: SelectionRef[], projectId?: string): Promise<string[]> {
  if (!refs.length || refs.some(ref => !ref.src || !['image', 'video', 'audio'].includes(ref.kind))) throw Error('Invalid project reference')
  const sizes = refs.map(ref => ({ width: ref.w || 440, height: ref.h || (ref.kind === 'audio' ? 100 : 248) }))
  const layout = layoutMediaGrid(sizes, { x: 0, y: 0 })
  const ids = await pasteCanvasItems(store, refs.map((ref, i) => ({ id: ref.shapeId, kind: ref.kind as 'image' | 'video' | 'audio',
    src: ref.src, assetId: ref.assetId, mime: ref.mime, name: ref.label,
    naturalWidth: sizes[i]!.width, naturalHeight: sizes[i]!.height, ...layout[i]! })), undefined, undefined,
    { origin: projectId ? parseProjectKey(projectId) : null })
  if (!ids.length) throw Error('Could not prepare project references')
  store.revealItems(ids)
  return ids
}

export function FolderImportCard({ references, sources, projectId, store, onShowBoard, title, previews, previewBusy = false, embedded = false, hideGallery = false }: {
  references: FolderActionReference[]; sources: ProjectContextSource[]; projectId: string;
  store?: CanvasStore; onShowBoard?: () => void; title?: string;
  previews?: readonly (string | undefined)[]; previewBusy?: boolean;
  embedded?: boolean; hideGallery?: boolean;
}) {
  const t = useT(), pending = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false), [done, setDone] = useState(false), [error, setError] = useState<string | null>(null)
  const [ownPreviews, setOwnPreviews] = useState<string[]>([])
  const skipOwnPreviews = previews !== undefined || hideGallery
  const [ownPreviewBusy, setOwnPreviewBusy] = useState(!skipOwnPreviews)
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    if (skipOwnPreviews) return
    const controller = new AbortController(), urls: string[] = []
    setOwnPreviews([]); setOwnPreviewBusy(true)
    try {
      const checked = checkedActionReferences({ references }, sources)
      void Promise.all(checked.map(async (reference, index) => {
        try {
          const blob = await previewFolderReference(projectId, reference, controller.signal)
          controller.signal.throwIfAborted()
          const url = URL.createObjectURL(blob)
          urls.push(url)
          setOwnPreviews(current => { const next = [...current]; next[index] = url; return next })
        } catch { /* One missing preview must not hide the remaining files. */ }
      })).finally(() => { if (!controller.signal.aborted) setOwnPreviewBusy(false) })
    } catch { setOwnPreviewBusy(false) }
    return () => { controller.abort(); for (const url of urls) URL.revokeObjectURL(url) }
  }, [skipOwnPreviews, projectId, references, sources])
  async function add() {
    if (pending.current || done) return
    const controller = new AbortController()
    pending.current = controller; setBusy(true); setError(null)
    try {
      if (!store || getActiveCanvasStore() !== store) throw Error('The active board changed. Prepare this action again on its original board.')
      const checked = checkedActionReferences({ references }, sources)
      const refs = await prepareFolderReferences(projectId, checked, controller.signal)
      controller.signal.throwIfAborted()
      if (getActiveCanvasStore() !== store) throw Error('The active board changed. Prepare this action again on its original board.')
      await placeFolderFiles(store, refs, projectId)
      setDone(true); onShowBoard?.()
    } catch (error) { if (!controller.signal.aborted) setError((error as Error).message) }
    finally { pending.current = null; if (!controller.signal.aborted) setBusy(false) }
  }
  return <section className="assistant-project-action assistant-folder-import" aria-label={title ?? t('Add to canvas')}>
    {title && <h3>{title}</h3>}
    {!hideGallery && <FolderReferenceGallery references={references} previews={previews ?? ownPreviews} loading={previews !== undefined ? previewBusy : ownPreviewBusy} />}
    {projectId.startsWith('cloud:') && <p className="assistant-project-action-notice">{t('Shared with this board')}</p>}
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <button className={`ui-btn ${embedded ? 'quiet' : 'primary'} assistant-folder-import-add`} type="button" disabled={busy || done || !store} onClick={() => void add()}>
      {busy ? t('Preparing references…') : done ? t('Added to canvas') : t('Add to canvas')}
    </button>
  </section>
}
