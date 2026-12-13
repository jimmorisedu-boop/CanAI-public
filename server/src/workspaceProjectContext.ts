import { createHash as cryptoChecksum } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { WorkspaceProjectContextResult, WorkspaceContextFile, WorkspaceContextEntry } from '../../packages/workspace-context/contract.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { WorkspaceFileExecutionOptions } from './agents/tool-shared.js'
import { WorkspaceError } from './projectWorkspace.js'
import {
  assertWorkspacePathVisible,
  isWorkspaceBuiltinIgnoredDirectory,
  isWorkspaceProtectedName,
  isWorkspaceSecretName,
  readWorkspaceIgnoreSnapshot,
  type WorkspaceIgnoreSnapshot,
  workspaceMayContainNegation,
  workspacePathPolicy,
} from './workspaceProjectContextVisibility.js'
import {
  MAX_CONTEXT_FILE_CHARS,
  MAX_DEPTH,
  MAX_DOCUMENTS,
  MAX_INSTRUCTIONS,
  MAX_OUTPUT_BYTES,
  OPERATION_ID_MAX,
  isKnownBinaryName,
  isContextDocument,
  isProbablyBinary,
  lineSlice,
  packageScriptsView,
  parseLineOption,
  parseRelativeDirectory,
  readWorkspaceContextFile,
  safeRegularFile,
  sortedNames,
  existingDirectoryChain,
  type ResolvedContextPath,
  type ReadFileResult,
} from './workspaceProjectContextIO.js'
import { workspaceFolderService, type WorkspaceFolderBinding, type WorkspaceFolderService } from './workspaceFolder.js'

type ContextFolderService = Partial<Pick<WorkspaceFolderService, 'captureBinding' | 'assertBinding'>> & {
  withBinding?: <T>(projectId: string, expected: WorkspaceFolderBinding, operation: () => Promise<T>) => Promise<T>
}

export interface WorkspaceProjectContextLog {
  operationId?: string
  projectId: string
  path: string
  fingerprint?: string
  scannedEntries: number
  truncated: boolean
  result: 'ok' | 'error'
}

export interface WorkspaceProjectContextOptions {
  folderService?: ContextFolderService
  now?: () => number
  logger?: (event: WorkspaceProjectContextLog) => void
  /** Maximum number of inventory rows returned. */
  maxEntries?: number
  /** Maximum number of filesystem entries examined. */
  maxScannedEntries?: number
  /** Maximum bytes read from context files during one call. */
  maxReadBytes?: number
  /** Maximum wall-clock time spent discovering a context snapshot. */
  maxDurationMs?: number
}

interface DirectoryFrame {
  absolute: string
  relative: string
  depth: number
}

const DEFAULT_MAX_ENTRIES = 300
const DEFAULT_MAX_SCANNED_ENTRIES = 5_000
const DEFAULT_MAX_READ_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_DURATION_MS = 1_500
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function isWithin(root: string, target: string): boolean {
  const parent = path.resolve(root)
  const child = path.resolve(target)
  const relative = path.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function relativeOutput(root: string, absolute: string): string {
  const value = path.relative(root, absolute).split(path.sep).join('/')
  return value || '.'
}

function checksum(value: Uint8Array | string): string {
  return cryptoChecksum('sha256').update(value).digest('hex')
}


function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, stable((value as Record<string, unknown>)[key])]))
}


function asContextError(error: unknown): WorkspaceError {
  if (error instanceof WorkspaceError) return error
  return new WorkspaceError(error instanceof Error ? error.message : 'Workspace project context failed', 500, 'WORKSPACE_FILE_IO')
}

export class WorkspaceProjectContext {
  private readonly folderService: ContextFolderService
  private readonly now: () => number
  private readonly logger?: (event: WorkspaceProjectContextLog) => void
  private readonly maxEntries: number
  private readonly maxScannedEntries: number
  private readonly maxReadBytes: number
  private readonly maxDurationMs: number
  /** Only a change detector; this map never stores project text or directory listings. */
  private readonly operationFingerprints = new Map<string, string>()

