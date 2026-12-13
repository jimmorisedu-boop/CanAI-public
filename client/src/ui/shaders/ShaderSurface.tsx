import { Component, Suspense, lazy, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { getGenerationTasks, subscribeGenerationTasks } from '../../spaces/canvas/generationRegistry'
import { useCanvasTheme } from '../../spaces/canvas/konva/canvasTheme'
import { SEASONAL_NEWYEAR_ENABLED } from './seasonalConfig'
import {
  shouldRenderShaders,
  surfaceOpacity,
  useShaderEnvironment,
  useShaderPreferences,
  type ShaderSurfaceKind,
} from './shaderPreferences'

const LazyShaderScene = lazy(() => import('./ShaderScene'))

const GARLAND_BULB_COLORS = [
  '#ffbe3d', // warm gold
  '#e63946', // holly red
  '#2ca86e', // evergreen
  '#fff0c2', // warm champagne
] as const

const GARLAND_SCALLOP_PATH = Array.from({ length: 12 }, (_, index) => {
  const start = index * 120
  return `Q ${start + 60} 28 ${start + 120} 2`
}).join(' ')

const GARLAND_BULBS = Array.from({ length: 23 }, (_, index) => {
  const step = index + 1 // x = 60, 120, 180, ..., 1380 across 1440
  const isTrough = step % 2 === 1
  return {
    leftPct: ((step * 60) / 1440) * 100,
    topPx: isTrough ? 16 : 5,
    color: GARLAND_BULB_COLORS[index % GARLAND_BULB_COLORS.length]!,
    delaySec: ((index * 0.37) % 2.4).toFixed(2),
  }
})

function ChristmasGarland() {
  return (
    <div className="christmas-garland" aria-hidden="true">
      <svg
        className="christmas-garland-wire"
        viewBox="0 0 1440 32"
        preserveAspectRatio="none"
      >
        <path
          d={`M 0 2 ${GARLAND_SCALLOP_PATH}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
      {GARLAND_BULBS.map((bulb, index) => (
        <span
          key={index}
          className="christmas-bulb"
          style={
            {
              left: `${bulb.leftPct.toFixed(3)}%`,
              top: `${bulb.topPx}px`,
              '--bulb-color': bulb.color,
              animationDelay: `${bulb.delaySec}s`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  )
}

class ShaderErrorBoundary extends Component<
  { children: ReactNode; onError?: () => void },
  { hasError: boolean }
> {
  state = { hasError: false }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }

  componentDidCatch(): void {
    this.props.onError?.()
  }

  render() {
    if (this.state.hasError) return null
    return this.props.children
  }
}

function useSeasonalActive(disabled = false): boolean {
  const prefs = useShaderPreferences()
  const env = useShaderEnvironment()
  if (typeof window === 'undefined' || disabled || !SEASONAL_NEWYEAR_ENABLED) return false
  return shouldRenderShaders(prefs, env)
}

export function ShaderSurface({
  surface,
  theme,
  active = false,
  disabled = false,
  className = '',
}: {
  surface: ShaderSurfaceKind
  theme: 'dark' | 'light'
  active?: boolean
  disabled?: boolean
  className?: string
}) {
  const enabled = useSeasonalActive(disabled)
  const [unavailable, setUnavailable] = useState(false)

  if (!enabled || unavailable) {
    return null
  }

  const opacity = surfaceOpacity(surface, theme, active)

  return (
    <>
      <div
        className={`shader-surface ${className}`.trim()}
        aria-hidden="true"
        style={{ opacity }}
      >
        <ShaderErrorBoundary onError={() => setUnavailable(true)}>
          <Suspense fallback={null}>
            <LazyShaderScene
              surface={surface}
              theme={theme}
              active={active}
              className="shader-canvas-host"
              onUnavailable={() => setUnavailable(true)}
            />
          </Suspense>
        </ShaderErrorBoundary>
      </div>
      {surface === 'gallery' && <ChristmasGarland />}
    </>
  )
}

export function GallerySeasonalBackdrop({ theme }: { theme: 'dark' | 'light' | 'system' }) {
  const enabled = useSeasonalActive()
  if (!enabled) return null
  const resolved: 'dark' | 'light' = theme === 'light' ? 'light' : 'dark'
  return (
    <div className="gallery-shader-host" aria-hidden="true">
      <ShaderSurface surface="gallery" theme={resolved} className="shader-gallery-backdrop" />
    </div>
  )
}

export function CanvasSeasonalBackdrop({
  visible,
  theme,
  active,
}: {
  visible: boolean
  theme: 'dark' | 'light'
  active: boolean
}) {
  const enabled = useSeasonalActive(!visible)
  if (!enabled) return null
  return (
    <ShaderSurface
      surface="canvas"
      theme={theme}
      active={active}
      className="shader-canvas-backdrop"
    />
  )
}

export function PromptBarSeasonalAccent({
  active,
  focused,
}: {
  active: boolean
  focused: boolean
}) {
  const enabled = useSeasonalActive()
  const canvasTheme = useCanvasTheme()
  const generationTasks = useSyncExternalStore(
    subscribeGenerationTasks,
    getGenerationTasks,
    getGenerationTasks,
  )
  if (!enabled) return null
  const hasRunningGeneration = generationTasks.some(
    (task) => task.state === 'queued' || task.state === 'running',
  )
  const isActive = active || hasRunningGeneration
  if (!isActive && !focused) return null

  return (
    <div
      className={`shader-prompt-frame${isActive ? ' is-active' : ' is-focused'}`}
      aria-hidden="true"
    >
      <ShaderSurface
        surface="prompt-accent"
        theme={canvasTheme}
        active={isActive}
        className="shader-prompt-accent"
      />
    </div>
  )
}

export function BoardLoadingShader({ theme }: { theme?: 'dark' | 'light' }) {
  const enabled = useSeasonalActive()
  const canvasTheme = useCanvasTheme()
  if (!enabled) return null
  return (
    <div className="shader-loading-orb" aria-hidden="true">
      <ShaderSurface
        surface="loading"
        theme={theme ?? canvasTheme}
        active
        className="shader-loading-canvas"
      />
    </div>
  )
}
