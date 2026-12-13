import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from './config.js'
import { WorkspaceError } from './projectWorkspace.js'
import { MAX_PRESENTATION_BYTES, presentationParts } from './presentationParts.js'
import { officeText, redactFolderCredentials } from './projectFolderText.js'
import type { WorkspaceChangeAction, WorkspaceFileChangeView } from '../../packages/workspace-changes/contract.js'
import type { WorkspaceTaskChangesView } from '../../packages/workspace-changes/taskContract.js'
import {
  boundedChangeDiff,
  bufferChangeDiff,
  WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES,
  changeView,
  WorkspaceFileChangeStore,
  type WorkspaceChangeRecord,
  type WorkspaceGroupEntry,
  type WorkspaceGroupRecord,
} from './workspaceFileChanges.js'
import {
  WorkspaceFolderService,
  workspaceFolderService,
  type WorkspaceFolderBinding,
} from './workspaceFolder.js'
import {
  assertWorkspacePathVisible,
  isWorkspaceBuiltinIgnoredDirectory,
  isWorkspaceProtectedName,
  readWorkspaceIgnoreSnapshot,
  workspaceMayContainNegation,
  workspacePathPolicy,
  type WorkspaceIgnoreSnapshot,
} from './workspaceProjectContextVisibility.js'

/** The filesystem operations exposed to the board assistant. */
export type WorkspaceFileTool =
  | 'workspace.list'
  | 'workspace.search'
  | 'workspace.read_text'
  | 'workspace.create_directory'
  | 'workspace.write_text'
  | 'workspace.patch_text'
  | 'workspace.publish_output'

export interface WorkspaceFileToolLog {
  tool: WorkspaceFileTool
  projectId: string
  operationId: string
  path?: string
  checksum?: string
  bytes?: number
  result?: 'ok' | 'error'
}

export interface WorkspaceFileToolsOptions {
  /** Folder service used for admission and binding revalidation. */
  folderService?: Pick<WorkspaceFolderService, 'captureBinding' | 'assertBinding' | 'requestSync'> & {
    /** Optional on older test doubles; production service provides it. */
    withBinding?: <T>(projectId: string, expected: WorkspaceFolderBinding, operation: () => Promise<T>) => Promise<T>
  }
  /** Durable receipt directory. Defaults to portable server data, never the
   * selected project folder. Tests should provide an artifacts/.tmp path. */
  receiptRoot?: string
  /** Optional private change snapshot directory. Defaults below receiptRoot. */
  changeRoot?: string
  now?: () => number
  logger?: (event: WorkspaceFileToolLog) => void
  /** Import recognised text files into the workspace repository after writes. */
  syncAfterWrite?: boolean
}

/** Per-operation lifecycle hooks supplied by the Host. */
export interface WorkspaceFileExecutionOptions {
  /** Check the task state before admitting a workspace operation. */
  assertTaskActive?: () => Promise<void>
  /** Serialize the visible filesystem mutation with task cancellation. */
  canCommit?: <T>(operation: () => Promise<T>) => Promise<T>
}

interface ToolReceipt {
  version: 1
  state: 'prepared' | 'committed'
  projectId: string
  bindingId: string
  operationId: string
  tool: WorkspaceFileTool
  argsHash: string
  path?: string
  intendedChecksum?: string
  changeId?: string
  result?: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

interface ResolvedPath {
  absolute: string
  relative: string
}

const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_OFFICE_BYTES = 32 * 1024 * 1024
const MAX_TEXT_CHARS = 1_000_000
const PPTX_FILE = /\.pptx$/iu
const OFFICE_FILE = /\.(?:docx|xlsx)$/iu
const MAX_READ_CHARS = 200_000
const MAX_LIST_ENTRIES = 500
const MAX_SEARCH_RESULTS = 100
const MAX_SEARCH_DEPTH = 8
const MAX_SEARCH_FILES = 5_000
const MAX_SEARCH_BYTES = 32 * 1024 * 1024
const MAX_SEARCH_MS = 5_000
const OPERATION_ID_MAX = 200
const RECEIPT_VERSION = 1 as const

// Operation ids are intentionally not part of this lock key.  A canonical
// target can be updated by different model turns and by different
// WorkspaceFileTools instances in the same Host process.
const canonicalTargetLocks = new Map<string, Promise<void>>()

const TOOLS = new Set<WorkspaceFileTool>([
  'workspace.list',
  'workspace.search',
  'workspace.read_text',
  'workspace.create_directory',
  'workspace.write_text',
  'workspace.patch_text',
  'workspace.publish_output',
])

function isTool(value: unknown): value is WorkspaceFileTool {
  return typeof value === 'string' && TOOLS.has(value as WorkspaceFileTool)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, stable((value as Record<string, unknown>)[key])]))
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

