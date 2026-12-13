import React from 'react'
import { useLocale, useT } from '../../i18n/context'
import { PLURAL_UNITS, formatCount } from '../../i18n/plural.js'
import type { TurnTimelineModel } from './assistantTurnTimelineModel'

export interface AssistantTurnTimelineProps {
  model: TurnTimelineModel
  defaultOpen?: boolean
}

function StepIcon({ status }: { status: 'running' | 'done' | 'error' }) {
  if (status === 'running') return <span className="codex-step-dot is-running" aria-hidden="true" />
  if (status === 'error') return <span className="codex-step-dot is-error" aria-hidden="true">!</span>
  return (
    <svg className="codex-step-check" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2.5 6.2L4.9 8.5L9.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function AssistantTurnTimeline({ model, defaultOpen = false }: AssistantTurnTimelineProps) {
  const t = useT()
  const locale = useLocale()
  if (model.stepCount === 0 && !model.commentary && !model.isRunning) return null

  const countLabel = formatCount(locale, model.stepCount, PLURAL_UNITS.step)

  if (model.isRunning) {
    return (
      <div className="codex-turn-timeline is-running">
        <div className="codex-turn-timeline-head">
          <span className="codex-step-dot is-running" aria-hidden="true" />
          <span className="codex-turn-timeline-commentary">
            {model.commentary || t('Working in studio…')}
          </span>
          {model.stepCount > 0 && (
            <span className="codex-turn-timeline-count">{countLabel}</span>
          )}
          {model.draftModeLabel && (
            <span className="codex-turn-draft-pill">{t(model.draftModeLabel)}</span>
          )}
        </div>
        {model.steps.length > 0 && (
          <ol className="codex-turn-timeline-list">
            {model.steps.slice(-5).map((step) => (
              <li key={step.id} className={`codex-turn-step is-${step.status}`}>
                <StepIcon status={step.status} />
                <span className="codex-turn-step-label">{step.label}</span>
                {step.detail && <code className="codex-turn-step-detail">{step.detail}</code>}
              </li>
            ))}
          </ol>
        )}
      </div>
    )
  }

  return (
    <details className="codex-turn-timeline is-settled" open={defaultOpen || undefined}>
      <summary className="codex-turn-timeline-summary">
        <span className="codex-turn-summary-main">
          {model.elapsedMs > 0
            ? `${t('Worked for')} ${model.elapsedLabel}`
            : t('Completed work')}
          {model.stepCount > 0 ? ` · ${countLabel}` : ''}
        </span>
        {model.draftModeLabel && (
          <span className="codex-turn-draft-pill">{t(model.draftModeLabel)}</span>
        )}
      </summary>
      <div className="codex-turn-timeline-body">
        {model.commentary && (
          <div className="codex-turn-commentary-note">{model.commentary}</div>
        )}
        {model.steps.length > 0 && (
          <ol className="codex-turn-timeline-list">
            {model.steps.map((step) => (
              <li key={step.id} className={`codex-turn-step is-${step.status}`}>
                <StepIcon status={step.status} />
                <span className="codex-turn-step-label">{step.label}</span>
                {step.detail && <code className="codex-turn-step-detail">{step.detail}</code>}
              </li>
            ))}
          </ol>
        )}
      </div>
    </details>
  )
}
