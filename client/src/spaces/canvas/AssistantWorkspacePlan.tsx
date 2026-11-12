import React from 'react'
import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'
import { useT } from '../../i18n/context'

/** Only Host-owned summaries are displayed here; file contents stay in tools. */
export function AssistantWorkspacePlan({ task }: { task: WorkspaceChatTaskView }) {
  const t = useT()
  const plan = task.plan
  const context = task.context
  if (!plan && !context) return null
  const complete = plan?.steps.filter(step => step.status === 'completed').length ?? 0
  return <div className="assistant-workspace-overview">
    {plan && <section className="assistant-workspace-plan" aria-label={t('Task plan')}>
      <div className="assistant-workspace-plan-head">
        <strong>{t('Task plan')}</strong>
        <span>{t('Steps completed: {0} / {1}', { 0: complete, 1: plan.steps.length })}</span>
      </div>
      <ol>
        {plan.steps.map(step => <li key={step.id} className={`assistant-plan-step assistant-plan-step-${step.status}`} aria-current={step.status === 'in_progress' ? 'step' : undefined}>
          <span className="assistant-plan-step-mark" aria-hidden="true">{step.status === 'completed' ? '✓' : step.status === 'in_progress' ? '●' : '○'}</span>
          <span>{step.title}</span>
          <span className="assistant-plan-step-state">{t(step.status === 'completed' ? 'Completed' : step.status === 'in_progress' ? 'In progress' : 'Pending')}</span>
        </li>)}
      </ol>
      {plan.explanation && <p>{plan.explanation}</p>}
    </section>}
    {context && <details className="assistant-workspace-context">
      <summary>{t('Project context')} · {t('Context sources: {0}', { 0: context.sources.length })}</summary>
      {context.sources.length > 0
        ? <ul>{context.sources.map(source => <li key={source.path}><code title={source.checksum}>{source.path}</code></li>)}</ul>
        : <p>{t('No project context sources found in this scope.')}</p>}
      {context.changed && <p role="status">{t('Project context refreshed after file changes.')}</p>}
      {context.truncated && <p>{t('Project context is partial. Relevant folders can be read as needed.')}</p>}
      <p className="assistant-workspace-task-note">{t('Project rules apply within the connected folder and this task’s permissions.')}</p>
    </details>}
  </div>
}
