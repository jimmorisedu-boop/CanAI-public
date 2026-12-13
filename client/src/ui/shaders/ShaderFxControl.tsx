import { useT } from '../../i18n/context.js'
import { SEASONAL_NEWYEAR_ENABLED } from './seasonalConfig'
import {
  toggleShaderPreferences,
  useShaderEnvironment,
  useShaderPreferences,
} from './shaderPreferences'

function IconSnowflake({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 2.5v19M3.77 7.25l16.46 9.5M20.23 7.25l-16.46 9.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <path
        d="M9.5 4.8L12 7l2.5-2.2M9.5 19.2L12 17l2.5 2.2M5.5 11.1l2.8-1-.3-2.9M18.5 12.9l-2.8 1 .3 2.9M18.5 11.1l-2.8-1 .3-2.9M5.5 12.9l2.8 1-.3 2.9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function ShaderFxControl() {
  const t = useT()
  const prefs = useShaderPreferences()
  const env = useShaderEnvironment()

  if (!SEASONAL_NEWYEAR_ENABLED || !env.webGpu || env.reducedMotion) {
    return null
  }

  const label = prefs.enabled ? t('Disable New Year theme') : t('Enable New Year theme')

  return (
    <button
      type="button"
      className={`tab shader-fx-btn icon-btn${prefs.enabled ? ' is-active' : ''}`}
      aria-pressed={prefs.enabled}
      aria-label={label}
      title={label}
      onClick={() => toggleShaderPreferences()}
    >
      <IconSnowflake size={18} />
      {prefs.enabled && <span className="shader-fx-dot" aria-hidden="true" />}
    </button>
  )
}
