import { useT } from '../../i18n/context'

export function ProjectMemoryNotice({ shared }: { shared: boolean }) {
  const t = useT()
  return <details className="assistant-project-memory-notice">
    <summary>{t(shared ? 'Shared board memory' : 'Project memory')}</summary>
    <p role="note">{t(shared ? 'Project decisions from this chat are saved to shared board memory.' : 'Project decisions from this chat are saved to project memory.')}</p>
  </details>
}
