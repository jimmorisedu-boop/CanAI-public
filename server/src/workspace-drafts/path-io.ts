import fs from 'node:fs/promises'
import path from 'node:path'
import { WorkspaceError } from '../projectWorkspace.js'
import { boundedRead, hash, inside, safePath } from '../workspace-exec/io.js'
import { readWorkspaceIgnoreSnapshot, workspacePathPolicy } from '../workspaceProjectContextVisibility.js'
import type { PathIdentity } from './path-types.js'

export const pathConflict = (message: string) => new WorkspaceError(message, 409, 'WORKSPACE_PATH_CONFLICT')
export const identity = (info: { dev: number; ino: number; birthtimeMs: number; mtimeMs: number }): PathIdentity => ({ dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs, mtimeMs: info.mtimeMs })
export const sameIdentity = (a?: PathIdentity, b?: PathIdentity) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs && a.mtimeMs === b.mtimeMs)
export const underPath = (candidate: string, root: string) => candidate === root || candidate.startsWith(root + '/')
export interface TreeEntry { path: string; kind: 'file' | 'directory'; checksum?: string; bytes?: number; identity: PathIdentity }
export interface PathTree { kind: 'file' | 'directory' | 'missing'; version: string; entries: TreeEntry[] }

/** Root-relative guards are rechecked for each entry; hidden contents are never read. */
export async function pathState(root: string, relative: string, privateCopy = false): Promise<TreeEntry | null> {
  const absolute = await safePath(root, relative, true)
  const info = await fs.lstat(absolute).catch(error => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error })
  const ignore = await readWorkspaceIgnoreSnapshot(root, path.dirname(absolute), privateCopy ? root : undefined)
  if (workspacePathPolicy(root, absolute, ignore, info?.isDirectory()) !== 'visible') throw pathConflict('This path is protected or ignored by project rules')
  if (!info) return null
  if (info.isDirectory()) return { path: relative, kind: 'directory', identity: identity(info) }
  if (!info.isFile()) throw pathConflict('Only regular files and folders are supported')
  const bytes = await boundedRead(absolute), after = await fs.lstat(absolute)
  if (!sameIdentity(identity(info), identity(after)) || info.size !== after.size) throw pathConflict('A file changed while its version was inspected')
  return { path: relative, kind: 'file', checksum: hash(bytes), bytes: bytes.length, identity: identity(after) }
}

export async function pathTree(root: string, relative: string, privateCopy = false, strict = true): Promise<PathTree> {
  const entries: TreeEntry[] = []; let bytes = 0
  const visit = async (name: string, depth: number): Promise<void> => {
    if (depth > 30 || entries.length >= 7000) throw pathConflict('The path inventory exceeds its limit')
    const current = await pathState(root, name, privateCopy)
    if (!current) return
    entries.push(current); bytes += current.bytes ?? 0
    if (bytes > 512 * 1024 * 1024) throw pathConflict('The path inventory exceeds 512 MB')
    if (current.kind === 'directory') for (const child of await fs.readdir(path.join(root, name))) {
      const rel = `${name}/${child}`, absolute = path.join(root, rel)
      const info = await fs.lstat(absolute)
      const ignore = await readWorkspaceIgnoreSnapshot(root, path.dirname(absolute), privateCopy ? root : undefined)
      if (info.isSymbolicLink() || info.isFile() && info.nlink > 1 || workspacePathPolicy(root, absolute, ignore, info.isDirectory()) !== 'visible') {
        if (strict) throw pathConflict('The folder contains protected, ignored or linked content; the whole-folder operation is blocked')
        continue
      }
      await visit(rel, depth + 1)
    }
  }
  await visit(relative, 0)
  const kind = entries[0]?.kind ?? 'missing'
  const version = hash(JSON.stringify([kind, entries.map(row => [row.path.slice(relative.length), row.kind, row.checksum ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]))
  return { kind, version, entries }
}

/** No recursive removal: every remaining byte must still match the saved inventory. */
export async function removeKnownTree(root: string, relative: string, expected: Array<{ path: string; kind: 'file' | 'directory'; checksum?: string }>): Promise<void> {
  const absolute = path.resolve(root, relative)
  if (!inside(root, absolute) || absolute === root) throw pathConflict('The project root cannot be removed')
  const tree = await pathTree(root, relative, true)
  const known = new Map(expected.map(row => [row.path, row]))
  for (const row of tree.entries) {
    const saved = known.get(row.path)
    if (!saved || row.kind !== saved.kind || row.checksum !== saved.checksum) throw pathConflict(`The folder changed before removal: ${row.path}`)
  }
  for (const row of [...tree.entries].sort((a, b) => b.path.split('/').length - a.path.split('/').length)) {
    const current = await pathState(root, row.path, true)
    const same = current && (row.kind === 'directory' ? current.identity.dev === row.identity.dev && current.identity.ino === row.identity.ino && current.identity.birthtimeMs === row.identity.birthtimeMs : sameIdentity(current.identity, row.identity))
    if (!current || current.kind !== row.kind || current.checksum !== row.checksum || !same) throw pathConflict('A path changed during removal')
    const file = await safePath(root, row.path)
    if (row.kind === 'directory') await fs.rmdir(file)
    else await fs.unlink(file)
  }
}
