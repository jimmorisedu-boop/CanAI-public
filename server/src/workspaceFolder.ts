import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config, serverRootDir } from './config.js'
import { isSafeProjectId } from './projects.js'
import {
  ProjectWorkspaceRepository,
  projectWorkspace,
  WorkspaceError,
  type WorkspaceMaterial,
  type WorkspaceMaterialFormat,
  type WorkspaceMutation,
} from './projectWorkspace.js'
import { pickWorkspaceFolder } from './workspaceFolderPicker.js'
import { subscribeWorkspaceSources } from './workspaceSourceEvents.js'
import { renameWorkspaceFile } from './workspaceFileRename.js'
import { abortable, isAbortError } from './workspaceFolderSources.js'
import { ProjectFolderReader } from './projectFolderReader.js'
import { downloadExternalLinksToFolder, type FolderExternalLinkDownloadResult } from './folderExternalLinks.js'
import {
  assertSafeCanaiDir,
  CANAI_EXTERNAL_REL_DIR,
  CANAI_FOLDER_DIR,
  CANAI_MANIFEST_NAME,
  CANAI_MANIFEST_REL,
  CANAI_MATERIALS_REL_DIR,
  CANAI_SENTINEL_NAME,
  CANAI_SENTINEL_REL,
  isCanaiMetadataRel,
  isCanaiRootEntry,
} from './workspaceFolderLayout.js'
import type { FolderReadProgress } from '../../packages/project-context/folder.js'

export type WorkspaceFolderState = 'unselected' | 'ready' | 'missing' | 'error'

export interface WorkspaceFolderStatus {
  supported: boolean
  connected: boolean
  /** Valid folder binding, independently of background material-sync warnings. */
  fileToolsReady?: boolean
  status: WorkspaceFolderState
  displayName?: string
  path?: string
  lastSyncAt?: number
  notice?: string
  syncEdits?: boolean
  pendingEdits?: number
  offline?: boolean
  syncing?: boolean
  conflicts?: FolderConflict[]
}

export interface FolderConflict { materialId: string; title: string; relativePath: string; localChecksum: string; remoteRevision: number; localText: string; remoteText: string }
export interface FolderAcknowledgment { id: string; baseChecksum: string; baseRevision: number; checksum: string; revision: number }

export interface WorkspaceFolderSelection {
  cancelled?: false
  selectionId: string
  path: string
  displayName: string
}

/**
 * Immutable identity of the project folder that an operation was admitted to.
 * The identity is deliberately separate from the absolute path: a board can
 * be rebound while an agent task is still running, and callers must continue
 * using the root that was approved at admission time.
 */
export interface WorkspaceFolderBinding {
  /** Host-only binding tag. The native picker never produces this field. */
  draftTaskId?: string
  projectId: string
  root: string
  bindingId: string
  /**
   * Physical identity captured at admission time.  Kept optional so task
   * records written by older servers remain readable; new captures always
   * include it and assertBinding compares it before admitting filesystem work.
   */
  rootIdentity?: WorkspaceFolderRootIdentity
}

export interface WorkspaceFolderRootIdentity {
  dev: number
  ino: number
  birthtimeMs: number
}

type FolderRepository = Pick<ProjectWorkspaceRepository, 'get' | 'create'> & {
  patch(...args: Parameters<ProjectWorkspaceRepository['patch']>): Promise<WorkspaceMutation & { pending?: boolean }>
  subscribe(projectId: string, listener: () => void): () => void
  subscribePeriodic?(projectId: string, listener: () => void): () => void
  acknowledged?(projectId: string): Promise<FolderAcknowledgment[]>
  syncStatus?(projectId: string): Promise<{ syncEdits: boolean; pendingEdits: number; offline: boolean }>
  syncSetting?(projectId: string, enabled: boolean): Promise<void>
  discard?(projectId: string, materialId: string): Promise<void>
}

export interface WorkspaceFolderServiceOptions {
  dataRoot?: string
  repository?: FolderRepository
  readOnly?: boolean
  discoverExternalFiles?: boolean
  ownerId?: string
  platform?: NodeJS.Platform
  picker?: () => Promise<string | null>
  now?: () => number
  id?: () => string
  tokenTtlMs?: number
  exportSources?: (projectId: string, folder: string, signal?: AbortSignal) => Promise<void>
  importDocuments?: (projectId: string, folder: string) => Promise<void>
}

interface FolderBinding {
  projectId: string
  path: string
  /** Added after the initial folder registry format; old records are read via
   * a deterministic legacy identity until the next rebind writes a new id. */
  bindingId?: string
  displayName: string
  boundAt: number
  lastSyncAt?: number
  lastError?: string
  conflicts?: FolderConflict[]
  initialSyncPending?: boolean
}

interface FolderRegistry {
  version: 1
  bindings: Record<string, FolderBinding>
}

interface FolderMaterialMapping {
  relativePath: string
  checksum: string
  revision: number
}

interface FolderSentinel {
  version: 1
  ownerId?: string
  projectId: string
  createdAt: number
  updatedAt: number
  materials: Record<string, FolderMaterialMapping>
}

interface FolderToken {
  projectId: string
  path: string
  displayName: string
  expiresAt: number
}

interface StableTextFile {
  text: string
  format: WorkspaceMaterialFormat
  checksum: string
}

const REGISTRY_VERSION = 1
const MAX_TITLE = 200
const MAX_TEXT_CHARS = 1_000_000
const MAX_FILE_BYTES = MAX_TEXT_CHARS * 4
const MAX_FILES = 5_000
const MAX_DEPTH = 4
const TOKEN_TTL = 5 * 60_000
const TEXT_EXTENSIONS = new Map<string, WorkspaceMaterialFormat>([
  ['.txt', 'text'],
  ['.md', 'markdown'],
  ['.markdown', 'markdown'],
])

