import { useEffect, useState, useSyncExternalStore } from 'react'
import { SEASONAL_NEWYEAR_ENABLED } from './seasonalConfig'

export type ShaderSurfaceKind = 'gallery' | 'canvas' | 'prompt-accent' | 'loading'

export interface ShaderPreferences {
  enabled: boolean
}

export interface ShaderEnvironment {
  webGpu: boolean
  reducedMotion: boolean
}

export const SHADER_STORAGE_KEY = 'canai:newyear-fx'

export const DEFAULT_SHADER_PREFERENCES: ShaderPreferences = {
  enabled: true,
}

export function parseShaderPreferences(raw: string | null): ShaderPreferences {
  if (!raw) return { ...DEFAULT_SHADER_PREFERENCES }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_SHADER_PREFERENCES }
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_SHADER_PREFERENCES.enabled,
    }
  } catch {
    return { ...DEFAULT_SHADER_PREFERENCES }
  }
}

function readStoredPreferences(): ShaderPreferences {
  if (typeof window === 'undefined') return { ...DEFAULT_SHADER_PREFERENCES }
  try {
    return parseShaderPreferences(window.localStorage.getItem(SHADER_STORAGE_KEY))
  } catch {
    return { ...DEFAULT_SHADER_PREFERENCES }
  }
}

function writeStoredPreferences(prefs: ShaderPreferences): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(SHADER_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

let cachedPreferences: ShaderPreferences | null = null
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

export function getShaderPreferences(): ShaderPreferences {
  if (!cachedPreferences) {
    cachedPreferences = readStoredPreferences()
  }
  return cachedPreferences
}

export function subscribeShaderPreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setShaderPreferences(next: ShaderPreferences): void {
  cachedPreferences = { enabled: Boolean(next.enabled) }
  writeStoredPreferences(cachedPreferences)
  emitChange()
}

export function toggleShaderPreferences(): void {
  setShaderPreferences({ enabled: !getShaderPreferences().enabled })
}

export function resetShaderPreferencesForTest(): void {
  cachedPreferences = null
  listeners.clear()
}

export function useShaderPreferences(): ShaderPreferences {
  return useSyncExternalStore(
    subscribeShaderPreferences,
    getShaderPreferences,
    () => DEFAULT_SHADER_PREFERENCES,
  )
}

export function detectWebGpu(): boolean {
  if (typeof navigator === 'undefined') return false
  return 'gpu' in navigator && Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
}

export function detectReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function shouldRenderShaders(
  prefs: ShaderPreferences,
  env: ShaderEnvironment,
  featureEnabled = SEASONAL_NEWYEAR_ENABLED,
): boolean {
  return featureEnabled && prefs.enabled && env.webGpu && !env.reducedMotion
}

export function useShaderEnvironment(): ShaderEnvironment {
  const [env, setEnv] = useState<ShaderEnvironment>({
    webGpu: false,
    reducedMotion: false,
  })

  useEffect(() => {
    setEnv({
      webGpu: detectWebGpu(),
      reducedMotion: detectReducedMotion(),
    })
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => {
      setEnv({
        webGpu: detectWebGpu(),
        reducedMotion: media.matches,
      })
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  return env
}

export interface FestivePalette {
  night: string
  pine: string
  crimson: string
  ruby: string
  gold: string
  warmLight: string
  snow: string
}

export function festivePalette(theme: 'dark' | 'light'): FestivePalette {
  if (theme === 'light') {
    return {
      night: '#e8f0ec',
      pine: '#196e4c',
      crimson: '#c4282f',
      ruby: '#dc3545',
      gold: '#d99316',
      warmLight: '#ffe299',
      snow: '#6f8aa6',
    }
  }
  return {
    night: '#0b1c15',
    pine: '#0f4d36',
    crimson: '#b81d24',
    ruby: '#e63946',
    gold: '#ffbe3d',
    warmLight: '#fff0c2',
    snow: '#ffffff',
  }
}

const SURFACE_OPACITY: Record<ShaderSurfaceKind, { dark: number; light: number; activeDark?: number; activeLight?: number }> = {
  gallery: { dark: 0.85, light: 0.68 },
  canvas: { dark: 0.55, light: 0.42, activeDark: 0.72, activeLight: 0.58 },
  'prompt-accent': { dark: 0.68, light: 0.56, activeDark: 0.88, activeLight: 0.76 },
  loading: { dark: 0.9, light: 0.85 },
}

export function surfaceOpacity(
  surface: ShaderSurfaceKind,
  theme: 'dark' | 'light',
  active = false,
): number {
  const spec = SURFACE_OPACITY[surface]
  const raw = active
    ? theme === 'light'
      ? (spec.activeLight ?? spec.light)
      : (spec.activeDark ?? spec.dark)
    : theme === 'light'
      ? spec.light
      : spec.dark
  return Math.max(0.05, Math.min(0.95, raw))
}