  constructor(options: WorkspaceProjectContextOptions = {}) {
    this.folderService = options.folderService ?? workspaceFolderService
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxScannedEntries = options.maxScannedEntries ?? DEFAULT_MAX_SCANNED_ENTRIES
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1 || this.maxEntries > 2_000) throw new Error('Invalid maxEntries')
    if (!Number.isSafeInteger(this.maxScannedEntries) || this.maxScannedEntries < 1 || this.maxScannedEntries > 20_000) throw new Error('Invalid maxScannedEntries')
    if (!Number.isSafeInteger(this.maxReadBytes) || this.maxReadBytes < 1 || this.maxReadBytes > 32 * 1024 * 1024) throw new Error('Invalid maxReadBytes')
    if (!Number.isSafeInteger(this.maxDurationMs) || this.maxDurationMs < 50 || this.maxDurationMs > 30_000) throw new Error('Invalid maxDurationMs')
  }

  async execute(
    task: AgentTaskRecord,
    args: unknown,
    operationId?: string,
    execution?: WorkspaceFileExecutionOptions,
  ): Promise<Record<string, unknown>> {
    if (!task || typeof task !== 'object' || !task.workspaceBinding) {
      throw new WorkspaceError('A captured project-folder binding is required', 409, 'WORKSPACE_FOLDER_NOT_SELECTED')
    }
    if (task.cloudBinding) {
      throw new WorkspaceError('Project context is available only for a captured local folder', 403, 'WORKSPACE_FOLDER_REMOTE_UNAVAILABLE')
    }
    if (operationId !== undefined && (typeof operationId !== 'string' || !operationId.trim() || operationId.length > OPERATION_ID_MAX)) {
      throw new WorkspaceError('A valid operation id is required', 400, 'WORKSPACE_FILE_OPERATION_INVALID')
    }
    if (!isRecord(args)) throw new WorkspaceError('Workspace project-context arguments must be an object', 400, 'WORKSPACE_FILE_ARGUMENTS_INVALID')
    const relative = parseRelativeDirectory(args.path)
    const startLine = parseLineOption(args.startLine, 'startLine')
    const endLine = parseLineOption(args.endLine, 'endLine')
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new WorkspaceError('endLine must be greater than or equal to startLine', 400, 'WORKSPACE_FILE_LIMIT_INVALID')
    }
    const binding = task.workspaceBinding as WorkspaceFolderBinding
    const projectId = binding.projectId
    if (typeof projectId !== 'string' || !projectId.trim() || typeof binding.root !== 'string' || typeof binding.bindingId !== 'string') {
      throw new WorkspaceError('The captured project-folder binding is invalid', 409, 'WORKSPACE_FOLDER_INVALID')
    }
    const run = async (): Promise<Record<string, unknown>> => {
      await execution?.assertTaskActive?.()
      if (this.folderService.assertBinding) await this.folderService.assertBinding(projectId, binding)
      const result = await this.readFresh(binding, relative, startLine, endLine, operationId)
      if (this.folderService.assertBinding) await this.folderService.assertBinding(projectId, binding)
      await execution?.assertTaskActive?.()
      return result as unknown as Record<string, unknown>
    }
    try {
      const result = this.folderService.withBinding
        ? await this.folderService.withBinding(projectId, binding, run)
        : await run()
      const typed = result as unknown as WorkspaceProjectContextResult
      this.log({ operationId, projectId, path: typed.path, fingerprint: typed.fingerprint, scannedEntries: typed.scannedEntries, truncated: typed.truncated, result: 'ok' })
      return result
    } catch (error) {
      const reason = asContextError(error)
      this.log({ operationId, projectId, path: relative.replace(/\\/gu, '/'), scannedEntries: 0, truncated: false, result: 'error' })
      throw reason
    }
  }

  private log(event: WorkspaceProjectContextLog): void {
    try { this.logger?.(event) } catch { /* diagnostics must not affect reads */ }
  }

  private async readFresh(
    binding: WorkspaceFolderBinding,
    requestedRelative: string,
    startLine: number | undefined,
    endLine: number | undefined,
    operationId: string | undefined,
  ): Promise<WorkspaceProjectContextResult> {
    const startedAt = Date.now()
    const root = path.resolve(binding.root)
    await this.assertRoot(binding, root)
    const target = await this.resolveTarget(root, requestedRelative)
    const targetRelative = target.relative
    const ignoreCache = new Map<string, WorkspaceIgnoreSnapshot>()
    const getIgnore = async (directory: string): Promise<WorkspaceIgnoreSnapshot> => {
      const key = path.resolve(directory)
      const prior = ignoreCache.get(key)
      if (prior) return prior
      const snapshot = await readWorkspaceIgnoreSnapshot(root, key, binding.draftTaskId ? root : undefined)
      ignoreCache.set(key, snapshot)
      return snapshot
    }
    assertWorkspacePathVisible(root, target.absolute, await getIgnore(target.absolute), true)

    let readBytes = 0
    let scannedEntries = 0
    let truncated = false
    let outputBytes = 0
    const entries: WorkspaceContextEntry[] = []
    const instructions: WorkspaceContextFile[] = []
    const documents: WorkspaceContextFile[] = []
    const documentPaths = new Set<string>()
    const deadline = startedAt + this.maxDurationMs

    const addOutput = (value: unknown): boolean => {
      const estimate = Buffer.byteLength(JSON.stringify(value), 'utf8')
      if (outputBytes + estimate > MAX_OUTPUT_BYTES) {
        truncated = true
        return false
      }
      outputBytes += estimate
      return true
    }

    const appendContextFile = async (file: string, target: WorkspaceContextFile[], transform?: (text: string) => string): Promise<boolean> => {
      if (target.length >= (target === instructions ? MAX_INSTRUCTIONS : MAX_DOCUMENTS)) { truncated = true; return false }
      let read: ReadFileResult
      try { read = await readWorkspaceContextFile(file) } catch (error) {
        if (isProbablyBinary(error)) {
          if (error instanceof WorkspaceError && error.code === 'WORKSPACE_FILE_TOO_LARGE') truncated = true
          return true
        }
        throw error
      }
      const available = Math.max(0, this.maxReadBytes - readBytes)
      const overBudget = read.bytes > available
      if (available === 0 && target.length > 0) { truncated = true; return false }
      readBytes += Math.min(read.bytes, Math.max(available, 1))
      const transformed = transform ? transform(read.text) : read.text
      const text = lineSlice(transformed, startLine, endLine)
      const bounded = text.length > MAX_CONTEXT_FILE_CHARS ? text.slice(0, MAX_CONTEXT_FILE_CHARS) : text
      const row = { path: relativeOutput(root, file), text: bounded, checksum: read.checksum }
      if (!addOutput(row)) return false
      target.push(row)
      if (overBudget) truncated = true
      return true
    }

    // Effective instruction files are selected one directory at a time.  An
    // AGENTS.override.md replaces AGENTS.md in the same directory; farther
    // files remain in the result and are ordered first so the nearer rules win
    // when the caller composes them.
    const existingChain = await existingDirectoryChain(root, target.absolute)
    for (const directory of existingChain) {
      if (Date.now() >= deadline) { truncated = true; break }
      const override = path.join(directory, 'AGENTS.override.md')
      const base = path.join(directory, 'AGENTS.md')
      const candidate = (await safeRegularFile(override)) ? override : (await safeRegularFile(base) ? base : null)
      if (candidate) {
        const snapshot = await getIgnore(directory)
        // Instructions are local policy, not arbitrary ignored task data, but
        // symlink/hardlink checks still apply.  Ignore rules never redirect
        // this explicit allow-list.
        void snapshot
        if (!await appendContextFile(candidate, instructions)) break
      }
    }

    // Read small metadata files on every ancestor so a request for src/ still
    // receives the root package scripts/README without scanning the whole root.
    for (const directory of existingChain) {
      const names = await sortedNames(directory)
      for (const name of names) {
        if (!isContextDocument(name) || isWorkspaceProtectedName(name)) continue
        const file = path.join(directory, name)
        if (documentPaths.has(file)) continue
        const info = await safeRegularFile(file)
        if (!info) continue
        const snapshot = await getIgnore(directory)
        if (workspacePathPolicy(root, file, snapshot, false) !== 'visible') continue
        const added = await appendContextFile(file, documents, name.toLocaleLowerCase() === 'package.json' ? packageScriptsView : undefined)
        if (added) documentPaths.add(file)
        if (documents.length >= MAX_DOCUMENTS || truncated) break
      }
      if (documents.length >= MAX_DOCUMENTS || truncated) break
    }

    if (target.exists) {
      const stack: DirectoryFrame[] = [{ absolute: target.absolute, relative: target.relative, depth: 0 }]
      while (stack.length && !truncated) {
        if (Date.now() >= deadline || scannedEntries >= this.maxScannedEntries) { truncated = true; break }
        const frame = stack.shift()!
        let directory: import('node:fs').Dir
        try { directory = await fs.opendir(frame.absolute) } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EACCES') continue
          throw error
        }
        try {
          const names: string[] = []
          for await (const entry of directory) names.push(entry.name)
          names.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }))
          for (const name of names) {
            if (Date.now() >= deadline || scannedEntries >= this.maxScannedEntries) { truncated = true; break }
            scannedEntries++
            const child = path.join(frame.absolute, name)
            const info = await fs.lstat(child).catch(error => isNotFound(error) ? null : Promise.reject(error))
            if (!info || info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) continue
            const isDirectory = info.isDirectory()
            const snapshot = await getIgnore(frame.absolute)
            const policy = workspacePathPolicy(root, child, snapshot, isDirectory)
            if (isWorkspaceProtectedName(name) || isWorkspaceSecretName(name)) continue
            if (isDirectory && isWorkspaceBuiltinIgnoredDirectory(name)) continue
            // Binary files are deliberately never read as text.  Supported
            // image filenames remain in the bounded inventory so the assistant
            // can request an explicitly selected image through the Host-owned
            // capture tool without attaching every media file.
            if (!isDirectory && isKnownBinaryName(name) && !/\.(?:gif|jpe?g|png|webp)$/iu.test(name)) continue
            if (policy === 'ignored' && !(isDirectory && workspaceMayContainNegation(snapshot, child))) continue
            const childRelative = relativeOutput(root, child)
            if (policy === 'visible' && entries.length < this.maxEntries) {
              if (!addOutput({ path: childRelative, type: isDirectory ? 'directory' : 'file' })) break
              entries.push({ path: childRelative, type: isDirectory ? 'directory' : 'file' })
            } else if (policy === 'visible' && entries.length >= this.maxEntries) truncated = true

            if (isDirectory) {
              if (frame.depth >= MAX_DEPTH) { truncated = true; continue }
              stack.push({ absolute: child, relative: childRelative, depth: frame.depth + 1 })
              continue
            }
            if (!info.isFile() || policy !== 'visible') continue
            if (!isContextDocument(name) || documents.length >= MAX_DOCUMENTS || documentPaths.has(child)) continue
            const added = await appendContextFile(child, documents, name.toLocaleLowerCase() === 'package.json' ? packageScriptsView : undefined)
            if (added) documentPaths.add(child)
          }
        } finally { await directory.close().catch(() => undefined) }
      }
    }

    entries.sort((left, right) => left.path.localeCompare(right.path, undefined, { sensitivity: 'base' }))
    documents.sort((left, right) => left.path.localeCompare(right.path, undefined, { sensitivity: 'base' }))
    const ignoreFiles = [...ignoreCache.values()].flatMap(snapshot => snapshot.files).sort((left, right) => left.path.localeCompare(right.path))
    const fingerprint = checksum(JSON.stringify(stable({ path: targetRelative, instructions: instructions.map(row => ({ path: row.path, checksum: row.checksum })), documents: documents.map(row => ({ path: row.path, checksum: row.checksum })), entries, ignoreFiles })))
    const result: WorkspaceProjectContextResult = {
      path: targetRelative,
      instructions,
      documents,
      entries,
      scannedEntries,
      truncated,
      fingerprint,
      refreshedAt: this.now(),
    }
    if (operationId) {
      const previous = this.operationFingerprints.get(`${binding.projectId}\u0000${operationId}`)
      result.changed = previous !== undefined && previous !== fingerprint
      this.operationFingerprints.set(`${binding.projectId}\u0000${operationId}`, fingerprint)
    }
    return result
  }

  private async assertRoot(binding: WorkspaceFolderBinding, root: string): Promise<void> {
    if (!path.isAbsolute(binding.root)) throw new WorkspaceError('The captured project-folder root is invalid', 409, 'WORKSPACE_FOLDER_INVALID')
    const info = await fs.lstat(root).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!info) throw new WorkspaceError('The bound project folder is unavailable', 409, 'WORKSPACE_FOLDER_MISSING')
    if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkspaceError('The bound project folder must be a real directory', 409, 'WORKSPACE_FOLDER_MISSING')
    if (binding.rootIdentity && (binding.rootIdentity.dev !== info.dev || binding.rootIdentity.ino !== info.ino || binding.rootIdentity.birthtimeMs !== info.birthtimeMs)) {
      throw new WorkspaceError('The project folder was rebound while this operation was running', 409, 'WORKSPACE_FOLDER_REBOUND')
    }
    const real = await fs.realpath(root)
    if (path.resolve(real) !== path.resolve(root)) throw new WorkspaceError('Workspace folder links and junctions are not available to the assistant', 403, 'WORKSPACE_FILE_SYMLINK')
  }

  private async resolveTarget(root: string, relative: string): Promise<ResolvedContextPath & { exists: boolean }> {
    const absolute = path.resolve(root, relative)
    if (!isWithin(root, absolute)) throw new WorkspaceError('Workspace file path escaped its project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
    let current = root
    const parts = relative === '.' ? [] : relative.split(path.sep).filter(Boolean)
    for (const part of parts) {
      current = path.join(current, part)
      const info = await fs.lstat(current).catch(error => isNotFound(error) ? null : Promise.reject(error))
      if (!info) break
      if (info.isSymbolicLink()) throw new WorkspaceError('Workspace file links and junctions are not available to the assistant', 403, 'WORKSPACE_FILE_SYMLINK')
      if (!info.isDirectory()) throw new WorkspaceError('The workspace context path is not a directory', 409, 'WORKSPACE_FILE_TYPE')
    }
    const targetInfo = await fs.lstat(absolute).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (targetInfo?.isSymbolicLink()) throw new WorkspaceError('Workspace file links and junctions are not available to the assistant', 403, 'WORKSPACE_FILE_SYMLINK')
    if (targetInfo && !targetInfo.isDirectory()) throw new WorkspaceError('The workspace context path is not a directory', 409, 'WORKSPACE_FILE_TYPE')
    return { absolute, relative: relativeOutput(root, absolute), exists: Boolean(targetInfo) }
  }

}

export default WorkspaceProjectContext

