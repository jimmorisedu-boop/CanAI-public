import { INK_MAX_SAMPLES, INK_MAX_SIZE } from './inkPalette'
import type { CanvasItem, InkColor, InkTool } from './types'

export interface InkSample {
  x: number
  y: number
  pressure: number
  t?: number
}

export interface DecodedInkPoint {
  x: number
  y: number
  pressure: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

/**
 * Compute simulated pressure from pointer velocity when real stylus pressure is absent.
 * Faster strokes slightly narrow; slower careful strokes widen naturally.
 */
function simulatedPressure(prev: InkSample, next: InkSample): number {
  const dist = Math.hypot(next.x - prev.x, next.y - prev.y)
  const dt = next.t !== undefined && prev.t !== undefined ? Math.max(4, next.t - prev.t) : 16
  const speed = dist / dt
  const target = clamp(0.76 - speed * 0.16, 0.25, 0.85)
  return clamp(prev.pressure * 0.6 + target * 0.4, 0.15, 0.95)
}

export function normalizeSamplePressure(
  rawPressure: number | undefined,
  pointerType: string | undefined,
  prev: InkSample | undefined,
  nextPos: { x: number; y: number; t?: number },
): number {
  if (pointerType === 'pen' && typeof rawPressure === 'number' && Number.isFinite(rawPressure) && rawPressure > 0) {
    return clamp(rawPressure, 0.05, 1)
  }
  if (!prev) return 0.55
  return simulatedPressure(prev, { x: nextPos.x, y: nextPos.y, pressure: prev.pressure, t: nextPos.t })
}

export function appendInkSample(
  samples: readonly InkSample[],
  next: InkSample,
  minDistanceWorld: number,
  straightLine: boolean,
): InkSample[] {
  if (!Number.isFinite(next.x) || !Number.isFinite(next.y)) return [...samples]
  const pressure = Number.isFinite(next.pressure) ? clamp(next.pressure, 0.05, 1) : 0.55
  const cleanNext: InkSample = { x: next.x, y: next.y, pressure, ...(next.t !== undefined ? { t: next.t } : {}) }

  if (samples.length === 0) return [cleanNext]
  if (straightLine) {
    const first = samples[0]!
    return [first, { ...cleanNext, pressure: first.pressure }]
  }

  const last = samples[samples.length - 1]!
  const dist = Math.hypot(cleanNext.x - last.x, cleanNext.y - last.y)
  if (dist < Math.max(0.25, minDistanceWorld)) return [...samples]

  if (samples.length >= INK_MAX_SAMPLES) {
    return [...samples.slice(0, samples.length - 1), cleanNext]
  }
  return [...samples, cleanNext]
}

function perpendicularDistance(p: InkSample, a: InkSample, b: InkSample): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq <= 1e-12) return Math.hypot(p.x - a.x, p.y - a.y)
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1)
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

function simplifyRdp(samples: readonly InkSample[], epsilon: number): InkSample[] {
  if (samples.length <= 2) return [...samples]
  let maxDist = 0
  let index = 0
  const first = samples[0]!
  const last = samples[samples.length - 1]!
  for (let i = 1; i < samples.length - 1; i += 1) {
    const d = perpendicularDistance(samples[i]!, first, last)
    if (d > maxDist) {
      maxDist = d
      index = i
    }
  }
  if (maxDist > epsilon) {
    const left = simplifyRdp(samples.slice(0, index + 1), epsilon)
    const right = simplifyRdp(samples.slice(index), epsilon)
    return [...left.slice(0, -1), ...right]
  }
  return [first, last]
}

function decimateToMax(samples: readonly InkSample[], maxCount: number): InkSample[] {
  if (samples.length <= maxCount) return [...samples]
  const out: InkSample[] = [samples[0]!]
  const step = (samples.length - 1) / (maxCount - 1)
  for (let i = 1; i < maxCount - 1; i += 1) {
    out.push(samples[Math.round(i * step)]!)
  }
  out.push(samples[samples.length - 1]!)
  return out
}

