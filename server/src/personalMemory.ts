import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { config } from './config.js'
import { isSafeProjectId } from './projects.js'
import { notifyWorkspaceSource } from './workspaceSourceEvents.js'
import { WorkspaceError } from './projectWorkspace.js'
import { rememberedTurn } from '../../packages/personal-memory/entry.js'
import { MAX_PERSONAL_MEMORY_ENTRIES, MAX_PERSONAL_MEMORY_BYTES, type PersonalMemory, type RememberedTurn } from '../../packages/personal-memory/types.js'

export class PersonalMemoryRepository {
  private locks = new Map<string, Promise<unknown>>()
  constructor(private dataRoot: string = path.dirname(config.projectFile)) {}
  private file(projectId: string) {
    if (!isSafeProjectId(projectId)) throw new Error('Invalid board')
    return path.join(this.dataRoot, 'personal-memory', `${projectId}.json`)
  }
  async get(projectId: string): Promise<PersonalMemory> {
    const file = this.file(projectId)
    const directory = await fs.lstat(path.dirname(file)).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error })
    if (!directory) return { enabled: true, entries: [] }
    if (directory.isSymbolicLink() || !directory.isDirectory()) throw new Error('Personal memory directory must not be a link')
    const stat = await fs.lstat(file).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error })
    if (!stat) return { enabled: true, entries: [] }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 40_000_000) throw new Error('Personal memory file is invalid')
    const value = JSON.parse(await fs.readFile(file, 'utf8')) as PersonalMemory
    if (typeof value.enabled !== 'boolean' || !Array.isArray(value.entries)
      || value.entries.length > MAX_PERSONAL_MEMORY_ENTRIES || value.entries.some(entry => entry.projectId !== projectId || !/^pmem_[a-f0-9]{48}$/u.test(entry.id))) {
      throw new Error('Personal memory file is invalid')
    }
    return value
  }
  private async change<T>(projectId: string, update: (value: PersonalMemory) => T): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(async () => {
      const value = await this.get(projectId)
      const result = update(value)
      const file = this.file(projectId)
      const directory = path.dirname(file)
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Personal memory directory must not be a link')
      const temporary = `${file}.${randomUUID()}.tmp`
      try { await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, file) }
      finally { await fs.rm(temporary, { force: true }).catch(() => {}) }
      notifyWorkspaceSource({ projectId, dataRoot: this.dataRoot })
      return result
    })
    this.locks.set(projectId, task)
    try { return await task } finally { if (this.locks.get(projectId) === task) this.locks.delete(projectId) }
  }
  async remember(input: RememberedTurn) {
    const entry = rememberedTurn(input)
    if (!entry) return
    await this.change(input.projectId, value => {
      if (!value.enabled || value.entries.some(item => item.id === entry.id)) return
      if (value.entries.length >= MAX_PERSONAL_MEMORY_ENTRIES
        || Buffer.byteLength(JSON.stringify(value), 'utf8') + Buffer.byteLength(JSON.stringify(entry), 'utf8') > MAX_PERSONAL_MEMORY_BYTES) {
        value.notice = 'Personal memory is full. Existing chats remain available.'; return
      }
      value.entries.push(entry)
    })
  }
  async update(projectId: string, patch: { enabled?: boolean; entryId?: string; state?: 'active' | 'hidden' }) {
    await this.change(projectId, value => {
      if (patch.enabled !== undefined) value.enabled = patch.enabled
      if (patch.entryId) {
        const entry = value.entries.find(item => item.id === patch.entryId)
        if (!entry) throw new WorkspaceError('Personal memory entry not found', 404, 'PERSONAL_MEMORY_NOT_FOUND')
        if (patch.state) entry.state = patch.state
      }
    })
    return this.get(projectId)
  }
}
export const personalMemory = new PersonalMemoryRepository()
