import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { WorkspaceError } from './projectWorkspace.js'
import { isWorkspaceProtectedName } from './workspaceProjectContextVisibility.js'

export const MAX_FILE_BYTES = 4 * 1024 * 1024
export const MAX_TEXT_CHARS = 1_000_000
export const MAX_CONTEXT_FILE_CHARS = 64 * 1024
export const MAX_OUTPUT_BYTES = 256 * 1024
export const MAX_DOCUMENTS = 32
export const MAX_INSTRUCTIONS = 32
export const MAX_DEPTH = 8
export const OPERATION_ID_MAX = 200

export interface ReadFileResult {
  text: string
  checksum: string
  bytes: number
  buffer: Buffer
}

export interface ResolvedContextPath {
  absolute: string
  relative: string
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function checksum(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function parseRelativeDirectory(raw: unknown): string {
  if (raw === undefined) return '.'
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500 || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new WorkspaceError('A relative project-folder path is required', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  const value = raw.trim()
  if (value !== '.' && /[. ]$/u.test(value)) throw new WorkspaceError('Workspace file paths contain an invalid Windows name', 400, 'WORKSPACE_FILE_PATH_INVALID')
  if (path.isAbsolute(value) || /^[\\/]/u.test(value) || /^(?:[A-Za-z]:|[\\/]{2})/u.test(value)) {
    throw new WorkspaceError('Workspace file paths must be relative', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  const rawParts = value.split(/[\\/]+/u)
  if (rawParts.some(part => part === '..' || (part === '.' && value !== '.'))) {
    throw new WorkspaceError('Workspace file paths cannot traverse their project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  if (rawParts.some(part => part !== '.' && (/[\u0000-\u001f\u007f<>:"|?*]/u.test(part) || /[. ]$/u.test(part)))) {
    throw new WorkspaceError('Workspace file paths contain an invalid Windows name', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  if (value !== '.' && rawParts.some(part => isWorkspaceProtectedName(part))) {
    throw new WorkspaceError('Hidden and project-service files are not available to the assistant', 403, 'WORKSPACE_FILE_PROTECTED')
  }
  const normalized = path.normalize(value.replace(/[\\/]+/gu, path.sep))
  if (normalized === '..' || normalized.startsWith(`..${path.sep}`) || path.isAbsolute(normalized)) {
    throw new WorkspaceError('Workspace file paths cannot escape their project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
  }
  return normalized === '' ? '.' : normalized
}

export function parseLineOption(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100_000) {
    throw new WorkspaceError(`${name} must be an integer between 1 and 100000`, 400, 'WORKSPACE_FILE_LIMIT_INVALID')
  }
  return value
}

export function lineSlice(text: string, startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined && endLine === undefined) return text
  const lines = text.split('\n')
  return lines.slice((startLine ?? 1) - 1, endLine ?? lines.length).join('\n')
}

export function isContextDocument(name: string): boolean {
  const lower = name.toLocaleLowerCase()
  return lower.startsWith('readme')
    || lower === 'package.json'
    || lower === 'pyproject.toml'
    || lower === 'cargo.toml'
    || lower === 'go.mod'
    || lower === 'makefile'
    || /^tsconfig(?:\.[^.]+)?\.json$/u.test(lower)
    || /^vite\.config\.[cm]?[jt]s$/u.test(lower)
    || /^next\.config\.[cm]?[jt]s$/u.test(lower)
}

export function isKnownBinaryName(name: string): boolean {
  return /\.(?:7z|a|avi|bin|bmp|class|dat|dll|dmg|doc|docx|elf|exe|gif|gz|ico|jar|jpeg|jpg|mkv|mov|mp3|mp4|ogg|pdf|png|raw|so|tar|wasm|webm|webp|woff2?|xls|xlsx|zip)$/iu.test(name)
}

export function isProbablyBinary(error: unknown): boolean {
  return error instanceof WorkspaceError && ['WORKSPACE_FILE_BINARY_UNSUPPORTED', 'WORKSPACE_FILE_TOO_LARGE', 'WORKSPACE_FILE_HARDLINK'].includes(error.code)
}

export async function readWorkspaceContextFile(file: string): Promise<ReadFileResult> {
  const info = await fs.lstat(file).catch(error => isNotFound(error) ? null : Promise.reject(error))
  if (!info) throw new WorkspaceError('The workspace path does not exist', 404, 'WORKSPACE_FILE_NOT_FOUND')
  if (info.isSymbolicLink()) throw new WorkspaceError('Workspace file links and junctions are not available to the assistant', 403, 'WORKSPACE_FILE_SYMLINK')
  if (!info.isFile()) throw new WorkspaceError('The workspace path is not a regular file', 409, 'WORKSPACE_FILE_TYPE')
  if (info.nlink > 1) throw new WorkspaceError('Hard-linked workspace files are not available to the assistant', 403, 'WORKSPACE_FILE_HARDLINK')
  if (info.size > MAX_FILE_BYTES) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
  const handle = await fs.open(file, 'r')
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
    if (!latest.isFile() || latest.nlink > 1) throw new WorkspaceError('The selected file changed to an unsupported file', 409, latest.nlink > 1 ? 'WORKSPACE_FILE_HARDLINK' : 'WORKSPACE_FILE_TYPE')
  } finally { await handle.close().catch(() => undefined) }
  if (buffer.includes(0)) throw new WorkspaceError('Binary files are not available in project context', 415, 'WORKSPACE_FILE_BINARY_UNSUPPORTED')
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer) } catch { throw new WorkspaceError('The selected file is not valid UTF-8 text', 415, 'WORKSPACE_FILE_BINARY_UNSUPPORTED') }
  if (text.length > MAX_TEXT_CHARS) throw new WorkspaceError('The selected file is too large', 413, 'WORKSPACE_FILE_TOO_LARGE')
  return { text, checksum: checksum(buffer), bytes: buffer.byteLength, buffer }
}

export async function safeRegularFile(file: string): Promise<import('node:fs').Stats | null> {
  const info = await fs.lstat(file).catch(error => isNotFound(error) ? null : Promise.reject(error))
  if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink > 1) return null
  return info
}

export async function existingDirectoryChain(root: string, target: string): Promise<string[]> {
  const chain = [root]
  let current = root
  const relative = path.relative(root, target)
  if (!relative) return chain
  for (const part of relative.split(path.sep).filter(Boolean)) {
    const next = path.join(current, part)
    const info = await fs.lstat(next).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!info || !info.isDirectory() || info.isSymbolicLink()) break
    chain.push(next)
    current = next
  }
  return chain
}

export async function sortedNames(directory: string): Promise<string[]> {
  const handle = await fs.opendir(directory)
  try {
    const names: string[] = []
    for await (const entry of handle) names.push(entry.name)
    return names.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }))
  } finally { await handle.close().catch(() => undefined) }
}

export function packageScriptsView(text: string): string {
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    const selected: Record<string, unknown> = {}
    for (const key of ['name', 'version', 'private', 'description', 'packageManager', 'workspaces', 'scripts']) {
      if (value[key] !== undefined) selected[key] = value[key]
    }
    return `${JSON.stringify(selected, null, 2)}\n`
  } catch { return text }
}