function checksum(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function bytes(value: string | Buffer): number {
  return Buffer.byteLength(value, 'utf8')
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'EEXIST'
}

function isMissingParent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function asWorkspaceError(error: unknown): WorkspaceError {
  if (error instanceof WorkspaceError) return error
  return new WorkspaceError(error instanceof Error ? error.message : 'Workspace file operation failed', 500, 'WORKSPACE_FILE_IO')
}

function relativeOutput(root: string, absolute: string): string {
  const value = path.relative(root, absolute).split(path.sep).join('/')
  return value || '.'
}

function hiddenOrServiceName(part: string): boolean {
  return part.startsWith('.') || part.startsWith('~$') || part.endsWith('~')
    || /^\.canai(?:-|$)/iu.test(part)
    || /^(?:conversations|memory)$/iu.test(part)
}

function invalidWindowsName(part: string): boolean {
  // Keep the exposed workspace path language portable even when the server is
  // running on POSIX: these names are invalid or device aliases on Windows,
  // and ':' would otherwise address an NTFS alternate data stream.
  if (part === '.' || part === '..') return false
  if (/[\u0000-\u001f\u007f<>:"|?*]/u.test(part) || /[. ]$/u.test(part)) return true
  const trimmed = part.replace(/[. ]+$/u, '')
  const stem = trimmed.split('.', 1)[0]?.toLocaleUpperCase() ?? ''
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u.test(stem)
}

function parseRelative(raw: unknown, allowRoot = false): string {
  if (typeof raw !== 'string' || !raw.trim() || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new WorkspaceError('A relative project-folder path is required', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  if (raw !== '.' && /[. ]$/u.test(raw)) {
    throw new WorkspaceError('Workspace file paths contain an invalid Windows name', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  const value = raw.trim()
  // path.isAbsolute is platform-dependent, so explicitly reject all common
  // Windows/POSIX absolute forms even when the server runs on another OS.
  if (path.isAbsolute(value) || /^[\\/]/u.test(value) || /^(?:[A-Za-z]:|[\\/]{2})/u.test(value)) {
    throw new WorkspaceError('Workspace file paths must be relative', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  const rawParts = value.split(/[\\/]+/u)
  if (rawParts.some(invalidWindowsName)) {
    throw new WorkspaceError('Workspace file paths contain an invalid Windows name', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  if (rawParts.some(part => part === '..' || (part === '.' && value !== '.'))) {
    throw new WorkspaceError('Workspace file paths cannot traverse their project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  if (value !== '.' && rawParts.some(hiddenOrServiceName)) {
    throw new WorkspaceError('Hidden and project-service files are not available to the assistant', 403, 'WORKSPACE_FILE_PROTECTED')
  }
  const normalized = path.normalize(value)
  if (normalized === '..' || normalized.startsWith(`..${path.sep}`) || path.isAbsolute(normalized)) {
    throw new WorkspaceError('Workspace file paths cannot escape their project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  if (!allowRoot && normalized === '.') {
    throw new WorkspaceError('A file path is required', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  return normalized
}

function asBoundService(service: WorkspaceFileToolsOptions['folderService']): NonNullable<WorkspaceFileToolsOptions['folderService']> {
  return service ?? workspaceFolderService
}

function limitNumber(value: unknown, fallback: number, max: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new WorkspaceError(`${name} must be an integer between 1 and ${max}`, 400, 'WORKSPACE_FILE_LIMIT_INVALID')
  }
  return value
}

function lineOption(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100_000) {
    throw new WorkspaceError(`${name} must be an integer between 1 and 100000`, 400, 'WORKSPACE_FILE_LIMIT_INVALID')
  }
  return value
}

function sliceLines(text: string, startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined && endLine === undefined) return text
  const lines = text.split('\n')
  return lines.slice((startLine ?? 1) - 1, endLine ?? lines.length).join('\n')
}

async function writeAtomic(file: string, value: string | Uint8Array): Promise<void> {
  const temporary = `${file}.canai-tool-tmp-${hashValue(`${Date.now()}-${Math.random()}`)}`
  try {
    await fs.writeFile(temporary, value, { ...(typeof value === 'string' ? { encoding: 'utf8' as const } : {}), flag: 'wx', mode: 0o600 })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function withCommitBarrier<T>(options: WorkspaceFileExecutionOptions | undefined, operation: () => Promise<T>): Promise<T> {
  return options?.canCommit ? options.canCommit(operation) : operation()
}

function portableRelative(raw: unknown, allowRoot: boolean): string {
  return parseRelative(raw, allowRoot).replace(/\\/gu, '/')
}

/**
 * Create a file without replacing a concurrently-created target.  Linking a
 * prepared temporary file is atomic on the filesystems used by CanAI; the
 * wx fallback covers filesystems where hard links are unavailable.
 */
async function atomicCreate(file: string, value: string | Uint8Array): Promise<boolean> {
  const temporary = `${file}.canai-tool-tmp-${hashValue(`${Date.now()}-${Math.random()}`)}`
  try {
    await fs.writeFile(temporary, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    try {
      await fs.link(temporary, file)
      return true
    } catch (error) {
      if (isAlreadyExists(error)) return false
      if (!['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOSYS'].includes(String((error as NodeJS.ErrnoException)?.code))) throw error
      try {
        const handle = await fs.open(file, 'wx', 0o600)
        try { await handle.writeFile(value, typeof value === 'string' ? 'utf8' : undefined); await handle.sync() } finally { await handle.close() }
        return true
      } catch (fallbackError) {
        if (isAlreadyExists(fallbackError)) return false
        throw fallbackError
      }
    }
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
  }
}

function canonicalTargetKey(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLocaleLowerCase() : resolved
}

async function withCanonicalTargetLock<T>(target: string, operation: () => Promise<T>): Promise<T> {
  const key = canonicalTargetKey(target)
  const previous = canonicalTargetLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  canonicalTargetLocks.set(key, current)
  await previous
  try { return await operation() } finally {
    release()
    if (canonicalTargetLocks.get(key) === current) canonicalTargetLocks.delete(key)
  }
}

/** Acquire a deterministic set of process-wide target locks.  Sorting before
 * admission prevents deadlocks when two group actions touch overlapping files. */
async function withCanonicalTargetLocks<T>(targets: string[], operation: () => Promise<T>): Promise<T> {
  const unique = [...new Map(targets.map(target => [canonicalTargetKey(target), target])).values()]
    .sort((left, right) => canonicalTargetKey(left).localeCompare(canonicalTargetKey(right)))
  const acquire = async (index: number): Promise<T> => {
    if (index >= unique.length) return operation()
    return withCanonicalTargetLock(unique[index]!, () => acquire(index + 1))
  }
  return acquire(0)
}

export class WorkspaceFileTools {
  private readonly folderService: NonNullable<WorkspaceFileToolsOptions['folderService']>
  private readonly receiptRoot: string
  private readonly changeStore: WorkspaceFileChangeStore
  private readonly now: () => number
  private readonly logger?: (event: WorkspaceFileToolLog) => void
  private readonly syncAfterWrite: boolean
  private readonly operationLocks = new Map<string, Promise<void>>()

  constructor(options: WorkspaceFileToolsOptions = {}) {
    this.folderService = asBoundService(options.folderService)
    this.receiptRoot = path.resolve(options.receiptRoot ?? path.join(path.dirname(config.projectFile), 'workspace-file-tools'))
    this.now = options.now ?? (() => Date.now())
    this.changeStore = new WorkspaceFileChangeStore(path.resolve(options.changeRoot ?? path.join(this.receiptRoot, 'changes')), { now: this.now })
    this.logger = options.logger
    this.syncAfterWrite = options.syncAfterWrite === true
  }

  /** Revalidate a task's captured physical folder without touching a file. */
  async assertBinding(projectId: string, expected: WorkspaceFolderBinding): Promise<string> {
    return this.folderService.assertBinding(projectId, expected)
  }

  /** Host preflight for a draft batch. Contents never enter model arguments. */
  async inspectVersion(projectId: string, binding: WorkspaceFolderBinding, filePath: string): Promise<{ exists: boolean; checksum: string | null }> {
    return this.withBindingGate(projectId, binding, async () => {
      const target = await this.resolvePath(binding, filePath, { allowMissingParents: true })
      await this.visibility(binding, target.absolute)
      return withCanonicalTargetLocks([target.absolute], async () => {
        const info = await this.assertTarget(target.absolute)
        if (info && !info.isFile()) throw new WorkspaceError(`The target is not a file: ${filePath}`, 409, 'WORKSPACE_FILE_CONFLICT')
        return this.currentFileState(target.absolute)
      })
    })
  }

  async committedWrite(projectId: string, binding: WorkspaceFolderBinding, operationId: string): Promise<Record<string, unknown> | null> {
    await this.assertBinding(projectId, binding)
    const receipt = await this.readReceipt(this.receiptFile(projectId, binding.bindingId, operationId))
    return receipt?.state === 'committed' && receipt.result ? receipt.result : null
  }

  /** Shared locks and physical binding gate for a versioned path transaction. */
  async withPathVersions<T>(projectId: string, binding: WorkspaceFolderBinding, paths: string[], run: (root: string) => Promise<T>): Promise<T> {
    return this.withBindingGate(projectId, binding, async () => {
      const targets = await Promise.all(paths.map(name => this.resolvePath(binding, name, { allowMissingParents: true })))
      return withCanonicalTargetLocks([binding.root, ...targets.map(row => row.absolute)], async () => {
        await this.folderService.assertBinding(projectId, binding)
        return run(binding.root)
      })
    })
  }

  async captureVersion(projectId: string, binding: WorkspaceFolderBinding, filePath: string): Promise<{ checksum: string; buffer: Buffer }> {
    return this.withBindingGate(projectId, binding, async () => {
      const target = await this.resolvePath(binding, filePath)
      await this.visibility(binding, target.absolute)
      return withCanonicalTargetLocks([target.absolute], () => this.readBinary(target.absolute))
    })
  }

  private receiptFile(projectId: string, bindingId: string, operationId: string): string {
    const key = hashValue(`${projectId}\u0000${bindingId}\u0000${operationId}`)
    return path.join(this.receiptRoot, `${key}.json`)
  }

  private async readReceipt(file: string): Promise<ToolReceipt | null> {
    try {
      const info = await fs.lstat(file)
      if (info.isSymbolicLink() || !info.isFile() || info.size > 2_000_000) throw new WorkspaceError('Workspace tool receipt is invalid', 500, 'WORKSPACE_FILE_RECEIPT_INVALID')
      const value = JSON.parse(await fs.readFile(file, 'utf8')) as ToolReceipt
      if (value.version !== RECEIPT_VERSION || (value.state !== 'prepared' && value.state !== 'committed')) throw new WorkspaceError('Workspace tool receipt is invalid', 500, 'WORKSPACE_FILE_RECEIPT_INVALID')
      return value
    } catch (error) {
      if (isNotFound(error)) return null
      if (error instanceof WorkspaceError) throw error
      throw new WorkspaceError('Workspace tool receipt is unreadable', 500, 'WORKSPACE_FILE_RECEIPT_INVALID')
    }
  }

  private async writeReceipt(file: string, receipt: ToolReceipt): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await writeAtomic(file, `${JSON.stringify(receipt, null, 2)}\n`)
  }

  private async withOperationLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operationLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    this.operationLocks.set(key, current)
    await previous
    try { return await operation() } finally {
      release()
      if (this.operationLocks.get(key) === current) this.operationLocks.delete(key)
    }
  }

  private log(event: WorkspaceFileToolLog): void {
    try { this.logger?.(event) } catch { /* Diagnostics must never break a file operation. */ }
  }

  private async checkParents(root: string, target: string, allowMissing: boolean): Promise<void> {
    // The root itself has no parent inside the selected folder.  Root-level
    // list/search calls still assert the directory separately, but must not be
    // rejected as an apparent escape merely because dirname(root) is outside.
    if (path.resolve(root) === path.resolve(target)) return
    const parent = path.dirname(target)
    if (!within(root, parent)) throw new WorkspaceError('Workspace file path escaped its project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
    const parts = path.relative(root, parent).split(path.sep).filter(Boolean)
    let current = root
    for (const part of parts) {
      current = path.join(current, part)
      const info = await fs.lstat(current).catch(error => {
        if (isMissingParent(error) && allowMissing) return null
        if (isMissingParent(error)) throw new WorkspaceError('The workspace directory does not exist', 404, 'WORKSPACE_FILE_DIRECTORY_MISSING')
        throw error
      })
      if (!info) break
      if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkspaceError('Workspace file directories must not be links or junctions', 409, 'WORKSPACE_FILE_SYMLINK')
      const real = await fs.realpath(current)
      if (path.resolve(real) !== path.resolve(current)) throw new WorkspaceError('Workspace file directories must not be links or junctions', 409, 'WORKSPACE_FILE_SYMLINK')
    }
  }

  private async resolvePath(binding: WorkspaceFolderBinding, raw: unknown, options: { allowRoot?: boolean; allowMissingParents?: boolean } = {}): Promise<ResolvedPath> {
    const relative = parseRelative(raw, options.allowRoot === true)
    const absolute = path.resolve(binding.root, relative)
    if (!within(binding.root, absolute)) throw new WorkspaceError('Workspace file path escaped its project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
    await this.checkParents(binding.root, absolute, options.allowMissingParents === true)
    return { absolute, relative: relativeOutput(binding.root, absolute) }
  }

  /** Apply the same local visibility policy used by project_context.  The
   * snapshot is intentionally read for every operation so edits to a
   * .gitignore become visible immediately and cannot be pinned by a cache. */
  private async visibility(binding: WorkspaceFolderBinding, target: string, isDirectory = false): Promise<WorkspaceIgnoreSnapshot> {
    const snapshot = await readWorkspaceIgnoreSnapshot(binding.root, target, binding.draftTaskId ? binding.root : undefined)
    assertWorkspacePathVisible(binding.root, target, snapshot, isDirectory)
    return snapshot
  }

  private async assertTarget(target: string, expected: 'file' | 'directory' | 'missing' = 'missing'): Promise<import('node:fs').Stats | null> {
    const info = await fs.lstat(target).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!info) {
      if (expected === 'file' || expected === 'directory') throw new WorkspaceError('The workspace path does not exist', 404, 'WORKSPACE_FILE_NOT_FOUND')
      return null
    }
    if (info.isSymbolicLink()) throw new WorkspaceError('Workspace file links and junctions are not available to the assistant', 403, 'WORKSPACE_FILE_SYMLINK')
    if (info.isFile() && info.nlink > 1) throw new WorkspaceError('Hard-linked workspace files are not available to the assistant', 403, 'WORKSPACE_FILE_HARDLINK')
    if (expected === 'file' && !info.isFile()) throw new WorkspaceError('The workspace path is not a regular file', 409, 'WORKSPACE_FILE_TYPE')
    if (expected === 'directory' && !info.isDirectory()) throw new WorkspaceError('The workspace path is not a directory', 409, 'WORKSPACE_FILE_TYPE')
    return info
  }

  private decodeText(buffer: Buffer, file: string): string {
    if (buffer.includes(0)) throw new WorkspaceError(`Binary file is not supported: ${relativeOutput('', file)}`, 415, 'WORKSPACE_FILE_BINARY_UNSUPPORTED')
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      throw new WorkspaceError('The selected file is not valid UTF-8 text', 415, 'WORKSPACE_FILE_BINARY_UNSUPPORTED')
    }
  }

  private async readUtf8(target: string): Promise<{ text: string; checksum: string; bytes: number; buffer: Buffer }> {
    const info = await this.assertTarget(target, 'file')
    if (!info || info.size > MAX_FILE_BYTES) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
    // Do not trust the pre-read lstat size: an external writer can grow the
    // file while it is being read.  A fixed-size buffer keeps that race
    // bounded and lets us reject the file once it exceeds the public limit.
    const handle = await fs.open(target, 'r')
    let buffer: Buffer
    try {
      buffer = Buffer.allocUnsafe(MAX_FILE_BYTES + 1)
      let offset = 0
      while (offset < buffer.length) {
        const read = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (read.bytesRead === 0) break
        offset += read.bytesRead
      }
      if (offset > MAX_FILE_BYTES) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
      buffer = buffer.subarray(0, offset)
      const latest = await handle.stat()
      if (latest.isSymbolicLink() || !latest.isFile() || latest.nlink > 1) {
        throw new WorkspaceError('The selected file changed to an unsupported file', 409, latest.nlink > 1 ? 'WORKSPACE_FILE_HARDLINK' : 'WORKSPACE_FILE_TYPE')
      }
    } finally {
      await handle.close().catch(() => undefined)
    }
    const text = this.decodeText(buffer, target)
    if (text.length > MAX_TEXT_CHARS) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
    return { text, checksum: checksum(buffer), bytes: buffer.byteLength, buffer }
  }

  private async readBoundedBytes(target: string, maxBytes: number): Promise<{ buffer: Buffer; checksum: string; bytes: number }> {
    const info = await this.assertTarget(target, 'file')
    if (!info || info.size > maxBytes) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
    const handle = await fs.open(target, 'r')
    let buffer: Buffer
    try {
      buffer = Buffer.allocUnsafe(info.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const read = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (read.bytesRead === 0) break
        offset += read.bytesRead
      }
      const latest = await handle.stat()
      if (latest.isSymbolicLink() || !latest.isFile() || latest.nlink > 1) {
        throw new WorkspaceError('The selected file changed to an unsupported file', 409, latest.nlink > 1 ? 'WORKSPACE_FILE_HARDLINK' : 'WORKSPACE_FILE_TYPE')
      }
      if (offset > maxBytes || latest.size > maxBytes) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
      if (offset !== info.size || latest.size !== info.size) throw new WorkspaceError('The selected file changed during reading', 409, 'WORKSPACE_FILE_CONFLICT')
      const data = buffer.subarray(0, offset)
      return { buffer: data, bytes: data.length, checksum: checksum(data) }
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  private async readOfficeText(target: string, relativePath: string): Promise<{ text: string; checksum: string; bytes: number; extractedFrom: 'pptx' | 'docx' | 'xlsx' }> {
    const isPptx = PPTX_FILE.test(target)
    const extractedFrom: 'pptx' | 'docx' | 'xlsx' = isPptx
      ? 'pptx'
      : /\.docx$/iu.test(target) ? 'docx' : 'xlsx'
    const { buffer, bytes, checksum: digest } = await this.readBoundedBytes(target, isPptx ? MAX_PRESENTATION_BYTES : MAX_OFFICE_BYTES)
    let extracted: string
    try {
      if (isPptx) {
        const parts = presentationParts(buffer)
        const repeated = new Set(parts.assets.filter(asset => asset.slides.length >= Math.max(3, parts.slides.length / 2)).map(asset => asset.entry.name))
        const blocks = [
          `Presentation: ${relativePath} (${parts.slides.length} slides; extracted slide text and notes only, embedded media not rendered)`,
          ...parts.slides.map((slide) => {
            const assets = slide.assets.filter(name => !repeated.has(name)).map(name => path.posix.basename(name))
            const labels = assets.length ? [...new Set(Object.values(slide.assetLabels ?? {}).flat())].filter(Boolean) : []
            return [
              `Slide ${slide.number}:`,
              slide.text,
              slide.notes ? `Notes:\n${slide.notes}` : '',
              assets.length ? `Embedded media: ${assets.join(', ')}` : '',
              labels.length ? `Media labels: ${labels.join(', ')}` : '',
              ...slide.gaps.map(gap => `Coverage gap: ${gap}`),
            ].filter(Boolean).join('\n')
          }),
          ...(repeated.size ? [`Repeated template assets omitted per slide: ${repeated.size}`] : []),
        ]
        extracted = blocks.join('\n\n')
      } else {
        extracted = officeText(buffer)
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      const message = error instanceof Error ? error.message : 'Could not extract Office document text'
      if (/exceeds/iu.test(message)) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
      throw new WorkspaceError(`Could not extract text from ${relativePath}: ${message}`, 415, 'WORKSPACE_FILE_BINARY_UNSUPPORTED')
    }
    const text = redactFolderCredentials(extracted).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, ' ')
    if (text.length > MAX_TEXT_CHARS) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
    return { text, checksum: digest, bytes, extractedFrom }
  }

  private async readBinary(target: string): Promise<{ checksum: string; bytes: number; buffer: Buffer }> {
    const info = await this.assertTarget(target, 'file')
    if (!info || info.size > WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES) throw new WorkspaceError('The output exceeds the 64 MB version limit', 413, 'WORKSPACE_FILE_TOO_LARGE')
    const handle = await fs.open(target, 'r')
    try {
      const buffer = Buffer.allocUnsafe(info.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const part = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (part.bytesRead === 0) break
        offset += part.bytesRead
      }
      const latest = await handle.stat()
      if (offset !== info.size || latest.size !== info.size || latest.nlink > 1 || !latest.isFile()) throw new WorkspaceError('The output changed during reading', 409, 'WORKSPACE_FILE_CONFLICT')
      const data = buffer.subarray(0, offset)
      return { buffer: data, bytes: data.length, checksum: checksum(data) }
    } finally { await handle.close() }
  }

  /** Host-only publication of captured command output; bytes never come from model JSON. */
  async publishOutput(projectId: string, targetPath: string, body: Buffer, operationId: string, binding: WorkspaceFolderBinding, expectedChecksum?: string, options?: WorkspaceFileExecutionOptions): Promise<Record<string, unknown>> {
    if (body.length > WORKSPACE_CHANGE_MAX_SNAPSHOT_BYTES) throw new WorkspaceError('The output exceeds the 64 MB version limit', 413, 'WORKSPACE_FILE_TOO_LARGE')
    return this.execute(projectId, 'workspace.publish_output', { path: targetPath, contentChecksum: checksum(body), ...(expectedChecksum ? { expectedChecksum } : {}) }, operationId, binding, options, body)
  }

  private async list(binding: WorkspaceFolderBinding, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const target = await this.resolvePath(binding, args.path ?? '.', { allowRoot: true })
    await this.assertTarget(target.absolute, 'directory')
    const ignore = await this.visibility(binding, target.absolute, true)
    const maxEntries = limitNumber(args.maxEntries, MAX_LIST_ENTRIES, MAX_LIST_ENTRIES, 'maxEntries')
    const visible: import('node:fs').Dirent[] = []
    let visibleCount = 0
    const directory = await fs.opendir(target.absolute)
    try {
      for await (const entry of directory) {
        if (hiddenOrServiceName(entry.name)) continue
        visibleCount++
        visible.push(entry)
        visible.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
        if (visible.length > maxEntries) visible.pop()
      }
    } finally {
      await directory.close().catch(() => undefined)
    }
    const truncated = visibleCount > maxEntries
    const result: Array<Record<string, unknown>> = []
    for (const entry of visible) {
      const child = path.join(target.absolute, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (isWorkspaceProtectedName(entry.name) || isWorkspaceBuiltinIgnoredDirectory(entry.name)) continue
        if (workspacePathPolicy(binding.root, child, ignore, true) !== 'visible') continue
        result.push({ path: relativeOutput(binding.root, child), type: 'directory' })
        continue
      }
      if (!entry.isFile()) continue
      if (isWorkspaceProtectedName(entry.name) || workspacePathPolicy(binding.root, child, ignore, false) !== 'visible') continue
      const info = await fs.lstat(child)
      if (info.nlink > 1) continue
      if (info.size > MAX_FILE_BYTES) { result.push({ path: relativeOutput(binding.root, child), type: 'file', bytes: info.size, binary: true }); continue }
      try {
        const text = await this.readUtf8(child)
        result.push({ path: relativeOutput(binding.root, child), type: 'file', bytes: text.bytes, checksum: text.checksum })
      } catch (error) {
        const reason = asWorkspaceError(error)
        if (reason.code === 'WORKSPACE_FILE_BINARY_UNSUPPORTED' || reason.code === 'WORKSPACE_FILE_TOO_LARGE') result.push({ path: relativeOutput(binding.root, child), type: 'file', bytes: info.size, binary: true })
        else if (reason.code === 'WORKSPACE_FILE_HARDLINK') continue
        else throw reason
      }
    }
    return { path: target.relative, entries: result, truncated }
  }

  private async search(binding: WorkspaceFolderBinding, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 500) throw new WorkspaceError('A non-empty search query is required', 400, 'WORKSPACE_FILE_QUERY_INVALID')
    const query = args.query.trim().toLocaleLowerCase()
    const target = await this.resolvePath(binding, args.path ?? '.', { allowRoot: true })
    await this.assertTarget(target.absolute, 'directory')
    await this.visibility(binding, target.absolute, true)
    const maxResults = limitNumber(args.maxResults, MAX_SEARCH_RESULTS, MAX_SEARCH_RESULTS, 'maxResults')
    const excerptChars = limitNumber(args.excerptChars, 240, 2000, 'excerptChars')
    const results: Array<Record<string, unknown>> = []
    let filesSeen = 0
    let entriesSeen = 0
    let scannedBytes = 0
    let truncated = false
    const deadline = Date.now() + MAX_SEARCH_MS
    type SearchFile = { absolute: string; relative: string; pathLower: string }
    const contentCandidates: SearchFile[] = []
    let processedFiles = 0
    const ignoreCache = new Map<string, WorkspaceIgnoreSnapshot>()
    const ignoreFor = async (directory: string): Promise<WorkspaceIgnoreSnapshot> => {
      const key = path.resolve(directory)
      const prior = ignoreCache.get(key)
      if (prior) return prior
      const snapshot = await readWorkspaceIgnoreSnapshot(binding.root, key, binding.draftTaskId ? binding.root : undefined)
      ignoreCache.set(key, snapshot)
      return snapshot
    }
    const scan = async (file: SearchFile): Promise<boolean> => {
      if (results.length >= maxResults) return false
      processedFiles++
      if (scannedBytes >= MAX_SEARCH_BYTES || Date.now() >= deadline) { truncated = true; return false }
      let read: { text: string; checksum: string; bytes: number }
      try {
        const info = await this.assertTarget(file.absolute, 'file')
        if (!info || info.size > MAX_FILE_BYTES) return true
        if (scannedBytes + info.size > MAX_SEARCH_BYTES) { truncated = true; return false }
        scannedBytes += info.size
        read = await this.readUtf8(file.absolute)
      } catch (error) {
        const reason = asWorkspaceError(error)
        if (reason.code === 'WORKSPACE_FILE_BINARY_UNSUPPORTED' || reason.code === 'WORKSPACE_FILE_TOO_LARGE' || reason.code === 'WORKSPACE_FILE_HARDLINK') return true
        throw reason
      }
      const lower = read.text.toLocaleLowerCase()
      const index = lower.indexOf(query)
      if (index < 0 && !file.pathLower.includes(query)) return true
      const start = Math.max(0, index - Math.floor(excerptChars / 2))
      const end = Math.min(read.text.length, start + excerptChars)
      results.push({ path: file.relative, checksum: read.checksum, bytes: read.bytes, excerpt: read.text.slice(start, end), ...(start > 0 ? { excerptTruncatedBefore: true } : {}), ...(end < read.text.length ? { excerptTruncatedAfter: true } : {}) })
      return true
    }
    // Visit each directory before its descendants, and read name matches as
    // soon as they are found. A large subtree must not hide a root-level
    // match behind either the entry limit or the shared time deadline.
    const directories = [{ absolute: target.absolute, depth: 0 }]
    discovery: for (let next = 0; next < directories.length; next++) {
      if (entriesSeen >= MAX_SEARCH_FILES || Date.now() >= deadline) { truncated = true; break }
      const directory = directories[next]
      const ignore = await ignoreFor(directory.absolute)
      const handle = await fs.opendir(directory.absolute)
      try {
        for await (const entry of handle) {
          if (entriesSeen >= MAX_SEARCH_FILES || Date.now() >= deadline) { truncated = true; break discovery }
          entriesSeen++
          if (hiddenOrServiceName(entry.name) || isWorkspaceProtectedName(entry.name) || entry.isSymbolicLink()) continue
          const child = path.join(directory.absolute, entry.name)
          if (entry.isDirectory()) {
            if (isWorkspaceBuiltinIgnoredDirectory(entry.name)) continue
            const policy = workspacePathPolicy(binding.root, child, ignore, true)
            if (policy === 'ignored' && !workspaceMayContainNegation(ignore, child)) continue
            if (directory.depth < MAX_SEARCH_DEPTH) directories.push({ absolute: child, depth: directory.depth + 1 })
            else truncated = true
            continue
          }
          if (!entry.isFile()) continue
          if (workspacePathPolicy(binding.root, child, ignore, false) !== 'visible') continue
          filesSeen++
          const relative = relativeOutput(binding.root, child)
          const file = { absolute: child, relative, pathLower: relative.toLocaleLowerCase() }
          if (file.pathLower.includes(query)) {
            if (!(await scan(file))) break discovery
            if (results.length >= maxResults) { truncated = true; break discovery }
          } else contentCandidates.push(file)
        }
      } finally {
        await handle.close().catch(() => undefined)
      }
    }
    if (results.length < maxResults && !truncated) {
      for (const file of contentCandidates) {
        if (!(await scan(file))) break
      }
    }
    if (results.length >= maxResults && processedFiles < filesSeen) truncated = true
    return { path: target.relative, query: args.query.trim(), results, truncated,
      scannedFiles: filesSeen, scannedBytes }
  }

  private async readText(binding: WorkspaceFolderBinding, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const target = await this.resolvePath(binding, args.path)
    await this.visibility(binding, target.absolute, false)
    const maxChars = limitNumber(args.maxChars, MAX_READ_CHARS, MAX_READ_CHARS, 'maxChars')
    const startLine = lineOption(args.startLine, 'startLine')
    const endLine = lineOption(args.endLine, 'endLine')
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new WorkspaceError('endLine must be greater than or equal to startLine', 400, 'WORKSPACE_FILE_LIMIT_INVALID')
    }
    const read = PPTX_FILE.test(target.absolute) || OFFICE_FILE.test(target.absolute)
      ? await this.readOfficeText(target.absolute, target.relative)
      : await this.readUtf8(target.absolute)
    const selected = sliceLines(read.text, startLine, endLine)
    const text = selected.slice(0, maxChars)
    return {
      path: target.relative,
      text,
      checksum: read.checksum,
      bytes: read.bytes,
      ...('extractedFrom' in read ? { extractedFrom: read.extractedFrom } : {}),
      ...(text.length < selected.length || selected.length < read.text.length ? { truncated: true } : {}),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    }
  }

  private async createDirectory(binding: WorkspaceFolderBinding, args: Record<string, unknown>, options?: WorkspaceFileExecutionOptions): Promise<Record<string, unknown>> {
    const target = await this.resolvePath(binding, args.path, { allowMissingParents: true })
    await this.visibility(binding, target.absolute, true)
    const before = await this.assertTarget(target.absolute)
    if (before && !before.isDirectory()) throw new WorkspaceError('The target already exists and is not a directory', 409, 'WORKSPACE_FILE_CONFLICT')
    if (before?.isDirectory()) return { path: target.relative, created: false }
    await withCommitBarrier(options, () => fs.mkdir(target.absolute, { recursive: true }))
    await this.assertTarget(target.absolute, 'directory')
    return { path: target.relative, created: true }
  }

  private async writeText(projectId: string, binding: WorkspaceFolderBinding, args: Record<string, unknown>, receipt: ToolReceipt, options?: WorkspaceFileExecutionOptions, capturedBody?: Buffer): Promise<Record<string, unknown>> {
    const target = await this.resolvePath(binding, args.path)
    await this.visibility(binding, target.absolute, false)
    if (!capturedBody && (typeof args.text !== 'string' || args.text.length > MAX_TEXT_CHARS || bytes(args.text) > MAX_FILE_BYTES)) throw new WorkspaceError('Text must be UTF-8 and at most 4 MB', 413, 'WORKSPACE_FILE_TOO_LARGE')
    const text = capturedBody ?? args.text as string
    const readCurrent = (file: string) => capturedBody ? this.readBinary(file) : this.readUtf8(file)
    const expected = args.expectedChecksum
    if (expected !== undefined && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/iu.test(expected))) throw new WorkspaceError('expectedChecksum must be a SHA-256 checksum', 400, 'WORKSPACE_FILE_CHECKSUM_INVALID')
    const contentChecksum = checksum(text)
    if (receipt.intendedChecksum && receipt.intendedChecksum !== contentChecksum) throw new WorkspaceError('The operation receipt does not match the requested text', 409, 'WORKSPACE_FILE_OPERATION_REUSED')
    if (!receipt.intendedChecksum) {
      receipt.intendedChecksum = contentChecksum
      receipt.path = target.relative
      await this.writeReceipt(this.receiptFile(projectId, binding.bindingId, receipt.operationId), receipt)
    }
    const replay = async (current: { checksum: string; bytes: number; created?: boolean; updated?: boolean }): Promise<Record<string, unknown>> => {
      const existing = await this.changeStore.find(projectId, binding.bindingId, receipt.operationId)
      if (existing && existing.afterChecksum === contentChecksum) {
        const applied = existing.transaction === 'prepared' ? await this.changeStore.markApplied(existing, this.now()) : existing
        receipt.changeId = applied.changeId
        receipt.updatedAt = this.now()
        await this.writeReceipt(this.receiptFile(projectId, binding.bindingId, receipt.operationId), receipt)
        return { path: target.relative, checksum: current.checksum, bytes: current.bytes, created: false, updated: false, replayed: true, changeId: applied.changeId }
      }
      return { path: target.relative, checksum: current.checksum, bytes: current.bytes, created: false, updated: false, replayed: true }
    }
    return withCanonicalTargetLock(target.absolute, async () => {
      await this.folderService.assertBinding(projectId, binding)
      await this.checkParents(binding.root, target.absolute, false)
      let info = await this.assertTarget(target.absolute)
      let currentChecksum: string | undefined
      if (info) {
        if (!info.isFile()) throw new WorkspaceError('The target already exists and is not a regular file', 409, 'WORKSPACE_FILE_CONFLICT')
        const current = await readCurrent(target.absolute)
        currentChecksum = current.checksum
        if (expected === undefined) {
          if (!(receipt.state === 'prepared' && currentChecksum === contentChecksum)) throw new WorkspaceError('Refusing to overwrite an existing file without expectedChecksum', 409, 'WORKSPACE_FILE_CONFLICT')
          return replay(current)
        }
        if (currentChecksum !== expected && currentChecksum !== contentChecksum) throw new WorkspaceError('The target changed; expectedChecksum does not match', 409, 'WORKSPACE_FILE_CONFLICT')
        if (currentChecksum === contentChecksum) return replay(current)
      } else if (expected !== undefined) {
        throw new WorkspaceError('expectedChecksum cannot match a missing file', 409, 'WORKSPACE_FILE_CONFLICT')
      }

      // Recheck the canonical target immediately before commit.  The
      // process-wide target lock serializes different operation ids and
      // WorkspaceFileTools instances; this latest read makes a second writer
      // observe the first one's checksum instead of blindly replacing it.
      await this.folderService.assertBinding(projectId, binding)
      await this.checkParents(binding.root, target.absolute, false)
      const latestInfo = await this.assertTarget(target.absolute)
      if (info && !latestInfo) throw new WorkspaceError('The target changed while it was being written', 409, 'WORKSPACE_FILE_CONFLICT')
      let beforeSnapshot: Buffer | null = null
      if (latestInfo) {
        const latest = await readCurrent(target.absolute)
        beforeSnapshot = latest.buffer
        if (expected === undefined) {
          if (!(receipt.state === 'prepared' && latest.checksum === contentChecksum)) throw new WorkspaceError('Refusing to overwrite an existing file without expectedChecksum', 409, 'WORKSPACE_FILE_CONFLICT')
          return replay(latest)
        }
        if (latest.checksum !== expected && latest.checksum !== contentChecksum) throw new WorkspaceError('The target changed; expectedChecksum does not match', 409, 'WORKSPACE_FILE_CONFLICT')
        if (latest.checksum === contentChecksum) return replay(latest)
        info = latestInfo
      } else {
        info = null
      }

      const change = await this.changeStore.prepare({
        projectId,
        bindingId: binding.bindingId,
        operationId: receipt.operationId,
        path: target.relative,
        before: beforeSnapshot,
        after: typeof text === 'string' ? Buffer.from(text, 'utf8') : text,
        beforeChecksum: beforeSnapshot ? checksum(beforeSnapshot) : null,
        afterChecksum: contentChecksum,
        kind: beforeSnapshot ? 'modified' : 'created',
        now: this.now(),
      })
      receipt.changeId = change.changeId
      receipt.updatedAt = this.now()
      await this.writeReceipt(this.receiptFile(projectId, binding.bindingId, receipt.operationId), receipt)

      let created = false
      if (!info) {
        created = await withCommitBarrier(options, () => atomicCreate(target.absolute, text))
        if (!created) {
          await this.assertTarget(target.absolute, 'file')
          const current = await readCurrent(target.absolute)
          if (!(receipt.state === 'prepared' && current.checksum === contentChecksum)) throw new WorkspaceError('The target was created concurrently', 409, 'WORKSPACE_FILE_CONFLICT')
          return replay(current)
        }
      } else {
        // The latest checksum check above is deliberately adjacent to this
        // rename.  Portable Node cannot provide an OS-level compare-and-swap
        // against an arbitrary hostile writer, but internal writers are now
        // serialized and never overwrite a changed checksum.
        await withCommitBarrier(options, () => writeAtomic(target.absolute, text))
      }
      await this.changeStore.markApplied(change, this.now())
      await this.folderService.assertBinding(projectId, binding)
      const result = { path: target.relative, checksum: contentChecksum, bytes: bytes(text), created, updated: !created, changeId: change.changeId }
      if (this.syncAfterWrite) {
        try { await this.folderService.requestSync?.(projectId) } catch { /* File write succeeded; sync can be retried by the folder watcher. */ }
      }
      return result
    })
  }

  /** Replace exact, unique text spans while retaining the original byte
   * preamble and newline bytes.  The whole patch is resolved in memory before
   * a change snapshot or filesystem write is made. */
  private async patchText(projectId: string, binding: WorkspaceFolderBinding, args: Record<string, unknown>, receipt: ToolReceipt, options?: WorkspaceFileExecutionOptions): Promise<Record<string, unknown>> {
    const target = await this.resolvePath(binding, args.path)
    await this.visibility(binding, target.absolute, false)
    const expected = args.expectedChecksum
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/iu.test(expected)) {
      throw new WorkspaceError('patch_text requires a SHA-256 expectedChecksum', 400, 'WORKSPACE_FILE_CHECKSUM_REQUIRED')
    }
    if (!Array.isArray(args.edits) || args.edits.length < 1 || args.edits.length > 128) {
      throw new WorkspaceError('patch_text requires one or more edits', 400, 'WORKSPACE_FILE_PATCH_INVALID')
    }
    const edits: Array<{ oldText: string; newText: string }> = []
    let editBytes = 0
    for (const value of args.edits) {
      if (!isRecord(value) || typeof value.oldText !== 'string' || typeof value.newText !== 'string' || value.oldText.length === 0) {
        throw new WorkspaceError('Each patch edit needs a non-empty oldText and string newText', 400, 'WORKSPACE_FILE_PATCH_INVALID')
      }
      editBytes += bytes(value.oldText) + bytes(value.newText)
      if (editBytes > MAX_FILE_BYTES || value.oldText.length > MAX_TEXT_CHARS || value.newText.length > MAX_TEXT_CHARS) {
        throw new WorkspaceError('The patch is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
      }
      edits.push({ oldText: value.oldText, newText: value.newText })
    }
    const readCurrent = async (): Promise<{ text: string; checksum: string; bytes: number; buffer: Buffer }> => this.readUtf8(target.absolute)
    const applyPatch = (current: { text: string; buffer: Buffer }): Buffer => {
      const hasBom = current.buffer.length >= 3 && current.buffer[0] === 0xef && current.buffer[1] === 0xbb && current.buffer[2] === 0xbf
      let text = current.text
      const matches: Array<{ edit: { oldText: string; newText: string }; start: number }> = []
      for (const edit of edits) {
        const first = text.indexOf(edit.oldText)
        if (first < 0) throw new WorkspaceError('The patch oldText was not found', 409, 'WORKSPACE_FILE_PATCH_MISSING')
        let count = 0
        for (let index = first; index >= 0; index = text.indexOf(edit.oldText, index + 1)) {
          count++
          if (count > 1) break
        }
        if (count !== 1) throw new WorkspaceError('The patch oldText must match exactly once', 409, 'WORKSPACE_FILE_PATCH_AMBIGUOUS')
        matches.push({ edit, start: first })
      }
      matches.sort((left, right) => right.start - left.start)
      for (let index = 0; index < matches.length - 1; index++) {
        const right = matches[index]!
        const left = matches[index + 1]!
        if (left.start + left.edit.oldText.length > right.start) throw new WorkspaceError('Patch edits must not overlap', 409, 'WORKSPACE_FILE_PATCH_AMBIGUOUS')
      }
      for (const match of matches) {
        text = `${text.slice(0, match.start)}${match.edit.newText}${text.slice(match.start + match.edit.oldText.length)}`
      }
      if (text.length > MAX_TEXT_CHARS || bytes(text) > MAX_FILE_BYTES) throw new WorkspaceError('The patched file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
      const body = Buffer.from(text, 'utf8')
      return hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body
    }

    // Calculate the intended bytes before persisting the receipt.  On a retry
    // after a committed filesystem write, the durable change snapshot and this
    // checksum are authoritative; we never derive a new patch from the
    // already-changed file.
    const initial = await readCurrent()
    const priorChange = await this.changeStore.find(projectId, binding.bindingId, receipt.operationId)
    let intendedChecksum: string
    if (receipt.intendedChecksum && priorChange?.afterChecksum === receipt.intendedChecksum && initial.checksum === receipt.intendedChecksum) {
      // The operation already committed before its receipt was finalized.  Do
      // not attempt to patch the post-commit contents a second time.
      intendedChecksum = receipt.intendedChecksum
    } else {
      if (initial.checksum !== expected) throw new WorkspaceError('The target changed; expectedChecksum does not match', 409, 'WORKSPACE_FILE_CONFLICT')
      intendedChecksum = checksum(applyPatch(initial))
    }
    if (receipt.intendedChecksum && receipt.intendedChecksum !== intendedChecksum) throw new WorkspaceError('The operation receipt does not match the requested patch', 409, 'WORKSPACE_FILE_OPERATION_REUSED')
    if (!receipt.intendedChecksum) {
      receipt.intendedChecksum = intendedChecksum
      receipt.path = target.relative
      await this.writeReceipt(this.receiptFile(projectId, binding.bindingId, receipt.operationId), receipt)
    }
    return withCanonicalTargetLock(target.absolute, async () => {
      await this.folderService.assertBinding(projectId, binding)
      await this.checkParents(binding.root, target.absolute, false)
      const current = await readCurrent()
      const existing = await this.changeStore.find(projectId, binding.bindingId, receipt.operationId)
      if (existing && existing.afterChecksum === intendedChecksum && current.checksum === intendedChecksum) {
        const applied = existing.transaction === 'prepared' ? await this.changeStore.markApplied(existing, this.now()) : existing
        receipt.changeId = applied.changeId
        receipt.updatedAt = this.now()
        await this.writeReceipt(this.receiptFile(projectId, binding.bindingId, receipt.operationId), receipt)
        return { path: target.relative, checksum: intendedChecksum, bytes: current.bytes, created: false, updated: false, replayed: true, changeId: applied.changeId }
      }
      if (current.checksum !== expected) throw new WorkspaceError('The target changed; expectedChecksum does not match', 409, 'WORKSPACE_FILE_CONFLICT')
      // Recompute only while the CAS source is still present.  If a process
      // restarted after commit, the branch above recovers from the snapshot.
      const after = applyPatch(current)
      if (checksum(after) !== intendedChecksum) throw new WorkspaceError('The operation receipt does not match the requested patch', 409, 'WORKSPACE_FILE_OPERATION_REUSED')
      const change = await this.changeStore.prepare({
        projectId,
        bindingId: binding.bindingId,
        operationId: receipt.operationId,
        path: target.relative,
        before: current.buffer,
        after,
        beforeChecksum: current.checksum,
        afterChecksum: intendedChecksum,
        kind: 'modified',
        now: this.now(),
      })
      receipt.changeId = change.changeId
      receipt.updatedAt = this.now()
      await this.writeReceipt(this.receiptFile(projectId, binding.bindingId, receipt.operationId), receipt)
      await withCommitBarrier(options, () => writeAtomic(target.absolute, after))
      await this.changeStore.markApplied(change, this.now())
      await this.folderService.assertBinding(projectId, binding)
      const result = { path: target.relative, checksum: intendedChecksum, bytes: after.byteLength, created: false, updated: true, changeId: change.changeId }
      if (this.syncAfterWrite) {
        try { await this.folderService.requestSync?.(projectId) } catch { /* File write succeeded; sync can be retried by the folder watcher. */ }
      }
      return result
    })
  }

  /**
   * Execute one project-bound file operation.  expectedBinding is optional for
   * backwards compatibility; callers running a multi-turn task should capture
   * a binding at admission and pass it on every call.
   */
  async execute(
    projectId: string,
    tool: WorkspaceFileTool,
    args: Record<string, unknown>,
    operationId: string,
    expectedBinding?: WorkspaceFolderBinding,
    options?: WorkspaceFileExecutionOptions,
    capturedBody?: Buffer,
  ): Promise<Record<string, unknown>> {
    if (!isTool(tool)) throw new WorkspaceError('Unknown workspace file tool', 400, 'WORKSPACE_FILE_TOOL_INVALID')
    if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > OPERATION_ID_MAX) throw new WorkspaceError('A valid operation id is required', 400, 'WORKSPACE_FILE_OPERATION_INVALID')
    if (!isRecord(args)) throw new WorkspaceError('Workspace file arguments must be an object', 400, 'WORKSPACE_FILE_ARGUMENTS_INVALID')
    const binding = expectedBinding ?? await this.folderService.captureBinding(projectId)
    const receiptPath = this.receiptFile(projectId, binding.bindingId, operationId)
    const key = `${projectId}:${binding.bindingId}:${operationId}`
    const run = () => this.withOperationLock(key, async () => {
      await options?.assertTaskActive?.()
      const argsHash = hashValue(args)
      const pathForReceipt = this.safePathForReceipt(tool, args)
      let receipt = await this.readReceipt(receiptPath)
      if (receipt) {
        if (receipt.projectId !== projectId || receipt.bindingId !== binding.bindingId || receipt.operationId !== operationId || receipt.tool !== tool || receipt.argsHash !== argsHash) {
          throw new WorkspaceError('The operation id was already used for different workspace file arguments', 409, 'WORKSPACE_FILE_OPERATION_REUSED')
        }
        if (receipt.state === 'committed' && receipt.result) {
          this.log({ tool, projectId, operationId, path: typeof receipt.result.path === 'string' ? receipt.result.path : undefined, checksum: typeof receipt.result.checksum === 'string' ? receipt.result.checksum : undefined, bytes: typeof receipt.result.bytes === 'number' ? receipt.result.bytes : undefined, result: 'ok' })
          return receipt.result
        }
      } else {
        receipt = { version: RECEIPT_VERSION, state: 'prepared', projectId, bindingId: binding.bindingId, operationId, tool, argsHash, ...(pathForReceipt ? { path: pathForReceipt } : {}), createdAt: this.now(), updatedAt: this.now() }
        await this.writeReceipt(receiptPath, receipt)
      }
      if (receipt && !receipt.path && pathForReceipt) {
        receipt = { ...receipt, path: pathForReceipt, updatedAt: this.now() }
        await this.writeReceipt(receiptPath, receipt)
      }
      try {
        await this.folderService.assertBinding(projectId, binding)
        let result: Record<string, unknown>
        if (tool === 'workspace.list') result = await this.list(binding, args)
        else if (tool === 'workspace.search') result = await this.search(binding, args)
        else if (tool === 'workspace.read_text') result = await this.readText(binding, args)
        else if (tool === 'workspace.create_directory') result = await this.createDirectory(binding, args, options)
        else if (tool === 'workspace.write_text') result = await this.writeText(projectId, binding, args, receipt, options)
        else if (tool === 'workspace.publish_output' && capturedBody) result = await this.writeText(projectId, binding, args, receipt, options, capturedBody)
        else result = await this.patchText(projectId, binding, args, receipt, options)
        await this.folderService.assertBinding(projectId, binding)
        receipt = { ...receipt, state: 'committed', result, updatedAt: this.now() }
        await this.writeReceipt(receiptPath, receipt)
        this.log({ tool, projectId, operationId, path: typeof result.path === 'string' ? result.path : undefined, checksum: typeof result.checksum === 'string' ? result.checksum : undefined, bytes: typeof result.bytes === 'number' ? result.bytes : undefined, result: 'ok' })
        return result
      } catch (error) {
        const reason = asWorkspaceError(error)
        this.log({ tool, projectId, operationId, path: typeof receipt.path === 'string' ? receipt.path : undefined, checksum: receipt.intendedChecksum, result: 'error' })
        throw reason
      }
    })
    // The production folder service holds its bind/rebind gate for the whole
    // operation.  Older lightweight test doubles may not implement withBinding;
    // retain the original assert-only behaviour for those callers.
    return this.folderService.withBinding
      ? this.folderService.withBinding(projectId, binding, run)
      : (await this.folderService.assertBinding(projectId, binding), run())
  }

  private async withBindingGate<T>(projectId: string, binding: WorkspaceFolderBinding, operation: () => Promise<T>): Promise<T> {
    return this.folderService.withBinding
      ? this.folderService.withBinding(projectId, binding, operation)
      : (await this.folderService.assertBinding(projectId, binding), operation())
  }

  private async currentFileState(target: string): Promise<{ exists: boolean; checksum: string | null }> {
    const info = await this.assertTarget(target)
    if (!info) return { exists: false, checksum: null }
    if (!info.isFile()) return { exists: true, checksum: null }
    const current = await this.readBinary(target)
    return { exists: true, checksum: current.checksum }
  }

  private async changeConflict(record: WorkspaceChangeRecord, action: WorkspaceChangeAction, requestId: string, message: string): Promise<never> {
    await this.changeStore.recordError(record, action, requestId, message, this.now())
    throw new WorkspaceError(message, 409, 'WORKSPACE_FILE_CHANGE_CONFLICT')
  }

  /** Reconcile a durable action marker left by a process that exited around
   * the filesystem commit.  Never leave a stale marker that blocks later
   * requests: destination means committed, source means not committed, and
   * anything else is a human/external conflict recorded against the marker. */
  private async settlePendingAction(record: WorkspaceChangeRecord, target: string): Promise<WorkspaceChangeRecord> {
    const pending = record.pendingAction
    if (!pending) return record
    let current: { exists: boolean; checksum: string | null }
    try {
      current = await this.currentFileState(target)
    } catch (error) {
      const reason = asWorkspaceError(error)
      await this.changeStore.recordError(record, pending.action, pending.id, reason.message, this.now())
      throw reason
    }
    const desired = pending.action === 'undo'
      ? (record.beforeChecksum === null ? !current.exists : current.exists && current.checksum === record.beforeChecksum)
      : current.exists && current.checksum === record.afterChecksum
    const source = pending.action === 'undo'
      ? current.exists && current.checksum === record.afterChecksum
      : (record.beforeChecksum === null ? !current.exists : current.exists && current.checksum === record.beforeChecksum)
    if (desired) return this.changeStore.recoverAction(record, pending.action, pending.id, this.now())
    if (source) return this.changeStore.clearPending(record, this.now())
    return this.changeStore.recordError(record, pending.action, pending.id, 'The workspace file changed while this action was being completed', this.now())
  }

  private validateChangeIds(operationIds: string[]): void {
    if (!Array.isArray(operationIds) || operationIds.length === 0 || operationIds.length > 200
      || operationIds.some(value => typeof value !== 'string' || !value.trim() || value.length > OPERATION_ID_MAX)
      || new Set(operationIds).size !== operationIds.length) {
      throw new WorkspaceError('A non-empty list of unique change operation ids is required', 400, 'WORKSPACE_FILE_CHANGE_INVALID')
    }
  }

  private async loadGroupRecords(projectId: string, bindingId: string, operationIds: string[]): Promise<WorkspaceChangeRecord[]> {
    const result: WorkspaceChangeRecord[] = []
    for (const operationId of operationIds) {
      const record = await this.changeStore.find(projectId, bindingId, operationId)
      if (!record || record.transaction !== 'applied') throw new WorkspaceError('One or more workspace changes are unavailable', 404, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
      result.push(record)
    }
    return result
  }

  private async groupEntries(records: WorkspaceChangeRecord[]): Promise<WorkspaceGroupEntry[]> {
    const grouped = new Map<string, WorkspaceChangeRecord[]>()
    for (const record of records) grouped.set(record.path, [...(grouped.get(record.path) ?? []), record])
    const entries: WorkspaceGroupEntry[] = []
    for (const [filePath, rows] of grouped) {
      const first = rows[0]!
      const last = rows[rows.length - 1]!
      entries.push({
        path: filePath,
        operationIds: rows.map(row => row.operationId),
        firstOperationId: first.operationId,
        lastOperationId: last.operationId,
        beforeChecksum: first.beforeChecksum,
        afterChecksum: last.afterChecksum,
        beforeExists: first.beforeChecksum !== null,
        afterExists: true,
      })
    }
    return entries
  }

  private async netGroupFileView(binding: WorkspaceFolderBinding, rows: WorkspaceChangeRecord[], groupStatus: WorkspaceTaskChangesView['status'], groupConflict?: string): Promise<WorkspaceFileChangeView> {
    const first = rows[0]!
    const last = rows[rows.length - 1]!
    const before = await this.changeStore.readSnapshot(first, 'before')
    const after = await this.changeStore.readSnapshot(last, 'after')
    const sameStatus = rows.every(row => row.status === rows[0]!.status)
    const status = sameStatus ? rows[0]!.status : last.status
    const latestConflict = rows.map(row => row.history.at(-1)).find(entry => entry?.status === 'error')?.message
    return {
      changeId: last.changeId,
      operationId: last.operationId,
      path: first.path,
      kind: first.kind,
      status,
      beforeChecksum: first.beforeChecksum,
      afterChecksum: last.afterChecksum,
      diff: bufferChangeDiff(before, after),
      canUndo: groupStatus === 'applied' && status === 'applied',
      canRedo: groupStatus === 'undone' && status === 'undone',
      ...(groupConflict ?? latestConflict ? { conflict: groupConflict ?? latestConflict } : {}),
      history: rows.flatMap(row => row.history.map(entry => ({ ...entry }))),
    }
  }

  private async groupView(projectId: string, binding: WorkspaceFolderBinding, operationIds: string[], group?: WorkspaceGroupRecord): Promise<Omit<WorkspaceTaskChangesView, 'taskId'>> {
    const records = await this.loadGroupRecords(projectId, binding.bindingId, operationIds)
    const byPath = new Map<string, WorkspaceChangeRecord[]>()
    for (const record of records) byPath.set(record.path, [...(byPath.get(record.path) ?? []), record])
    let status: WorkspaceTaskChangesView['status'] = records.every(row => row.status === 'applied')
      ? 'applied' : records.every(row => row.status === 'undone') ? 'undone' : 'mixed'
    let conflict: string | undefined = group?.conflict
    for (const [filePath, rows] of byPath) {
      const target = await this.resolvePath(binding, filePath)
      const state = await this.currentFileState(target.absolute)
      const last = rows[rows.length - 1]!
      const allApplied = rows.every(row => row.status === 'applied')
      const allUndone = rows.every(row => row.status === 'undone')
      const expected = allApplied ? last.afterChecksum : allUndone ? rows[0]!.beforeChecksum : (last.status === 'applied' ? last.afterChecksum : last.beforeChecksum)
      const matches = expected === null ? !state.exists : state.exists && state.checksum === expected
      if (!matches) {
        status = 'conflict'
        conflict ??= `The workspace file changed after the assistant write: ${filePath}`
      }
    }
    const files: WorkspaceFileChangeView[] = []
    for (const rows of byPath.values()) files.push(await this.netGroupFileView(binding, rows, status, conflict))
    const history = group?.history?.length
      ? group.history.map(entry => ({ ...entry }))
      : records.flatMap(record => record.history.filter(entry => entry.action !== 'write').map(entry => ({ id: entry.id, action: entry.action as WorkspaceChangeAction, status: entry.status, at: entry.at, ...(entry.message ? { message: entry.message } : {}) })))
    return {
      status,
      files,
      canUndo: status === 'applied',
      canRedo: status === 'undone',
      ...(conflict ? { conflict } : {}),
      // One group request is also recorded on each member file. A fresh view
      // reconstructs that history once per request, including after restart.
      history: [...new Map(history.map(entry => [`${entry.id}\u0000${entry.action}\u0000${entry.status}`, entry])).values()]
        .sort((left, right) => left.at - right.at),
    }
  }

  private async updateGroupError(group: WorkspaceGroupRecord, operationIds: string[], message: string): Promise<void> {
    await this.changeStore.updateGroup(group, current => {
      current.state = 'error'
      current.conflict = message.slice(0, 500)
      if (!current.history.some(entry => entry.id === current.requestId)) current.history.push({ id: current.requestId, action: current.action, status: 'error', at: this.now(), message: message.slice(0, 500) })
    }, this.now()).catch(() => undefined)
    await this.changeStore.recordGroupError(operationIds, group.projectId, group.bindingId, group.action, group.requestId, message, this.now()).catch(() => undefined)
  }

  private async groupAction(projectId: string, operationIds: string[], action: WorkspaceChangeAction, requestId: string, expectedBinding: WorkspaceFolderBinding): Promise<Omit<WorkspaceTaskChangesView, 'taskId'>> {
    this.validateChangeIds(operationIds)
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > OPERATION_ID_MAX) throw new WorkspaceError('A valid change request id is required', 400, 'WORKSPACE_FILE_CHANGE_REQUEST_INVALID')
    return this.withBindingGate(projectId, expectedBinding, async () => this.withOperationLock(`group:${projectId}:${expectedBinding.bindingId}:${requestId}`, async () => {
      let group = await this.changeStore.findGroup(projectId, expectedBinding.bindingId, requestId)
      if (group && (group.action !== action || JSON.stringify(group.operationIds) !== JSON.stringify(operationIds))) throw new WorkspaceError('The group request id was already used for another change set', 409, 'WORKSPACE_FILE_CHANGE_REQUEST_REUSED')
      const records = await this.loadGroupRecords(projectId, expectedBinding.bindingId, operationIds)
      const entries = group?.entries ?? await this.groupEntries(records)
      const targetPaths = entries.map(entry => this.resolvePath(expectedBinding, entry.path).then(value => value.absolute))
      const targets = await Promise.all(targetPaths)
      return withCanonicalTargetLocks(targets, async () => {
        await this.folderService.assertBinding(projectId, expectedBinding)
        if (!group) {
          group = await this.changeStore.prepareGroup({ projectId, bindingId: expectedBinding.bindingId, requestId, operationIds, action, entries, now: this.now() })
        } else if (group.state === 'done') {
          return this.groupView(projectId, expectedBinding, operationIds, group)
        } else if (group.state === 'error') {
          throw new WorkspaceError(group.conflict ?? 'The workspace change group conflicted', 409, 'WORKSPACE_FILE_CHANGE_CONFLICT')
        }
        const recovering = group.state === 'committing'
        if (!recovering && records.some(record => action === 'undo' ? record.status !== 'applied' : record.status !== 'undone')) {
          const message = action === 'undo' ? 'The workspace change group is already undone or mixed' : 'The workspace change group is already applied or mixed'
          await this.updateGroupError(group, operationIds, message)
          throw new WorkspaceError(message, 409, 'WORKSPACE_FILE_CHANGE_CONFLICT')
        }
        // Preflight every path before any write.  A conflict here leaves all
        // files untouched, which is the group-level CAS guarantee.
        for (const entry of entries) {
          const target = await this.resolvePath(expectedBinding, entry.path)
          const state = await this.currentFileState(target.absolute)
          const source = action === 'undo' ? entry.afterChecksum : entry.beforeChecksum
          const desired = action === 'undo' ? entry.beforeChecksum : entry.afterChecksum
          const sourceMatches = source === null ? !state.exists : state.exists && state.checksum === source
          const desiredMatches = desired === null ? !state.exists : state.exists && state.checksum === desired
          if (!sourceMatches && !(recovering && desiredMatches)) {
            const message = `The workspace file changed after the assistant write: ${entry.path}`
            await this.updateGroupError(group, operationIds, message)
            throw new WorkspaceError(message, 409, 'WORKSPACE_FILE_CHANGE_CONFLICT')
          }
        }
        group = await this.changeStore.updateGroup(group, current => { current.state = 'committing'; current.conflict = undefined }, this.now())
        try {
          for (const entry of entries) {
            const progress = group.progress.find(item => item.path === entry.path)
            const target = await this.resolvePath(expectedBinding, entry.path)
            const state = await this.currentFileState(target.absolute)
            const desired = action === 'undo' ? entry.beforeChecksum : entry.afterChecksum
            const desiredExists = desired !== null
            const desiredMatches = desired === null ? !state.exists : state.exists && state.checksum === desired
            if (!desiredMatches) {
              const source = action === 'undo' ? entry.afterChecksum : entry.beforeChecksum
              const sourceMatches = source === null ? !state.exists : state.exists && state.checksum === source
              if (!sourceMatches) throw new WorkspaceError(`The workspace file changed before the group action was committed: ${entry.path}`, 409, 'WORKSPACE_FILE_CHANGE_CONFLICT')
              if (!desiredExists) {
                await fs.rm(target.absolute)
              } else {
                const record = await this.changeStore.find(projectId, expectedBinding.bindingId, action === 'undo' ? entry.firstOperationId : entry.lastOperationId)
                if (!record) throw new WorkspaceError('The workspace file change snapshot is unavailable', 500, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
                const snapshot = await this.changeStore.readSnapshot(record, action === 'undo' ? 'before' : 'after')
                if (!snapshot) throw new WorkspaceError('The workspace file change snapshot is unavailable', 500, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
                await writeAtomic(target.absolute, snapshot)
              }
            }
            if (progress) progress.status = 'done'
            group = await this.changeStore.updateGroup(group, current => {
              const item = current.progress.find(value => value.path === entry.path)
              if (item) item.status = 'done'
            }, this.now())
          }
          await this.folderService.assertBinding(projectId, expectedBinding)
          await this.changeStore.finishGroupAction(operationIds, projectId, expectedBinding.bindingId, action, requestId, this.now())
          group = await this.changeStore.updateGroup(group, current => {
            current.state = 'done'
            current.conflict = undefined
            if (!current.history.some(entry => entry.id === requestId)) current.history.push({ id: requestId, action, status: 'done', at: this.now() })
          }, this.now())
          return this.groupView(projectId, expectedBinding, operationIds, group)
        } catch (error) {
          const reason = asWorkspaceError(error)
          if (reason.code === 'WORKSPACE_FILE_CHANGE_CONFLICT') {
            await this.updateGroupError(group, operationIds, reason.message)
          }
          throw reason
        }
      })
    }))
  }

  async reviewChanges(projectId: string, operationIds: string[], expectedBinding: WorkspaceFolderBinding): Promise<Omit<WorkspaceTaskChangesView, 'taskId'>> {
    this.validateChangeIds(operationIds)
    return this.withBindingGate(projectId, expectedBinding, async () => this.withOperationLock(`group-review:${projectId}:${expectedBinding.bindingId}:${operationIds.join(',')}`, async () => {
      const records = await this.loadGroupRecords(projectId, expectedBinding.bindingId, operationIds)
      const entries = await this.groupEntries(records)
      const targets = await Promise.all(entries.map(entry => this.resolvePath(expectedBinding, entry.path).then(value => value.absolute)))
      return withCanonicalTargetLocks(targets, () => this.groupView(projectId, expectedBinding, operationIds))
    }))
  }

  async revertChanges(projectId: string, operationIds: string[], action: WorkspaceChangeAction, requestId: string, expectedBinding: WorkspaceFolderBinding): Promise<Omit<WorkspaceTaskChangesView, 'taskId'>> {
    if (action !== 'undo' && action !== 'redo') throw new WorkspaceError('The workspace change action is invalid', 400, 'WORKSPACE_FILE_CHANGE_ACTION_INVALID')
    return this.groupAction(projectId, operationIds, action, requestId, expectedBinding)
  }

  /** Review one assistant write. Legacy receipts without a private snapshot return null. */
  async reviewChange(projectId: string, operationId: string, expectedBinding: WorkspaceFolderBinding): Promise<WorkspaceFileChangeView | null> {
    if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > OPERATION_ID_MAX) throw new WorkspaceError('A valid operation id is required', 400, 'WORKSPACE_FILE_OPERATION_INVALID')
    return this.withBindingGate(projectId, expectedBinding, async () => this.withOperationLock(`change:${projectId}:${expectedBinding.bindingId}:${operationId}`, async () => {
      let record = await this.changeStore.find(projectId, expectedBinding.bindingId, operationId)
      if (!record) return null
      const target = await this.resolvePath(expectedBinding, record.path)
      return withCanonicalTargetLock(target.absolute, async () => {
        await this.folderService.assertBinding(projectId, expectedBinding)
        record = await this.changeStore.find(projectId, expectedBinding.bindingId, operationId)
        if (!record) return null
        await this.assertTarget(target.absolute)
        const settled = await this.settlePendingAction(record, target.absolute)
        return changeView(this.changeStore, settled)
      })
    }))
  }

  /** Safely undo/redo one assistant write, with durable request-id idempotency. */
  async revertChange(projectId: string, operationId: string, action: WorkspaceChangeAction, requestId: string, expectedBinding: WorkspaceFolderBinding): Promise<WorkspaceFileChangeView> {
    if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > OPERATION_ID_MAX) throw new WorkspaceError('A valid operation id is required', 400, 'WORKSPACE_FILE_OPERATION_INVALID')
    if (action !== 'undo' && action !== 'redo') throw new WorkspaceError('The workspace change action is invalid', 400, 'WORKSPACE_FILE_CHANGE_ACTION_INVALID')
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > OPERATION_ID_MAX) throw new WorkspaceError('A valid change request id is required', 400, 'WORKSPACE_FILE_CHANGE_REQUEST_INVALID')
    return this.withBindingGate(projectId, expectedBinding, async () => this.withOperationLock(`change:${projectId}:${expectedBinding.bindingId}:${operationId}`, async () => {
      let record = await this.changeStore.find(projectId, expectedBinding.bindingId, operationId)
      if (!record) throw new WorkspaceError('This workspace change is unavailable', 404, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
      const target = await this.resolvePath(expectedBinding, record.path)
      return withCanonicalTargetLock(target.absolute, async () => {
        await this.folderService.assertBinding(projectId, expectedBinding)
        record = await this.changeStore.find(projectId, expectedBinding.bindingId, operationId)
        if (!record) throw new WorkspaceError('This workspace change is unavailable', 404, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')

        record = await this.settlePendingAction(record, target.absolute)

        const prior = record.history.find(entry => entry.id === requestId)
        if (prior) {
          if (prior.action !== action) throw new WorkspaceError('The change request id was already used for another action', 409, 'WORKSPACE_FILE_CHANGE_REQUEST_REUSED')
          if (prior.status === 'error') throw new WorkspaceError(prior.message ?? 'The workspace file change conflicted', 409, 'WORKSPACE_FILE_CHANGE_CONFLICT')
          return changeView(this.changeStore, record)
        }

        if (action === 'undo' && record.status !== 'applied') return this.changeConflict(record, action, requestId, 'This workspace change is already undone')
        if (action === 'redo' && record.status !== 'undone') return this.changeConflict(record, action, requestId, 'This workspace change is already applied')
        const expectedChecksum = action === 'undo' ? record.afterChecksum : record.beforeChecksum
        const beforeAction = await this.currentFileState(target.absolute)
        const matches = expectedChecksum === null
          ? !beforeAction.exists
          : beforeAction.exists && beforeAction.checksum === expectedChecksum
        if (!matches) return this.changeConflict(record, action, requestId, 'The workspace file changed after the assistant write')

        record = await this.changeStore.beginAction(record, action, requestId, this.now())
        try {
          await this.folderService.assertBinding(projectId, expectedBinding)
          const immediate = await this.currentFileState(target.absolute)
          const stillMatches = expectedChecksum === null
            ? !immediate.exists
            : immediate.exists && immediate.checksum === expectedChecksum
          if (!stillMatches) return this.changeConflict(record, action, requestId, 'The workspace file changed before the action was committed')

          if (action === 'undo') {
            if (record.beforeChecksum === null) {
              await fs.rm(target.absolute)
            } else {
              const before = await this.changeStore.readSnapshot(record, 'before')
              if (!before) throw new WorkspaceError('The previous workspace file snapshot is unavailable', 500, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
              await writeAtomic(target.absolute, before)
            }
          } else if (record.kind === 'created') {
            const after = await this.changeStore.readSnapshot(record, 'after')
            if (!after) throw new WorkspaceError('The new workspace file snapshot is unavailable', 500, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
            if (!await atomicCreate(target.absolute, after)) throw new WorkspaceError('The workspace file changed before redo could be committed', 409, 'WORKSPACE_FILE_CHANGE_CONFLICT')
          } else {
            const after = await this.changeStore.readSnapshot(record, 'after')
            if (!after) throw new WorkspaceError('The new workspace file snapshot is unavailable', 500, 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
            await writeAtomic(target.absolute, after)
          }
          await this.folderService.assertBinding(projectId, expectedBinding)
          record = await this.changeStore.finishAction(record, action, requestId, this.now())
          return changeView(this.changeStore, record)
        } catch (error) {
          const reason = asWorkspaceError(error)
          // If the filesystem commit completed, settle the durable marker via
          // the recovery path; if it did not, clear the marker so retries are
          // not blocked forever. Preserve the original error for the caller.
          try {
            const latest = await this.changeStore.find(projectId, expectedBinding.bindingId, operationId)
            if (latest?.pendingAction) await this.settlePendingAction(latest, target.absolute)
          } catch { /* Keep the original failure; the next request can retry. */ }
          throw reason
        }
      })
    }))
  }

  /** Return only a validated project-relative path for safe receipts/logs. */
  private safePathForReceipt(tool: WorkspaceFileTool, args: Record<string, unknown>): string | undefined {
    if (typeof args.path !== 'string') return undefined
    try {
      return portableRelative(args.path, tool === 'workspace.list' || tool === 'workspace.search')
    } catch {
      return undefined
    }
  }
}

/** Reuse the same path validation for Host-level failure receipts. */
export function safeWorkspacePathForLog(tool: WorkspaceFileTool, args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const value = args as Record<string, unknown>
  if (typeof value.path !== 'string') return undefined
  try {
    return portableRelative(value.path, tool === 'workspace.list' || tool === 'workspace.search')
  } catch {
    return undefined
  }
}

function within(root: string, target: string): boolean {
  const parent = path.resolve(root)
  const child = path.resolve(target)
  const relative = path.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