export function finalizeInkItem(
  samples: readonly InkSample[],
  style: { tool: InkTool; color: InkColor; size: number; opacity: number },
): Omit<CanvasItem, 'id'> | null {
  const finiteSamples = samples.filter((s) => Number.isFinite(s.x) && Number.isFinite(s.y))
  if (finiteSamples.length === 0) return null

  const size = clamp(style.size, 0.5, INK_MAX_SIZE)
  const opacity = clamp(style.opacity, 0.05, 1)
  const epsilon = Math.max(0.15, size * 0.08)
  let simplified = simplifyRdp(finiteSamples, epsilon)
  if (simplified.length > INK_MAX_SAMPLES) {
    simplified = decimateToMax(simplified, INK_MAX_SAMPLES)
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const s of simplified) {
    if (s.x < minX) minX = s.x
    if (s.y < minY) minY = s.y
    if (s.x > maxX) maxX = s.x
    if (s.y > maxY) maxY = s.y
  }

  const pad = Math.max(4, size * 0.75)
  const boxX = Math.round((minX - pad) * 100) / 100
  const boxY = Math.round((minY - pad) * 100) / 100
  const w = Math.max(Math.max(8, size * 1.5), Math.round((maxX - minX + pad * 2) * 100) / 100)
  const h = Math.max(Math.max(8, size * 1.5), Math.round((maxY - minY + pad * 2) * 100) / 100)

  const points: number[] = []
  for (const s of simplified) {
    const nx = clamp(round4((s.x - boxX) / w), 0, 1)
    const ny = clamp(round4((s.y - boxY) / h), 0, 1)
    const p = clamp(round3(Number.isFinite(s.pressure) ? s.pressure : 0.55), 0, 1)
    points.push(nx, ny, p)
  }

  return {
    kind: 'ink',
    x: boxX,
    y: boxY,
    w,
    h,
    ink: {
      tool: style.tool,
      color: style.color,
      size: Math.round(size * 100) / 100,
      opacity: Math.round(opacity * 1000) / 1000,
      points,
    },
  }
}

export function decodeInkPoints(
  item: Pick<CanvasItem, 'w' | 'h' | 'ink'>,
  offsetX = 0,
  offsetY = 0,
): DecodedInkPoint[] {
  const pts = item.ink?.points
  if (!pts || pts.length < 3) return []
  const out: DecodedInkPoint[] = []
  for (let i = 0; i + 2 < pts.length; i += 3) {
    out.push({
      x: offsetX + pts[i]! * item.w,
      y: offsetY + pts[i + 1]! * item.h,
      pressure: clamp(pts[i + 2]!, 0, 1),
    })
  }
  return out
}

function subdivideSmooth(points: readonly DecodedInkPoint[]): DecodedInkPoint[] {
  if (points.length <= 2) return [...points]
  const out: DecodedInkPoint[] = [points[0]!]
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!
    const b = points[i + 1]!
    if (i > 0) {
      out.push({
        x: (a.x + b.x) * 0.5,
        y: (a.y + b.y) * 0.5,
        pressure: (a.pressure + b.pressure) * 0.5,
      })
    }
    if (i < points.length - 2) {
      const c = points[i + 2]!
      out.push({
        x: 0.25 * a.x + 0.5 * b.x + 0.25 * c.x,
        y: 0.25 * a.y + 0.5 * b.y + 0.25 * c.y,
        pressure: 0.25 * a.pressure + 0.5 * b.pressure + 0.25 * c.pressure,
      })
    }
  }
  out.push(points[points.length - 1]!)
  return out
}

