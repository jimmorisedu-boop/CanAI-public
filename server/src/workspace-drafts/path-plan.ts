import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { DraftScan } from './snapshot.js'
import { hash } from '../workspace-exec/io.js'
import type { DraftFilesystem, PathEntry, PathVersion } from './path-types.js'
import { pathConflict, pathState, pathTree, sameIdentity, underPath, type TreeEntry } from './path-io.js'

export function filesystemPlan(task: AgentTaskRecord, scanned: DraftScan): DraftFilesystem {
  if (scanned.changes.length > 64 || scanned.directories.length > 64) throw pathConflict('A task supports at most 64 file paths and 64 folder paths')
  const entries: PathEntry[] = scanned.changes.map(row => ({ path: row.path,
    before: row.beforeBlob ? { kind: 'file', checksum: row.beforeChecksum!, bytes: row.beforeBytes, blob: row.beforeBlob } : null,
    after: row.afterBlob ? { kind: 'file', checksum: row.afterChecksum!, bytes: row.afterBytes, blob: row.afterBlob } : null,
    operationId: `draft-path-${task.taskId}-${hash(row.path).slice(0, 24)}` }))
  for (const row of scanned.directories) {
    if (entries.some(entry => entry.path === row.path)) throw pathConflict('Changing a file into a folder or a folder into a file requires a different target path')
    entries.push({ path: row.path, before: row.before ? { kind: 'directory' } : null, after: row.after ? { kind: 'directory' } : null, operationId: `draft-path-${task.taskId}-${hash(row.path).slice(0, 24)}` })
  }
  const keys = entries.map(row => process.platform === 'win32' ? row.path.toLowerCase() : row.path)
  if (new Set(keys).size !== keys.length) throw pathConflict('Case-only or colliding paths need a different target name')
  return { version: 1, entries: entries.sort((a, b) => a.path.localeCompare(b.path)), status: 'undone', requests: {} }
}
export const matchesVersion = (state: TreeEntry | null, version: PathVersion): boolean => version === null ? state === null : state?.kind === version.kind && (version.kind === 'directory' || state?.checksum === version.checksum)
export const sourceVersion = (row: PathEntry, action: 'apply' | 'undo' | 'redo') => action === 'undo' ? row.after : row.before
export const desiredVersion = (row: PathEntry, action: 'apply' | 'undo' | 'redo') => action === 'undo' ? row.before : row.after
export const pathDepth = (name: string) => name.split('/').length
export function samePathIdentity(state: TreeEntry | null, expected?: import('./path-types.js').PathIdentity): boolean {
  if (!state || !expected) return false
  return state.kind === 'directory' ? state.identity.dev === expected.dev && state.identity.ino === expected.ino && state.identity.birthtimeMs === expected.birthtimeMs : sameIdentity(state.identity, expected)
}

/** The complete shape of a folder is checked before any file write. */
export async function preflightPaths(engine: WorkspaceDraftEngine, task: AgentTaskRecord, plan: DraftFilesystem, action: 'apply' | 'undo' | 'redo', requestId?: string): Promise<Map<string, TreeEntry | null>> {
  const root = task.workspaceBinding!.root, transaction = requestId ? plan.requests[requestId] : undefined
  const states = new Map<string, TreeEntry | null>()
  for (const row of plan.entries) {
    const state = await pathState(root, row.path), progress = transaction?.progress.find(item => item.path === row.path)
    const source = sourceVersion(row, action), desired = desiredVersion(row, action)
    const done = progress?.phase === 'done'
    if (progress?.phase === 'claimed' && source === null && state === null && desired !== null) throw pathConflict(`An unconfirmed creation is absent and may have been manually removed; it will not be recreated automatically: ${row.path}`)
    if (done ? !matchesVersion(state, desired)
      : !matchesVersion(state, source) && !(transaction?.status === 'committing' && progress?.phase === 'claimed' && matchesVersion(state, desired))) throw pathConflict(`The original path changed: ${row.path}`)
    if (progress?.phase === 'claimed' && state && matchesVersion(state, source) && progress.sourceIdentity && !samePathIdentity(state, progress.sourceIdentity)) throw pathConflict(`The original path was replaced after application started: ${row.path}`)
    states.set(row.path, state)
  }
  for (const row of plan.entries.filter(entry => desiredVersion(entry, action) === null && sourceVersion(entry, action)?.kind === 'directory')) {
    const tree = await pathTree(root, row.path)
    const known = new Set(plan.entries.filter(entry => underPath(entry.path, row.path)).map(entry => entry.path))
    if (tree.entries.some(entry => !known.has(entry.path))) throw pathConflict(`The folder contains new manual content: ${row.path}`)
  }
  return states
}

export async function draftManifest(engine: WorkspaceDraftEngine, task: AgentTaskRecord) {
  return JSON.parse(await fs.readFile(path.join(engine.owner(task), 'manifest.json'), 'utf8')) as import('./types.js').DraftManifest
}
