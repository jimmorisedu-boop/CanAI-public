import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WorkspaceDraftEngine } from './engine.js'
import type { AgentTaskRecord } from '../agents/types.js'
import type { PathEntry, PathProgress } from './path-types.js'
import { safePath } from '../workspace-exec/io.js'
import { readBlob } from './snapshot.js'
import { desiredVersion, matchesVersion, samePathIdentity, sourceVersion } from './path-plan.js'
import { pathConflict, pathState } from './path-io.js'

export async function writePath(engine: WorkspaceDraftEngine, task: AgentTaskRecord, row: PathEntry, action: 'apply' | 'undo' | 'redo', progress: PathProgress, recovering: boolean) {
  const root = task.workspaceBinding!.root, desired = desiredVersion(row, action), source = sourceVersion(row, action)
  let current = await pathState(root, row.path)
  if (recovering && matchesVersion(current, desired)) return current
  if (!matchesVersion(current, source) || current && progress.sourceIdentity && !samePathIdentity(current, progress.sourceIdentity)) throw pathConflict(`A path changed before commit: ${row.path}`)
  const target = await safePath(root, row.path, true)
  try {
    if (!desired) {
      if (current?.kind === 'directory') await fs.rmdir(target)
      else if (current) await fs.unlink(target)
    } else if (desired.kind === 'directory') {
      await fs.mkdir(target)
    } else {
      const body = await readBlob(engine.owner(task), desired.blob), temporary = path.join(path.dirname(target), '.canai-path-' + randomUUID())
      try {
        await fs.writeFile(temporary, body, { flag: 'wx', mode: 0o600 })
        current = await pathState(root, row.path)
        if (!matchesVersion(current, source) || current && progress.sourceIdentity && !samePathIdentity(current, progress.sourceIdentity)) throw pathConflict(`A file changed before replacement: ${row.path}`)
        if (!source) {
          try { await fs.link(temporary, target) }
          catch (error) {
            if (!['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOSYS'].includes(String((error as NodeJS.ErrnoException).code))) throw error
            const handle = await fs.open(target, 'wx', 0o600)
            try { await handle.writeFile(body); await handle.sync() } finally { await handle.close() }
          }
        } else {
          // Windows readers can briefly deny atomic replacement. Keep both
          // versions intact while waiting, and recheck manual edits before
          // every retry rather than overwriting a file changed during the wait.
          for (let attempt = 0; ; attempt++) {
            if (attempt > 0) {
              current = await pathState(root, row.path)
              if (!matchesVersion(current, source) || current && progress.sourceIdentity && !samePathIdentity(current, progress.sourceIdentity)) throw pathConflict(`A file changed before replacement: ${row.path}`)
            }
            try { await fs.rename(temporary, target); break }
            catch (error) {
              if (!['EPERM', 'EBUSY'].includes(String((error as NodeJS.ErrnoException).code)) || attempt >= 4) throw error
              await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)))
            }
          }
        }
      } finally { await fs.rm(temporary, { force: true }).catch(() => {}) }
    }
  } catch (error) {
    if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'ENOENT'].includes(String((error as NodeJS.ErrnoException).code))) throw pathConflict(`The path or folder contents changed during commit: ${row.path}`)
    throw error
  }
  const actual = await pathState(root, row.path)
  if (!matchesVersion(actual, desired)) throw pathConflict(`The path changed while commit was finishing: ${row.path}`)
  return actual
}
