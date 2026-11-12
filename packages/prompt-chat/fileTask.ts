/** A durable file task reports its own reviewed outputs; prose is never a media proposal. */
export function isWorkspaceReport(message: { workspaceAgent?: boolean; agentTaskId?: string; workspaceTask?: unknown }): boolean {
  return message.workspaceAgent === true || Boolean(message.agentTaskId) || Boolean(message.workspaceTask)
}
