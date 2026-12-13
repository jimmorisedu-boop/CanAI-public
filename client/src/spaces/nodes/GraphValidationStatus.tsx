import React from 'react'
import type { GraphDiagnosticSummary } from './graphDiagnostics'
import { useLocale, useT } from '../../i18n/context.js'
import type { Locale } from '../../i18n/language.js'
import { PLURAL_UNITS, formatCount } from '../../i18n/plural.js'

interface Props {
  summary: GraphDiagnosticSummary
  diagnosticsOpen: boolean
  onToggle: () => void
}

function statusText(
  summary: GraphDiagnosticSummary,
  t: (key: string, params?: Record<number, unknown>) => string,
  locale: Locale,
): string {
  const base = summary.errors > 0
    ? formatCount(locale, summary.errors, PLURAL_UNITS.error)
    : t('Valid')
  return summary.warnings > 0
    ? `${base} · ${formatCount(locale, summary.warnings, PLURAL_UNITS.warning)}`
    : base
}

export function GraphValidationStatus({
  summary,
  diagnosticsOpen,
  onToggle,
}: Props) {
  const t = useT()
  const locale = useLocale()
  const className = `nodes-validation-status ${
    summary.errors > 0
      ? 'error'
      : summary.warnings > 0
        ? 'warning'
        : 'success'
  }`
  const label = statusText(summary, t, locale)

  if (summary.errors === 0 && summary.warnings === 0) {
    return (
      <span className={className} role="status" title={label} aria-label={label} />
    )
  }
  return (
    <button
      type="button"
      className={className}
      onClick={onToggle}
      aria-expanded={diagnosticsOpen}
      aria-controls="graph-diagnostics-panel"
      title={label}
      aria-label={label}
    />
  )
}
