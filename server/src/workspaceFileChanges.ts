import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { WorkspaceError } from './projectWorkspace.js'
import type { WorkspaceChangeAction, WorkspaceFileChangeDiffLine, WorkspaceFileChangeView } from '../../packages/workspace-changes/contract.js'

export const WORKSPACE_CHANGE_VERSION = 1 as const
export const WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024
const MAX_METADATA_BYTES = 2_000_000
const MAX_HISTORY = 64
const MAX_DIFF_LINES = 2_000
const MAX_DIFF_CHARS = 120_000

export interface WorkspaceChangeHistoryEntry {
  id: string
  action: 'write' | WorkspaceChangeAction
  status: 'done' | 'error'
  at: number
  message?: string
}

export interface WorkspaceChangeRecord {
  version: typeof WORKSPACE_CHANGE_VERSION
  changeId: string
  projectId: string
  bindingId: string
  operationId: string
  path: string
  kind: 'created' | 'modified'
  status: 'applied' | 'undone'
  beforeChecksum: string | null
  afterChecksum: string
  beforeFile: string | null
  afterFile: string
  beforeBytes: number
  afterBytes: number
  transaction: 'prepared' | 'applied'
  pendingAction?: {
    id: string
    action: WorkspaceChangeAction
    from: 'applied' | 'undone'
    at: number
  }
  history: WorkspaceChangeHistoryEntry[]
  createdAt: number
  updatedAt: number
}

/** Durable intent for a task-level, all-or-nothing undo/redo.  The intent is
 * kept beside the per-operation snapshots so a process can recover after a
 * filesystem commit but before the group receipt was written. */
export interface WorkspaceGroupEntry {
  path: string
  operationIds: string[]
  firstOperationId: string
  lastOperationId: string
  beforeChecksum: string | null
  afterChecksum: string
  beforeExists: boolean
  afterExists: boolean
}

export interface WorkspaceGroupProgress {
  path: string
  status: 'pending' | 'done'
}

export interface WorkspaceGroupHistoryEntry {
  id: string
  action: WorkspaceChangeAction
  status: 'done' | 'error'
  at: number
  message?: string
}

export interface WorkspaceGroupRecord {
  version: typeof WORKSPACE_CHANGE_VERSION
  groupId: string
  projectId: string
  bindingId: string
  requestId: string
  operationIds: string[]
  action: WorkspaceChangeAction
  state: 'prepared' | 'committing' | 'done' | 'error'
  entries: WorkspaceGroupEntry[]
  progress: WorkspaceGroupProgress[]
  history: WorkspaceGroupHistoryEntry[]
  conflict?: string
  createdAt: number
  updatedAt: number
}

export interface WorkspaceChangePrepareInput {
  projectId: string
  bindingId: string
  operationId: string
  path: string
  before: Buffer | null
  after: Buffer
  beforeChecksum: string | null
  afterChecksum: string
  kind: 'created' | 'modified'
  now: number
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'EEXIST'
}