function checksum(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

async function writeAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.tmp-${randomUUID()}`
  await fs.mkdir(path.dirname(file), { recursive: true })
  try {
    await fs.writeFile(temporary, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await renameWorkspaceFile(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    const info = await fs.lstat(file)
    if (info.isSymbolicLink()) throw new WorkspaceError('Folder metadata must not be a symbolic link', 409, 'WORKSPACE_FOLDER_INVALID')
    if (!info.isFile() || info.size > 4_000_000) throw new WorkspaceError('Folder metadata is too large or invalid', 409, 'WORKSPACE_FOLDER_INVALID')
    return JSON.parse(await fs.readFile(file, 'utf8')) as T
  } catch (error) {
    if (isNotFound(error)) return null
    if (error instanceof WorkspaceError) throw error
    throw new WorkspaceError(`Folder metadata is unreadable: ${path.basename(file)}`, 500, 'WORKSPACE_FOLDER_CORRUPT')
  }
}

function normalized(value: string, platform: NodeJS.Platform): string {
  const result = path.resolve(value).replace(/[\\/]+$/u, '') || path.parse(path.resolve(value)).root
  return platform === 'win32' ? result.toLocaleLowerCase() : result
}

function within(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const root = normalized(parent, platform)
  const target = normalized(child, platform)
  if (root === target) return true
  const relative = path.relative(root, target)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function formatForFile(file: string): WorkspaceMaterialFormat | null {
  return TEXT_EXTENSIONS.get(path.extname(file).toLowerCase()) ?? null
}

function ignoredName(name: string): boolean {
  return name.startsWith('.') || name.startsWith('~$') || name.endsWith('~')
    || /\.(?:tmp|part|partial|swp|secret)$/iu.test(name)
    || /^\.?(?:env|secret)(?:\.|$)/iu.test(name)
}

function safeRelative(value: string): string | null {
  if (!value || path.isAbsolute(value)) return null
  const normalizedPath = path.normalize(value)
  if (isCanaiMetadataRel(normalizedPath) || normalizedPath.split(/[\\/]/u).some((part) => part === '..' || part.startsWith('.'))) return null
  return normalizedPath
}

function titleForFile(file: string): string {
  return (path.basename(file, path.extname(file)).trim().slice(0, MAX_TITLE) || 'Imported note')
}

export class WorkspaceFolderService {
  private readonly dataRoot: string
  private readonly repository: FolderRepository
  private readonly readOnly: boolean
  private readonly discoverExternalFiles: boolean
  private readonly ownerId?: string
  private readonly platform: NodeJS.Platform
  private readonly picker: () => Promise<string | null>
  private readonly now: () => number
  private readonly id: () => string
  private readonly tokenTtlMs: number
  private readonly exportSources?: (projectId: string, folder: string, signal?: AbortSignal) => Promise<void>
  private readonly importDocuments?: (projectId: string, folder: string) => Promise<void>
  private readonly tokens = new Map<string, FolderToken>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly bindingLocks = new Map<string, Promise<void>>()
  private registryLock: Promise<void> = Promise.resolve()
  private ownershipLock: Promise<void> = Promise.resolve()
  private started = false
  private startPromise: Promise<void> | null = null
  private stopSources: (() => void) | null = null
  private readonly subscriptions = new Map<string, () => void>()
  private readonly watchers = new Map<string, FSWatcher>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly backgroundSyncs = new Map<string, Promise<void>>()
  private readonly syncAborts = new Map<string, AbortController>()
  private readonly syncRequested = new Set<string>()
  private folderReader?: ProjectFolderReader

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise
    this.started = true
    this.startPromise = (async () => {
      const registry = await this.readRegistry()
      for (const binding of Object.values(registry.bindings)) await this.observe(binding)
      this.stopSources = subscribeWorkspaceSources(change => {
        if (normalized(change.dataRoot, this.platform) === normalized(this.dataRoot, this.platform) && this.subscriptions.has(change.projectId)) this.schedule(change.projectId)
      })
      for (const binding of Object.values(registry.bindings)) this.schedule(binding.projectId)
    })().catch(error => { this.started = false; this.startPromise = null; throw error })
    return this.startPromise
  }

  dispose(): void {
    this.folderReader?.dispose(); this.folderReader = undefined
    this.started = false
    this.startPromise = null
    this.stopSources?.()
    this.stopSources = null
    for (const stop of this.subscriptions.values()) stop()
    for (const watcher of this.watchers.values()) watcher.close()
    for (const timer of this.timers.values()) clearTimeout(timer)
    for (const controller of this.syncAborts.values()) controller.abort()
    this.subscriptions.clear()
    this.watchers.clear()
    this.timers.clear()
    this.syncAborts.clear()
  }

  private schedule(projectId: string, repeatIfBusy = true): void {
    if (!this.started) return
    if (!repeatIfBusy && this.backgroundSyncs.has(projectId)) return
    const previous = this.timers.get(projectId)
    if (previous) clearTimeout(previous)
    const timer = setTimeout(() => {
      this.timers.delete(projectId)
      void this.requestSync(projectId, repeatIfBusy).catch(() => undefined)
    }, 300)
    timer.unref()
    this.timers.set(projectId, timer)
  }

  private async observe(binding: FolderBinding): Promise<void> {
    this.subscriptions.get(binding.projectId)?.()
    this.watchers.get(binding.projectId)?.close()
    this.watchers.delete(binding.projectId)
    const stopChanges = this.repository.subscribe(binding.projectId, () => this.schedule(binding.projectId, true))
    const stopPeriodic = this.repository.subscribePeriodic?.(binding.projectId, () => this.schedule(binding.projectId, false))
    this.subscriptions.set(binding.projectId, () => {
      stopChanges()
      stopPeriodic?.()
    })
    if (await this.rootState(binding) !== 'ready') return
    try {
      const watcher = watch(binding.path, { recursive: true }, (_event, filename) => {
        if (!filename || filename.split(/[\\/]/u).some(ignoredName) || !formatForFile(filename)) return
        this.schedule(binding.projectId)
      })
      watcher.unref()
      watcher.on('error', () => { watcher.close(); this.watchers.delete(binding.projectId) })
      this.watchers.set(binding.projectId, watcher)
    } catch { /* Explicit Check folder remains available when filesystem watching is unsupported. */ }
  }

  constructor(options: WorkspaceFolderServiceOptions = {}) {
    this.readOnly = options.readOnly === true
    this.discoverExternalFiles = options.discoverExternalFiles !== false
    this.ownerId = options.ownerId
    this.dataRoot = path.resolve(options.dataRoot ?? path.dirname(config.projectFile))
    this.repository = options.repository ?? (options.dataRoot
      ? new ProjectWorkspaceRepository({ dataRoot: this.dataRoot }) : projectWorkspace)
    this.platform = options.platform ?? os.platform()
    this.picker = options.picker ?? (() => pickWorkspaceFolder(this.platform))
    this.now = options.now ?? (() => Date.now())
    this.id = options.id ?? (() => randomUUID())
    this.tokenTtlMs = options.tokenTtlMs ?? TOKEN_TTL
    this.importDocuments = options.importDocuments ?? (options.dataRoot ? undefined : async (projectId, folder) => {
      const { importFolderDocuments } = await import('./workspaceFolderDocuments.js')
      await importFolderDocuments(projectId, folder)
    })
    this.exportSources = options.exportSources ?? (options.dataRoot ? undefined : async (projectId, folder, signal) => {
      const { localFolderProjectExporter } = await import('./workspaceFolderSources.js')
      await localFolderProjectExporter.sync(projectId, folder, signal)
    })
  }

  private registryFile(): string {
    return path.join(this.dataRoot, 'workspace-folders.json')
  }

  private async readRegistry(): Promise<FolderRegistry> {
    const value = await readJson<FolderRegistry>(this.registryFile())
    if (!value) return { version: REGISTRY_VERSION, bindings: {} }
    if (value.version !== REGISTRY_VERSION || !value.bindings || typeof value.bindings !== 'object') {
      throw new WorkspaceError('Folder registry is invalid', 500, 'WORKSPACE_FOLDER_CORRUPT')
    }
    return value
  }

  private async updateRegistry(update: (registry: FolderRegistry) => void): Promise<FolderRegistry> {
    const previous = this.registryLock
    let release!: () => void
    this.registryLock = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      const registry = await this.readRegistry()
      update(registry)
      await writeAtomic(this.registryFile(), registry)
      return registry
    } finally {
      release()
    }
  }

  private async locked<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.locks.set(projectId, current)
    await previous
    try { return await operation() } finally {
      release()
      if (this.locks.get(projectId) === current) this.locks.delete(projectId)
    }
  }

  private async withProjectBindingLock<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.bindingLocks.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.bindingLocks.set(projectId, current)
    await previous
    try { return await operation() } finally {
      release()
      if (this.bindingLocks.get(projectId) === current) this.bindingLocks.delete(projectId)
    }
  }

  private async withOwnershipLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.ownershipLock
    let release!: () => void
    this.ownershipLock = new Promise<void>((resolve) => { release = resolve })
    await previous
    try { return await operation() } finally { release() }
  }

  /**
   * Hold the same per-board binding gate used by bind/rebind while a
   * previously admitted operation touches the selected folder.  This closes
   * the gap between a final assertBinding call and the actual filesystem
   * mutation: a rebind cannot swap the approved root in that interval.
   */
  async withBinding<T>(projectId: string, expected: WorkspaceFolderBinding, operation: () => Promise<T>): Promise<T> {
    if (expected.projectId !== projectId) {
      throw new WorkspaceError('The approved project folder belongs to another board', 409, 'WORKSPACE_FOLDER_REBOUND')
    }
    return this.withProjectBindingLock(projectId, async () => {
      await this.assertBinding(projectId, expected)
      return operation()
    })
  }

  private validateProject(projectId: string): void {
    if (!isSafeProjectId(projectId)) throw new WorkspaceError('Invalid local project id', 400, 'WORKSPACE_PATH_INVALID')
  }

  private supported(): boolean {
    return this.platform === 'win32' || this.platform === 'darwin'
  }

  private async validateCandidate(raw: string): Promise<string> {
    if (typeof raw !== 'string' || !raw.trim() || !path.isAbsolute(raw)) {
      throw new WorkspaceError('A native folder selection is required', 400, 'WORKSPACE_FOLDER_INVALID')
    }
    const candidate = path.resolve(raw)
    const info = await fs.lstat(candidate).catch((error) => { throw isNotFound(error) ? new WorkspaceError('Selected folder no longer exists', 409, 'WORKSPACE_FOLDER_MISSING') : error })
    if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkspaceError('Selected folder must be a real directory', 409, 'WORKSPACE_FOLDER_INVALID')
    const real = await fs.realpath(candidate)
    if (normalized(real, this.platform) !== normalized(candidate, this.platform)) {
      throw new WorkspaceError('Symbolic links and junctions are not allowed for project folders', 409, 'WORKSPACE_FOLDER_INVALID')
    }
    const internalData = path.resolve(this.dataRoot)
    const configuredData = path.resolve(path.dirname(config.projectFile))
    const protectedRoots = [internalData, configuredData, serverRootDir,
      path.resolve(serverRootDir, '../client'), path.resolve(serverRootDir, '../runtime')]
    if (protectedRoots.some(root => within(root, candidate, this.platform) || within(candidate, root, this.platform))
      || normalized(candidate, this.platform) === normalized(path.parse(candidate).root, this.platform)
      || normalized(candidate, this.platform) === normalized(os.homedir(), this.platform)) {
      throw new WorkspaceError('The application or data folder cannot be a project folder', 409, 'WORKSPACE_FOLDER_INVALID')
    }
    return real
  }

  private async rootState(binding: FolderBinding): Promise<'ready' | 'missing' | 'error'> {
    try {
      await this.validateCandidate(binding.path)
      const marker = await this.readSentinelFile(binding.path)
      if (!marker || marker.version !== 1 || marker.projectId !== binding.projectId || marker.ownerId !== this.ownerId || !marker.materials) return 'error'
      return 'ready'
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_MISSING') return 'missing'
      return 'error'
    }
  }

  private statusFrom(binding: FolderBinding | undefined, state?: 'ready' | 'missing' | 'error'): WorkspaceFolderStatus {
    if (!binding) return {
      supported: this.supported(), connected: false, status: 'unselected',
      ...(this.supported() ? {} : { notice: 'Native project-folder binding is unavailable on this device' }),
    }
    const status = state ?? 'error'
    return {
      supported: this.supported(),
      connected: true,
      fileToolsReady: this.supported() && status === 'ready',
      status: status === 'ready' && binding.lastError ? 'error' : status,
      displayName: binding.displayName,
      path: binding.path,
      ...(binding.lastSyncAt === undefined ? {} : { lastSyncAt: binding.lastSyncAt }),
      ...(binding.lastError ? { notice: binding.lastError } : {}),
      ...(binding.conflicts ? { conflicts: binding.conflicts } : {}),
    }
  }

  async status(projectId: string): Promise<WorkspaceFolderStatus> {
    this.validateProject(projectId)
    const registry = await this.readRegistry()
    const binding = registry.bindings[projectId]
    if (!binding) return this.statusFrom(undefined)
    return { ...this.statusFrom(binding, await this.rootState(binding)), ...await this.repository.syncStatus?.(projectId), syncing: this.backgroundSyncs.has(projectId) }
  }

  async readContext(projectId: string, query: string, progress?: (value: FolderReadProgress) => void) {
    this.validateProject(projectId)
    const binding = (await this.readRegistry()).bindings[projectId]
    if (!binding) return undefined
    const folder = await this.validateCandidate(binding.path)
    const marker = await this.readSentinel(folder)
    if (marker.projectId !== projectId || marker.ownerId !== this.ownerId) throw new WorkspaceError('This folder belongs to another board or account', 409, 'WORKSPACE_FOLDER_OWNED')
    this.folderReader ??= new ProjectFolderReader(path.join(this.dataRoot, 'assistant-folder-cache'))
    return this.folderReader.read(folder, projectId, query, progress)
  }

  async downloadExternalLinks(
    projectId: string,
    linkIds: readonly string[],
    downloader: typeof downloadExternalLinksToFolder = downloadExternalLinksToFolder,
  ): Promise<{ ok: boolean; savedDir: string; results: FolderExternalLinkDownloadResult[] }> {
    // Cloud boards use readOnly: true to stop local edits from auto-publishing
    // to shared team storage; explicit user-confirmed link downloads still write
    // strictly locally into <folder>/CanAI/External/ under captureBinding/assertBinding.
    const captured = await this.captureBinding(projectId)
    this.folderReader ??= new ProjectFolderReader(path.join(this.dataRoot, 'assistant-folder-cache'))
    const links = await this.folderReader.resolveExternalLinks(captured.root, projectId, linkIds)
    const root = await this.assertBinding(projectId, captured)
    const results = await downloader({ folderRoot: root, links })
    return {
      ok: results.some(item => item.status !== 'error'),
      savedDir: CANAI_EXTERNAL_REL_DIR,
      results,
    }
  }

  async browse(projectId: string): Promise<{ cancelled: true } | WorkspaceFolderSelection> {
    this.validateProject(projectId)
    if (!this.supported()) throw new WorkspaceError('Native project-folder binding is unavailable on this device', 503, 'WORKSPACE_FOLDER_UNAVAILABLE')
    const selected = await this.picker()
    if (!selected) return { cancelled: true }
    const folder = await this.validateCandidate(selected)
    const selectionId = `folder_${this.id().replace(/[^A-Za-z0-9_-]/gu, '')}`
    const now = this.now()
    for (const [id, token] of this.tokens) {
      if (token.expiresAt <= now) this.tokens.delete(id)
    }
    this.tokens.set(selectionId, {
      projectId,
      path: folder,
      displayName: path.basename(folder),
      expiresAt: now + this.tokenTtlMs,
    })
    return { selectionId, path: folder, displayName: path.basename(folder) }
  }

  private async readSentinelFile(folder: string): Promise<FolderSentinel | null> {
    let canaiDir: string | null
    try {
      canaiDir = await assertSafeCanaiDir(folder, false, this.platform)
    } catch {
      throw new WorkspaceError('Folder metadata must not be a symbolic link', 409, 'WORKSPACE_FOLDER_INVALID')
    }
    if (canaiDir) {
      const value = await readJson<FolderSentinel>(path.join(folder, CANAI_SENTINEL_REL))
      if (value) return value
    }
    return readJson<FolderSentinel>(path.join(folder, CANAI_SENTINEL_NAME))
  }

  private async readSentinel(folder: string): Promise<FolderSentinel> {
    const value = await this.readSentinelFile(folder)
    if (!value || value.version !== 1 || typeof value.projectId !== 'string' || !value.materials || Array.isArray(value.materials)
      || typeof value.materials !== 'object' || Object.keys(value.materials).length > MAX_FILES
      || Object.values(value.materials).some(item => !item || typeof item.relativePath !== 'string' || !safeRelative(item.relativePath)
        || typeof item.checksum !== 'string' || !Number.isSafeInteger(item.revision))) {
      throw new WorkspaceError('Project-folder metadata is missing or invalid', 409, 'WORKSPACE_FOLDER_INVALID')
    }
    return value
  }

  private async writeSentinel(folder: string, marker: FolderSentinel): Promise<void> {
    try {
      await assertSafeCanaiDir(folder, true, this.platform)
    } catch {
      throw new WorkspaceError('Folder metadata must not be a symbolic link', 409, 'WORKSPACE_FOLDER_INVALID')
    }
    await writeAtomic(path.join(folder, CANAI_SENTINEL_REL), marker)
    const legacyFile = path.join(folder, CANAI_SENTINEL_NAME)
    try {
      const info = await fs.lstat(legacyFile)
      if (!info.isSymbolicLink() && info.isFile()) {
        const legacy = await readJson<FolderSentinel>(legacyFile).catch(() => null)
        if (legacy && legacy.projectId === marker.projectId && legacy.ownerId === marker.ownerId) {
          await fs.rm(legacyFile, { force: true })
        }
      }
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  private async ensureOwnership(projectId: string, folder: string, registry: FolderRegistry): Promise<void> {
    let canaiDir: string | null
    try {
      canaiDir = await assertSafeCanaiDir(folder, false, this.platform)
    } catch {
      throw new WorkspaceError('Folder metadata must not be a symbolic link', 409, 'WORKSPACE_FOLDER_INVALID')
    }
    const candidates = [
      ...(canaiDir ? [await readJson<FolderSentinel>(path.join(folder, CANAI_SENTINEL_REL))] : []),
      await readJson<FolderSentinel>(path.join(folder, CANAI_SENTINEL_NAME)),
    ]
    for (const existingMarker of candidates) {
      if (!existingMarker) continue
      if (existingMarker.ownerId !== this.ownerId) throw new WorkspaceError('This folder belongs to another account', 409, 'WORKSPACE_FOLDER_OWNED')
      if (existingMarker.projectId !== projectId) throw new WorkspaceError('This folder is already owned by another board', 409, 'WORKSPACE_FOLDER_OWNED')
    }
    for (const binding of Object.values(registry.bindings)) {
      if (binding.projectId === projectId) continue
      if (within(binding.path, folder, this.platform) || within(folder, binding.path, this.platform)) {
        throw new WorkspaceError('This folder is already owned by another board', 409, 'WORKSPACE_FOLDER_OWNED')
      }
    }
  }

  private async initialMappings(projectId: string, folder: string): Promise<Record<string, FolderMaterialMapping>> {
    const manifest = await this.repository.get(projectId)
    const mappings: Record<string, FolderMaterialMapping> = {}
    for (const material of manifest.materials) {
      const extension = material.format === 'markdown' ? '.md' : '.txt'
      let relative = `${CANAI_MATERIALS_REL_DIR}/${material.id}${extension}`
      let suffix = 0
      while (true) {
        const candidate = path.join(folder, relative)
        const existing = await this.stableFile(candidate)
        if (existing === null || (existing !== 'skip' && existing.checksum === material.checksum)) break
        suffix += 1
        relative = `${CANAI_MATERIALS_REL_DIR}/${material.id}-canai${suffix === 1 ? '' : `-${suffix}`}${extension}`
      }
      mappings[material.id] = { relativePath: relative, checksum: material.checksum, revision: material.revision }
    }
    return mappings
  }

  private abortBusySyncIfNeeded(projectId: string): void {
    if (!this.backgroundSyncs.has(projectId)) return
    this.syncRequested.delete(projectId)
    const timer = this.timers.get(projectId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(projectId)
    }
    this.syncAborts.get(projectId)?.abort()
    throw new WorkspaceError('Project files are still being copied. Try again when copying finishes.', 409, 'WORKSPACE_FOLDER_BUSY')
  }

  private async commitFolderBinding(projectId: string, candidatePath: string, registry: FolderRegistry, boundAt?: number): Promise<FolderBinding> {
    const folder = await this.validateCandidate(candidatePath)
    await this.ensureOwnership(projectId, folder, registry)
    const markerFile = await this.readSentinelFile(folder)
    const marker = markerFile ? await this.readSentinel(folder) : null
    const mappings = marker?.projectId === projectId ? marker.materials : await this.initialMappings(projectId, folder)
    const now = this.now()
    await this.writeSentinel(folder, {
      version: 1,
      ...(this.ownerId ? { ownerId: this.ownerId } : {}),
      projectId,
      createdAt: marker?.createdAt ?? now,
      updatedAt: now,
      materials: mappings,
    })
    const nextBinding: FolderBinding = {
      projectId,
      path: folder,
      bindingId: `binding_${randomUUID()}`,
      displayName: path.basename(folder),
      boundAt: boundAt ?? registry.bindings[projectId]?.boundAt ?? now,
      initialSyncPending: true,
    }
    await this.updateRegistry((next) => { next.bindings[projectId] = nextBinding })
    return nextBinding
  }

  private async finishBindingSync(projectId: string, binding: FolderBinding, background: boolean): Promise<WorkspaceFolderStatus> {
    if (background) {
      if (this.started) await this.observe(binding)
      return this.requestSync(projectId)
    }
    const status = await this.syncInternal(projectId, binding, true)
    if (this.started) await this.observe(binding)
    return status
  }

  async bind(projectId: string, selectionId: unknown, options: { background?: boolean } = {}): Promise<WorkspaceFolderStatus> {
    this.validateProject(projectId)
    if (typeof selectionId !== 'string' || !selectionId) throw new WorkspaceError('A folder selection is required', 400, 'WORKSPACE_FOLDER_SELECTION_INVALID')
    const validateSelection = () => {
      const token = this.tokens.get(selectionId)
      if (!token || token.projectId !== projectId || token.expiresAt <= this.now()) {
        throw new WorkspaceError('The folder selection expired or belongs to another board', 409, 'WORKSPACE_FOLDER_SELECTION_INVALID')
      }
      return token
    }
    validateSelection()
    this.abortBusySyncIfNeeded(projectId)
    return this.withProjectBindingLock(projectId, () => this.locked(projectId, async () => {
      validateSelection()
      this.abortBusySyncIfNeeded(projectId)
      const binding = await this.withOwnershipLock(async () => {
        const token = validateSelection()
        const registry = await this.readRegistry()
        const nextBinding = await this.commitFolderBinding(projectId, token.path, registry)
        this.tokens.delete(selectionId)
        return nextBinding
      })
      return this.finishBindingSync(projectId, binding, options.background === true)
    }))
  }

  async reconnect(projectId: string, options: { background?: boolean } = {}): Promise<WorkspaceFolderStatus> {
    this.validateProject(projectId)
    const initialRegistry = await this.readRegistry()
    if (!initialRegistry.bindings[projectId]) throw new WorkspaceError('No project folder is bound', 404, 'WORKSPACE_FOLDER_NOT_SELECTED')
    this.abortBusySyncIfNeeded(projectId)
    return this.withProjectBindingLock(projectId, () => this.locked(projectId, async () => {
      this.abortBusySyncIfNeeded(projectId)
      const binding = await this.withOwnershipLock(async () => {
        const registry = await this.readRegistry()
        const existing = registry.bindings[projectId]
        if (!existing) throw new WorkspaceError('No project folder is bound', 404, 'WORKSPACE_FOLDER_NOT_SELECTED')
        return this.commitFolderBinding(projectId, existing.path, registry, existing.boundAt)
      })
      return this.finishBindingSync(projectId, binding, options.background === true)
    }))
  }

  private async stableFile(file: string, signal?: AbortSignal): Promise<StableTextFile | 'skip' | null> {
    signal?.throwIfAborted()
    const format = formatForFile(file)
    if (!format) return null
    try {
      const first = await abortable(fs.lstat(file), signal)
      if (first.isSymbolicLink() || !first.isFile() || first.size > MAX_FILE_BYTES) return 'skip'
      const text = await abortable(fs.readFile(file, { encoding: 'utf8', signal }), signal)
      const second = await abortable(fs.lstat(file), signal)
      if (second.isSymbolicLink() || second.size !== first.size || second.mtimeMs !== first.mtimeMs || text.length > MAX_TEXT_CHARS) return 'skip'
      return { text, format, checksum: checksum(text) }
    } catch (error) {
      if (isAbortError(error, signal)) throw error
      return isNotFound(error) ? null : 'skip'
    }
  }

  private async scanFiles(folder: string, directory = folder, depth = 0, result: string[] = []): Promise<string[]> {
    if (depth > MAX_DEPTH || result.length >= MAX_FILES) return result
    let entries: import('node:fs').Dirent[]
    try { entries = await fs.readdir(directory, { withFileTypes: true }) } catch { return result }
    for (const entry of entries) {
      if (ignoredName(entry.name) || result.length >= MAX_FILES) continue
      if (entry.isDirectory() && ((depth === 0 && isCanaiRootEntry(entry.name)) || ['conversations', 'memory'].includes(entry.name.toLowerCase()))) continue
      const file = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) await this.scanFiles(folder, file, depth + 1, result)
      else if (entry.isFile() && formatForFile(entry.name)) result.push(file)
    }
    return result
  }

  private async mappedPath(folder: string, relative: string): Promise<string> {
    const safe = safeRelative(relative)
    if (!safe) throw new WorkspaceError('Invalid project-folder material path', 409, 'WORKSPACE_FOLDER_INVALID')
    const file = path.resolve(folder, safe)
    if (!within(folder, file, this.platform)) throw new WorkspaceError('Project-folder path escaped its root', 409, 'WORKSPACE_FOLDER_INVALID')
    let ancestor = folder
    for (const part of path.relative(folder, path.dirname(file)).split(path.sep).filter(Boolean)) {
      ancestor = path.join(ancestor, part)
      const directory = await fs.lstat(ancestor).catch((error) => isNotFound(error) ? null : Promise.reject(error))
      if (directory && (!directory.isDirectory() || directory.isSymbolicLink()
        || normalized(await fs.realpath(ancestor), this.platform) !== normalized(ancestor, this.platform))) {
        throw new WorkspaceError('Project-folder directories must not be links or junctions', 409, 'WORKSPACE_FOLDER_INVALID')
      }
    }
    const info = await fs.lstat(file).catch((error) => isNotFound(error) ? null : Promise.reject(error))
    if (info?.isSymbolicLink() || (info && !info.isFile())) throw new WorkspaceError('Projected material must be a regular file', 409, 'WORKSPACE_FOLDER_INVALID')
    return file
  }

  private async syncInternal(projectId: string, binding: FolderBinding, createMissing: boolean, signal?: AbortSignal): Promise<WorkspaceFolderStatus> {
    const abortedStatus = async (): Promise<WorkspaceFolderStatus> => ({
      ...this.statusFrom(binding, binding.lastError ? 'error' : 'ready'),
      ...await this.repository.syncStatus?.(projectId),
    })
    try {
      signal?.throwIfAborted()
      let folder: string
      try { folder = await abortable(this.validateCandidate(binding.path), signal) } catch (error) {
        if (isAbortError(error, signal)) throw error
        const missing = error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_MISSING'
        return this.statusFrom(binding, missing ? 'missing' : 'error')
      }
      let marker: FolderSentinel
      try { marker = await abortable(this.readSentinel(folder), signal) } catch (error) {
        if (isAbortError(error, signal)) throw error
        binding.lastError = error instanceof Error ? error.message : 'Project-folder metadata is invalid'
        await this.updateRegistry((registry) => { registry.bindings[projectId] = binding })
        return this.statusFrom(binding, 'error')
      }
      if (marker.projectId !== projectId || marker.ownerId !== this.ownerId) throw new WorkspaceError('This folder is already owned by another board or account', 409, 'WORKSPACE_FOLDER_OWNED')
      const manifest = await abortable(this.repository.get(projectId), signal)
      const mappings = { ...marker.materials }
      for (const acknowledgment of await abortable(this.repository.acknowledged?.(projectId) ?? Promise.resolve([]), signal)) {
        const mapping = mappings[acknowledgment.id]
        if (mapping?.revision === acknowledgment.baseRevision && mapping.checksum === acknowledgment.baseChecksum) {
          mappings[acknowledgment.id] = { ...mapping, checksum: acknowledgment.checksum, revision: acknowledgment.revision }
        }
      }
      const syncState = await abortable(this.repository.syncStatus?.(projectId) ?? Promise.resolve(undefined), signal)
      const canPublish = !this.readOnly || syncState?.syncEdits === true
      const errors: string[] = []
      const conflicts: string[] = []
      const pathKey = (value: string) => this.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value)
      const knownPaths = new Set(Object.values(mappings).map((item) => pathKey(item.relativePath)))
      const canaiManifestDir = await abortable(assertSafeCanaiDir(folder, false, this.platform).catch(() => null), signal)
      const exports = (canaiManifestDir
        ? await abortable(readJson<{ projectId: string; files: Record<string, { path: string }> }>(path.join(folder, CANAI_MANIFEST_REL)), signal)
        : null)
        ?? await abortable(readJson<{ projectId: string; files: Record<string, { path: string }> }>(path.join(folder, CANAI_MANIFEST_NAME)), signal)
      if (exports?.projectId === projectId && exports.files && typeof exports.files === 'object') {
        for (const entry of Object.values(exports.files)) if (entry && typeof entry.path === 'string') knownPaths.add(pathKey(entry.path))
      }
      let patched = false
      for (const material of manifest.materials) {
        signal?.throwIfAborted()
        const mapping = mappings[material.id]
        if (!mapping) continue
        const file = await abortable(this.mappedPath(folder, mapping.relativePath), signal)
        const read = await this.stableFile(file, signal)
        if (!read || read === 'skip') {
          if (read === 'skip') errors.push(`Skipped unstable or unreadable file: ${mapping.relativePath}`)
          else if (!createMissing) errors.push(`Projected file is missing: ${mapping.relativePath}`)
          continue
        }
        if (read.checksum === mapping.checksum) {
          continue
        }
        if (read.checksum === material.checksum) {
          mappings[material.id] = { ...mapping, checksum: material.checksum, revision: material.revision }
          continue
        }
        if (material.checksum !== mapping.checksum) {
          conflicts.push(material.id)
          continue
        }
        if (!canPublish) { conflicts.push(material.id); continue }
        try {
          const result = await abortable(this.repository.patch(projectId, material.id, {
            requestId: `folder_${material.id.slice(0, 75)}_${material.revision}_${read.checksum.slice(0, 40)}`,
            expectedRevision: material.revision,
            patch: { text: read.text },
          }), signal)
          if (!result.pending) {
            mappings[material.id] = { ...mapping, checksum: result.material.checksum, revision: result.material.revision }
            patched = true
          }
        } catch (error) {
          if (isAbortError(error, signal)) throw error
          if (Number((error as { status?: number }).status) === 409) conflicts.push(material.id)
          else errors.push(`Could not import ${mapping.relativePath}`)
        }
      }
      let current = patched ? await abortable(this.repository.get(projectId), signal) : manifest
      const files = this.readOnly || !this.discoverExternalFiles ? [] : await abortable(this.scanFiles(folder), signal)
      let createdAny = false
      for (const file of files) {
        signal?.throwIfAborted()
        const relative = path.normalize(path.relative(folder, file))
        if (knownPaths.has(pathKey(relative))) continue
        const read = await this.stableFile(file, signal)
        if (!read || read === 'skip') {
          if (read === 'skip') errors.push(`Skipped unstable or unreadable file: ${relative}`)
          continue
        }
        try {
          const created = await abortable(this.repository.create(projectId, {
            requestId: `folder_import_${checksum(relative).slice(0, 20)}_${read.checksum.slice(0, 40)}`,
            title: titleForFile(file),
            kind: 'note',
            format: read.format,
            text: read.text,
          }), signal)
          mappings[created.material.id] = { relativePath: relative, checksum: created.material.checksum, revision: created.material.revision }
          knownPaths.add(pathKey(relative))
          createdAny = true
        } catch (error) {
          if (isAbortError(error, signal)) throw error
          errors.push(`Could not import ${relative}`)
        }
      }
      if (createdAny) current = await abortable(this.repository.get(projectId), signal)
      for (const material of current.materials) {
        signal?.throwIfAborted()
        let mapping = mappings[material.id]
        if (!mapping) {
          const extension = material.format === 'markdown' ? '.md' : '.txt'
          let suffix = 0
          let relative: string
          do {
            signal?.throwIfAborted()
            relative = `${CANAI_MATERIALS_REL_DIR}/${material.id}${suffix ? `-canai-${suffix}` : ''}${extension}`; suffix++
          }
          while (await abortable(fs.lstat(path.join(folder, relative)).catch(error => isNotFound(error) ? null : Promise.reject(error)), signal))
          mapping = { relativePath: relative, checksum: material.checksum, revision: material.revision }
          await abortable(this.mappedPath(folder, relative), signal)
          await abortable(fs.mkdir(path.join(folder, CANAI_MATERIALS_REL_DIR), { recursive: true }), signal)
          const file = await abortable(this.mappedPath(folder, relative), signal)
          await abortable(fs.writeFile(file, material.text, { encoding: 'utf8', flag: 'wx' }), signal)
          mappings[material.id] = mapping
          continue
        }
        const file = await abortable(this.mappedPath(folder, mapping.relativePath), signal)
        const read = await this.stableFile(file, signal)
        if (!read || read === 'skip') {
          if (!read && createMissing) {
            await abortable(fs.mkdir(path.dirname(file), { recursive: true }), signal)
            await abortable(fs.writeFile(file, material.text, 'utf8'), signal)
            mappings[material.id] = { ...mapping, checksum: material.checksum, revision: material.revision }
          }
          continue
        }
        if (read.checksum === material.checksum) {
          mappings[material.id] = { ...mapping, checksum: material.checksum, revision: material.revision }
        } else if (read.checksum === mapping.checksum) {
          await abortable(writeAtomic(file, material.text), signal)
          mappings[material.id] = { ...mapping, checksum: material.checksum, revision: material.revision }
        } else if (material.checksum !== mapping.checksum) {
          conflicts.push(material.id)
        }
      }
      if (!this.readOnly && this.discoverExternalFiles && this.importDocuments) {
        signal?.throwIfAborted()
        try { await abortable(this.importDocuments(projectId, folder), signal) }
        catch (error) {
          if (isAbortError(error, signal)) throw error
          errors.push(error instanceof Error ? error.message : 'Could not import project documents')
        }
      }
      if (this.exportSources && !(await abortable(this.repository.syncStatus?.(projectId) ?? Promise.resolve(undefined), signal))?.offline) {
        signal?.throwIfAborted()
        try { await this.exportSources(projectId, folder, signal) }
        catch (error) {
          if (isAbortError(error, signal)) throw error
          errors.push(error instanceof Error ? error.message : 'Could not copy project files')
        }
      }
      const now = this.now()
      binding.conflicts = []
      for (const id of [...new Set(conflicts)].slice(0, 20)) {
        const material = current.materials.find(item => item.id === id), mapping = mappings[id]
        if (!material || !mapping) continue
        const local = await this.stableFile(await this.mappedPath(folder, mapping.relativePath))
        if (local && local !== 'skip') binding.conflicts.push({ materialId: id, title: material.title, relativePath: mapping.relativePath, localChecksum: local.checksum, remoteRevision: material.revision, localText: local.text.slice(0, 8000), remoteText: material.text.slice(0, 8000) })
      }
      await this.writeSentinel(folder, { ...marker, updatedAt: now, materials: mappings })
      binding.lastSyncAt = now
      delete binding.initialSyncPending
      binding.lastError = conflicts.length || errors.length
        ? `Folder sync needs attention (${[...new Set([...conflicts, ...errors])].slice(0, 3).join(', ')})`
        : undefined
      await this.updateRegistry((registry) => { registry.bindings[projectId] = binding })
      return { ...this.statusFrom(binding, binding.lastError ? 'error' : 'ready'), ...await this.repository.syncStatus?.(projectId) }
    } catch (error) {
      if (isAbortError(error, signal)) return abortedStatus()
      throw error
    }
  }

  async syncSetting(projectId: string, enabled: boolean, options: { background?: boolean } = {}): Promise<WorkspaceFolderStatus> {
    this.validateProject(projectId)
    if (!this.repository.syncSetting) throw new WorkspaceError('Folder synchronization settings are unavailable', 400)
    await this.repository.syncSetting(projectId, enabled)
    if (options.background) {
      if (!enabled) return this.status(projectId)
      return this.requestSync(projectId, true)
    }
    return this.sync(projectId)
  }

  async resolve(projectId: string, input: { materialId: string; localChecksum: string; remoteRevision: number; choice: 'local' | 'shared' }): Promise<WorkspaceFolderStatus> {
    this.validateProject(projectId)
    await this.locked(projectId, async () => {
      const binding = (await this.readRegistry()).bindings[projectId]
      if (!binding || await this.rootState(binding) !== 'ready') throw new WorkspaceError('Project folder is unavailable', 409)
      const marker = await this.readSentinel(binding.path), mapping = marker.materials[input.materialId]
      const manifest = await this.repository.get(projectId), material = manifest.materials.find(item => item.id === input.materialId)
      if (!mapping || !material) throw new WorkspaceError('Document not found', 404)
      const file = await this.mappedPath(binding.path, mapping.relativePath), local = await this.stableFile(file)
      if (!local || local === 'skip' || local.checksum !== input.localChecksum || material.revision !== input.remoteRevision) throw new WorkspaceError('The conflict changed. Check the folder again.', 409, 'WORKSPACE_CONFLICT')
      if (input.choice === 'local') {
        const state = await this.repository.syncStatus?.(projectId)
        if (this.readOnly && !state?.syncEdits) throw new WorkspaceError('Turn on folder edit synchronization first', 409)
        const result = await this.repository.patch(projectId, material.id, { requestId: `resolve_${material.id.slice(0, 70)}_${material.revision}_${local.checksum.slice(0, 40)}`, expectedRevision: material.revision, patch: { text: local.text } })
        if (result.pending) return
        marker.materials[material.id] = { ...mapping, revision: result.material.revision, checksum: result.material.checksum }
      } else {
        // Keep the full local draft even when the user chooses the shared text.
        try {
          await assertSafeCanaiDir(binding.path, true, this.platform)
        } catch {
          throw new WorkspaceError('Folder metadata must not be a symbolic link', 409, 'WORKSPACE_FOLDER_INVALID')
        }
        await fs.writeFile(path.join(binding.path, CANAI_FOLDER_DIR, `.canai-conflict-${randomUUID()}.txt`), local.text, { encoding: 'utf8', flag: 'wx' })
        await this.repository.discard?.(projectId, material.id)
        await writeAtomic(file, material.text)
        marker.materials[material.id] = { ...mapping, revision: material.revision, checksum: material.checksum }
      }
      await this.writeSentinel(binding.path, marker)
    })
    return this.sync(projectId)
  }

  async sync(projectId: string, signal?: AbortSignal): Promise<WorkspaceFolderStatus> {
    this.validateProject(projectId)
    const abortedSnapshot = async (): Promise<WorkspaceFolderStatus> => {
      const binding = (await this.readRegistry()).bindings[projectId]
      if (!binding) return this.statusFrom(undefined)
      return { ...this.statusFrom(binding, binding.lastError ? 'error' : 'ready'), ...await this.repository.syncStatus?.(projectId) }
    }
    if (signal?.aborted) return abortedSnapshot()
    return this.withProjectBindingLock(projectId, () => this.locked(projectId, async () => {
      if (signal?.aborted) return abortedSnapshot()
      const registry = await this.readRegistry()
      const binding = registry.bindings[projectId]
      if (!binding) return this.statusFrom(undefined)
      const status = await this.syncInternal(projectId, binding, binding.initialSyncPending === true, signal)
      if (signal?.aborted) return status
      if (this.started && !this.watchers.has(projectId) && await this.rootState(binding) === 'ready') await this.observe(binding)
      return status
    }))
  }

  /** Binding is durable before downloading media. HTTP callers observe progress
   * separately, so a large board cannot turn a successful connection into a timeout. */
  async requestSync(projectId: string, repeatIfBusy = false): Promise<WorkspaceFolderStatus> {
    const before = await this.status(projectId)
    if (!before.connected) return before
    if (this.backgroundSyncs.has(projectId)) {
      if (repeatIfBusy) this.syncRequested.add(projectId)
    } else {
      const controller = new AbortController()
      this.syncAborts.set(projectId, controller)
      const work = (async () => {
        do {
          this.syncRequested.delete(projectId)
          await this.sync(projectId, controller.signal)
        } while (this.started && !controller.signal.aborted && this.syncRequested.has(projectId))
      })().catch(async error => {
        if (isAbortError(error, controller.signal)) return
        await this.updateRegistry(registry => {
          const binding = registry.bindings[projectId]
          if (binding?.path === before.path) binding.lastError = error instanceof Error ? error.message : 'Could not sync project folder'
        }).catch(() => undefined)
      }).finally(() => {
        this.backgroundSyncs.delete(projectId)
        this.syncRequested.delete(projectId)
        if (this.syncAborts.get(projectId) === controller) this.syncAborts.delete(projectId)
      })
      this.backgroundSyncs.set(projectId, work)
    }
    return { ...before, syncing: true }
  }

  async reveal(projectId: string): Promise<string> {
    this.validateProject(projectId)
    const registry = await this.readRegistry()
    const binding = registry.bindings[projectId]
    if (!binding) throw new WorkspaceError('No project folder is bound', 404, 'WORKSPACE_FOLDER_NOT_SELECTED')
    await this.validateCandidate(binding.path)
    const state = await this.rootState(binding)
    if (state !== 'ready') throw new WorkspaceError('The bound project folder is unavailable', 409, 'WORKSPACE_FOLDER_MISSING')
    return binding.path
  }

  private bindingIdentity(binding: FolderBinding): string {
    // Registries written before bindingId existed remain usable.  The legacy
    // identity is stable for that record, while every new bind receives a
    // fresh random id (including a rebind to the same path).
    return binding.bindingId ?? `legacy_${checksum(`${binding.path}\u0000${binding.boundAt}`)}`
  }

  /**
   * Capture the currently approved folder root for an agent task.  This is a
   * server-side admission check; callers must not accept a root path from the
   * model or browser.
   */
  async captureBinding(projectId: string): Promise<WorkspaceFolderBinding> {
    this.validateProject(projectId)
    const registry = await this.readRegistry()
    const binding = registry.bindings[projectId]
    if (!binding) throw new WorkspaceError('No project folder is bound', 404, 'WORKSPACE_FOLDER_NOT_SELECTED')
    const root = await this.validateCandidate(binding.path)
    const marker = await this.readSentinel(root)
    if (marker.projectId !== projectId || marker.ownerId !== this.ownerId) {
      throw new WorkspaceError('This folder belongs to another board or account', 409, 'WORKSPACE_FOLDER_OWNED')
    }
    const state = await this.rootState(binding)
    if (state === 'missing') throw new WorkspaceError('The bound project folder is unavailable', 409, 'WORKSPACE_FOLDER_MISSING')
    if (state !== 'ready') throw new WorkspaceError('The bound project folder metadata is invalid', 409, 'WORKSPACE_FOLDER_INVALID')
    const info = await fs.lstat(root).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!info?.isDirectory() || info.isSymbolicLink()) throw new WorkspaceError('The bound project folder is unavailable', 409, 'WORKSPACE_FOLDER_MISSING')
    return {
      projectId,
      root,
      bindingId: this.bindingIdentity(binding),
      rootIdentity: { dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs },
    }
  }

  /**
   * Revalidate a previously captured binding immediately before an operation
   * touches the filesystem.  A rebind (even to the same absolute path) gets a
   * different bindingId and is therefore rejected rather than silently
   * redirecting a task to a new approval.
   */
  async assertBinding(projectId: string, expected: WorkspaceFolderBinding): Promise<string> {
    if (expected.projectId !== projectId) throw new WorkspaceError('The approved project folder belongs to another board', 409, 'WORKSPACE_FOLDER_REBOUND')
    const current = await this.captureBinding(projectId)
    const identityChanged = expected.rootIdentity !== undefined && (
      current.rootIdentity === undefined
      || current.rootIdentity.dev !== expected.rootIdentity.dev
      || current.rootIdentity.ino !== expected.rootIdentity.ino
      || current.rootIdentity.birthtimeMs !== expected.rootIdentity.birthtimeMs
    )
    if (current.bindingId !== expected.bindingId || normalized(current.root, this.platform) !== normalized(expected.root, this.platform) || identityChanged) {
      throw new WorkspaceError('The project folder was rebound while this operation was running', 409, 'WORKSPACE_FOLDER_REBOUND')
    }
    return current.root
  }
}

export const workspaceFolderService = new WorkspaceFolderService()
