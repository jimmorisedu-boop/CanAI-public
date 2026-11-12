import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import express from 'express'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ProjectWorkspaceRepository, WorkspaceError } from './projectWorkspace.js'
import { createProjectWorkspaceRouter } from './projectWorkspaceRoutes.js'
import { WorkspaceFolderService } from './workspaceFolder.js'
import { workspaceFolderPickerCommand } from './workspaceFolderPicker.js'
import { serverRootDir } from './config.js'

const TMP_ROOT = path.resolve(serverRootDir, '../artifacts/.tmp')

async function fixture() {
  await fs.mkdir(TMP_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(TMP_ROOT, 'workspace-folder-'))
  assert(path.resolve(root).startsWith(`${TMP_ROOT}${path.sep}`))
  const dataRoot = path.join(root, 'portable-data')
  await fs.mkdir(dataRoot)
  const external = path.join(root, 'board-folder')
  await fs.mkdir(external)
  const projectId = 'folder01'
  let nextId = 0
  const repository = new ProjectWorkspaceRepository({ dataRoot, actorId: 'test', id: () => nextId++ === 0 ? 'abc123456789' : `abc123456789_${nextId}` })
  await repository.create(projectId, {
    requestId: 'seed_material', title: 'Brief', kind: 'brief', format: 'markdown', text: '# hello',
  })
  const service = new WorkspaceFolderService({
    dataRoot,
    repository,
    platform: 'win32',
    picker: async () => external,
    id: () => 'selection123456',
  })
  return { root, dataRoot, external, projectId, repository, service }
}

test('Windows folder selection uses the modern filesystem dialog instead of the legacy folder tree', () => {
  const command = workspaceFolderPickerCommand('win32')
  assert.equal(command.command, 'powershell.exe')
  const script = command.args.at(-1) ?? ''
  assert.doesNotMatch(script, /FolderBrowserDialog/u)
  assert.match(script, /IFileDialog/u)
  assert.match(script, /FOS_PICKFOLDERS/u)
  assert.match(script, /FOS_FORCEFILESYSTEM/u)
  assert.match(script, /SIGDN_FILESYSPATH/u)
  assert.match(script, /0x800704C7/u, 'Cancel is handled without returning a path')
  assert.match(script, /Console\]::OutputEncoding/u)
  assert.throws(() => workspaceFolderPickerCommand('linux'), /unavailable/u)
  assert.equal(workspaceFolderPickerCommand('darwin').command, 'osascript')
})

test('modern folder bridge compiles in built-in Windows PowerShell and preserves Unicode output', { skip: process.platform !== 'win32' }, async () => {
  const command = workspaceFolderPickerCommand('win32')
  const script = command.args.at(-1)!
  // Compile the exact production bridge without opening an interactive window.
  const compileOnly = script.replace('[Console]::WriteLine([CanAI.NativeFolder.Picker]::Choose())', "[Console]::WriteLine([CanAI.NativeFolder.Picker].FullName); [Console]::WriteLine('Папка проекта')")
  assert.notEqual(compileOnly, script)
  const { stdout } = await promisify(execFile)(command.command, [...command.args.slice(0, -1), compileOnly], { timeout: 30_000, windowsHide: true, encoding: 'utf8' })
  assert.deepEqual(stdout.trim().split(/\r?\n/u), ['CanAI.NativeFolder.Picker', 'Папка проекта'])
})

test('browse cancellation, project-scoped single-use tokens, binding and restart status', async () => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let selected: string | null = null
  const service = new WorkspaceFolderService({
    dataRoot, repository, platform: 'win32', picker: async () => selected,
    id: () => 'token00000001',
  })
  assert.deepEqual(await service.browse(projectId), { cancelled: true })
  selected = external
  const selection = await service.browse(projectId)
  assert.equal(selection.cancelled, undefined)
  if (selection.cancelled) throw new Error('selection unexpectedly cancelled')
  assert.equal(selection.path, external)
  const status = await service.bind(projectId, selection.selectionId)
  assert.equal(status.status, 'ready')
  assert.equal(status.connected, true)
  assert.equal(status.displayName, 'board-folder')
  assert.equal(await fs.readFile(path.join(external, 'mat_abc123456789.md'), 'utf8'), '# hello')
  await assert.rejects(() => service.bind(projectId, selection.selectionId), (error: unknown) => {
    assert(error instanceof WorkspaceError)
    assert.equal(error.code, 'WORKSPACE_FOLDER_SELECTION_INVALID')
    return true
  })
  const restarted = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => external })
  const afterRestart = await restarted.status(projectId)
  assert.equal(afterRestart.status, 'ready')
  assert.equal(afterRestart.path, external)
})

