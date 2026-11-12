import { ApiError } from '../../api'
import type { PersonalMemory, PersonalMemoryEntry } from '../../../../packages/personal-memory/types'
export type { PersonalMemory, PersonalMemoryEntry }
export interface PersonalMemoryTransport {
  load(): Promise<PersonalMemory>
  update(patch: { enabled?: boolean; entryId?: string; state?: 'active' | 'hidden' }): Promise<PersonalMemory>
  entry(id: string): Promise<PersonalMemoryEntry>
}
export function personalMemoryTransport(base: string, projectId: string, fetcher: typeof fetch = fetch): PersonalMemoryTransport {
  const scoped = (entry: PersonalMemoryEntry) => {
    if (entry.projectId !== projectId || !/^pmem_[a-f0-9]{48}$/u.test(entry.id)) throw new Error('The memory belongs to another board.')
    return entry
  }
  const memory = (value: PersonalMemory) => {
    if (typeof value.enabled !== 'boolean' || !Array.isArray(value.entries)) throw new Error('Could not load personal memory')
    return { ...value, entries: value.entries.map(scoped) }
  }
  async function request(suffix: string, patch?: unknown) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
      const response = await fetcher(base + '/personal-memory' + suffix, { cache: 'no-store', signal: controller.signal,
        ...(patch === undefined ? {} : { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }) })
      const value = await response.json()
      if (!response.ok) throw new ApiError(value.error ?? 'Could not load personal memory', value.code, response.status)
      return value
    } finally { clearTimeout(timer) }
  }
  return { load: async () => memory(await request('')), update: async patch => memory(await request('', patch)), entry: async id => scoped((await request(`/${encodeURIComponent(id)}`)).entry) }
}
