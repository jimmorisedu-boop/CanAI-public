import { memo, useMemo, useRef } from 'react'
import { Group, Shape } from 'react-konva'
import type Konva from 'konva'
import { buildPenOutlinePoints, decodeInkPoints } from './inkEngine'
import { resolveInkColor } from './inkPalette'
import {
  onCanvasItemDragMove,
  onCanvasItemDragStart,
  onDragEnd,
  onTransformEnd,
  onTransformPreview,
  selectOnClick,
  useThemeColors,
  type ItemProps,
  type KEvent,
} from './itemHelpers'

export const InkItem = memo(function InkItem({
  item,
  store,
  draggable,
  erasing = false,
  viewScale = 1,
}: ItemProps & { erasing?: boolean; viewScale?: number }) {
  const ref = useRef<Konva.Group>(null)
  const tc = useThemeColors()
  const ink = item.ink

  const points = useMemo(
    () => (ink ? decodeInkPoints({ w: item.w, h: item.h, ink }, 0, 0) : []),
    [item.w, item.h, ink],
  )

  const penOutline = useMemo(
    () => (ink?.tool === 'pen' ? buildPenOutlinePoints(points, ink.size) : null),
    [ink?.tool, ink?.size, points],
  )

  if (!ink || points.length === 0) return null
  const resolvedColor = resolveInkColor(ink.color, tc.theme)
  const safeScale = Math.max(0.05, viewScale)
  const hitWidth = Math.max(ink.size + 4, 12 / safeScale)

  return (
    <Group
      id={item.id}
      selectionFrame={{ x: 0, y: 0, w: item.w, h: item.h, radius: 6 }}
      ref={ref}
      x={item.x}
      y={item.y}
      rotation={item.rotation}
      opacity={erasing ? 0.2 : 1}
      draggable={draggable}
      onDragStart={(e) => onCanvasItemDragStart(store, item.id, e)}
      onDragMove={(e) => onCanvasItemDragMove(store, item.id, e)}
      onClick={(e) => selectOnClick(store, item.id, e)}
      onTap={(e) => selectOnClick(store, item.id, e as unknown as KEvent)}
      onDragEnd={(e) => onDragEnd(store, item.id, e)}
      onTransform={() => {
        if (!ref.current) return
        onTransformPreview(store, item.id, ref.current)
      }}
      onTransformEnd={() => {
        if (!ref.current) return
        onTransformEnd(store, item.id, ref.current)
      }}
    >
      {/* Konva.Transformer считает границы по getSelfRect() (<Shape width/height>), а не по selectionFrame; hitFunc по-прежнему ограничивает клики самой линией. */}
      <Shape
        width={item.w}
        height={item.h}
        perfectDrawEnabled={false}
        stroke={resolvedColor}
        strokeWidth={ink.size}
        hitStrokeWidth={hitWidth}
        lineCap="round"
        lineJoin="round"
        fill={resolvedColor}
        sceneFunc={(ctx) => {
          if (ink.tool === 'pen' && penOutline && penOutline.length >= 6) {
            ctx.save()
            ctx.globalAlpha = ink.opacity
            ctx.fillStyle = resolvedColor
            ctx.beginPath()
            ctx.moveTo(penOutline[0]!, penOutline[1]!)
            for (let i = 2; i + 1 < penOutline.length; i += 2) {
              ctx.lineTo(penOutline[i]!, penOutline[i + 1]!)
            }
            ctx.closePath()
            ctx.fill()
            ctx.restore()
            return
          }

          ctx.save()
          ctx.globalAlpha = ink.opacity
          ctx.strokeStyle = resolvedColor
          ctx.lineWidth = ink.size
          ctx.lineCap = 'round'
          ctx.lineJoin = 'round'
          ctx.beginPath()
          if (points.length === 1) {
            const p = points[0]!
            ctx.arc(p.x, p.y, ink.size * 0.5, 0, Math.PI * 2)
            ctx.fillStyle = resolvedColor
            ctx.fill()
          } else if (points.length === 2) {
            ctx.moveTo(points[0]!.x, points[0]!.y)
            ctx.lineTo(points[1]!.x, points[1]!.y)
            ctx.stroke()
          } else {
            ctx.moveTo(points[0]!.x, points[0]!.y)
            for (let i = 1; i < points.length - 1; i += 1) {
              const curr = points[i]!
              const next = points[i + 1]!
              ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5)
            }
            const last = points[points.length - 1]!
            ctx.lineTo(last.x, last.y)
            ctx.stroke()
          }
          ctx.restore()
        }}
        hitFunc={(ctx, shape) => {
          ctx.beginPath()
          if (points.length === 1) {
            const p = points[0]!
            ctx.arc(p.x, p.y, hitWidth * 0.5, 0, Math.PI * 2)
            ctx.fillShape(shape)
            return
          }
          if (points.length === 2) {
            ctx.moveTo(points[0]!.x, points[0]!.y)
            ctx.lineTo(points[1]!.x, points[1]!.y)
          } else {
            ctx.moveTo(points[0]!.x, points[0]!.y)
            for (let i = 1; i < points.length - 1; i += 1) {
              const curr = points[i]!
              const next = points[i + 1]!
              ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5)
            }
            const last = points[points.length - 1]!
            ctx.lineTo(last.x, last.y)
          }
          ctx.strokeShape(shape)
        }}
      />
    </Group>
  )
})