test('external stable markdown edits import as a new canonical revision without overwriting the file', async () => {
  const { external, projectId, repository, service } = await fixture()
  const selection = await service.browse(projectId)
  if (selection.cancelled) throw new Error('selection unexpectedly cancelled')
  await service.bind(projectId, selection.selectionId)
  const file = path.join(external, 'mat_abc123456789.md')
  await fs.writeFile(file, '# edited outside CanAI', 'utf8')
  const status = await service.sync(projectId)
  assert.equal(status.status, 'ready')
  const manifest = await repository.get(projectId)
  assert.equal(manifest.materials[0]?.text, '# edited outside CanAI')
  assert.equal(manifest.materials[0]?.revision, 2)
  assert.equal(await fs.readFile(file, 'utf8'), '# edited outside CanAI')
})

test('missing roots preserve canonical material and never recreate a folder elsewhere', async () => {
  const { external, projectId, repository, service } = await fixture()
  const selection = await service.browse(projectId)
  if (selection.cancelled) throw new Error('selection unexpectedly cancelled')
  await service.bind(projectId, selection.selectionId)
  await fs.rm(external, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  const status = await service.status(projectId)
  assert.equal(status.status, 'missing')
  assert.equal(status.fileToolsReady, false)
  assert.equal(status.connected, true)
  assert.equal((await service.sync(projectId)).status, 'missing')
  assert.equal((await repository.get(projectId)).materials[0]?.text, '# hello')
  assert.equal(await fs.stat(path.join(path.dirname(external), 'board-folder')).catch(() => null), null)
})

test('folder ownership and symlink escape are rejected; rebind preserves old unrelated files', async () => {
  const { root, dataRoot, external, projectId, repository, service } = await fixture()
  await fs.writeFile(path.join(external, 'keep.txt'), 'unrelated', 'utf8')
  const selection = await service.browse(projectId)
  if (selection.cancelled) throw new Error('selection unexpectedly cancelled')
  await service.bind(projectId, selection.selectionId)
  const other = path.join(root, 'other-folder')
  await fs.mkdir(other)
  const second = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => external })
  const secondSelection = await second.browse('folder02')
  if (secondSelection.cancelled) throw new Error('selection unexpectedly cancelled')
  await assert.rejects(() => second.bind('folder02', secondSelection.selectionId), /already owned/u)
  const rebound = path.join(root, 'rebound-folder')
  await fs.mkdir(rebound)
  const replacement = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => rebound })
  const replacementSelection = await replacement.browse(projectId)
  if (replacementSelection.cancelled) throw new Error('selection unexpectedly cancelled')
  await replacement.bind(projectId, replacementSelection.selectionId)
  assert.equal(await fs.readFile(path.join(external, 'keep.txt'), 'utf8'), 'unrelated')
  if (process.platform !== 'win32') {
    const symlink = path.join(root, 'symlink-folder')
    await fs.symlink(rebound, symlink, 'junction').catch(() => undefined)
    if ((await fs.lstat(symlink).catch(() => null))?.isSymbolicLink()) {
      const unsafe = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => symlink })
      await assert.rejects(() => unsafe.browse(projectId), /real directory|Symbolic links/u)
    }
  }
})

test('folder routes are desktop-only and Cloud status does not fall back to a local path', async () => {
  const { root, projectId, repository, service } = await fixture()
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { if (req.header('x-tablet') === '1') res.locals.remoteTablet = true; next() })
  app.use('/api', createProjectWorkspaceRouter({ repository, folderService: service, cloudFolders: false, projectExists: async () => true }))
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, () => resolve(listener))
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test server did not bind')
    const tablet = await fetch(`http://127.0.0.1:${address.port}/api/projects/${projectId}/workspace/folder`, { headers: { 'x-tablet': '1' } })
    assert.equal(tablet.status, 200)
    assert.equal((await tablet.json()).path, undefined)
    const cloud = await fetch(`http://127.0.0.1:${address.port}/api/projects/cloud:abcdef/workspace/folder`)
    assert.equal(cloud.status, 200)
    const body = await cloud.json()
    assert.equal(body.supported, false)
    assert.equal(body.path, undefined)
  } finally {
    service.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})

