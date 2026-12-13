import React from 'react'
import { useT } from '../../i18n/context'
import type { ContextMeterReading } from './contextMeterModel'

export interface AssistantContextMeterProps {
  reading: ContextMeterReading
  compacting?: boolean
  onCompact?: () => void
}

export function AssistantContextMeter({ reading, compacting = false, onCompact }: AssistantContextMeterProps) {
  const t = useT()
  const radius = 6.2
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - reading.percentUsed / 100)
  const title = `${t('Context')}: ${reading.percentUsed}% (~${reading.usedTokens.toLocaleString()} / ${reading.windowTokens.toLocaleString()})`

  return (
    <div className={`codex-context-meter is-${reading.level}`}>
      <button
        type="button"
        className="codex-context-ring-btn"
        title={onCompact ? `${title} · ${t('Compact memory')}` : title}
        aria-label={onCompact ? `${title}. ${t('Compact memory')}` : title}
        disabled={!onCompact || compacting}
        onClick={onCompact}
      >
        <svg className="codex-context-svg" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
          <circle
            cx="8"
            cy="8"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 8 8)"
          />
        </svg>
        <span className="codex-context-pct">{reading.percentUsed}%</span>
      </button>
      {onCompact && reading.compactRecommended && (
        <button
          type="button"
          className="codex-context-compact-btn"
          disabled={compacting}
          onClick={onCompact}
        >
          {compacting ? t('Compacting…') : t('Compact memory')}
        </button>
      )}
    </div>
  )
}
