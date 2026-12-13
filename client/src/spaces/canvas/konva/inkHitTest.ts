import { decodeInkPoints } from './inkEngine'
import type { CanvasItem } from './types'

export interface Point2D {
  x: number
  y: number
}

export function pointToSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

function orientation(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

function onSegment(ax: number, ay: number, bx: number, by: number, px: number, py: number): boolean {
  return (
    px >= Math.min(ax, bx) - 1e-9 &&
    px <= Math.max(ax, bx) + 1e-9 &&
    py >= Math.min(ay, by) - 1e-9 &&
    py <= Math.max(ay, by) + 1e-9
  )
}

function segmentsIntersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const o1 = orientation(ax, ay, bx, by, cx, cy)
  const o2 = orientation(ax, ay, bx, by, dx, dy)
  const o3 = orientation(cx, cy, dx, dy, ax, ay)
  const o4 = orientation(cx, cy, dx, dy, bx, by)

  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return true
  }
  if (Math.abs(o1) < 1e-9 && onSegment(ax, ay, bx, by, cx, cy)) return true
  if (Math.abs(o2) < 1e-9 && onSegment(ax, ay, bx, by, dx, dy)) return true
  if (Math.abs(o3) < 1e-9 && onSegment(cx, cy, dx, dy, ax, ay)) return true
  if (Math.abs(o4) < 1e-9 && onSegment(cx, cy, dx, dy, bx, by)) return true
  return false
}

export function segmentToSegmentDistance(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): number {
  if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0
  return Math.min(
    pointToSegmentDistance(ax, ay, cx, cy, dx, dy),
    pointToSegmentDistance(bx, by, cx, cy, dx, dy),
    pointToSegmentDistance(cx, cy, ax, ay, bx, by),
    pointToSegmentDistance(dx, dy, ax, ay, bx, by),
  )
}

function toItemLocalPoint(item: Pick<CanvasItem, 'x' | 'y' | 'w' | 'h' | 'rotation'>, world: Point2D): Point2D {
  const dx = world.x - item.x
  const dy = world.y - item.y
  const deg = item.rotation ?? 0
  if (!deg) return { x: dx, y: dy }
  const rad = (-deg * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos }
}

export function hitTestInkItem(
  item: Pick<CanvasItem, 'kind' | 'x' | 'y' | 'w' | 'h' | 'rotation' | 'ink'>,
  worldPoint: Point2D,
  toleranceWorld: number,
): boolean {
  if (item.kind !== 'ink' || !item.ink) return false
  const threshold = Math.max(toleranceWorld, item.ink.size * 0.55)
  const local = toItemLocalPoint(item, worldPoint)
  if (
    local.x < -threshold ||
    local.x > item.w + threshold ||
    local.y < -threshold ||
    local.y > item.h + threshold
  ) {
    return false
  }
  const pts = decodeInkPoints(item, 0, 0)
  if (pts.length === 0) return false
  if (pts.length === 1) {
    return Math.hypot(local.x - pts[0]!.x, local.y - pts[0]!.y) <= threshold
  }
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!
    const b = pts[i + 1]!
    if (pointToSegmentDistance(local.x, local.y, a.x, a.y, b.x, b.y) <= threshold) {
      return true
    }
  }
  return false
}

export function segmentHitsInkItem(
  item: Pick<CanvasItem, 'kind' | 'x' | 'y' | 'w' | 'h' | 'rotation' | 'ink'>,
  segA: Point2D,
  segB: Point2D,
  eraserRadiusWorld: number,
): boolean {
  if (item.kind !== 'ink' || !item.ink) return false
  const threshold = Math.max(0.5, eraserRadiusWorld + item.ink.size * 0.5)
  const localA = toItemLocalPoint(item, segA)
  const localB = toItemLocalPoint(item, segB)
  const minX = Math.min(localA.x, localB.x) - threshold
  const maxX = Math.max(localA.x, localB.x) + threshold
  const minY = Math.min(localA.y, localB.y) - threshold
  const maxY = Math.max(localA.y, localB.y) + threshold
  if (maxX < 0 || minX > item.w || maxY < 0 || minY > item.h) return false

  const pts = decodeInkPoints(item, 0, 0)
  if (pts.length === 0) return false
  if (pts.length === 1) {
    return pointToSegmentDistance(pts[0]!.x, pts[0]!.y, localA.x, localA.y, localB.x, localB.y) <= threshold
  }
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!
    const b = pts[i + 1]!
    if (segmentToSegmentDistance(localA.x, localA.y, localB.x, localB.y, a.x, a.y, b.x, b.y) <= threshold) {
      return true
    }
  }
  return false
}