function checksum(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function hashKey(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function operationKey(projectId: string, bindingId: string, operationId: string): string {
  return hashKey(`${projectId}\u0000${bindingId}\u0000${operationId}`)
}

async function atomicWrite(file: string, value: string | Uint8Array): Promise<void> {
  const temporary = `${file}.canai-change-tmp-${hashKey(`${Date.now()}-${Math.random()}-${file}`)}`
  try {
    await fs.writeFile(temporary, value, { flag: 'wx', mode: 0o600 })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
  }
}

function invalid(message = 'Workspace file change record is invalid'): WorkspaceError {
  return new WorkspaceError(message, 500, 'WORKSPACE_FILE_CHANGE_INVALID')
}

function validateRecord(value: unknown): WorkspaceChangeRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const row = value as Record<string, unknown>
  if (row.version !== WORKSPACE_CHANGE_VERSION || typeof row.changeId !== 'string' || !row.changeId
    || typeof row.projectId !== 'string' || typeof row.bindingId !== 'string' || typeof row.operationId !== 'string'
    || typeof row.path !== 'string' || !row.path || path.isAbsolute(row.path) || row.path.split(/[\\/]/u).includes('..') || (row.kind !== 'created' && row.kind !== 'modified')
    || (row.status !== 'applied' && row.status !== 'undone')
    || (row.transaction !== 'prepared' && row.transaction !== 'applied')
    || (row.beforeChecksum !== null && (typeof row.beforeChecksum !== 'string' || !/^[a-f0-9]{64}$/iu.test(row.beforeChecksum)))
    || typeof row.afterChecksum !== 'string' || !/^[a-f0-9]{64}$/iu.test(row.afterChecksum)
    || (row.beforeFile !== null && typeof row.beforeFile !== 'string') || typeof row.afterFile !== 'string'
    || typeof row.beforeBytes !== 'number' || !Number.isSafeInteger(row.beforeBytes) || row.beforeBytes < 0 || row.beforeBytes > WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES
    || typeof row.afterBytes !== 'number' || !Number.isSafeInteger(row.afterBytes) || row.afterBytes < 0 || row.afterBytes > WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES
    || !Array.isArray(row.history) || row.history.length > MAX_HISTORY
    || typeof row.createdAt !== 'number' || typeof row.updatedAt !== 'number') throw invalid()
  const history: WorkspaceChangeHistoryEntry[] = []
  for (const entry of row.history) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
    const item = entry as Record<string, unknown>
    if (typeof item.id !== 'string' || !item.id || (item.action !== 'write' && item.action !== 'undo' && item.action !== 'redo')
      || (item.status !== 'done' && item.status !== 'error') || typeof item.at !== 'number'
      || (item.message !== undefined && typeof item.message !== 'string')) throw invalid()
    history.push({ id: item.id, action: item.action, status: item.status, at: item.at, ...(item.message !== undefined ? { message: item.message } : {}) })
  }
  let pendingAction: WorkspaceChangeRecord['pendingAction']
  if (row.pendingAction !== undefined) {
    if (!row.pendingAction || typeof row.pendingAction !== 'object' || Array.isArray(row.pendingAction)) throw invalid()
    const pending = row.pendingAction as Record<string, unknown>
    if (typeof pending.id !== 'string' || !pending.id || (pending.action !== 'undo' && pending.action !== 'redo')
      || (pending.from !== 'applied' && pending.from !== 'undone') || typeof pending.at !== 'number') throw invalid()
    pendingAction = { id: pending.id, action: pending.action, from: pending.from, at: pending.at }
  }
  return {
    version: WORKSPACE_CHANGE_VERSION,
    changeId: row.changeId,
    projectId: row.projectId,
    bindingId: row.bindingId,
    operationId: row.operationId,
    path: row.path,
    kind: row.kind,
    status: row.status,
    beforeChecksum: row.beforeChecksum,
    afterChecksum: row.afterChecksum,
    beforeFile: row.beforeFile,
    afterFile: row.afterFile,
    beforeBytes: row.beforeBytes,
    afterBytes: row.afterBytes,
    transaction: row.transaction,
    ...(pendingAction ? { pendingAction } : {}),
    history,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function validateGroup(value: unknown): WorkspaceGroupRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Workspace file change group is invalid')
  const row = value as Record<string, unknown>
  if (row.version !== WORKSPACE_CHANGE_VERSION || typeof row.groupId !== 'string' || !row.groupId
    || typeof row.projectId !== 'string' || typeof row.bindingId !== 'string' || typeof row.requestId !== 'string'
    || !Array.isArray(row.operationIds) || row.operationIds.length === 0
    || row.action !== 'undo' && row.action !== 'redo'
    || row.state !== 'prepared' && row.state !== 'committing' && row.state !== 'done' && row.state !== 'error'
    || !Array.isArray(row.entries) || row.entries.length === 0
    || !Array.isArray(row.progress) || !Array.isArray(row.history)
    || typeof row.createdAt !== 'number' || typeof row.updatedAt !== 'number'
    || (row.conflict !== undefined && typeof row.conflict !== 'string')) throw invalid('Workspace file change group is invalid')
  const operationIds = row.operationIds.map(value => {
    if (typeof value !== 'string' || !value) throw invalid('Workspace file change group is invalid')
    return value
  })
  const entries: WorkspaceGroupEntry[] = []
  for (const value of row.entries) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Workspace file change group is invalid')
    const entry = value as Record<string, unknown>
    if (typeof entry.path !== 'string' || !entry.path || path.isAbsolute(entry.path)
      || !Array.isArray(entry.operationIds) || entry.operationIds.length === 0
      || typeof entry.firstOperationId !== 'string' || typeof entry.lastOperationId !== 'string'
      || (entry.beforeChecksum !== null && (typeof entry.beforeChecksum !== 'string' || !/^[a-f0-9]{64}$/iu.test(entry.beforeChecksum)))
      || typeof entry.afterChecksum !== 'string' || !/^[a-f0-9]{64}$/iu.test(entry.afterChecksum)
      || typeof entry.beforeExists !== 'boolean' || typeof entry.afterExists !== 'boolean') throw invalid('Workspace file change group is invalid')
    entries.push({
      path: entry.path,
      operationIds: entry.operationIds.map(value => {
        if (typeof value !== 'string' || !value) throw invalid('Workspace file change group is invalid')
        return value
      }),
      firstOperationId: entry.firstOperationId,
      lastOperationId: entry.lastOperationId,
      beforeChecksum: entry.beforeChecksum,
      afterChecksum: entry.afterChecksum,
      beforeExists: entry.beforeExists,
      afterExists: entry.afterExists,
    })
  }
  const progress: WorkspaceGroupProgress[] = []
  for (const value of row.progress) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Workspace file change group is invalid')
    const item = value as Record<string, unknown>
    if (typeof item.path !== 'string' || !item.path || (item.status !== 'pending' && item.status !== 'done')) throw invalid('Workspace file change group is invalid')
    progress.push({ path: item.path, status: item.status })
  }
  const history: WorkspaceGroupHistoryEntry[] = []
  for (const value of row.history) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Workspace file change group is invalid')
    const item = value as Record<string, unknown>
    if (typeof item.id !== 'string' || !item.id || (item.action !== 'undo' && item.action !== 'redo')
      || (item.status !== 'done' && item.status !== 'error') || typeof item.at !== 'number'
      || (item.message !== undefined && typeof item.message !== 'string')) throw invalid('Workspace file change group is invalid')
    history.push({ id: item.id, action: item.action, status: item.status, at: item.at, ...(item.message !== undefined ? { message: item.message } : {}) })
  }
  if (entries.length !== progress.length || entries.some((entry, index) => progress[index]?.path !== entry.path)) throw invalid('Workspace file change group is invalid')
  return {
    version: WORKSPACE_CHANGE_VERSION,
    groupId: row.groupId,
    projectId: row.projectId,
    bindingId: row.bindingId,
    requestId: row.requestId,
    operationIds,
    action: row.action,
    state: row.state,
    entries,
    progress,
    history,
    ...(row.conflict !== undefined ? { conflict: row.conflict } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export interface WorkspaceChangeStoreOptions {
  now?: () => number
}

/** Durable private snapshots and action history for one assistant write operation. */
export class WorkspaceFileChangeStore {
  private readonly root: string
  private readonly now: () => number

  constructor(root: string, options: WorkspaceChangeStoreOptions = {}) {
    this.root = path.resolve(root)
    this.now = options.now ?? (() => Date.now())
  }

  private metadataFile(projectId: string, bindingId: string, operationId: string): string {
    return path.join(this.root, `${operationKey(projectId, bindingId, operationId)}.json`)
  }

  private groupMetadataFile(projectId: string, bindingId: string, requestId: string): string {
    return path.join(this.root, `group-${operationKey(projectId, bindingId, requestId)}.json`)
  }

  private snapshotFile(changeId: string, suffix: 'before' | 'after'): string {
    return path.join(this.root, `${hashKey(changeId)}.${suffix}.bin`)
  }

  private async readFile(file: string): Promise<WorkspaceChangeRecord | null> {
    try {
      const info = await fs.lstat(file)
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_METADATA_BYTES) throw invalid()
      return validateRecord(JSON.parse(await fs.readFile(file, 'utf8')))
    } catch (error) {
      if (isNotFound(error)) return null
      if (error instanceof WorkspaceError) throw error
      throw invalid('Workspace file change record is unreadable')
    }
  }

  private async save(record: WorkspaceChangeRecord): Promise<void> {
    await fs.mkdir(this.root, { recursive: true })
    await atomicWrite(this.metadataFile(record.projectId, record.bindingId, record.operationId), `${JSON.stringify(record, null, 2)}\n`)
  }

  private async snapshot(file: string, expectedBytes: number): Promise<Buffer> {
    if (path.resolve(file).slice(0, this.root.length + 1) !== `${this.root}${path.sep}`) throw invalid('Workspace file change snapshot is invalid')
    const info = await fs.lstat(file).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink > 1 || info.size > WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES || info.size !== expectedBytes) throw invalid('Workspace file change snapshot is invalid')
    return fs.readFile(file)
  }

  async find(projectId: string, bindingId: string, operationId: string): Promise<WorkspaceChangeRecord | null> {
    const record = await this.readFile(this.metadataFile(projectId, bindingId, operationId))
    if (!record) return null
    if (record.projectId !== projectId || record.bindingId !== bindingId || record.operationId !== operationId) throw invalid()
    return record
  }

  async findGroup(projectId: string, bindingId: string, requestId: string): Promise<WorkspaceGroupRecord | null> {
    try {
      const file = this.groupMetadataFile(projectId, bindingId, requestId)
      const info = await fs.lstat(file)
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_METADATA_BYTES) throw invalid('Workspace file change group is invalid')
      const record = validateGroup(JSON.parse(await fs.readFile(file, 'utf8')))
      if (record.projectId !== projectId || record.bindingId !== bindingId || record.requestId !== requestId) throw invalid('Workspace file change group is invalid')
      return record
    } catch (error) {
      if (isNotFound(error)) return null
      if (error instanceof WorkspaceError) throw error
      throw invalid('Workspace file change group is unreadable')
    }
  }

  async saveGroup(record: WorkspaceGroupRecord): Promise<void> {
    await fs.mkdir(this.root, { recursive: true })
    await atomicWrite(this.groupMetadataFile(record.projectId, record.bindingId, record.requestId), `${JSON.stringify(record, null, 2)}\n`)
  }

  async prepareGroup(input: Omit<WorkspaceGroupRecord, 'version' | 'groupId' | 'state' | 'progress' | 'history' | 'createdAt' | 'updatedAt'> & { now: number }): Promise<WorkspaceGroupRecord> {
    const existing = await this.findGroup(input.projectId, input.bindingId, input.requestId)
    if (existing) {
      if (existing.action !== input.action || JSON.stringify(existing.operationIds) !== JSON.stringify(input.operationIds)) {
        throw new WorkspaceError('The group request id was already used for another change set', 409, 'WORKSPACE_FILE_CHANGE_REQUEST_REUSED')
      }
      return existing
    }
    const groupId = randomBytes(18).toString('hex')
    const record: WorkspaceGroupRecord = {
      version: WORKSPACE_CHANGE_VERSION,
      groupId,
      projectId: input.projectId,
      bindingId: input.bindingId,
      requestId: input.requestId,
      operationIds: [...input.operationIds],
      action: input.action,
      state: 'prepared',
      entries: input.entries.map(entry => ({ ...entry, operationIds: [...entry.operationIds] })),
      progress: input.entries.map(entry => ({ path: entry.path, status: 'pending' })),
      history: [],
      createdAt: input.now,
      updatedAt: input.now,
    }
    try {
      await this.saveGroup(record)
    } catch (error) {
      if (!(error as NodeJS.ErrnoException)?.code?.includes('EXIST')) throw error
      const winner = await this.findGroup(input.projectId, input.bindingId, input.requestId)
      if (winner) return winner
      throw error
    }
    return record
  }

  async updateGroup(record: WorkspaceGroupRecord, mutate: (current: WorkspaceGroupRecord) => void, at = this.now()): Promise<WorkspaceGroupRecord> {
    const current = await this.findGroup(record.projectId, record.bindingId, record.requestId)
    if (!current) throw invalid('Workspace file change group is unavailable')
    mutate(current)
    current.updatedAt = at
    await this.saveGroup(current)
    return current
  }

  async prepare(input: WorkspaceChangePrepareInput): Promise<WorkspaceChangeRecord> {
    if (input.before && input.before.byteLength > WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES) throw new WorkspaceError('The previous file is too large for change history', 413, 'WORKSPACE_FILE_TOO_LARGE')
    if (input.after.byteLength > WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES) throw new WorkspaceError('The new file is too large for change history', 413, 'WORKSPACE_FILE_TOO_LARGE')
    const metadata = this.metadataFile(input.projectId, input.bindingId, input.operationId)
    const existing = await this.readFile(metadata)
    if (existing) {
      if (existing.path !== input.path || existing.afterChecksum !== input.afterChecksum || existing.kind !== input.kind || existing.beforeChecksum !== input.beforeChecksum) throw new WorkspaceError('The operation already has a different file change', 409, 'WORKSPACE_FILE_OPERATION_REUSED')
      return existing
    }
    const changeId = randomBytes(18).toString('hex')
    const beforeFile = input.before ? this.snapshotFile(changeId, 'before') : null
    const afterFile = this.snapshotFile(changeId, 'after')
    await fs.mkdir(this.root, { recursive: true })
    // Write private snapshots before making the selected folder visible.
    if (input.before) await atomicWrite(beforeFile!, input.before)
    await atomicWrite(afterFile, input.after)
    const record: WorkspaceChangeRecord = {
      version: WORKSPACE_CHANGE_VERSION,
      changeId,
      projectId: input.projectId,
      bindingId: input.bindingId,
      operationId: input.operationId,
      path: input.path,
      kind: input.kind,
      status: 'applied',
      beforeChecksum: input.beforeChecksum,
      afterChecksum: input.afterChecksum,
      beforeFile,
      afterFile,
      beforeBytes: input.before?.byteLength ?? 0,
      afterBytes: input.after.byteLength,
      transaction: 'prepared',
      history: [],
      createdAt: input.now,
      updatedAt: input.now,
    }
    try {
      await atomicWrite(metadata, `${JSON.stringify(record, null, 2)}\n`)
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
      await Promise.all([
        beforeFile ? fs.rm(beforeFile, { force: true }) : Promise.resolve(),
        fs.rm(afterFile, { force: true }),
      ])
      const winner = await this.readFile(metadata)
      if (winner) return winner
      throw error
    }
    return record
  }

  async markApplied(record: WorkspaceChangeRecord, at = this.now()): Promise<WorkspaceChangeRecord> {
    const current = await this.find(record.projectId, record.bindingId, record.operationId)
    if (!current) throw invalid()
    if (current.transaction === 'applied' && current.history.some(entry => entry.action === 'write' && entry.status === 'done')) return current
    current.transaction = 'applied'
    current.status = 'applied'
    if (!current.history.some(entry => entry.action === 'write' && entry.status === 'done')) current.history.push({ id: current.operationId, action: 'write', status: 'done', at })
    current.updatedAt = at
    await this.save(current)
    return current
  }

  async readSnapshot(record: WorkspaceChangeRecord, which: 'before' | 'after'): Promise<Buffer | null> {
    const file = which === 'before' ? record.beforeFile : record.afterFile
    if (!file) return null
    const expected = which === 'before' ? record.beforeBytes : record.afterBytes
    const value = await this.snapshot(file, expected)
    const expectedChecksum = which === 'before' ? record.beforeChecksum : record.afterChecksum
    if (!expectedChecksum || checksum(value) !== expectedChecksum) throw invalid('Workspace file change snapshot checksum is invalid')
    return value
  }

  async beginAction(record: WorkspaceChangeRecord, action: WorkspaceChangeAction, requestId: string, at = this.now()): Promise<WorkspaceChangeRecord> {
    const current = await this.find(record.projectId, record.bindingId, record.operationId)
    if (!current) throw invalid()
    const prior = current.history.find(entry => entry.id === requestId)
    if (prior) {
      if (prior.action !== action) throw new WorkspaceError('The change request id was already used for another action', 409, 'WORKSPACE_FILE_CHANGE_REQUEST_REUSED')
      return current
    }
    if (current.pendingAction && current.pendingAction.id !== requestId) throw new WorkspaceError('Another change action is already in progress', 409, 'WORKSPACE_FILE_CHANGE_BUSY')
    current.pendingAction = { id: requestId, action, from: current.status, at }
    current.updatedAt = at
    await this.save(current)
    return current
  }

  async finishAction(record: WorkspaceChangeRecord, action: WorkspaceChangeAction, requestId: string, at = this.now()): Promise<WorkspaceChangeRecord> {
    const current = await this.find(record.projectId, record.bindingId, record.operationId)
    if (!current) throw invalid()
    const prior = current.history.find(entry => entry.id === requestId)
    if (prior) return current
    current.status = action === 'undo' ? 'undone' : 'applied'
    current.pendingAction = undefined
    current.transaction = 'applied'
    current.history.push({ id: requestId, action, status: 'done', at })
    current.history = current.history.slice(-MAX_HISTORY)
    current.updatedAt = at
    await this.save(current)
    return current
  }

  /** Recovery path deliberately separate from finishAction so a failed
   * receipt/history write can be reconciled by a fresh process. */
  async recoverAction(record: WorkspaceChangeRecord, action: WorkspaceChangeAction, requestId: string, at = this.now()): Promise<WorkspaceChangeRecord> {
    const current = await this.find(record.projectId, record.bindingId, record.operationId)
    if (!current) throw invalid()
    const prior = current.history.find(entry => entry.id === requestId)
    if (prior) return current
    current.status = action === 'undo' ? 'undone' : 'applied'
    current.pendingAction = undefined
    current.transaction = 'applied'
    current.history.push({ id: requestId, action, status: 'done', at })
    current.history = current.history.slice(-MAX_HISTORY)
    current.updatedAt = at
    await this.save(current)
    return current
  }

  async recordError(record: WorkspaceChangeRecord, action: WorkspaceChangeAction, requestId: string, message: string, at = this.now()): Promise<WorkspaceChangeRecord> {
    const current = await this.find(record.projectId, record.bindingId, record.operationId)
    if (!current) throw invalid()
    const prior = current.history.find(entry => entry.id === requestId)
    if (prior) return current
    current.pendingAction = undefined
    current.history.push({ id: requestId, action, status: 'error', at, message: message.slice(0, 500) })
    current.history = current.history.slice(-MAX_HISTORY)
    current.updatedAt = at
    await this.save(current)
    return current
  }

  async clearPending(record: WorkspaceChangeRecord, at = this.now()): Promise<WorkspaceChangeRecord> {
    const current = await this.find(record.projectId, record.bindingId, record.operationId)
    if (!current || !current.pendingAction) return current ?? record
    current.pendingAction = undefined
    current.updatedAt = at
    await this.save(current)
    return current
  }

  /** Apply one group transition to every underlying operation record.  The
   * caller has already committed each distinct path under the canonical lock;
   * this method only advances durable per-operation state and history. */
  async finishGroupAction(operationIds: string[], projectId: string, bindingId: string, action: WorkspaceChangeAction, requestId: string, at = this.now()): Promise<WorkspaceChangeRecord[]> {
    const records: WorkspaceChangeRecord[] = []
    for (const operationId of operationIds) {
      const record = await this.find(projectId, bindingId, operationId)
      if (!record) throw invalid('Workspace file change is unavailable')
      records.push(record)
    }
    for (const current of records) {
      const prior = current.history.find(entry => entry.id === requestId)
      if (prior) {
        if (prior.action !== action) throw new WorkspaceError('The change request id was already used for another action', 409, 'WORKSPACE_FILE_CHANGE_REQUEST_REUSED')
        continue
      }
      current.status = action === 'undo' ? 'undone' : 'applied'
      current.pendingAction = undefined
      current.transaction = 'applied'
      current.history.push({ id: requestId, action, status: 'done', at })
      current.history = current.history.slice(-MAX_HISTORY)
      current.updatedAt = at
      await this.save(current)
    }
    return (await Promise.all(operationIds.map(operationId => this.find(projectId, bindingId, operationId)))).filter((value): value is WorkspaceChangeRecord => Boolean(value))
  }

  async recordGroupError(operationIds: string[], projectId: string, bindingId: string, action: WorkspaceChangeAction, requestId: string, message: string, at = this.now()): Promise<void> {
    for (const operationId of operationIds) {
      const current = await this.find(projectId, bindingId, operationId)
      if (!current || current.history.some(entry => entry.id === requestId)) continue
      current.history.push({ id: requestId, action, status: 'error', at, message: message.slice(0, 500) })
      current.history = current.history.slice(-MAX_HISTORY)
      current.updatedAt = at
      await this.save(current)
    }
  }
}

