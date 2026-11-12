import type { MaterialInput } from './types'

const listeners = new Set<(projectId: string, draft: MaterialInput) => boolean>()
export function subscribeWorkspaceDraft(listener: (projectId: string, draft: MaterialInput) => boolean): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function openWorkspaceDraft(projectId: string, draft: MaterialInput): boolean {
  for (const listener of listeners) if (listener(projectId, structuredClone(draft))) return true
  return false
}
