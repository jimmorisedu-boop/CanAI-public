export interface WorkspaceSourceChange { projectId: string; dataRoot: string }
const listeners = new Set<(change: WorkspaceSourceChange) => void>()

export function subscribeWorkspaceSources(listener: (change: WorkspaceSourceChange) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function notifyWorkspaceSource(change: WorkspaceSourceChange): void {
  for (const listener of listeners) {
    try { listener(change) } catch { /* Folder copies never interrupt a canonical save. */ }
  }
}
