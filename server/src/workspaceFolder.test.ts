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
import { FolderProjectExporter } from './workspaceFolderSources.js'
import { WorkspaceFolderPickError, workspaceFolderPickerCommand, workspaceFolderPickerResult } from './workspaceFolderPicker.js'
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

test('picker process failures are not hidden by stdout and macOS cancellation is narrowly recognized', () => {
  const selected = 'C:\\Проекты\\My folder'
  assert.equal(workspaceFolderPickerResult('win32', null, `${selected}\r\n`), selected)
  assert.equal(workspaceFolderPickerResult('win32', null, ''), null)
  assert.throws(
    () => workspaceFolderPickerResult('win32', new Error('PowerShell failed'), `${selected}\r\n`, 'bridge error'),
    (error: unknown) => error instanceof WorkspaceFolderPickError && /Could not open/u.test(error.message),
  )

  const cancelled = Object.assign(new Error('osascript exited'), { code: 1 })
  assert.equal(workspaceFolderPickerResult('darwin', cancelled, '', '0:71: execution error: User canceled. (-128)'), null)
  assert.throws(() => workspaceFolderPickerResult('darwin', cancelled, '', 'helper failed with -128 bytes'), WorkspaceFolderPickError)
  assert.throws(() => workspaceFolderPickerResult('darwin', cancelled, '', 'User canceled'), WorkspaceFolderPickError)
})

test('Unicode and spaces survive native folder selection and binding', async () => {
  const { root, dataRoot, projectId, repository, service: fixtureService } = await fixture()
  const external = path.join(root, 'Папка проекта с пробелом')
  await fs.mkdir(external)
  const service = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => external, id: () => 'unicode-selection' })
  try {
    const selection = await service.browse(projectId)
    assert.ok(!selection.cancelled)
    if (selection.cancelled) throw new Error('selection unexpectedly cancelled')
    assert.equal(selection.path, external)
    assert.equal(selection.displayName, 'Папка проекта с пробелом')
    const status = await service.bind(projectId, selection.selectionId)
    assert.equal(status.path, external)
    assert.equal(await fs.readFile(path.join(external, 'CanAI', 'Materials', 'mat_abc123456789.md'), 'utf8'), '# hello')
    assert.deepEqual(await fs.readdir(external), ['CanAI'])
  } finally {
    fixtureService.dispose()
    service.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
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
  const invalidSelection = (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_SELECTION_INVALID'
  await assert.rejects(service.bind('folder02', selection.selectionId), invalidSelection)
  const connection = service.bind(projectId, selection.selectionId)
  await assert.rejects(service.bind(projectId, selection.selectionId), invalidSelection)
  const status = await connection
  assert.equal(status.status, 'ready')
  assert.equal(status.connected, true)
  assert.equal(status.displayName, 'board-folder')
  assert.equal(await fs.readFile(path.join(external, 'CanAI', 'Materials', 'mat_abc123456789.md'), 'utf8'), '# hello')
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

test('expired selections are rejected and a new selection can connect the folder', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let now = 0
  const service = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => external, now: () => now, tokenTtlMs: 100 })
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const expired = await service.browse(projectId)
  assert.ok(!expired.cancelled)
  now = 100
  await assert.rejects(service.bind(projectId, expired.selectionId), (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_SELECTION_INVALID')
  assert.equal((await service.status(projectId)).connected, false)
  const renewed = await service.browse(projectId)
  assert.ok(!renewed.cancelled)
  assert.equal((await service.bind(projectId, renewed.selectionId)).path, external)
})

test('external stable markdown edits import as a new canonical revision without overwriting the file', async () => {
  const { external, projectId, repository, service } = await fixture()
  const selection = await service.browse(projectId)
  if (selection.cancelled) throw new Error('selection unexpectedly cancelled')
  await service.bind(projectId, selection.selectionId)
  const file = path.join(external, 'CanAI', 'Materials', 'mat_abc123456789.md')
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
  assert.equal(await fs.readFile(path.join(external, 'CanAI', 'Materials', `${material.id}.md`), 'utf8'), material.text)
})

test('background folder checks deduplicate downloads, report failures, and allow retrying a selection', async (t) => {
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
  const retried = await service.bind(projectId, anotherSelection.selectionId, { background: true })
  assert.equal(retried.path, external)
  assert.equal(retried.syncing, true)
  await waitFor(async () => !(await service.status(projectId)).syncing)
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
  assert.equal(await fs.readFile(path.join(external, 'CanAI', 'Materials', `${added.material.id}.txt`), 'utf8'), added.material.text)
})

test('folder sync waits for an admitted operation before exporting generated files', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let blockExport = false
  const events: string[] = []
  let releaseExport!: () => void
  const exportGate = new Promise<void>(resolve => { releaseExport = resolve })
  let exportStarted!: () => void
  const exportReady = new Promise<void>(resolve => { exportStarted = resolve })
  const service = new WorkspaceFolderService({
    dataRoot,
    repository,
    platform: 'win32',
    picker: async () => external,
    exportSources: async () => {
      if (!blockExport) return
      events.push('export-start')
      exportStarted()
      await exportGate
      events.push('export-end')
    },
  })
  let releaseOperation!: () => void
  const operationGate = new Promise<void>(resolve => { releaseOperation = resolve })
  let operationEntered!: () => void
  const operationReady = new Promise<void>(resolve => { operationEntered = resolve })
  t.after(async () => {
    releaseOperation?.()
    releaseExport?.()
    service.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })

  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  if (selection.cancelled) throw new Error('Selection cancelled')
  await service.bind(projectId, selection.selectionId)
  blockExport = true
  events.length = 0

  const binding = await service.captureBinding(projectId)
  const operation = service.withBinding(projectId, binding, async () => {
    events.push('operation-start')
    const requested = await service.requestSync(projectId)
    assert.equal(requested.syncing, true)
    operationEntered()
    await operationGate
    events.push('operation-end')
  })
  await operationReady
  const earlyExport = await Promise.race([
    exportReady.then(() => true),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 250)),
  ])
  assert.equal(earlyExport, false, 'background export must wait for the admitted operation')
  assert.deepEqual(events, ['operation-start'])

  releaseOperation()
  await operation
  await waitFor(async () => events.includes('export-start'))
  assert.deepEqual(events.slice(0, 2), ['operation-start', 'operation-end'])
  releaseExport()
  await waitFor(async () => !(await service.status(projectId)).syncing)
  assert.deepEqual(events, ['operation-start', 'operation-end', 'export-start', 'export-end'])
})

