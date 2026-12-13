import { useEffect, useState } from 'react'
import { Layer, Rect } from 'react-konva'
import type { CanvasStore } from './canvasStore'
import { itemAabb } from './geometry'
import { useGenerationFocusVersion, useItemFocusVersion, useOnboardingFocusVersion } from './useStore'

export function GenerationFocusOverlay({
  store,
  scale,
}: {
  store: CanvasStore
  scale: number
}) {
  useGenerationFocusVersion(store)
  useOnboardingFocusVersion(store)
  useItemFocusVersion(store)

  const itemFocus = store.getItemFocus()
  const [pulsePhase, setPulsePhase] = useState(0)

  useEffect(() => {
    if (!itemFocus) return
    let raf = 0
    const tick = () => {
      const elapsed = Math.max(0, Date.now() - itemFocus.startedAt)
      const progress = Math.min(1, elapsed / Math.max(1, itemFocus.durationMs))
      setPulsePhase(progress)
      if (progress < 1) {
        raf = window.requestAnimationFrame(tick)
      }
    }
    tick()
    return () => {
      if (raf) window.cancelAnimationFrame(raf)
    }
  }, [itemFocus])

  const items = [...store.getGenerationFocus(), ...store.getOnboardingFocus()].flatMap((id) => {
    const item = store.getItem(id)
    return item ? [itemAabb(item)] : []
  })

  const focusedItem = itemFocus ? store.getItem(itemFocus.id) : undefined
  const focusedBounds = focusedItem ? itemAabb(focusedItem) : null

  if (items.length === 0 && !focusedBounds) return null

  // Two gentle pulses followed by a smooth fade-out over the final 30% of the window.
  const fade = pulsePhase > 0.7 ? Math.max(0, 1 - (pulsePhase - 0.7) / 0.3) : 1
  const wave = 0.5 + 0.5 * Math.sin(pulsePhase * Math.PI * 4)
  const haloExpand = (8 + wave * 8) / scale
  const strokeOpacity = (0.55 + 0.45 * wave) * fade
  const haloOpacity = (0.18 + 0.22 * wave) * fade

  return (
    <Layer listening={false}>
      {items.map((bounds, index) => (
        <Rect
          key={index}
          x={bounds.x - 6 / scale}
          y={bounds.y - 6 / scale}
          width={bounds.w + 12 / scale}
          height={bounds.h + 12 / scale}
          fill="rgba(211, 63, 33, 0.08)"
          stroke="#d33f21"
          strokeWidth={2 / scale}
          cornerRadius={8 / scale}
          listening={false}
        />
      ))}
      {focusedBounds && (
        <>
          <Rect
            x={focusedBounds.x - haloExpand}
            y={focusedBounds.y - haloExpand}
            width={focusedBounds.w + haloExpand * 2}
            height={focusedBounds.h + haloExpand * 2}
            stroke="#d33f21"
            strokeWidth={4 / scale}
            opacity={haloOpacity}
            cornerRadius={12 / scale}
            listening={false}
          />
          <Rect
            x={focusedBounds.x - 6 / scale}
            y={focusedBounds.y - 6 / scale}
            width={focusedBounds.w + 12 / scale}
            height={focusedBounds.h + 12 / scale}
            fill={`rgba(211, 63, 33, ${(0.08 * fade).toFixed(3)})`}
            stroke="#d33f21"
            strokeWidth={2.5 / scale}
            opacity={strokeOpacity}
            cornerRadius={8 / scale}
            listening={false}
          />
        </>
      )}
    </Layer>
  )
}