test('folder HTTP connection finishes before a slow export and exposes its background status', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let release!: () => void
  let entered!: () => void
  const copying = new Promise<void>(resolve => { entered = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const service = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => external,
    exportSources: async () => { entered(); await blocked },
  })
  const app = express()
  app.use(express.json())
  app.use('/api', createProjectWorkspaceRouter({ repository, folderService: service, cloudFolders: false, projectExists: async () => true }))
  const server = app.listen(0)
  await new Promise<void>(resolve => server.once('listening', resolve))
  t.after(async () => {
    release(); service.dispose()
    await service.sync(projectId)
    await new Promise<void>(resolve => server.close(() => resolve()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/api/projects/${projectId}/workspace/folder`
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  const response = fetch(`${base}/bind`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ selectionId: selection.selectionId }) }).then(res => res.json())
  await copying
  const outcome = await Promise.race([response, new Promise<null>(resolve => setTimeout(() => resolve(null), 500))])
  release()
  await response
  assert.ok(outcome, 'Binding must not wait for media downloads or exceed the client HTTP timeout')
  assert.equal(outcome.connected, true)
  assert.equal(outcome.syncing, true)
  await waitFor(async () => !(await service.status(projectId)).syncing)
  assert.equal((await service.status(projectId)).status, 'ready')
  const material = (await repository.get(projectId)).materials[0]!
  assert.equal(await fs.readFile(path.join(external, `${material.id}.md`), 'utf8'), material.text)
})

test('background folder checks deduplicate downloads and preserve failed sync status', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let release!: () => void
  let entered!: () => void
  let exports = 0
  const copying = new Promise<void>(resolve => { entered = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const service = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => external,
    exportSources: async () => { exports++; entered(); await blocked; throw new Error('Disk unavailable') },
  })
  t.after(async () => { release(); service.dispose(); await service.sync(projectId); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  await fs.writeFile(path.join(external, 'original.txt'), 'KEEP ORIGINAL')
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  assert.equal((await service.bind(projectId, selection.selectionId, { background: true })).syncing, true)
  await copying
  const anotherSelection = await service.browse(projectId)
  assert.ok(!anotherSelection.cancelled)
  await assert.rejects(service.bind(projectId, anotherSelection.selectionId, { background: true }), (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_BUSY')
  await Promise.all([service.requestSync(projectId), service.requestSync(projectId)])
  assert.equal(exports, 1)
  release()
  await waitFor(async () => !(await service.status(projectId)).syncing)
  const result = await service.status(projectId)
  assert.equal(result.connected, true)
  assert.equal(result.status, 'error', 'a real export failure must remain visible after background work ends')
  assert.equal(result.fileToolsReady, true, 'valid folder tools remain available when only background sync failed')
  assert.match(result.notice!, /Disk unavailable/u)
  assert.equal(await fs.readFile(path.join(external, 'original.txt'), 'utf8'), 'KEEP ORIGINAL')
})

test('edits made during the initial background copy are projected without another manual check', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let release!: () => void
  let entered!: () => void
  const copying = new Promise<void>(resolve => { entered = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const service = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => external,
    exportSources: async () => { entered(); await blocked },
  })
  t.after(async () => { release(); service.dispose(); await service.sync(projectId); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  await service.start()
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId, { background: true })
  await copying
  const added = await repository.create(projectId, { requestId: 'during_copy', title: 'New requirement', kind: 'note', format: 'text', text: 'Created while copying' })
  await new Promise(resolve => setTimeout(resolve, 400)) // allow the existing watcher debounce to fire while export is blocked
  release()
  await waitFor(async () => !(await service.status(projectId)).syncing)
  assert.equal(await fs.readFile(path.join(external, `${added.material.id}.txt`), 'utf8'), added.material.text)
})

test('restart finishes text projection when the initial folder copy was interrupted', async (t) => {
  const { root, dataRoot, external, projectId, repository, service } = await fixture()
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId)
  service.dispose()
  const material = (await repository.get(projectId)).materials[0]!
  const file = path.join(external, `${material.id}.md`)
  await fs.unlink(file)
  const registryFile = path.join(dataRoot, 'workspace-folders.json')
  const registry = JSON.parse(await fs.readFile(registryFile, 'utf8'))
  registry.bindings[projectId].initialSyncPending = true
  await fs.writeFile(registryFile, JSON.stringify(registry))
  const restarted = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32' })
  t.after(async () => { restarted.dispose(); await restarted.sync(projectId); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  await restarted.start()
  await waitFor(async () => await fs.readFile(file, 'utf8').catch(() => '') === material.text)
  await waitFor(async () => !(await restarted.status(projectId)).syncing)
  assert.equal((await restarted.status(projectId)).status, 'ready')
  assert.equal(JSON.parse(await fs.readFile(registryFile, 'utf8')).bindings[projectId].initialSyncPending, undefined)
})

test('folder metadata retries transient Windows locks and keeps the original on persistent failure', async (t) => {
  const { root, external, projectId, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId)
  const marker = path.join(external, '.canai-project-folder.json')
  const rename = fs.rename
  let attempts = 0
  let persistent = false
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    const [source, destination] = args
    if (destination === marker) {
      attempts++
      if (persistent || attempts <= 2) throw Object.assign(new Error('File temporarily busy'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' })
    }
    return rename(source, destination)
  })
  assert.equal((await service.sync(projectId)).status, 'ready')
  assert.equal(attempts, 3)
  const original = await fs.readFile(marker, 'utf8')
  attempts = 0
  persistent = true
  await assert.rejects(service.sync(projectId), /File temporarily busy/u)
  assert.equal(attempts, 5, 'a persistent lock has a bounded retry budget')
  assert.equal(await fs.readFile(marker, 'utf8'), original)
  assert.equal((await fs.readdir(external)).filter(name => name.includes('.tmp-')).length, 0)
})

test('canonical edits project plain text and newly created materials after binding', async (t) => {
  const { root, external, projectId, repository, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const picked = await service.browse(projectId)
  if (picked.cancelled) throw new Error('Selection cancelled')
  await service.bind(projectId, picked.selectionId)
  const material = (await repository.get(projectId)).materials[0]!
  await repository.patch(projectId, material.id, { requestId: 'update_plain', expectedRevision: material.revision, patch: { text: '# A new line\nNo JSON quotes.' } })
  const extra = await repository.create(projectId, { requestId: 'create_next', title: 'New note', kind: 'note', format: 'text', text: 'Another file' })
  assert.equal((await service.sync(projectId)).status, 'ready')
  assert.equal(await fs.readFile(path.join(external, `${material.id}.md`), 'utf8'), '# A new line\nNo JSON quotes.')
  assert.equal(await fs.readFile(path.join(external, `${extra.material.id}.txt`), 'utf8'), 'Another file')
})

test('divergent external edits and canonical edits are both retained and can be reconciled', async (t) => {
  const { root, external, projectId, repository, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const picked = await service.browse(projectId)
  if (picked.cancelled) throw new Error('Selection cancelled')
  await service.bind(projectId, picked.selectionId)
  const material = (await repository.get(projectId)).materials[0]!
  await repository.patch(projectId, material.id, { requestId: 'canonical_edit', expectedRevision: 1, patch: { text: 'Canonical edit' } })
  const file = path.join(external, `${material.id}.md`)
  await fs.writeFile(file, 'External edit', 'utf8')
  const conflict = await service.sync(projectId)
  assert.equal(conflict.status, 'error')
  assert.equal(conflict.connected, true)
  assert.equal((await repository.get(projectId)).materials[0]?.text, 'Canonical edit')
  assert.equal(await fs.readFile(file, 'utf8'), 'External edit')
  await fs.writeFile(file, 'Canonical edit', 'utf8')
  assert.equal((await service.sync(projectId)).status, 'ready')
})

test('an ancestor junction cannot redirect a mapped document outside the chosen folder', async (t) => {
  const { root, external, projectId, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const picked = await service.browse(projectId)
  if (picked.cancelled) throw new Error('Selection cancelled')
  await service.bind(projectId, picked.selectionId)
  const outside = path.join(root, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'secret.md'), 'Do not change', 'utf8')
  await fs.symlink(outside, path.join(external, 'linked'), 'junction')
  const markerFile = path.join(external, '.canai-project-folder.json')
  const marker = JSON.parse(await fs.readFile(markerFile, 'utf8'))
  marker.materials.mat_abc123456789.relativePath = 'linked/secret.md'
  await fs.writeFile(markerFile, JSON.stringify(marker), 'utf8')
  await assert.rejects(service.sync(projectId), /links or junctions/u)
  assert.equal(await fs.readFile(path.join(outside, 'secret.md'), 'utf8'), 'Do not change')
})

test('filesystem watching and canonical subscriptions update the folder without a model call', async (t) => {
  const { root, external, projectId, repository, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const picked = await service.browse(projectId)
  if (picked.cancelled) throw new Error('Selection cancelled')
  await service.bind(projectId, picked.selectionId)
  await service.start()
  const material = (await repository.get(projectId)).materials[0]!
  const file = path.join(external, `${material.id}.md`)
  await repository.patch(projectId, material.id, { requestId: 'automatic_export', expectedRevision: 1, patch: { text: 'Exported automatically' } })
  await waitFor(async () => (await fs.readFile(file, 'utf8')) === 'Exported automatically')
  await fs.writeFile(file, 'Imported automatically', 'utf8')
  await waitFor(async () => (await repository.get(projectId)).materials[0]?.text === 'Imported automatically')
})

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.fail('Folder update did not arrive')
}