test('restart finishes text projection when the initial folder copy was interrupted', async (t) => {
  const { root, dataRoot, external, projectId, repository, service } = await fixture()
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId)
  service.dispose()
  const material = (await repository.get(projectId)).materials[0]!
  const file = path.join(external, 'CanAI', 'Materials', `${material.id}.md`)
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
  const marker = path.join(external, 'CanAI', '.canai-project-folder.json')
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
  assert.equal((await fs.readdir(path.join(external, 'CanAI'))).filter(name => name.includes('.tmp-')).length, 0)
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
  assert.equal(await fs.readFile(path.join(external, 'CanAI', 'Materials', `${material.id}.md`), 'utf8'), '# A new line\nNo JSON quotes.')
  assert.equal(await fs.readFile(path.join(external, 'CanAI', 'Materials', `${extra.material.id}.txt`), 'utf8'), 'Another file')
})

test('divergent external edits and canonical edits are both retained and can be reconciled', async (t) => {
  const { root, external, projectId, repository, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const picked = await service.browse(projectId)
  if (picked.cancelled) throw new Error('Selection cancelled')
  await service.bind(projectId, picked.selectionId)
  const material = (await repository.get(projectId)).materials[0]!
  await repository.patch(projectId, material.id, { requestId: 'canonical_edit', expectedRevision: 1, patch: { text: 'Canonical edit' } })
  const file = path.join(external, 'CanAI', 'Materials', `${material.id}.md`)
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
  const markerFile = path.join(external, 'CanAI', '.canai-project-folder.json')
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
  const file = path.join(external, 'CanAI', 'Materials', `${material.id}.md`)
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

test('background syncSetting returns immediately while copying is in progress', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let syncEdits = true
  let release!: () => void
  let entered!: () => void
  let holdExport = true
  let blocked = new Promise<void>(resolve => { release = resolve })
  const firstCopy = new Promise<void>(resolve => { entered = resolve })
  const wrapped = {
    get: (id: string) => repository.get(id),
    create: (...args: Parameters<typeof repository.create>) => repository.create(...args),
    patch: (...args: Parameters<typeof repository.patch>) => repository.patch(...args),
    subscribe: (id: string, listener: () => void) => repository.subscribe(id, listener),
    syncStatus: async () => ({ syncEdits, pendingEdits: 0, offline: false }),
    syncSetting: async (_id: string, enabled: boolean) => { syncEdits = enabled },
  }
  const service = new WorkspaceFolderService({
    dataRoot,
    repository: wrapped,
    platform: 'win32',
    picker: async () => external,
    exportSources: async () => {
      if (!holdExport) return
      entered()
      await blocked
    },
  })
  t.after(async () => {
    holdExport = false
    release()
    service.dispose()
    await service.sync(projectId)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId, { background: true })
  await firstCopy

  const offResult = await Promise.race([
    service.syncSetting(projectId, false, { background: true }),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 300)),
  ])
  assert.ok(offResult, 'disabling syncEdits must not wait for background media copy')
  assert.equal(offResult.syncEdits, false)
  assert.equal(offResult.syncing, true)
  assert.equal(syncEdits, false)

  holdExport = false
  release()
  await waitFor(async () => !(await service.status(projectId)).syncing)

  holdExport = true
  let secondEntered!: () => void
  const secondCopy = new Promise<void>(resolve => { secondEntered = resolve })
  entered = secondEntered
  blocked = new Promise<void>(resolve => { release = resolve })
  const onResult = await Promise.race([
    service.syncSetting(projectId, true, { background: true }),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 300)),
  ])
  assert.ok(onResult, 'enabling syncEdits must return immediately and start background sync')
  assert.equal(onResult.syncEdits, true)
  assert.equal(onResult.syncing, true)
  await secondCopy
  holdExport = false
  release()
  await waitFor(async () => !(await service.status(projectId)).syncing)
  assert.equal((await service.status(projectId)).syncEdits, true)
})

