import type { MaterialInput } from './types'

const listeners = new Set<(projectId: string, draft: MaterialInput) => boolean>()
const folderListeners = new Set<(projectId: string) => boolean>()
export function subscribeWorkspaceDraft(listener: (projectId: string, draft: MaterialInput) => boolean): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function openWorkspaceDraft(projectId: string, draft: MaterialInput): boolean {
  for (const listener of listeners) if (listener(projectId, structuredClone(draft))) return true
  return false
}
export function subscribeWorkspaceFolder(listener: (projectId: string) => boolean): () => void {
  folderListeners.add(listener)
  return () => { folderListeners.delete(listener) }
}
export function openWorkspaceFolder(projectId: string): boolean {
  for (const listener of folderListeners) if (listener(projectId)) return true
  return false
}