export function buildPenOutlinePoints(
  points: readonly DecodedInkPoint[],
  size: number,
): number[] {
  if (points.length === 0) return []
  const baseHalf = Math.max(0.5, size * 0.5)

  // Single dot -> smooth circle polygon
  if (points.length === 1 || (points.length === 2 && Math.hypot(points[1]!.x - points[0]!.x, points[1]!.y - points[0]!.y) < 0.5)) {
    const p = points[0]!
    const r = baseHalf * (0.65 + 0.45 * p.pressure)
    const poly: number[] = []
    const steps = 12
    for (let i = 0; i < steps; i += 1) {
      const angle = (i / steps) * Math.PI * 2
      poly.push(p.x + Math.cos(angle) * r, p.y + Math.sin(angle) * r)
    }
    return poly
  }

  const smooth = subdivideSmooth(points)
  const n = smooth.length
  const left: Array<{ x: number; y: number }> = []
  const right: Array<{ x: number; y: number }> = []

  const radiusAt = (idx: number, p: number): number => {
    const startTaper = idx === 0 ? 0.65 : idx === 1 ? 0.85 : 1
    const endTaper = idx === n - 1 ? 0.55 : idx === n - 2 ? 0.8 : 1
    const taper = Math.min(startTaper, endTaper)
    return baseHalf * (0.55 + 0.65 * p) * taper
  }

  for (let i = 0; i < n; i += 1) {
    const curr = smooth[i]!
    const prev = smooth[Math.max(0, i - 1)]!
    const next = smooth[Math.min(n - 1, i + 1)]!
    let tx = next.x - prev.x
    let ty = next.y - prev.y
    const len = Math.hypot(tx, ty)
    if (len > 1e-6) {
      tx /= len
      ty /= len
    } else {
      tx = 1
      ty = 0
    }
    const nx = -ty
    const ny = tx
    const r = radiusAt(i, curr.pressure)
    left.push({ x: curr.x + nx * r, y: curr.y + ny * r })
    right.push({ x: curr.x - nx * r, y: curr.y - ny * r })
  }

  const polygon: number[] = []
  // Start rounded cap
  const start = smooth[0]!
  const startNext = smooth[1]!
  const startAngle = Math.atan2(start.y - startNext.y, start.x - startNext.x)
  const rStart = radiusAt(0, start.pressure)
  for (let i = 1; i <= 4; i += 1) {
    const a = startAngle - Math.PI * 0.5 + (i / 5) * Math.PI
    polygon.push(start.x + Math.cos(a) * rStart, start.y + Math.sin(a) * rStart)
  }

  for (const pt of left) polygon.push(pt.x, pt.y)

  // End rounded cap
  const end = smooth[n - 1]!
  const endPrev = smooth[n - 2]!
  const endAngle = Math.atan2(end.y - endPrev.y, end.x - endPrev.x)
  const rEnd = radiusAt(n - 1, end.pressure)
  for (let i = 1; i <= 4; i += 1) {
    const a = endAngle - Math.PI * 0.5 + (i / 5) * Math.PI
    polygon.push(end.x + Math.cos(a) * rEnd, end.y + Math.sin(a) * rEnd)
  }

  for (let i = right.length - 1; i >= 0; i -= 1) {
    polygon.push(right[i]!.x, right[i]!.y)
  }

  return polygon
}

export function outlineToSvgPath(flatPolygon: readonly number[]): string {
  if (flatPolygon.length < 6) return ''
  const parts: string[] = [`M ${flatPolygon[0]!.toFixed(2)} ${flatPolygon[1]!.toFixed(2)}`]
  for (let i = 2; i + 1 < flatPolygon.length; i += 2) {
    parts.push(`L ${flatPolygon[i]!.toFixed(2)} ${flatPolygon[i + 1]!.toFixed(2)}`)
  }
  parts.push('Z')
  return parts.join(' ')
}

export function centerlineToSvgPath(points: readonly { x: number; y: number }[]): string {
  if (points.length === 0) return ''
  if (points.length === 1) {
    const p = points[0]!
    return `M ${p.x.toFixed(2)} ${p.y.toFixed(2)} L ${(p.x + 0.01).toFixed(2)} ${p.y.toFixed(2)}`
  }
  if (points.length === 2) {
    const a = points[0]!
    const b = points[1]!
    return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} L ${b.x.toFixed(2)} ${b.y.toFixed(2)}`
  }
  const parts: string[] = [`M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`]
  for (let i = 1; i < points.length - 1; i += 1) {
    const curr = points[i]!
    const next = points[i + 1]!
    const mx = (curr.x + next.x) * 0.5
    const my = (curr.y + next.y) * 0.5
    parts.push(`Q ${curr.x.toFixed(2)} ${curr.y.toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`)
  }
  const last = points[points.length - 1]!
  parts.push(`L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`)
  return parts.join(' ')
}

export function scaleInkSizeForTransform(currentSize: number, scaleX: number, scaleY: number): number {
  const safeScale = Math.sqrt(Math.max(0.01, Math.abs(scaleX) * Math.abs(scaleY)))
  return Math.round(clamp(currentSize * safeScale, 0.5, INK_MAX_SIZE) * 100) / 100
}
