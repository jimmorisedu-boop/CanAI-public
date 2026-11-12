import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { DraftPathKeep } from './path-types.js'
import { atomicJson, boundedRead, hash, safePath } from '../workspace-exec/io.js'
import { pathConflict, pathState, pathTree, removeKnownTree, underPath } from './path-io.js'
import { draftManifest } from './path-plan.js'
import { putBlob, readBlob, scanDraft } from './snapshot.js'

function normalizedRoots(roots: string[]): string[] {
  return [...new Set(roots)].sort((a, b) => a.length - b.length || a.localeCompare(b)).filter((name, index, all) => !all.slice(0, index).some(parent => underPath(name, parent)))
}
function component(task: AgentTaskRecord, name: string): string[] {
  const roots = [name], operations = Object.values(task.workspaceDraft!.pathOperations ?? {}).filter(row => row.status === 'done' && !row.kept)
  let changed = true
  while (changed) {
    changed = false
    for (const operation of operations) {
      const paths = [operation.source, ...(operation.target ? [operation.target] : [])]
      if (!paths.some(candidate => roots.some(root => underPath(candidate, root) || underPath(root, candidate)))) continue
      for (const candidate of paths) if (!roots.includes(candidate)) { roots.push(candidate); changed = true }
    }
  }
  return normalizedRoots(roots)
}
async function visibleSnapshot(engine: WorkspaceDraftEngine, task: AgentTaskRecord, roots: string[]) {
  const files: DraftPathKeep['files'] = [], directories: string[] = [], versions: Array<[string, string]> = []
  for (const root of roots) {
    const tree = await pathTree(task.workspaceBinding!.root, root, false, false)
    versions.push([root, tree.version])
    for (const row of tree.entries) {
      if (row.kind === 'directory') directories.push(row.path)
      else {
        const bytes = await boundedRead(await safePath(task.workspaceBinding!.root, row.path))
        if (hash(bytes) !== row.checksum) throw pathConflict('An original file changed while its version was being kept')
        files.push({ path: row.path, checksum: row.checksum!, bytes: bytes.length, blob: await putBlob(engine.owner(task), bytes) })
      }
    }
  }
  return { files, directories, versions, fingerprint: hash(JSON.stringify(versions)) }
}

/** Keeping one endpoint of a move keeps its whole connected path operation. */
export async function keepOriginalPaths(engine: WorkspaceDraftEngine, task: AgentTaskRecord, name: string, requestId: string) {
  if (task.state !== 'succeeded' || !task.workspaceDraft || task.workspaceDraft.application || task.workspaceDraft.status === 'discarded') throw pathConflict('Original paths can be kept only before application starts')
  await engine.assertRoot(task); await engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
  if ((await engine.options.execution.runs.list(task.taskId)).some(row => row.status === 'running' || row.status === 'starting')) throw pathConflict('Wait for the draft command to finish')
  let saved = task.workspaceDraft.pathKeeps?.[requestId]
  if (saved && !saved.roots.some(root => underPath(name, root))) throw pathConflict('This keep request belongs to another path')
  if (saved?.state === 'done') return engine.review(task)
  if (!saved) {
    const scan = await scanDraft(task.workspaceDraft.root)
    const operations = Object.values(task.workspaceDraft.pathOperations ?? {}).filter(row => row.status === 'done' && !row.kept)
    if (!scan.changes.some(row => row.path === name) && !scan.directories.some(row => row.path === name) && !operations.some(row => row.source === name || row.target === name)) throw pathConflict('The path is not part of this draft')
    const roots = component(task, name), snapshot = await visibleSnapshot(engine, task, roots)
    saved = { roots, ...snapshot, state: 'prepared', at: Date.now() }
    const prepared = saved
    await engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.pathKeeps ??= {}; entry.workspaceDraft!.pathKeeps[requestId] = prepared }, { type: 'workspace.paths.keep_requested', payload: { requestId, roots, files: saved.files.length, directories: saved.directories.length } })
  }
  const current = await visibleSnapshot(engine, task, saved.roots)
  if (current.fingerprint !== saved.fingerprint) throw pathConflict('Your original paths changed again; review the newer versions before keeping them')
  const root = task.workspaceDraft.root
  const changed: string[] = []
  for (const name of saved.roots) if ((await pathTree(root, name, true, false)).version !== saved.versions.find(row => row[0] === name)?.[1]) changed.push(name)
  for (const name of changed) {
    const tree = await pathTree(root, name, true)
    await removeKnownTree(root, name, tree.entries.map(row => ({ path: row.path, kind: row.kind, checksum: row.checksum })))
  }
  for (const name of [...saved.directories].filter(name => changed.some(root => underPath(name, root))).sort((a, b) => a.split('/').length - b.split('/').length)) {
    const target = await safePath(root, name, true); await fs.mkdir(target, { recursive: true })
  }
  for (const file of saved.files.filter(row => changed.some(root => underPath(row.path, root)))) {
    const target = await safePath(root, file.path, true)
    await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, await readBlob(engine.owner(task), file.blob), { flag: 'wx', mode: 0o600 })
  }
  const manifest = await draftManifest(engine, task), selected = (name: string) => saved!.roots.some(root => underPath(name, root))
  manifest.files = [...manifest.files.filter(row => !selected(row.path)), ...saved.files].sort((a, b) => a.path.localeCompare(b.path))
  manifest.directories = [...new Set([...(manifest.directories ?? []).filter(name => !selected(name)), ...saved.directories])]
  // Empty parents created only for the cancelled move do not become stray changes.
  const parents = new Set<string>()
  for (const name of saved.roots) for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) parents.add(parent)
  for (const parent of [...parents].sort((a, b) => b.split('/').length - a.split('/').length)) {
    const original = await pathState(task.workspaceBinding!.root, parent)
    if (original?.kind === 'directory' && !manifest.directories.includes(parent)) manifest.directories.push(parent)
    if (!original && !manifest.directories.includes(parent)) {
      const target = await safePath(root, parent, true), info = await fs.lstat(target).catch(() => null)
      if (info?.isDirectory() && (await fs.readdir(target)).length === 0) await fs.rmdir(target)
    }
  }
  await atomicJson(path.join(engine.owner(task), 'manifest.json'), manifest)
  const updated = await engine.options.journal.mutate(task.taskId, entry => {
    entry.workspaceDraft!.pathKeeps![requestId]!.state = 'done'; entry.workspaceDraft!.status = 'ready'
    entry.workspaceCanvasChanges = entry.workspaceCanvasChanges?.filter(row => !row.linkedFile || !saved!.roots.some(root => underPath(row.linkedFile!.path, root)))
    for (const operation of Object.values(entry.workspaceDraft!.pathOperations ?? {})) if (saved!.roots.some(root => underPath(operation.source, root) || operation.target && underPath(operation.target, root))) operation.kept = true
  }, { type: 'workspace.paths.kept_originals', payload: { requestId, roots: saved.roots, files: saved.files.length } })
  return engine.review(updated)
}
