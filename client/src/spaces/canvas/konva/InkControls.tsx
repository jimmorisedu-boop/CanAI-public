import {
  IconCursor,
  IconEraser,
  IconEye,
  IconEyeOff,
  IconHighlighter,
  IconSketch,
  IconToBack,
  IconToFront,
  IconTrash,
} from '../../../ui/icons'
import { useT } from '../../../i18n/context.js'
import type { CanvasStore } from './canvasStore'
import { itemAabb } from './geometry'
import {
  INK_SWATCHES,
  inkSizesForTool,
  resolveInkColor,
  worldStrokeSize,
} from './inkPalette'
import { runWithBoardLease } from './boardLeaseActions'
import { useCanvasTheme } from './canvasTheme'
import { useCanvasAnchor } from './useCanvasAnchor'
import { useCameraVersion } from './useStore'
import type { CanvasItem, InkColor, InkTool } from './types'

export type DrawToolMode = 'select' | 'pen' | 'highlighter' | 'eraser'

const SIZE_DOT_PX = [5, 8, 11, 14] as const
const SIZE_LABELS = ['Thin', 'Medium', 'Thick', 'Extra thick'] as const

export function CanvasDrawBar({
  mode,
  color,
  sizeIndex,
  inkVisible,
  hasInk,
  onMode,
  onColor,
  onSizeIndex,
  onToggleVisible,
}: {
  mode: DrawToolMode
  color: InkColor
  sizeIndex: number
  inkVisible: boolean
  hasInk: boolean
  onMode: (mode: DrawToolMode) => void
  onColor: (color: InkColor) => void
  onSizeIndex: (index: number) => void
  onToggleVisible: () => void
}) {
  const t = useT()
  const theme = useCanvasTheme()
  const activeTool: InkTool = mode === 'highlighter' ? 'highlighter' : 'pen'
  const sizes = inkSizesForTool(activeTool)
  const drawActive = mode !== 'select'
  const showEye = drawActive || hasInk || !inkVisible

  return (
    <div
      className={`canvas-draw-bar${drawActive ? ' is-open' : ''}`}
      role="toolbar"
      aria-label={t('Draw notes')}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {!drawActive ? (
        <>
          <button
            type="button"
            className="canvas-draw-toggle"
            title={t('Draw notes (P)')}
            aria-label={t('Draw notes')}
            aria-pressed={false}
            onClick={() => onMode('pen')}
          >
            <IconSketch size={16} />
            <span>{t('Draw')}</span>
          </button>
          {showEye && (
            <button
              type="button"
              className={`canvas-draw-eye${!inkVisible ? ' is-hidden-ink' : ''}`}
              title={inkVisible ? t('Hide notes') : t('Show notes')}
              aria-label={inkVisible ? t('Hide notes') : t('Show notes')}
              aria-pressed={!inkVisible}
              onClick={onToggleVisible}
            >
              {inkVisible ? <IconEye size={16} /> : <IconEyeOff size={16} />}
            </button>
          )}
        </>
      ) : (
        <>
          <button
            type="button"
            className="canvas-draw-btn"
            title={t('Select tool (V / Esc)')}
            aria-label={t('Select tool')}
            onClick={() => onMode('select')}
          >
            <IconCursor size={16} />
            <span>{t('Done')}</span>
          </button>

          <span className="canvas-draw-sep" aria-hidden="true" />

          <div className="canvas-draw-group" role="group" aria-label={t('Tool')}>
            <button
              type="button"
              className={`canvas-draw-icon${mode === 'pen' ? ' on' : ''}`}
              title={t('Pen (P)')}
              aria-label={t('Pen tool')}
              aria-pressed={mode === 'pen'}
              onClick={() => onMode('pen')}
            >
              <IconSketch size={16} />
            </button>
            <button
              type="button"
              className={`canvas-draw-icon${mode === 'highlighter' ? ' on' : ''}`}
              title={t('Highlighter (M)')}
              aria-label={t('Highlighter tool')}
              aria-pressed={mode === 'highlighter'}
              onClick={() => onMode('highlighter')}
            >
              <IconHighlighter size={16} />
            </button>
            <button
              type="button"
              className={`canvas-draw-icon${mode === 'eraser' ? ' on' : ''}`}
              title={t('Eraser (E)')}
              aria-label={t('Eraser tool')}
              aria-pressed={mode === 'eraser'}
              onClick={() => onMode('eraser')}
            >
              <IconEraser size={16} />
            </button>
          </div>

          {mode !== 'eraser' && (
            <>
              <span className="canvas-draw-sep" aria-hidden="true" />
              <div className="canvas-draw-colors" role="group" aria-label={t('Stroke color')}>
                {INK_SWATCHES.map((swatch) => {
                  const isAuto = swatch.id === 'auto'
                  const resolved = resolveInkColor(swatch.id, theme)
                  const selected = color === swatch.id
                  return (
                    <button
                      key={swatch.id}
                      type="button"
                      className={`ink-swatch${isAuto ? ' is-auto' : ''}${selected ? ' on' : ''}`}
                      title={t(swatch.label)}
                      aria-label={t(swatch.label)}
                      aria-pressed={selected}
                      onClick={() => onColor(swatch.id)}
                    >
                      <span
                        className={isAuto ? 'ink-swatch-dot is-auto' : 'ink-swatch-dot'}
                        style={isAuto ? undefined : { backgroundColor: resolved }}
                      />
                    </button>
                  )
                })}
              </div>

              <span className="canvas-draw-sep" aria-hidden="true" />
              <div className="canvas-draw-sizes" role="group" aria-label={t('Stroke size')}>
                {sizes.map((_size, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`ink-size-btn${sizeIndex === idx ? ' on' : ''}`}
                    title={t(SIZE_LABELS[idx] ?? 'Medium')}
                    aria-label={t(SIZE_LABELS[idx] ?? 'Medium')}
                    aria-pressed={sizeIndex === idx}
                    onClick={() => onSizeIndex(idx)}
                  >
                    <span
                      className="ink-size-dot"
                      style={{
                        width: SIZE_DOT_PX[idx] ?? 8,
                        height: SIZE_DOT_PX[idx] ?? 8,
                      }}
                    />
                  </button>
                ))}
              </div>
            </>
          )}

          {showEye && (
            <>
              <span className="canvas-draw-sep" aria-hidden="true" />
              <button
                type="button"
                className={`canvas-draw-icon${!inkVisible ? ' is-hidden-ink' : ''}`}
                title={inkVisible ? t('Hide notes') : t('Show notes')}
                aria-label={inkVisible ? t('Hide notes') : t('Show notes')}
                aria-pressed={!inkVisible}
                onClick={onToggleVisible}
              >
                {inkVisible ? <IconEye size={16} /> : <IconEyeOff size={16} />}
              </button>
            </>
          )}
        </>
      )}
    </div>
  )
}

