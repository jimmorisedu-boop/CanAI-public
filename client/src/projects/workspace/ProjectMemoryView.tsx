import type { MemoryFact } from '../../../../packages/project-memory/contract'
import { useLocale, useT } from '../../i18n/context'

/** Facts are text, never instructions, HTML, or executable links. */
export function ProjectMemoryView({ facts }: { facts: readonly MemoryFact[] }) {
  const t = useT()
  const locale = useLocale()
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' })
  return <div className="workspace-memory-view" aria-label={t('Project memory')}>
    {facts.length === 0 && <p className="workspace-empty">{t('Confirmed project decisions will appear here.')}</p>}
    {([['requirement', 'Requirements'], ['decision', 'Decisions'], ['question', 'Open questions']] as const).map(([kind, title]) => {
      const rows = [...facts].reverse().filter(fact => fact.kind === kind)
      return rows.length > 0 && <section key={kind}>
        <h3>{t(title)}</h3>
        <ul>{rows.map(fact => <li key={fact.id}>
          <p>{fact.text}</p>
          <details>
            <summary>{t('Source')}</summary>
            <small>{fact.author.replace(/\s*\(mb_[A-Za-z0-9_-]+\)$/u, '')} · <time dateTime={new Date(fact.at).toISOString()}>{date.format(fact.at)}</time></small>
            <blockquote>{fact.quote}</blockquote>
          </details>
        </li>)}</ul>
      </section>
    })}
  </div>
}
