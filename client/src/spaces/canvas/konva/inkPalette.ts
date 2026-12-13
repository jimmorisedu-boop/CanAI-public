import type { CanvasInkData, InkColor, InkTool } from './types'

export interface InkSwatch {
  id: InkColor
  label: string
}

export const INK_SWATCHES: readonly InkSwatch[] = [
  { id: 'auto', label: 'Auto ink' },
  { id: '#e0554e', label: 'Red' },
  { id: '#2b6fe0', label: 'Blue' },
  { id: '#2f8f6f', label: 'Green' },
  { id: '#f5c842', label: 'Yellow' },
  { id: '#8b5cf6', label: 'Violet' },
  { id: '#ffffff', label: 'White' },
]

export const INK_PEN_SIZES = [2.5, 4.5, 8, 14] as const
export const INK_HIGHLIGHTER_SIZES = [14, 22, 34, 52] as const
export const INK_HIGHLIGHTER_OPACITY = 0.35
export const INK_MAX_SAMPLES = 2000
export const INK_MAX_SIZE = 500
export const INK_AUTO_LIGHT = '#1c1d22'
export const INK_AUTO_DARK = '#f2f1ed'

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const INK_PREFS_KEY = 'canai:ink-prefs'

export function resolveInkColor(color: InkColor, theme: 'light' | 'dark'): string {
  if (color === 'auto') return theme === 'dark' ? INK_AUTO_DARK : INK_AUTO_LIGHT
  return HEX_COLOR_RE.test(color) ? color : (theme === 'dark' ? INK_AUTO_DARK : INK_AUTO_LIGHT)
}

export function inkSizesForTool(tool: InkTool): readonly number[] {
  return tool === 'highlighter' ? INK_HIGHLIGHTER_SIZES : INK_PEN_SIZES
}

export function worldStrokeSize(screenSize: number, cameraScale: number): number {
  const safeScale = Number.isFinite(cameraScale) ? Math.max(0.05, cameraScale) : 1
  const raw = screenSize / safeScale
  return Math.min(400, Math.max(0.5, Math.round(raw * 100) / 100))
}

export function isValidCanvasInkData(value: unknown): value is CanvasInkData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (raw.tool !== 'pen' && raw.tool !== 'highlighter') return false
  if (raw.color !== 'auto' && (typeof raw.color !== 'string' || !HEX_COLOR_RE.test(raw.color))) return false
  if (typeof raw.size !== 'number' || !Number.isFinite(raw.size) || raw.size <= 0 || raw.size > INK_MAX_SIZE) {
    return false
  }
  if (typeof raw.opacity !== 'number' || !Number.isFinite(raw.opacity) || raw.opacity <= 0 || raw.opacity > 1) {
    return false
  }
  if (!Array.isArray(raw.points)) return false
  if (raw.points.length < 3 || raw.points.length > INK_MAX_SAMPLES * 3 || raw.points.length % 3 !== 0) {
    return false
  }
  for (let i = 0; i < raw.points.length; i += 3) {
    const nx = raw.points[i]
    const ny = raw.points[i + 1]
    const p = raw.points[i + 2]
    if (
      typeof nx !== 'number' || !Number.isFinite(nx) || nx < -0.1 || nx > 1.1 ||
      typeof ny !== 'number' || !Number.isFinite(ny) || ny < -0.1 || ny > 1.1 ||
      typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1
    ) {
      return false
    }
  }
  return true
}

export function cloneInkData(ink: CanvasInkData): CanvasInkData {
  return {
    tool: ink.tool,
    color: ink.color,
    size: ink.size,
    opacity: ink.opacity,
    points: [...ink.points],
  }
}

export interface InkToolPref {
  color: InkColor
  sizeIndex: number
}

export interface InkPrefs {
  pen: InkToolPref
  highlighter: InkToolPref
}

const DEFAULT_INK_PREFS: InkPrefs = {
  pen: { color: 'auto', sizeIndex: 1 },
  highlighter: { color: '#f5c842', sizeIndex: 1 },
}

function sanitizeToolPref(raw: unknown, fallback: InkToolPref, maxSizes: number): InkToolPref {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback }
  const entry = raw as Record<string, unknown>
  const color = entry.color === 'auto' || (typeof entry.color === 'string' && HEX_COLOR_RE.test(entry.color))
    ? entry.color
    : fallback.color
  const rawIdx = typeof entry.sizeIndex === 'number' && Number.isInteger(entry.sizeIndex)
    ? entry.sizeIndex
    : fallback.sizeIndex
  const sizeIndex = Math.max(0, Math.min(maxSizes - 1, rawIdx))
  return { color, sizeIndex }
}

export function readInkPrefs(): InkPrefs {
  try {
    if (typeof localStorage === 'undefined') {
      return { pen: { ...DEFAULT_INK_PREFS.pen }, highlighter: { ...DEFAULT_INK_PREFS.highlighter } }
    }
    const raw = localStorage.getItem(INK_PREFS_KEY)
    if (!raw) return { pen: { ...DEFAULT_INK_PREFS.pen }, highlighter: { ...DEFAULT_INK_PREFS.highlighter } }
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      pen: sanitizeToolPref(parsed.pen, DEFAULT_INK_PREFS.pen, INK_PEN_SIZES.length),
      highlighter: sanitizeToolPref(parsed.highlighter, DEFAULT_INK_PREFS.highlighter, INK_HIGHLIGHTER_SIZES.length),
    }
  } catch {
    return { pen: { ...DEFAULT_INK_PREFS.pen }, highlighter: { ...DEFAULT_INK_PREFS.highlighter } }
  }
}

export function writeInkPrefs(prefs: InkPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(INK_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore quota or restricted storage errors.
  }
}