export function InkSelectionToolbar({
  items,
  store,
}: {
  items: CanvasItem[]
  store: CanvasStore
}) {
  const t = useT()
  const theme = useCanvasTheme()
  useCameraVersion(store)
  const ids = items.map((item) => item.id)
  const firstInk = items[0]?.ink
  const activeTool: InkTool = firstInk?.tool === 'highlighter' ? 'highlighter' : 'pen'
  const sizes = inkSizesForTool(activeTool)
  const activeColor = items.every((item) => item.ink?.color === firstInk?.color) ? firstInk?.color : undefined
  const scale = store.getCamera().scale
  const canEdit = store.canMutateItems(ids)

  const bounds = items.map(itemAabb)
  const minX = Math.min(...bounds.map((b) => b.x))
  const maxX = Math.max(...bounds.map((b) => b.x + b.w))
  const minY = Math.min(...bounds.map((b) => b.y))

  const ref = useCanvasAnchor<HTMLDivElement>(
    store,
    ids,
    { x: (minX + maxX) / 2, y: minY, screenOffsetY: -44, bounds },
  )

  return (
    <div
      ref={ref}
      className="konva-item-toolbar ink-selection-toolbar konva-anchored"
      role="toolbar"
      aria-label={t('Drawing')}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="canvas-draw-colors" role="group" aria-label={t('Stroke color')}>
        {INK_SWATCHES.map((swatch) => {
          const isAuto = swatch.id === 'auto'
          const resolved = resolveInkColor(swatch.id, theme)
          const selected = activeColor === swatch.id
          return (
            <button
              key={swatch.id}
              type="button"
              className={`ink-swatch${isAuto ? ' is-auto' : ''}${selected ? ' on' : ''}`}
              title={t(swatch.label)}
              aria-label={t(swatch.label)}
              aria-pressed={selected}
              disabled={!canEdit}
              onClick={() => runWithBoardLease(store, ids, () => store.updateInkStyle(ids, { color: swatch.id }))}
            >
              <span
                className={isAuto ? 'ink-swatch-dot is-auto' : 'ink-swatch-dot'}
                style={isAuto ? undefined : { backgroundColor: resolved }}
              />
            </button>
          )
        })}
      </div>

      <span className="selection-toolbar-divider" aria-hidden="true" />

      <div className="canvas-draw-sizes" role="group" aria-label={t('Stroke size')}>
        {sizes.map((screenSize, idx) => {
          const targetWorld = worldStrokeSize(screenSize, scale)
          const selected = firstInk ? Math.abs(firstInk.size - targetWorld) < targetWorld * 0.22 : false
          return (
            <button
              key={idx}
              type="button"
              className={`ink-size-btn${selected ? ' on' : ''}`}
              title={t(SIZE_LABELS[idx] ?? 'Medium')}
              aria-label={t(SIZE_LABELS[idx] ?? 'Medium')}
              aria-pressed={selected}
              disabled={!canEdit}
              onClick={() => runWithBoardLease(store, ids, () => store.updateInkStyle(ids, { size: targetWorld }))}
            >
              <span
                className="ink-size-dot"
                style={{
                  width: SIZE_DOT_PX[idx] ?? 8,
                  height: SIZE_DOT_PX[idx] ?? 8,
                }}
              />
            </button>
          )
        })}
      </div>

      <span className="selection-toolbar-divider" aria-hidden="true" />

      <button
        type="button"
        className="konva-tool-btn"
        title={t('Bring to front')}
        aria-label={t('Bring to front')}
        disabled={!canEdit}
        onClick={() => runWithBoardLease(store, ids, () => store.bringToFront(ids))}
      >
        <IconToFront size={16} />
      </button>
      <button
        type="button"
        className="konva-tool-btn"
        title={t('Send to back')}
        aria-label={t('Send to back')}
        disabled={!canEdit}
        onClick={() => runWithBoardLease(store, ids, () => store.sendToBack(ids))}
      >
        <IconToBack size={16} />
      </button>
      <button
        type="button"
        className="konva-tool-btn"
        title={t('Delete')}
        aria-label={t('Delete')}
        disabled={!canEdit}
        onClick={() => runWithBoardLease(store, ids, () => store.removeItems(ids))}
      >
        <IconTrash size={16} />
      </button>
    </div>
  )
}
