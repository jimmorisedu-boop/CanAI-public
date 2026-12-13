import { useSyncExternalStore } from 'react'
import { resolveInkColor } from './inkPalette'

export interface ThemeColors {
  pendingFill: string
  pendingStroke: string
  errorFill: string
  errorStroke: string
  errorText: string
  labelColor: string
  timerColor: string
  spinnerColor: string
  accent: string
  accentHover: string
  accentSoft: string
  dismissBg: string
  dismissBorder: string
  itemBorder: string
  textBg: string
  textBorder: string
  textColor: string
  textOverflowMuted: string
  textOverflowAccent: string
  theme: 'light' | 'dark'
  inkAuto: string
}

const SSR_THEME_COLORS: ThemeColors = {
  pendingFill: '#16181d',
  pendingStroke: 'rgba(255,255,255,0.16)',
  errorFill: 'rgba(255,107,80,0.1)',
  errorStroke: '#ff6b50',
  errorText: '#ff6b50',
  labelColor: '#9ea3ae',
  timerColor: '#626772',
  spinnerColor: '#d33f21',
  accent: '#d33f21',
  accentHover: '#bd3518',
  accentSoft: 'rgba(211,63,33,0.16)',
  dismissBg: '#121316',
  dismissBorder: 'rgba(255,255,255,0.08)',
  itemBorder: 'rgba(255,255,255,0.16)',
  textBg: '#ffffff',
  textBorder: '#e7e4de',
  textColor: '#1a1a1f',
  textOverflowMuted: '#626772',
  textOverflowAccent: '#d33f21',
  theme: 'dark',
  inkAuto: resolveInkColor('auto', 'dark'),
}

let themeColorsSnapshot: ThemeColors | null = null
const themeListeners = new Set<() => void>()
let themeObserver: MutationObserver | null = null

function getThemeColorsSnapshot(): ThemeColors {
  if (typeof document === 'undefined' || typeof getComputedStyle === 'undefined') {
    return SSR_THEME_COLORS
  }
  if (!themeColorsSnapshot) {
    themeColorsSnapshot = resolveThemeColors()
  }
  return themeColorsSnapshot
}

function subscribeThemeColors(listener: () => void): () => void {
  themeListeners.add(listener)
  if (!themeObserver && typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      themeColorsSnapshot = resolveThemeColors()
      for (const cb of themeListeners) cb()
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }
  return () => {
    themeListeners.delete(listener)
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect()
      themeObserver = null
      themeColorsSnapshot = null
    }
  }
}

function detectDocumentTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark'
  const explicit = document.documentElement.getAttribute('data-theme')
  if (explicit === 'light' || explicit === 'dark') return explicit
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }
  return 'dark'
}

export function useThemeColors(): ThemeColors {
  return useSyncExternalStore(subscribeThemeColors, getThemeColorsSnapshot, () => SSR_THEME_COLORS)
}

export function useCanvasTheme(): 'light' | 'dark' {
  return useThemeColors().theme
}

export function resolveThemeColors(): ThemeColors {
  if (typeof document === 'undefined' || typeof getComputedStyle === 'undefined') {
    return SSR_THEME_COLORS
  }
  const theme = detectDocumentTheme()
  const s = getComputedStyle(document.documentElement)
  const get = (v: string) => s.getPropertyValue(v).trim()
  return {
    pendingFill: get('--surface-2') || '#16181d',
    pendingStroke: get('--border-strong') || 'rgba(255,255,255,0.16)',
    errorFill: get('--danger-soft') || 'rgba(255,107,80,0.1)',
    errorStroke: get('--danger') || '#ff6b50',
    errorText: get('--danger') || '#ff6b50',
    labelColor: get('--text-2') || '#9ea3ae',
    timerColor: get('--text-3') || '#626772',
    spinnerColor: get('--accent') || '#d33f21',
    accent: get('--accent') || '#d33f21',
    accentHover: get('--accent-hover') || '#bd3518',
    accentSoft: get('--accent-soft') || 'rgba(211,63,33,0.16)',
    dismissBg: get('--surface-solid') || '#121316',
    dismissBorder: get('--border') || 'rgba(255,255,255,0.08)',
    itemBorder: get('--border-strong') || 'rgba(255,255,255,0.16)',
    textBg: get('--surface') || '#ffffff',
    textBorder: get('--border-strong') || '#e7e4de',
    textColor: get('--text') || '#1a1a1f',
    textOverflowMuted: get('--text-3') || '#626772',
    textOverflowAccent: get('--accent') || '#d33f21',
    theme,
    inkAuto: resolveInkColor('auto', theme),
  }
}
