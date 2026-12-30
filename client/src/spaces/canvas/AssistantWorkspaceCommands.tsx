import React, { useEffect, useState } from 'react'
import type { WorkspaceRunView } from '../../../../packages/workspace-exec/contract'
import { api } from '../../api'
import { useT } from '../../i18n/context'

export function AssistantWorkspaceCommands({ projectId, conversationId, messageId, active }: {
  projectId: string; conversationId: string; messageId: string; active: boolean
}) {
  const t = useT(), [runs, setRuns] = useState<WorkspaceRunView[]>([]), [error, setError] = useState('')
  const [stopping, setStopping] = useState<string | null>(null)
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const result = await api.promptChatWorkspaceCommands(projectId, conversationId, messageId)
        if (!live) return
        setRuns(result.runs); setError('')
        if (active || result.runs.some(row => row.status === 'starting' || row.status === 'running')) timer = setTimeout(() => { void refresh() }, 1000)
      } catch (reason) { if (live) { setError(reason instanceof Error ? reason.message : t('Could not load command log')); if (active) timer = setTimeout(() => { void refresh() }, 2000) } }
    }
    void refresh()
    return () => { live = false; if (timer) clearTimeout(timer) }
  }, [projectId, conversationId, messageId, active, t])
  return <section className="assistant-command-log" aria-label={t('Command log')}>
    <strong>{t('Command log')}</strong>
    <p>{t('Windows AppContainer · network blocked')}</p>
    {error && <p role="alert">{error}</p>}
    {runs.map(run => <details key={run.runId} open={run.status === 'running' || run.status === 'starting' || undefined}>
      <summary><code>{run.program} {run.args.map(arg => JSON.stringify(arg)).join(' ')}</code> · {t(run.status)}{run.exitCode !== undefined ? ` · exit ${run.exitCode}` : ''}</summary>
      {(run.status === 'starting' || run.status === 'running') && <button type="button" className="ui-btn quiet" disabled={stopping === run.runId} onClick={async () => {
        setStopping(run.runId)
        try { setRuns((await api.stopPromptChatWorkspaceCommand(projectId, conversationId, messageId, run.runId)).runs) }
        catch (reason) { setError(reason instanceof Error ? reason.message : t('Could not stop command')) }
        finally { setStopping(null) }
      }}>{t('Stop command')}</button>}
      {run.stdout && <pre aria-label="stdout">{run.stdout}</pre>}
      {run.stderr && <pre aria-label="stderr">{run.stderr}</pre>}
      {run.error && <p role="alert">{run.error}</p>}
      {run.truncated && <p>{t('Output is truncated')}</p>}
    </details>)}
  </section>
}
