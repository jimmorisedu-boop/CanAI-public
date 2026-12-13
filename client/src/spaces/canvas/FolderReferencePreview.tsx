import { useId, useRef, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { FolderActionReference } from '../../../../packages/prompt-chat/actions.js'
import { useT } from '../../i18n/context'
import { useModalFocus } from '../../tablet/modalFocus'
import { MediaPlaybackControls } from '../../ui/MediaPlaybackControls'
import { IconClose, IconNext, IconPrev } from '../../ui/icons'

export function FolderReferencePreview({ references, previews, index, onIndex, onClose, status, onMention }: {
  references: FolderActionReference[]; previews: readonly (string | undefined)[]; index: number;
  onIndex(index: number): void; onClose(): void; status?: string; onMention?(): void
}) {
  const t = useT(), titleId = useId()
  const dialog = useRef<HTMLDivElement>(null)
  const media = useRef<HTMLMediaElement>(null)
  useModalFocus(dialog, onClose)
  const reference = references[index]!, src = previews[index]!
  const available = previews.flatMap((src, i) => src && references[i] ? [i] : [])
  const position = available.indexOf(index)
  const previous = position >= 0 ? available[position - 1] : undefined
  const next = position >= 0 ? available[position + 1] : undefined
  const name = reference.path.split('/').at(-1) || reference.path
  return createPortal(<div className="modal-backdrop assistant-reference-backdrop" onClick={onClose}>
    <div className="modal-card assistant-reference-preview" role="dialog" aria-modal="true" aria-labelledby={titleId}
      ref={dialog} tabIndex={-1} onClick={event => event.stopPropagation()} onKeyDown={event => {
        if ((event.target as HTMLElement).matches('input, textarea, select')) return
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault(); event.stopPropagation()
        const target = event.key === 'ArrowLeft' ? previous : event.key === 'ArrowRight' ? next : undefined
        if (target !== undefined) onIndex(target)
      }}>
      <header>
        <h2 id={titleId}>{name}</h2>
        <span className="assistant-reference-counter">{index + 1} / {references.length}</span>
        <button type="button" className="icon-btn" aria-label={t('Close preview (Esc)')} onClick={onClose}><IconClose size={18} /></button>
      </header>
      <div className="assistant-reference-stage">
        <button type="button" className="icon-btn" aria-label={t('Previous (←)')} disabled={previous === undefined} onClick={() => previous !== undefined && onIndex(previous)}><IconPrev size={20} /></button>
        <div className="assistant-reference-media" key={`${index}:${src}`}>
          {status ? <p role="status">{status}</p> : reference.kind === 'image' ? <img src={src} alt={name} /> : <>
            {reference.kind === 'video' ? <video ref={media as RefObject<HTMLVideoElement>} src={src} playsInline preload="metadata" />
              : <audio ref={media as RefObject<HTMLAudioElement>} src={src} preload="metadata" />}
            <MediaPlaybackControls mediaRef={media} />
          </>}
        </div>
        <button type="button" className="icon-btn" aria-label={t('Next (→)')} disabled={next === undefined} onClick={() => next !== undefined && onIndex(next)}><IconNext size={20} /></button>
      </div>
      <footer><span>{reference.path}</span><span>{reference.role}</span>
        {onMention && <button className="ui-btn quiet" type="button" onClick={onMention}>{t('Mention in follow-up')}</button>}
      </footer>
    </div>
  </div>, document.fullscreenElement ?? document.body)
}