test('periodic repository ticks do not queue an infinite repeat while export is running', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  let release!: () => void
  let entered!: () => void
  let blockExport = false
  let exports = 0
  let firePeriodic: (() => void) | undefined
  const copying = new Promise<void>(resolve => { entered = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const wrapped = {
    get: (id: string) => repository.get(id),
    create: (...args: Parameters<typeof repository.create>) => repository.create(...args),
    patch: (...args: Parameters<typeof repository.patch>) => repository.patch(...args),
    subscribe: () => () => {},
    subscribePeriodic: (_id: string, listener: () => void) => {
      firePeriodic = listener
      return () => { if (firePeriodic === listener) firePeriodic = undefined }
    },
  }
  const service = new WorkspaceFolderService({
    dataRoot,
    repository: wrapped,
    platform: 'win32',
    picker: async () => external,
    exportSources: async () => {
      if (!blockExport) return
      exports++
      entered()
      await blocked
    },
  })
  t.after(async () => {
    blockExport = false
    release()
    service.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })
  await service.start()
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId)
  await waitFor(async () => !(await service.status(projectId)).syncing)
  await new Promise(resolve => setTimeout(resolve, 100))

  blockExport = true
  void service.requestSync(projectId)
  await copying

  assert.ok(firePeriodic)
  firePeriodic()
  await new Promise(resolve => setTimeout(resolve, 400))

  blockExport = false
  release()
  await waitFor(async () => !(await service.status(projectId)).syncing)
  assert.equal(exports, 1)
  assert.equal((await service.status(projectId)).syncing, false)
})

test('rebinding aborts a slow background export cleanly so changing folders completes quickly', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  const external2 = path.join(root, 'board-folder-2')
  await fs.mkdir(external2)
  let pickTarget = external
  let entered!: () => void
  const copying = new Promise<void>(resolve => { entered = resolve })
  const service = new WorkspaceFolderService({
    dataRoot,
    repository,
    platform: 'win32',
    picker: async () => pickTarget,
    exportSources: async (_id, folder, signal) => {
      if (folder !== external) return
      entered()
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          return
        }
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true })
      })
    },
  })
  t.after(async () => {
    service.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })
  const first = await service.browse(projectId)
  assert.ok(!first.cancelled)
  await service.bind(projectId, first.selectionId, { background: true })
  await copying

  pickTarget = external2
  const second = await service.browse(projectId)
  assert.ok(!second.cancelled)
  await assert.rejects(
    service.bind(projectId, second.selectionId, { background: true }),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_BUSY',
  )
  await waitFor(async () => !(await service.status(projectId)).syncing)
  const afterAbort = await service.status(projectId)
  assert.equal(afterAbort.status, 'ready')
  assert.equal(afterAbort.notice, undefined)

  const rebound = await service.bind(projectId, second.selectionId, { background: true })
  assert.equal(rebound.path, external2)
  await waitFor(async () => !(await service.status(projectId)).syncing)
  const settled = await service.status(projectId)
  assert.equal(settled.path, external2)
  assert.equal(settled.status, 'ready')
})