function lines(text: string): string[] {
  const normalized = text.replace(/\r\n?/gu, '\n')
  if (normalized === '') return []
  const result = normalized.split('\n')
  if (result.length > 1 && result[result.length - 1] === '') result.pop()
  return result
}

/** A bounded, deterministic line diff. The common prefix/suffix is preserved. */
export function boundedChangeDiff(before: string | null, after: string): { lines: WorkspaceFileChangeDiffLine[]; truncated: boolean } {
  const oldLines = before === null ? [] : lines(before)
  const newLines = lines(after)
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++
  let suffix = 0
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix
    && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++
  const result: WorkspaceFileChangeDiffLine[] = []
  let truncated = false
  const push = (line: WorkspaceFileChangeDiffLine) => {
    if (result.length >= MAX_DIFF_LINES || result.reduce((sum, item) => sum + item.text.length, 0) + line.text.length > MAX_DIFF_CHARS) { truncated = true; return }
    result.push(line)
  }
  for (let index = 0; index < prefix && !truncated; index++) push({ kind: 'context', text: oldLines[index], oldLine: index + 1, newLine: index + 1 })
  const removed = oldLines.length - prefix - suffix
  const added = newLines.length - prefix - suffix
  for (let index = 0; index < removed && !truncated; index++) push({ kind: 'removed', text: oldLines[prefix + index], oldLine: prefix + index + 1 })
  for (let index = 0; index < added && !truncated; index++) push({ kind: 'added', text: newLines[prefix + index], newLine: prefix + index + 1 })
  for (let index = 0; index < suffix && !truncated; index++) {
    const oldLine = oldLines.length - suffix + index + 1
    const newLine = newLines.length - suffix + index + 1
    push({ kind: 'context', text: oldLines[oldLine - 1], oldLine, newLine })
  }
  return { lines: result, truncated }
}

