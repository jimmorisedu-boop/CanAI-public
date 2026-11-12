import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { MAX_DOCUMENT_BYTES } from '../../packages/document-analysis/types.js'
import type { WorkspaceDocuments } from '../../packages/document-analysis/documents.js'
import { workspaceDocuments } from './workspaceDocuments.js'

/** Only the local board's chosen folder is discovered automatically. Network
 * folders do not call this: untracked team-folder files remain personal. */
export async function importFolderDocuments(projectId: string, folder: string, documents: Pick<WorkspaceDocuments, 'add'> = workspaceDocuments) {
  const realRoot = await fs.realpath(folder)
  const ledger = path.join(folder, '.canai-project-files.json')
  const projections = new Map<string, { checksum: string; bytes?: number; targetMtimeMs?: number }>()
  const ledgerStat = await fs.lstat(ledger).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error })
  if (ledgerStat) {
    if (!ledgerStat.isFile() || ledgerStat.isSymbolicLink() || ledgerStat.size > 8_000_000) throw new Error('Invalid project export manifest')
    const value = JSON.parse(await fs.readFile(ledger, 'utf8')) as { projectId: string; files: Record<string, { path: string; checksum: string; bytes?: number; targetMtimeMs?: number }> }
    if (value.projectId !== projectId) throw new Error('The export belongs to another board')
    for (const entry of Object.values(value.files ?? {})) if (entry && typeof entry.path === 'string') projections.set(path.normalize(entry.path), entry)
  }
  let visited = 0
  let imported = 0
  async function walk(directory: string, depth = 0) {
    if (depth > 6 || imported >= 100 || visited >= 2000) return
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (++visited > 2000 || imported >= 100) return
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!['conversations', 'board', 'memory'].includes(entry.name.toLowerCase())) await walk(file, depth + 1)
        continue
      }
      if (!entry.isFile() || !/\.(pdf|png|jpe?g|webp)$/iu.test(entry.name)) continue
      const before = await fs.lstat(file)
      if (!before.isFile() || before.isSymbolicLink() || before.size === 0 || before.size > MAX_DOCUMENT_BYTES) continue
      const projection = projections.get(path.normalize(path.relative(folder, file)))
      if (projection && projection.bytes === before.size && projection.targetMtimeMs === before.mtimeMs) continue
      const real = await fs.realpath(file)
      if (!real.startsWith(realRoot + path.sep)) continue
      const bytes = await fs.readFile(file)
      const after = await fs.lstat(file)
      if (after.isSymbolicLink() || after.size !== before.size || after.mtimeMs !== before.mtimeMs) continue
      if (projection?.checksum === createHash('sha256').update(bytes).digest('hex')) continue
      await documents.add(projectId, 'folder', entry.name, bytes)
      imported++
    }
  }
  await walk(folder)
}