test('background sync on one board does not block binding or rebinding another board', async (t) => {
  const { root, dataRoot, external: folderB, projectId: projectB, repository } = await fixture()
  const projectA = 'folder02'
  await repository.create(projectA, {
    requestId: 'seed_a', title: 'Notes A', kind: 'note', format: 'text', text: 'Board A material',
  })
  const folderA1 = path.join(root, 'board-a-1')
  const folderA2 = path.join(root, 'board-a-2')
  await fs.mkdir(folderA1)
  await fs.mkdir(folderA2)
  let pickTarget = folderB
  let enteredB!: () => void
  let releaseB!: () => void
  const copyingB = new Promise<void>(resolve => { enteredB = resolve })
  const blockedB = new Promise<void>(resolve => { releaseB = resolve })
  const service = new WorkspaceFolderService({
    dataRoot,
    repository,
    platform: 'win32',
    picker: async () => pickTarget,
    exportSources: async (id) => {
      if (id === projectB) {
        enteredB()
        await blockedB
      }
    },
  })
  t.after(async () => {
    releaseB()
    service.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })

  const selB = await service.browse(projectB)
  assert.ok(!selB.cancelled)
  await service.bind(projectB, selB.selectionId, { background: true })
  await copyingB

  pickTarget = folderA1
  const selA1 = await service.browse(projectA)
  assert.ok(!selA1.cancelled)
  await service.bind(projectA, selA1.selectionId, { background: true })
  await waitFor(async () => !(await service.status(projectA)).syncing)
  assert.equal((await service.status(projectA)).status, 'ready')
  assert.equal((await service.status(projectA)).path, folderA1)

  pickTarget = folderA2
  const selA2 = await service.browse(projectA)
  assert.ok(!selA2.cancelled)
  const rebound = await service.bind(projectA, selA2.selectionId, { background: true })
  assert.equal(rebound.path, folderA2)
  await waitFor(async () => !(await service.status(projectA)).syncing)
  assert.equal((await service.status(projectA)).status, 'ready')
  assert.equal((await service.status(projectB)).syncing, true)
})

test('rebinding aborts a slow repository read and FolderProjectExporter export cleanly', async (t) => {
  const { root, dataRoot, external, projectId, repository } = await fixture()
  const external2 = path.join(root, 'board-folder-2')
  await fs.mkdir(external2)
  let pickTarget = external
  let holdGet = false
  let holdBoard = false
  let enteredGet!: () => void
  const getStalled = new Promise<void>(resolve => { enteredGet = resolve })
  const wrapped = {
    get: async (id: string) => {
      if (holdGet) {
        enteredGet()
        return await new Promise<Awaited<ReturnType<typeof repository.get>>>(() => {})
      }
      return repository.get(id)
    },
    create: (...args: Parameters<typeof repository.create>) => repository.create(...args),
    patch: (...args: Parameters<typeof repository.patch>) => repository.patch(...args),
    subscribe: (id: string, listener: () => void) => repository.subscribe(id, listener),
  }
  const exporter = new FolderProjectExporter({
    loadBoard: async () => holdBoard ? await new Promise(() => {}) : null,
    loadChats: async () => [],
    resolveMedia: async () => '',
    mediaRoot: root,
  })
  const service = new WorkspaceFolderService({
    dataRoot,
    repository: wrapped,
    platform: 'win32',
    picker: async () => pickTarget,
    exportSources: async (id, folder, signal) => {
      await exporter.sync(id, folder, signal)
    },
  })
  t.after(async () => {
    service.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })

  const first = await service.browse(projectId)
  assert.ok(!first.cancelled)
  await service.bind(projectId, first.selectionId, { background: true })
  await waitFor(async () => !(await service.status(projectId)).syncing)

  holdGet = true
  void service.requestSync(projectId)
  await getStalled
  pickTarget = external2
  const second = await service.browse(projectId)
  assert.ok(!second.cancelled)
  await assert.rejects(
    service.bind(projectId, second.selectionId, { background: true }),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_BUSY',
  )
  await waitFor(async () => !(await service.status(projectId)).syncing)
  const afterAbort = await service.status(projectId)
  assert.equal(afterAbort.status, 'ready')
  assert.equal(afterAbort.notice, undefined)

  holdGet = false
  holdBoard = true
  const exporterFast = new AbortController()
  setTimeout(() => exporterFast.abort(), 30)
  await assert.rejects(
    exporter.sync(projectId, external, exporterFast.signal),
    (error: unknown) => (error as { name?: unknown }).name === 'AbortError',
  )
  holdBoard = false

  const rebound = await service.bind(projectId, second.selectionId, { background: true })
  assert.equal(rebound.path, external2)
  await waitFor(async () => !(await service.status(projectId)).syncing)
  assert.equal((await service.status(projectId)).path, external2)
  assert.equal((await service.status(projectId)).status, 'ready')
})