export function bufferChangeDiff(before: Buffer | null, after: Buffer | null): WorkspaceFileChangeView['diff'] {
  if (before?.includes(0) || after?.includes(0)) return { lines: [], truncated: false, binary: true }
  try {
    const decode = (value: Buffer | null) => value === null ? null : new TextDecoder('utf-8', { fatal: true }).decode(value.subarray(0, MAX_DIFF_CHARS), { stream: value.length > MAX_DIFF_CHARS })
    const diff = boundedChangeDiff(decode(before), decode(after) ?? '')
    return { ...diff, truncated: diff.truncated || (before?.length ?? 0) > MAX_DIFF_CHARS || (after?.length ?? 0) > MAX_DIFF_CHARS }
  } catch { return { lines: [], truncated: false, binary: true } }
}

export async function changeView(store: WorkspaceFileChangeStore, record: WorkspaceChangeRecord): Promise<WorkspaceFileChangeView> {
  const beforeBuffer = await store.readSnapshot(record, 'before')
  const afterBuffer = await store.readSnapshot(record, 'after')
  const conflict = record.history.at(-1)?.status === 'error' ? record.history.at(-1)?.message : undefined
  return {
    changeId: record.changeId,
    operationId: record.operationId,
    path: record.path,
    kind: record.kind,
    status: record.status,
    beforeChecksum: record.beforeChecksum,
    afterChecksum: record.afterChecksum,
    diff: bufferChangeDiff(beforeBuffer, afterBuffer),
    canUndo: record.status === 'applied',
    canRedo: record.status === 'undone',
    ...(conflict ? { conflict } : {}),
    history: record.history.map(entry => ({ ...entry })),
  }
}
