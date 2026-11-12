export interface PersonalMemoryEntry {
  id: string; projectId: string; conversationId: string; requestMessageId: string
  title: string; text: string; checksum: string; revision: 1; createdAt: number
  state: 'active' | 'hidden'
}
export interface PersonalMemory {
  enabled: boolean
  entries: PersonalMemoryEntry[]
  notice?: string
}
export interface RememberedTurn {
  projectId: string; conversationId: string; requestMessageId: string
  title: string; userText: string; reply: string; createdAt: number
}
export const MAX_PERSONAL_MEMORY_ENTRIES = 5_000
export const MAX_PERSONAL_MEMORY_BYTES = 32 * 1024 * 1024
export function memoryMaterials(value: PersonalMemory) {
  return value.enabled ? value.entries.filter(entry => entry.state === 'active').map(entry => ({
    id: entry.id, title: `Personal conversation · ${entry.title}`, text: entry.text, checksum: entry.checksum,
    revision: entry.revision, kind: 'reference', state: 'active', updatedAt: entry.createdAt, scope: 'personal' as const,
  })) : []
}
