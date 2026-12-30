import { IconArchive, IconCrop, IconDownload, IconMicrophone, IconOpenExternal, IconSketch, IconStopCircle, IconTimeline, IconTrash } from '../../../ui/icons'
import type { CanvasItem } from './types'
import type { CanvasStore } from './canvasStore'
import { archiveSelection } from './archiveSelection'
import { setTimelineTarget } from '../timeline/timelineBus'
import { canvasItemFileName } from './mediaFileName'
import { useCanvasAnchor } from './useCanvasAnchor'
import { itemAabb } from './geometry'
import { deleteVoiceNote, type VoiceRecorderState } from './voiceNoteRecorder'
import { useT } from '../../../i18n/context.js'


// HTML-меню над выделенным объектом (Konva-оверлей). Набор кнопок зависит от
// типа: у картинки — редактор, скетч, кроп; у видео — правка клипа. Общие для
// медиа — архив и скачивание, включая аудио.
export function isItemToolbarEligible(item: CanvasItem): boolean {
  return item.kind === 'image' || item.kind === 'video' || item.kind === 'audio'
}

export function itemDownloadLabel(item: CanvasItem): string {
  return item.kind === 'audio' ? 'Download audio' : 'Download'
}

export function ItemToolbar({
  item,
  store,
  onEdit,
  onSketch,
  onCrop,
  onVoiceNote,
  voiceState = 'idle',
}: {
  item: CanvasItem
  store: CanvasStore
  onEdit: (id: string) => void
  onSketch: (id: string) => void
  onCrop: (id: string) => void
  onVoiceNote?: (id: string) => void
  voiceState?: VoiceRecorderState
}) {
  const t = useT()
  const isVoiceNote = Boolean(item.isVoiceNote)
  function download(): void {
    if (!item.src) return
    const a = document.createElement('a')
    a.href = item.src
    a.download = canvasItemFileName(item)
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  // Позицию панель считает сама — и при переносе объекта, и при навигации по
  // холсту: через стор камера доезжает с задержкой, и панель отставала.
  const ref = useCanvasAnchor<HTMLDivElement>(
    store,
    [item.id],
    { x: item.x + item.w / 2, y: item.y, screenOffsetY: -44, bounds: [itemAabb(item)] },
  )

  return (
    <div
      ref={ref}
      className="konva-item-toolbar konva-anchored"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {/* Внешний редактор — только для картинок: сервер открывает в нём
          исключительно изображения, и на видео кнопка выдавала бы отказ. */}
      {item.kind === 'image' && (
        <>
          <button
            type="button"
            className="konva-tool-btn"
            title={t('Open in editor (Photoshop)')}
            aria-label={t('Open in editor (Photoshop)')}
            onClick={() => onEdit(item.id)}
          >
            <IconOpenExternal />
          </button>
          <button
            type="button"
            className="konva-tool-btn"
            title={t('Sketch: draw over it and generate from the sketch')}
            aria-label={t('Sketch: draw over it and generate from the sketch')}
            onClick={() => onSketch(item.id)}
          >
            <IconSketch />
          </button>
          <button
            type="button"
            className="konva-tool-btn"
            title={t('Crop (aspect ratio or freeform)')}
            aria-label={t('Crop (aspect ratio or freeform)')}
            onClick={() => onCrop(item.id)}
          >
            <IconCrop />
          </button>
        </>
      )}
      {item.kind === 'video' && (
        <button
          type="button"
          className="konva-tool-btn"
          title={t('Edit clip: crop, cuts, frame, audio (T)')}
          aria-label={t('Edit clip: crop, cuts, frame, audio (T)')}
          onClick={() => setTimelineTarget(item.id)}
        >
          <IconTimeline />
        </button>
      )}
      {onVoiceNote && !isVoiceNote && (
        <button
          type="button"
          className={`konva-tool-btn${voiceState === 'recording' ? ' is-recording' : ''}`}
          title={voiceState === 'recording' ? t('Stop voice note') : t('Record voice note for this item (hold S)')}
          aria-label={voiceState === 'recording' ? t('Stop voice note') : t('Record voice note for this item (hold S)')}
          disabled={voiceState === 'processing'}
          onClick={() => onVoiceNote(item.id)}
        >
          {voiceState === 'recording' ? <IconStopCircle /> : <IconMicrophone />}
        </button>
      )}
      {isVoiceNote ? (
        <button
          type="button"
          className="konva-tool-btn konva-tool-btn-danger"
          title={t('Delete voice note')}
          aria-label={t('Delete voice note')}
          onClick={() => deleteVoiceNote(store, item.id)}
        >
          <IconTrash />
        </button>
      ) : (
        <button
          type="button"
          className="konva-tool-btn"
          title={t('To Archive')}
          aria-label={t('To Archive')}
          onClick={() => archiveSelection(store, [item.id])}
        >
          <IconArchive />
        </button>
      )}
      <button
        type="button"
        className="konva-tool-btn"
        title={t(itemDownloadLabel(item))}
        aria-label={t(itemDownloadLabel(item))}
        onClick={download}
      >
        <IconDownload />
      </button>
    </div>
  )
}
