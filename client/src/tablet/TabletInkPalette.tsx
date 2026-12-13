import {
  IconDone,
  IconEraser,
  IconHand,
  IconHighlighter,
  IconSketch,
} from '../ui/icons'
import { useT } from '../i18n/context.js'
import type { DrawToolMode } from '../spaces/canvas/konva/InkControls'
import { useCanvasTheme } from '../spaces/canvas/konva/canvasTheme'
import {
  INK_SWATCHES,
  inkSizesForTool,
  resolveInkColor,
} from '../spaces/canvas/konva/inkPalette'
import type { InkColor, InkTool } from '../spaces/canvas/konva/types'

const SIZE_DOT_PX = [6, 9, 13, 17] as const
const SIZE_LABELS = ['Thin', 'Medium', 'Thick', 'Extra thick'] as const

export function TabletInkPalette({
  tool,
  color,
  sizeIndex,
  fingerDraw,
  onTool,
  onColor,
  onSizeIndex,
  onToggleFingerDraw,
  onDone,
}: {
  tool: Exclude<DrawToolMode, 'select'>
  color: InkColor
  sizeIndex: number
  fingerDraw: boolean
  onTool: (tool: Exclude<DrawToolMode, 'select'>) => void
  onColor: (color: InkColor) => void
  onSizeIndex: (index: number) => void
  onToggleFingerDraw: () => void
  onDone: () => void
}) {
  const t = useT()
  const theme = useCanvasTheme()
  const activeTool: InkTool = tool === 'highlighter' ? 'highlighter' : 'pen'
  const sizes = inkSizesForTool(activeTool)

  return (
    <div
      className="tablet-ink-palette"
      role="toolbar"
      aria-label={t('Draw notes')}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="tablet-ink-group" role="group" aria-label={t('Tool')}>
        <button
          type="button"
          className={`ui-icon-btn tablet-ink-btn${tool === 'pen' ? ' on' : ''}`}
          aria-label={t('Pen tool')}
          aria-pressed={tool === 'pen'}
          title={t('Pen')}
          onClick={() => onTool('pen')}
        >
          <IconSketch size={20} />
        </button>
        <button
          type="button"
          className={`ui-icon-btn tablet-ink-btn${tool === 'highlighter' ? ' on' : ''}`}
          aria-label={t('Highlighter tool')}
          aria-pressed={tool === 'highlighter'}
          title={t('Highlighter')}
          onClick={() => onTool('highlighter')}
        >
          <IconHighlighter size={20} />
        </button>
        <button
          type="button"
          className={`ui-icon-btn tablet-ink-btn${tool === 'eraser' ? ' on' : ''}`}
          aria-label={t('Eraser tool')}
          aria-pressed={tool === 'eraser'}
          title={t('Eraser')}
          onClick={() => onTool('eraser')}
        >
          <IconEraser size={20} />
        </button>
      </div>

      {tool !== 'eraser' && (
        <>
          <span className="tablet-ink-sep" aria-hidden="true" />
          <div className="tablet-ink-colors" role="group" aria-label={t('Stroke color')}>
            {INK_SWATCHES.map((swatch) => {
              const isAuto = swatch.id === 'auto'
              const resolved = resolveInkColor(swatch.id, theme)
              const selected = color === swatch.id
              return (
                <button
                  key={swatch.id}
                  type="button"
                  className={`tablet-ink-swatch${isAuto ? ' is-auto' : ''}${selected ? ' on' : ''}`}
                  aria-label={t(swatch.label)}
                  aria-pressed={selected}
                  title={t(swatch.label)}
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

          <span className="tablet-ink-sep" aria-hidden="true" />
          <div className="tablet-ink-sizes" role="group" aria-label={t('Stroke size')}>
            {sizes.map((_s, idx) => (
              <button
                key={idx}
                type="button"
                className={`tablet-ink-size${sizeIndex === idx ? ' on' : ''}`}
                aria-label={t(SIZE_LABELS[idx] ?? 'Medium')}
                aria-pressed={sizeIndex === idx}
                title={t(SIZE_LABELS[idx] ?? 'Medium')}
                onClick={() => onSizeIndex(idx)}
              >
                <span
                  className="ink-size-dot"
                  style={{ width: SIZE_DOT_PX[idx] ?? 9, height: SIZE_DOT_PX[idx] ?? 9 }}
                />
              </button>
            ))}
          </div>
        </>
      )}

      <span className="tablet-ink-sep" aria-hidden="true" />

      <button
        type="button"
        className={`ui-btn quiet tablet-ink-finger${fingerDraw ? ' on' : ''}`}
        aria-pressed={fingerDraw}
        title={fingerDraw ? t('Draw with finger') : t('Pencil only')}
        onClick={onToggleFingerDraw}
      >
        <IconHand size={18} />
        <span>{fingerDraw ? t('Draw with finger') : t('Pencil only')}</span>
      </button>

      <button
        type="button"
        className="ui-btn primary tablet-ink-done"
        aria-label={t('Done')}
        onClick={onDone}
      >
        <IconDone size={18} />
        <span>{t('Done')}</span>
      </button>
    </div>
  )
}
