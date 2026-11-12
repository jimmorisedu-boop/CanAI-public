import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceBudgetQuote, WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'
import { api } from '../../api'
import { useT } from '../../i18n/context'
import { askConfirm } from '../../ui/confirmBus'
import { newId } from '../../ui/ids'
import { retainWorkspaceTaskRequestId, workspaceTaskErrorText } from './AssistantWorkspaceTaskModel'
import { workspaceContinuationConfirmation } from './folderReviewConfirmation'

export function useWorkspaceBudget(options: {
  projectId?: string; conversationId?: string; messageId: string; taskId?: string
  enabled: boolean; onTask(task: WorkspaceChatTaskView): void
}) {
  const t = useT()
  const { projectId, conversationId, messageId, taskId, enabled, onTask } = options
  const identity = `${projectId}:${conversationId}:${messageId}:${taskId}`
  const activeIdentity = useRef(identity)
  activeIdentity.current = identity
  const pending = useRef<{ identity: string; estimateId: string; requestId: string; quote?: WorkspaceBudgetQuote; approved?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { pending.current = null; setBusy(false); setError('') }, [identity])

  const extend = useCallback(async () => {
    if (!enabled || !projectId || !conversationId || !taskId || busy) return
    setBusy(true); setError('')
    const current: NonNullable<typeof pending.current> = pending.current?.identity === identity ? pending.current : { identity, estimateId: newId(), requestId: newId() }
    pending.current = current
    try {
      if (!current.quote) current.quote = (await api.estimateWorkspaceBudget(projectId, conversationId, messageId, current.estimateId)).quote
      if (activeIdentity.current !== identity) return
      const quote = current.quote
      if (!quote || quote.taskId !== taskId || typeof quote.estimatedCostUsd !== 'number') throw new Error(t('Could not estimate task continuation'))
      if (!current.approved) {
        current.approved = await askConfirm(workspaceContinuationConfirmation(quote))
        if (!current.approved) { pending.current = null; return }
      }
      if (activeIdentity.current !== identity) return
      const response = await api.extendWorkspaceBudget(projectId, conversationId, messageId, current.requestId, quote.quoteId, quote.estimatedCostUsd)
      if (activeIdentity.current !== identity) return
      if (response.task.taskId !== taskId) throw new Error(t('Task continuation returned a different task'))
      pending.current = null
      onTask(response.task)
    } catch (reason) {
      if (activeIdentity.current !== identity) return
      setError(workspaceTaskErrorText(reason, t('Could not continue task')))
      // An uncertain response may have committed. Retry the same quote and ID.
      if (!retainWorkspaceTaskRequestId(reason)) pending.current = null
    } finally {
      if (activeIdentity.current === identity) setBusy(false)
    }
  }, [busy, conversationId, enabled, identity, messageId, onTask, projectId, t, taskId])
  return { busy, error, extend: () => { void extend() } }
}
