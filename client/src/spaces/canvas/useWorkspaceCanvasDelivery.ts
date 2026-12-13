import { useEffect } from 'react'
import type { AgentTaskView } from '../../../../packages/agent-protocol/index'
import { parseProjectKey } from '../../projects/projectRef'
import type { CanvasStore } from './konva/canvasStore'
import { createAgentHostClient } from './agents/agentHostClient'
import { deliverAgentResults } from './agents/agentResultDelivery'

/** Board-scoped delivery stays active when the chat or the old agent dock is hidden. */
export function useWorkspaceCanvasDelivery(store: CanvasStore, projectKey: string): void {
  useEffect(() => {
    const projectRef = parseProjectKey(projectKey)
    if (projectRef.source !== 'local') return
    const client = createAgentHostClient(), controller = new AbortController()
    let active = true, refreshing = false
    const deliver = (task: AgentTaskView) => {
      if (active && task.packageId === 'canai.workspace-assistant') deliverAgentResults(store, projectRef, task)
    }
    const refresh = async () => {
      if (refreshing || !active) return
      refreshing = true
      try { for (const task of await client.listTasks(projectRef, controller.signal)) deliver(task) }
      catch { /* Existing task/status UI owns connection errors; keep delivery retryable. */ }
      finally { refreshing = false }
    }
    void refresh()
    const unsubscribe = client.subscribeProject?.(projectRef, 0, () => { void refresh() })
    const intervalMs = unsubscribe ? 15_000 : 4_000
    const timer = setInterval(() => { void refresh() }, intervalMs)
    return () => { active = false; controller.abort(); unsubscribe?.(); clearInterval(timer) }
  }, [store, projectKey])
}
