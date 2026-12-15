export interface CanvasBounds {
  x: number
  y: number
  w: number
  h: number
}

export interface ObstacleBox extends CanvasBounds {
  id?: string
}

export interface FreeOffsetResult {
  dx: number
  dy: number
  shifted: boolean
  overlappedIds: string[]
}

export function itemAabb(item: Record<string, unknown> | CanvasBounds): CanvasBounds {
  const obj = item as Record<string, unknown>
  const x = Number(obj.x) || 0
  const y = Number(obj.y) || 0
  const w = Math.max(1, Number(obj.w) || 1)
  const h = Math.max(1, Number(obj.h) || 1)
  const rotation = Number(obj.rotation) || 0
  if (rotation === 0) return { x, y, w, h }
  const angle = (rotation * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const pts = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ].map(([dx, dy]) => ({ x: x + dx * cos - dy * sin, y: y + dx * sin + dy * cos }))
  const minX = Math.min(...pts.map((p) => p.x))
  const minY = Math.min(...pts.map((p) => p.y))
  const maxX = Math.max(...pts.map((p) => p.x))
  const maxY = Math.max(...pts.map((p) => p.y))
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export function toObstacleBox(item: Record<string, unknown>): ObstacleBox {
  const bounds = itemAabb(item)
  return typeof item.id === 'string' && item.id ? { ...bounds, id: item.id } : bounds
}

export function boxesOverlap(a: CanvasBounds, b: CanvasBounds, padding = 0): boolean {
  return !(
    a.x + a.w + padding <= b.x
    || b.x + b.w + padding <= a.x
    || a.y + a.h + padding <= b.y
    || b.y + b.h + padding <= a.y
  )
}

export function collectOverlaps(
  rects: readonly CanvasBounds[],
  obstacles: readonly ObstacleBox[],
  dx: number,
  dy: number,
  padding: number,
): { hasOverlap: boolean; overlappedIds: string[] } {
  let hasOverlap = false
  const overlappedIds: string[] = []
  const seen = new Set<string>()
  for (const r of rects) {
    const shifted = dx === 0 && dy === 0 ? r : { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }
    for (const obs of obstacles) {
      if (!boxesOverlap(shifted, obs, padding)) continue
      hasOverlap = true
      if (obs.id && !seen.has(obs.id)) {
        seen.add(obs.id)
        overlappedIds.push(obs.id)
      }
    }
  }
  return { hasOverlap, overlappedIds }
}

export function computeBounds(items: ReadonlyArray<Record<string, unknown> | CanvasBounds>): CanvasBounds | null {
  if (items.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const item of items) {
    const b = itemAabb(item)
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.w)
    maxY = Math.max(maxY, b.y + b.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export function findNearestFreeOffset(
  groupRects: readonly CanvasBounds[],
  obstacles: readonly ObstacleBox[],
  options: { gap?: number; checkIndividual?: boolean } = {},
): FreeOffsetResult {
  if (groupRects.length === 0 || obstacles.length === 0) {
    return { dx: 0, dy: 0, shifted: false, overlappedIds: [] }
  }
  const groupBox = computeBounds(groupRects)!
  const testRects = options.checkIndividual ? groupRects : [groupBox]
  const initial = collectOverlaps(testRects, obstacles, 0, 0, 0)
  if (!initial.hasOverlap) {
    return { dx: 0, dy: 0, shifted: false, overlappedIds: [] }
  }

  const gap = Math.max(0, options.gap ?? 40)
  const isFree = (dx: number, dy: number, pad: number) =>
    !collectOverlaps(testRects, obstacles, dx, dy, pad).hasOverlap
  const maxSteps = Math.min(5000, testRects.length * obstacles.length + 4)

  const candidates: Array<{ dx: number; dy: number }> = []

  // Slide Right (dy = 0)
  {
    let dx = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let maxReq = -Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x + dx, y: r.y, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            maxReq = Math.max(maxReq, obs.x + obs.w + gap - r.x)
          }
        }
      }
      if (!Number.isFinite(maxReq)) break
      const nextDx = Math.ceil(maxReq)
      if (nextDx <= dx) break
      dx = nextDx
    }
    if (dx > 0) candidates.push({ dx, dy: 0 })
  }

  // Slide Down (dx = 0)
  {
    let dy = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let maxReq = -Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x, y: r.y + dy, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            maxReq = Math.max(maxReq, obs.y + obs.h + gap - r.y)
          }
        }
      }
      if (!Number.isFinite(maxReq)) break
      const nextDy = Math.ceil(maxReq)
      if (nextDy <= dy) break
      dy = nextDy
    }
    if (dy > 0) candidates.push({ dx: 0, dy })
  }

  // Slide Left (dy = 0)
  {
    let dx = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let minReq = Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x + dx, y: r.y, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            minReq = Math.min(minReq, obs.x - r.w - gap - r.x)
          }
        }
      }
      if (!Number.isFinite(minReq)) break
      const nextDx = Math.floor(minReq)
      if (nextDx >= dx) break
      dx = nextDx
    }
    if (dx < 0) candidates.push({ dx, dy: 0 })
  }

  // Slide Up (dx = 0)
  {
    let dy = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let minReq = Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x, y: r.y + dy, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            minReq = Math.min(minReq, obs.y - r.h - gap - r.y)
          }
        }
      }
      if (!Number.isFinite(minReq)) break
      const nextDy = Math.floor(minReq)
      if (nextDy >= dy) break
      dy = nextDy
    }
    if (dy < 0) candidates.push({ dx: 0, dy })
  }

  // Global boundary fallbacks around all obstacles
  const allObs = computeBounds(obstacles)!
  candidates.push(
    { dx: Math.ceil(allObs.x + allObs.w + gap - groupBox.x), dy: 0 },
    { dx: Math.ceil(allObs.x + allObs.w + gap - groupBox.x), dy: Math.round(allObs.y - groupBox.y) },
    { dx: 0, dy: Math.ceil(allObs.y + allObs.h + gap - groupBox.y) },
    { dx: Math.round(allObs.x - groupBox.x), dy: Math.ceil(allObs.y + allObs.h + gap - groupBox.y) },
  )

  const validWithGap = candidates.filter((c) => isFree(c.dx, c.dy, gap))
  const pool = validWithGap.length > 0 ? validWithGap : candidates.filter((c) => isFree(c.dx, c.dy, 0))
  let best = pool[0] ?? { dx: Math.ceil(allObs.x + allObs.w + gap - groupBox.x), dy: 0 }
  let bestScore = Infinity
  for (const c of pool) {
    const dist = Math.hypot(c.dx, c.dy)
    const negPenalty = c.dx < 0 || c.dy < 0 ? 1.35 : 1.0
    const diagPenalty = c.dx !== 0 && c.dy !== 0 ? 1.05 : 1.0
    const score = dist * negPenalty * diagPenalty
    if (score < bestScore) {
      bestScore = score
      best = c
    }
  }
  return {
    dx: best.dx,
    dy: best.dy,
    shifted: true,
    overlappedIds: initial.overlappedIds,
  }
}

export function ensurePlacedItemNoOverlap(
  placedRecord: Record<string, unknown>,
  box: Record<string, unknown>,
  obstacles: readonly ObstacleBox[],
): void {
  const placedBox = itemAabb(placedRecord)
  if (!obstacles.some((obs) => boxesOverlap(placedBox, obs))) return
  const boxY = Number(box.y) || 0
  const topAnchored = Number(placedRecord.y) < boxY ? { ...placedBox, y: boxY } : null
  if (topAnchored && !obstacles.some((obs) => boxesOverlap(topAnchored, obs))) {
    placedRecord.y = boxY
    return
  }
  const shift = findNearestFreeOffset([placedBox], obstacles, { gap: 40 })
  if (shift.shifted) {
    placedRecord.x = (Number(placedRecord.x) || 0) + shift.dx
    placedRecord.y = (Number(placedRecord.y) || 0) + shift.dy
  }
}