test('all CanAI files live under CanAI/ and legacy root sentinels migrate safely', async (t) => {
  const { root, dataRoot, external, projectId, repository, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  await fs.writeFile(path.join(external, 'brief.pptx'), 'User deck', 'utf8')
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId)
  const created = await repository.create(projectId, {
    requestId: 'extra_material',
    title: 'Notes',
    kind: 'note',
    format: 'text',
    text: 'Added note',
  })
  await service.sync(projectId)
  assert.deepEqual((await fs.readdir(external)).sort(), ['CanAI', 'brief.pptx'])
  assert.equal(await fs.readFile(path.join(external, 'CanAI', 'Materials', `${created.material.id}.txt`), 'utf8'), 'Added note')

  service.dispose()
  const newMarkerPath = path.join(external, 'CanAI', '.canai-project-folder.json')
  const legacyMarkerPath = path.join(external, '.canai-project-folder.json')
  await fs.rename(newMarkerPath, legacyMarkerPath)

  const restarted = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32' })
  t.after(async () => { restarted.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  await restarted.start()
  const synced = await restarted.sync(projectId)
  assert.equal(synced.connected, true)
  assert.equal(synced.status, 'ready')
  assert.equal(await fs.stat(legacyMarkerPath).catch(() => null), null)
  assert.ok(await fs.stat(newMarkerPath))
  assert.equal(await fs.readFile(path.join(external, 'brief.pptx'), 'utf8'), 'User deck')
})

test('reconnect restores missing CanAI/ metadata in-place with a new bindingId while preserving safety checks', async (t) => {
  const { root, external, projectId, service } = await fixture()
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  await assert.rejects(
    service.reconnect(projectId),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_NOT_SELECTED',
  )
  await fs.writeFile(path.join(external, 'brief.pptx'), 'User brief', 'utf8')
  const selection = await service.browse(projectId)
  assert.ok(!selection.cancelled)
  await service.bind(projectId, selection.selectionId)
  const before = await service.captureBinding(projectId)

  await fs.rm(path.join(external, 'CanAI'), { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  const broken = await service.status(projectId)
  assert.equal(broken.connected, true)
  assert.equal(broken.status, 'error')
  assert.equal(broken.fileToolsReady, false)

  const reconnected = await service.reconnect(projectId)
  assert.equal(reconnected.connected, true)
  assert.equal(reconnected.status, 'ready')
  assert.equal(reconnected.fileToolsReady, true)
  assert.ok(await fs.stat(path.join(external, 'CanAI', '.canai-project-folder.json')))
  assert.equal(await fs.readFile(path.join(external, 'brief.pptx'), 'utf8'), 'User brief')
  const after = await service.captureBinding(projectId)
  assert.notEqual(after.bindingId, before.bindingId)

  const foreignMarker = JSON.parse(await fs.readFile(path.join(external, 'CanAI', '.canai-project-folder.json'), 'utf8')) as { projectId: string }
  foreignMarker.projectId = 'another_board_id'
  await fs.writeFile(path.join(external, 'CanAI', '.canai-project-folder.json'), JSON.stringify(foreignMarker), 'utf8')
  await assert.rejects(
    service.reconnect(projectId),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_OWNED',
  )
})
