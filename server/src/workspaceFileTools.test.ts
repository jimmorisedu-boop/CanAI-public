import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ProjectWorkspaceRepository, WorkspaceError } from './projectWorkspace.js'
import { serverRootDir } from './config.js'
import { WorkspaceFolderService } from './workspaceFolder.js'
import { WorkspaceFileTools } from './workspaceFileTools.js'

const TMP_ROOT = path.resolve(serverRootDir, '../artifacts/.tmp')

async function fixture() {
  await fs.mkdir(TMP_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(TMP_ROOT, 'workspace-file-tools-'))
  assert.ok(path.resolve(root).startsWith(`${TMP_ROOT}${path.sep}`))
  const dataRoot = path.join(root, 'portable-data')
  await fs.mkdir(dataRoot)
  const external = path.join(root, 'Папка проекта с пробелами')
  const rebound = path.join(root, 'Новая папка проекта')
  await fs.mkdir(external)
  await fs.mkdir(rebound)
  const projectId = 'filetools01'
  let nextId = 0
  const repository = new ProjectWorkspaceRepository({ dataRoot, actorId: 'workspace-file-tools-test', id: () => `mat_filetools_${++nextId}` })
  await repository.create(projectId, {
    requestId: 'seed-material', title: 'Seed', kind: 'brief', format: 'markdown', text: '# Seed',
  })
  const service = new WorkspaceFolderService({
    dataRoot,
    repository,
    platform: 'win32',
    picker: async () => external,
    id: () => `selection_${++nextId}`,
  })
  const tools = new WorkspaceFileTools({ folderService: service, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const selection = await service.browse(projectId)
  assert.equal(selection.cancelled, undefined)
  if (selection.cancelled) throw new Error('folder selection unexpectedly cancelled')
  await service.bind(projectId, selection.selectionId)
  return { root, external, rebound, projectId, repository, service, tools }
}

async function cleanup(value: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  value.service.dispose()
  await fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
}

async function expectCode(action: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof WorkspaceError)
    assert.equal(error.code, code)
    return true
  })
}

test('search finds filenames even when their contents do not contain the query', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  await fs.writeFile(path.join(value.external, 'brief-unique.md'), 'A product description without the requested name.')
  const searched = await value.tools.execute(value.projectId, 'workspace.search', { query: 'brief-unique.md' }, 'filename-search')
  assert.equal((searched.results as Array<Record<string, unknown>>)[0]?.path, 'brief-unique.md')
})

test('search prioritizes root and nested filename matches before unrelated content exhausts the byte budget', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const unrelated = Buffer.alloc(4 * 1024 * 1024, 0x78)
  for (let index = 0; index < 8; index++) {
    await fs.writeFile(path.join(value.external, `000-unrelated-${index}.txt`), unrelated)
  }
  await fs.mkdir(path.join(value.external, 'nested-targets'))
  await fs.writeFile(path.join(value.external, 'zzz-target-exact.txt'), 'content without the filename query')
  await fs.writeFile(path.join(value.external, 'nested-targets', 'zzz-target-exact.md'), 'nested content without the filename query')

  const searched = await value.tools.execute(value.projectId, 'workspace.search', { query: 'zzz-target-exact' }, 'filename-search-byte-budget')
  const paths = new Set((searched.results as Array<Record<string, unknown>>).map(entry => String(entry.path)))
  assert.deepEqual(paths, new Set(['zzz-target-exact.txt', 'nested-targets/zzz-target-exact.md']))
  assert.equal(searched.truncated, true)
})

test('project-bound tools create, read, list and search UTF-8 files with Unicode names', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external } = value
  const directory = await tools.execute(projectId, 'workspace.create_directory', { path: 'Материалы/Новая папка' }, 'mkdir-russian')
  assert.deepEqual(directory, { path: 'Материалы/Новая папка', created: true })
  const written = await tools.execute(projectId, 'workspace.write_text', {
    path: 'Материалы/Новая папка/заметка с пробелами.md',
    text: 'Привет, CanAI!\nВторая строка.',
  }, 'write-russian')
  assert.equal(written.path, 'Материалы/Новая папка/заметка с пробелами.md')
  assert.equal(written.bytes, Buffer.byteLength('Привет, CanAI!\nВторая строка.', 'utf8'))
  assert.equal(await fs.readFile(path.join(external, 'Материалы', 'Новая папка', 'заметка с пробелами.md'), 'utf8'), 'Привет, CanAI!\nВторая строка.')

  const read = await tools.execute(projectId, 'workspace.read_text', { path: written.path }, 'read-russian')
  assert.equal(read.text, 'Привет, CanAI!\nВторая строка.')
  assert.equal(read.checksum, written.checksum)
  const listed = await tools.execute(projectId, 'workspace.list', { path: 'Материалы/Новая папка' }, 'list-russian')
  assert.deepEqual(listed.entries, [{ path: written.path, type: 'file', bytes: written.bytes, checksum: written.checksum }])
  const searched = await tools.execute(projectId, 'workspace.search', { path: 'Материалы', query: 'привет' }, 'search-russian')
  assert.equal((searched.results as Array<Record<string, unknown>>)[0]?.path, written.path)
  assert.match(String((searched.results as Array<Record<string, unknown>>)[0]?.excerpt), /Привет/u)
})

test('a large subtree cannot hide a root filename behind the discovery limit', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const noise = path.join(value.external, '000-large-subtree')
  await fs.mkdir(noise)
  for (let offset = 0; offset < 5_100; offset += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, index) =>
      fs.writeFile(path.join(noise, `noise-${offset + index}.txt`), 'unrelated')))
  }
  await fs.writeFile(path.join(value.external, 'zzz-root-target.md'), 'the requested root file')
  const searched = await value.tools.execute(value.projectId, 'workspace.search', {
    query: 'zzz-root-target.md',
  }, 'root-before-subtree-limit')
  assert.equal((searched.results as Array<Record<string, unknown>>)[0]?.path, 'zzz-root-target.md')
  assert.equal(searched.truncated, true)
  assert.ok(Number(searched.scannedFiles) <= 5_000)
})

test('root list/search and bounded directory enumeration stay available', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external } = value
  await fs.writeFile(path.join(external, 'notes.md'), '# root note', 'utf8')
  const rootList = await tools.execute(projectId, 'workspace.list', {}, 'list-root')
  assert.equal(rootList.path, '.')
  assert.ok((rootList.entries as Array<Record<string, unknown>>).some(entry => entry.path === 'CanAI' && entry.type === 'directory'))
  assert.ok((rootList.entries as Array<Record<string, unknown>>).some(entry => String(entry.path).endsWith('.md')))
  const materialsList = await tools.execute(projectId, 'workspace.list', { path: 'CanAI/Materials' }, 'list-materials')
  assert.ok((materialsList.entries as Array<Record<string, unknown>>).some(entry => String(entry.path).endsWith('.md')))
  for (let index = 0; index < 6; index++) await fs.writeFile(path.join(external, `bounded-${index}.txt`), `needle-${index}`, 'utf8')
  const listed = await tools.execute(projectId, 'workspace.list', { maxEntries: 2 }, 'list-bounded')
  assert.equal((listed.entries as unknown[]).length, 2)
  assert.equal(listed.truncated, true)
  const searched = await tools.execute(projectId, 'workspace.search', { query: 'needle', maxResults: 2 }, 'search-bounded')
  assert.equal((searched.results as unknown[]).length, 2)
  assert.equal(searched.truncated, true)
})

test('Windows device names, ADS and control characters are rejected portably', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId } = value
  const invalid = ['safe.txt:secret', 'CON', 'con.txt', 'name.', 'name ', 'bad<name>', 'bad|name', `nul\u0000.txt`, 'control\u0001.txt']
  for (const [index, pathValue] of invalid.entries()) {
    await expectCode(() => tools.execute(projectId, 'workspace.read_text', { path: pathValue }, `invalid-name-${index}`), 'WORKSPACE_FILE_PATH_INVALID')
  }
})

test('hard-linked files are never read, written or exposed by inventory', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external } = value
  const source = path.join(external, 'hardlink-source.txt')
  const linked = path.join(external, 'hardlink-visible.txt')
  await fs.writeFile(source, 'outside bytes', 'utf8')
  try { await fs.link(source, linked) } catch {
    t.skip('hard links are unavailable on this filesystem')
    return
  }
  await expectCode(() => tools.execute(projectId, 'workspace.read_text', { path: 'hardlink-visible.txt' }, 'hardlink-read'), 'WORKSPACE_FILE_HARDLINK')
  await expectCode(() => tools.execute(projectId, 'workspace.write_text', { path: 'hardlink-visible.txt', text: 'nope', expectedChecksum: '0'.repeat(64) }, 'hardlink-write'), 'WORKSPACE_FILE_HARDLINK')
  const listed = await tools.execute(projectId, 'workspace.list', {}, 'hardlink-list')
  assert.equal((listed.entries as Array<Record<string, unknown>>).some(entry => entry.path === 'hardlink-visible.txt'), false)
  const searched = await tools.execute(projectId, 'workspace.search', { query: 'outside' }, 'hardlink-search')
  assert.equal((searched.results as Array<Record<string, unknown>>).some(entry => entry.path === 'hardlink-visible.txt'), false)
})

test('write_text is create-only unless expectedChecksum matches, and replay is idempotent', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external } = value
  const first = await tools.execute(projectId, 'workspace.write_text', { path: 'conflict.txt', text: 'one' }, 'write-once')
  const replay = await tools.execute(projectId, 'workspace.write_text', { path: 'conflict.txt', text: 'one' }, 'write-once')
  assert.deepEqual(replay, first)
  await expectCode(() => tools.execute(projectId, 'workspace.write_text', { path: 'conflict.txt', text: 'two' }, 'write-different'), 'WORKSPACE_FILE_CONFLICT')
  await expectCode(() => tools.execute(projectId, 'workspace.write_text', { path: 'conflict.txt', text: 'two', expectedChecksum: '0'.repeat(64) }, 'write-wrong-checksum'), 'WORKSPACE_FILE_CONFLICT')
  const updated = await tools.execute(projectId, 'workspace.write_text', { path: 'conflict.txt', text: 'two', expectedChecksum: String(first.checksum) }, 'write-update')
  assert.equal(updated.updated, true)
  assert.equal(await fs.readFile(path.join(external, 'conflict.txt'), 'utf8'), 'two')
  const receipts = (await fs.readdir(path.join(value.root, 'receipts'))).filter(name => name.endsWith('.json'))
  assert.ok(receipts.length >= 3)
})

test('cancellation barrier prevents a new write before the atomic commit', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  let cancelled = false
  const options = {
    assertTaskActive: async () => {
      if (cancelled) throw new WorkspaceError('Task is stopping', 409, 'TASK_NOT_RUNNING')
    },
    canCommit: async () => {
      cancelled = true
      throw new WorkspaceError('Task is stopping', 409, 'TASK_NOT_RUNNING')
    },
  }
  await expectCode(
    () => value.tools.execute(value.projectId, 'workspace.write_text', { path: 'cancelled.txt', text: 'must not appear' }, 'cancel-before-write', undefined, options),
    'TASK_NOT_RUNNING',
  )
  await assert.rejects(fs.access(path.join(value.external, 'cancelled.txt')))
})

test('a commit that finishes before cancellation keeps its durable file and receipt', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  let cancelled = false
  const result = await value.tools.execute(
    value.projectId,
    'workspace.write_text',
    { path: 'committed-before-stop.txt', text: 'keep this file' },
    'commit-before-cancel',
    undefined,
    {
      canCommit: async operation => {
        const committed = await operation()
        cancelled = true
        return committed
      },
    },
  )
  assert.equal(cancelled, true)
  assert.equal(result.path, 'committed-before-stop.txt')
  assert.equal(await fs.readFile(path.join(value.external, 'committed-before-stop.txt'), 'utf8'), 'keep this file')
  const receiptFiles = (await fs.readdir(path.join(value.root, 'receipts'))).filter(name => name.endsWith('.json'))
  const receipts = await Promise.all(receiptFiles.map(async name => JSON.parse(await fs.readFile(path.join(value.root, 'receipts', name), 'utf8')) as Record<string, unknown>))
  const receipt = receipts.find(candidate => candidate.operationId === 'commit-before-cancel')
  assert.equal(receipt?.state, 'committed')
  assert.equal((receipt?.result as Record<string, unknown>)?.path, 'committed-before-stop.txt')
})

test('expectedChecksum is a compare-and-swap across operation ids and service instances', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external, service, root } = value
  const first = await tools.execute(projectId, 'workspace.write_text', { path: 'cas.txt', text: 'base' }, 'cas-seed')
  const secondTools = new WorkspaceFileTools({ folderService: service, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const outcomes = await Promise.allSettled([
    tools.execute(projectId, 'workspace.write_text', { path: 'cas.txt', text: 'left', expectedChecksum: String(first.checksum) }, 'cas-left'),
    secondTools.execute(projectId, 'workspace.write_text', { path: 'cas.txt', text: 'right', expectedChecksum: String(first.checksum) }, 'cas-right'),
  ])
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter(outcome => outcome.status === 'rejected').length, 1)
  const rejected = outcomes.find(outcome => outcome.status === 'rejected')
  assert.ok(rejected && rejected.reason instanceof WorkspaceError)
  assert.equal((rejected as PromiseRejectedResult).reason.code, 'WORKSPACE_FILE_CONFLICT')
  assert.match(await fs.readFile(path.join(external, 'cas.txt'), 'utf8'), /^(left|right)$/u)
})

test('path traversal, absolute paths, hidden service files and parent links are rejected', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, root } = value
  for (const [index, pathValue] of ['../outside.txt', 'C:\\outside.txt', '\\\\server\\share\\outside.txt', '.secret', '.canai-project-folder.json', 'CanAI/.canai-project-folder.json'].entries()) {
    await expectCode(() => tools.execute(projectId, 'workspace.read_text', { path: pathValue }, `bad-${index}`), pathValue === '.secret' || pathValue.includes('.canai') ? 'WORKSPACE_FILE_PROTECTED' : 'WORKSPACE_FILE_PATH_INVALID')
  }
  const outside = path.join(root, 'outside')
  await fs.mkdir(outside)
  const link = path.join(value.external, 'linked')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  let linked = false
  try { await fs.symlink(outside, link, linkType); linked = true } catch { /* Symlink privileges may be disabled on CI. */ }
  if (linked) {
    await expectCode(() => tools.execute(projectId, 'workspace.write_text', { path: 'linked/escape.txt', text: 'nope' }, 'linked-write'), 'WORKSPACE_FILE_SYMLINK')
  }
})

test('missing folders and rebinding invalidate a previously admitted binding', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external, rebound } = value
  const binding = await service.captureBinding(projectId)
  await fs.rm(external, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  await expectCode(() => tools.execute(projectId, 'workspace.list', {}, 'missing-root', binding), 'WORKSPACE_FOLDER_MISSING')

  // Recreate and bind a different real folder, then prove the old admission
  // cannot be redirected to the replacement root.
  await fs.mkdir(external)
  const replacement = new WorkspaceFolderService({ dataRoot: path.join(value.root, 'portable-data'), repository: value.repository, platform: 'win32', picker: async () => rebound, id: () => 'selection-rebound' })
  const selection = await replacement.browse(projectId)
  assert.equal(selection.cancelled, undefined)
  if (selection.cancelled) throw new Error('replacement selection unexpectedly cancelled')
  await replacement.bind(projectId, selection.selectionId)
  await expectCode(() => tools.execute(projectId, 'workspace.create_directory', { path: 'should-not-exist' }, 'rebound-root', binding), 'WORKSPACE_FOLDER_REBOUND')
  replacement.dispose()
})

test('recreated root with the same sentinel is rejected by physical identity pinning', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external } = value
  const binding = await service.captureBinding(projectId)
  const marker = await fs.readFile(path.join(external, 'CanAI', '.canai-project-folder.json'), 'utf8')
  await fs.rm(external, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  await fs.mkdir(path.join(external, 'CanAI'), { recursive: true })
  await fs.writeFile(path.join(external, 'CanAI', '.canai-project-folder.json'), marker, 'utf8')
  await expectCode(() => tools.execute(projectId, 'workspace.list', {}, 'recreated-root', binding), 'WORKSPACE_FOLDER_REBOUND')
})

test('change review, undo and redo restore modified and assistant-created files', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external, root } = value
  const original = await fs.writeFile(path.join(external, 'modified.txt'), 'before\r\nbytes', 'utf8')
  void original
  const before = await fs.readFile(path.join(external, 'modified.txt'))
  const beforeChecksum = createHash('sha256').update(before).digest('hex')
  const changed = await tools.execute(projectId, 'workspace.write_text', {
    path: 'modified.txt', text: 'after\nbytes', expectedChecksum: beforeChecksum,
  }, 'change-modified')
  assert.equal(typeof changed.changeId, 'string')
  const binding = await service.captureBinding(projectId)
  const review = await tools.reviewChange(projectId, 'change-modified', binding)
  assert.equal(review?.kind, 'modified')
  assert.equal(review?.status, 'applied')
  assert.equal(review?.canUndo, true)
  assert.ok(review?.diff.lines.some(line => line.kind === 'removed' && line.text.includes('before')))

  const undone = await tools.revertChange(projectId, 'change-modified', 'undo', 'undo-modified', binding)
  assert.equal(undone.status, 'undone')
  assert.deepEqual(await fs.readFile(path.join(external, 'modified.txt')), before)
  const repeated = await tools.revertChange(projectId, 'change-modified', 'undo', 'undo-modified', binding)
  assert.deepEqual(repeated, undone)
  const redone = await tools.revertChange(projectId, 'change-modified', 'redo', 'redo-modified', binding)
  assert.equal(redone.status, 'applied')
  assert.equal(await fs.readFile(path.join(external, 'modified.txt'), 'utf8'), 'after\nbytes')

  const created = await tools.execute(projectId, 'workspace.write_text', { path: 'created.txt', text: 'new file' }, 'change-created')
  assert.equal(typeof created.changeId, 'string')
  const removed = await tools.revertChange(projectId, 'change-created', 'undo', 'undo-created', binding)
  assert.equal(removed.status, 'undone')
  await assert.rejects(fs.access(path.join(external, 'created.txt')))
  await tools.revertChange(projectId, 'change-created', 'redo', 'redo-created', binding)
  assert.equal(await fs.readFile(path.join(external, 'created.txt'), 'utf8'), 'new file')
  assert.ok((await fs.readdir(path.join(root, 'receipts'))).length > 0)
})

test('replaying an original write after undo is read-only and preserves the undone file state', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external } = value
  const created = await tools.execute(projectId, 'workspace.write_text', { path: 'replay-created.txt', text: 'created once' }, 'replay-created')
  const binding = await service.captureBinding(projectId)
  await tools.revertChange(projectId, 'replay-created', 'undo', 'replay-created-undo', binding)
  const createdReplay = await tools.execute(projectId, 'workspace.write_text', { path: 'replay-created.txt', text: 'created once' }, 'replay-created')
  assert.equal(createdReplay.changeId, created.changeId)
  assert.equal(createdReplay.replayed, undefined)
  await assert.rejects(fs.access(path.join(external, 'replay-created.txt')))

  const before = 'before replay\n'
  await fs.writeFile(path.join(external, 'replay-modified.txt'), before, 'utf8')
  const beforeChecksum = createHash('sha256').update(Buffer.from(before, 'utf8')).digest('hex')
  const modified = await tools.execute(projectId, 'workspace.write_text', {
    path: 'replay-modified.txt', text: 'after replay\n', expectedChecksum: beforeChecksum,
  }, 'replay-modified')
  await tools.revertChange(projectId, 'replay-modified', 'undo', 'replay-modified-undo', binding)
  const modifiedReplay = await tools.execute(projectId, 'workspace.write_text', {
    path: 'replay-modified.txt', text: 'after replay\n', expectedChecksum: beforeChecksum,
  }, 'replay-modified')
  assert.equal(modifiedReplay.changeId, modified.changeId)
  assert.equal(await fs.readFile(path.join(external, 'replay-modified.txt'), 'utf8'), before)
})

test('manual edits produce a durable conflict without changing the file', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external } = value
  const first = await tools.execute(projectId, 'workspace.write_text', { path: 'conflict-change.txt', text: 'assistant' }, 'conflict-change')
  const binding = await service.captureBinding(projectId)
  await fs.writeFile(path.join(external, 'conflict-change.txt'), 'human', 'utf8')
  await expectCode(() => tools.revertChange(projectId, 'conflict-change', 'undo', 'undo-human-conflict', binding), 'WORKSPACE_FILE_CHANGE_CONFLICT')
  const conflict = await tools.reviewChange(projectId, 'conflict-change', binding)
  assert.equal(conflict?.status, 'applied')
  assert.equal(conflict?.canUndo, true)
  assert.match(conflict?.conflict ?? '', /changed/u)
  assert.equal(await fs.readFile(path.join(external, 'conflict-change.txt'), 'utf8'), 'human')
  await expectCode(() => tools.revertChange(projectId, 'conflict-change', 'undo', 'undo-human-conflict', binding), 'WORKSPACE_FILE_CHANGE_CONFLICT')
  assert.equal(conflict?.history.at(-1)?.status, 'error')
  assert.equal(first.changeId !== undefined, true)
})

test('change snapshots survive a new WorkspaceFileTools instance and preserve BOM/CRLF bytes', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external, root } = value
  const original = Buffer.from([0xef, 0xbb, 0xbf, 0x6f, 0x6c, 0x64, 0x0d, 0x0a, 0x6c, 0x69, 0x6e, 0x65])
  await fs.writeFile(path.join(external, 'bytes.txt'), original)
  const beforeChecksum = createHash('sha256').update(original).digest('hex')
  await tools.execute(projectId, 'workspace.write_text', { path: 'bytes.txt', text: 'replacement', expectedChecksum: beforeChecksum }, 'bytes-change')
  const restarted = new WorkspaceFileTools({ folderService: service, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const binding = await service.captureBinding(projectId)
  const reviewed = await restarted.reviewChange(projectId, 'bytes-change', binding)
  assert.equal(reviewed?.beforeChecksum, beforeChecksum)
  await restarted.revertChange(projectId, 'bytes-change', 'undo', 'bytes-undo', binding)
  assert.deepEqual(await fs.readFile(path.join(external, 'bytes.txt')), original)
  await restarted.revertChange(projectId, 'bytes-change', 'redo', 'bytes-redo', binding)
  assert.equal(await fs.readFile(path.join(external, 'bytes.txt'), 'utf8'), 'replacement')
})

test('a commit-before-history failure is reconciled for review and a fresh request id', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, root, external } = value
  await tools.execute(projectId, 'workspace.write_text', { path: 'pending.txt', text: 'pending value' }, 'pending-change')
  const binding = await service.captureBinding(projectId)
  const store = (tools as unknown as { changeStore: { finishAction: (...args: unknown[]) => Promise<unknown> } }).changeStore
  const originalFinish = store.finishAction
  store.finishAction = async () => { throw new Error('injected history write failure') }
  await assert.rejects(() => tools.revertChange(projectId, 'pending-change', 'undo', 'pending-undo', binding), /injected history write failure/u)
  store.finishAction = originalFinish

  const restarted = new WorkspaceFileTools({ folderService: service, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const reviewed = await restarted.reviewChange(projectId, 'pending-change', binding)
  assert.equal(reviewed?.status, 'undone')
  await assert.rejects(fs.access(path.join(external, 'pending.txt')))
  const redone = await restarted.revertChange(projectId, 'pending-change', 'redo', 'pending-redo-new-id', binding)
  assert.equal(redone.status, 'applied')
  assert.equal(await fs.readFile(path.join(external, 'pending.txt'), 'utf8'), 'pending value')
})

test('legacy operation receipts without snapshots are unavailable for review and revert', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId } = value
  const binding = await service.captureBinding(projectId)
  assert.equal(await tools.reviewChange(projectId, 'legacy-operation', binding), null)
  await expectCode(() => tools.revertChange(projectId, 'legacy-operation', 'undo', 'legacy-undo', binding), 'WORKSPACE_FILE_CHANGE_UNAVAILABLE')
})

test('stale bindings are rejected and concurrent instances serialize one change action', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external, root, rebound, repository } = value
  const binding = await service.captureBinding(projectId)
  const first = await tools.execute(projectId, 'workspace.write_text', { path: 'concurrent.txt', text: 'assistant' }, 'concurrent-change')
  const secondTools = new WorkspaceFileTools({ folderService: service, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const outcomes = await Promise.all([
    tools.revertChange(projectId, 'concurrent-change', 'undo', 'race-undo-a', binding).catch(error => error),
    secondTools.revertChange(projectId, 'concurrent-change', 'undo', 'race-undo-b', binding).catch(error => error),
  ])
  assert.ok(outcomes.some(result => result && typeof result === 'object' && 'status' in result && (result as { status: string }).status === 'undone'))
  await assert.rejects(fs.access(path.join(external, 'concurrent.txt')))

  await tools.execute(projectId, 'workspace.write_text', { path: 'review-race.txt', text: 'review me' }, 'review-race-change')
  const reviewRace = await Promise.all([
    tools.reviewChange(projectId, 'review-race-change', binding),
    secondTools.revertChange(projectId, 'review-race-change', 'undo', 'review-race-undo', binding),
  ])
  assert.ok(reviewRace[0]?.status === 'applied' || reviewRace[0]?.status === 'undone')
  assert.equal(reviewRace[1].status, 'undone')
  await assert.rejects(fs.access(path.join(external, 'review-race.txt')))

  // A different operation proves that an old binding cannot be redirected.
  await tools.execute(projectId, 'workspace.write_text', { path: 'stale-binding.txt', text: 'assistant' }, 'stale-binding-change')
  const staleBinding = await service.captureBinding(projectId)
  const replacement = new WorkspaceFolderService({ dataRoot: path.join(root, 'portable-data'), repository, platform: 'win32', picker: async () => rebound, id: () => 'selection-concurrent-rebound' })
  const selection = await replacement.browse(projectId)
  assert.equal(selection.cancelled, undefined)
  if (selection.cancelled) throw new Error('replacement selection unexpectedly cancelled')
  await replacement.bind(projectId, selection.selectionId)
  await expectCode(() => tools.reviewChange(projectId, 'stale-binding-change', staleBinding), 'WORKSPACE_FOLDER_REBOUND')
  replacement.dispose()
  void first
})

test('patch_text applies unique edits while preserving BOM and CRLF bytes', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external } = value
  const original = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('one\r\ntwo\r\n', 'utf8')])
  await fs.writeFile(path.join(external, 'patch.txt'), original)
  const beforeChecksum = createHash('sha256').update(original).digest('hex')
  const result = await tools.execute(projectId, 'workspace.patch_text', {
    path: 'patch.txt', expectedChecksum: beforeChecksum,
    edits: [{ oldText: 'one\r\ntwo', newText: 'ONE\r\nTWO' }],
  }, 'patch-bom-crlf')
  assert.equal(result.updated, true)
  assert.deepEqual(await fs.readFile(path.join(external, 'patch.txt')), Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('ONE\r\nTWO\r\n', 'utf8')]))
  const binding = await service.captureBinding(projectId)
  await tools.revertChange(projectId, 'patch-bom-crlf', 'undo', 'patch-undo', binding)
  assert.deepEqual(await fs.readFile(path.join(external, 'patch.txt')), original)
})

test('patch_text rejects stale, missing and ambiguous edits before writing', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external } = value
  await fs.writeFile(path.join(external, 'patch-errors.txt'), 'same\nsame\n', 'utf8')
  const checksumValue = createHash('sha256').update(Buffer.from('same\nsame\n')).digest('hex')
  await expectCode(() => tools.execute(projectId, 'workspace.patch_text', {
    path: 'patch-errors.txt', expectedChecksum: checksumValue, edits: [{ oldText: 'same', newText: 'x' }],
  }, 'patch-ambiguous'), 'WORKSPACE_FILE_PATCH_AMBIGUOUS')
  await expectCode(() => tools.execute(projectId, 'workspace.patch_text', {
    path: 'patch-errors.txt', expectedChecksum: checksumValue, edits: [{ oldText: 'missing', newText: 'x' }],
  }, 'patch-missing'), 'WORKSPACE_FILE_PATCH_MISSING')
  await expectCode(() => tools.execute(projectId, 'workspace.patch_text', {
    path: 'patch-errors.txt', expectedChecksum: '0'.repeat(64), edits: [{ oldText: 'same\nsame', newText: 'x' }],
  }, 'patch-stale'), 'WORKSPACE_FILE_CONFLICT')
  assert.equal(await fs.readFile(path.join(external, 'patch-errors.txt'), 'utf8'), 'same\nsame\n')
})

test('group review and undo/redo net multiple patches on one path atomically', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external, root } = value
  await fs.writeFile(path.join(external, 'a.txt'), 'a0', 'utf8')
  await fs.writeFile(path.join(external, 'b.txt'), 'b0', 'utf8')
  const a0 = createHash('sha256').update(Buffer.from('a0')).digest('hex')
  const b0 = createHash('sha256').update(Buffer.from('b0')).digest('hex')
  await tools.execute(projectId, 'workspace.patch_text', { path: 'a.txt', expectedChecksum: a0, edits: [{ oldText: 'a0', newText: 'a1' }] }, 'group-a1')
  const a1 = createHash('sha256').update(Buffer.from('a1')).digest('hex')
  await tools.execute(projectId, 'workspace.patch_text', { path: 'a.txt', expectedChecksum: a1, edits: [{ oldText: 'a1', newText: 'a2' }] }, 'group-a2')
  await tools.execute(projectId, 'workspace.patch_text', { path: 'b.txt', expectedChecksum: b0, edits: [{ oldText: 'b0', newText: 'b1' }] }, 'group-b1')
  const binding = await service.captureBinding(projectId)
  const reviewed = await tools.reviewChanges(projectId, ['group-a1', 'group-a2', 'group-b1'], binding)
  assert.equal(reviewed.status, 'applied')
  assert.deepEqual(reviewed.files.map(file => file.path), ['a.txt', 'b.txt'])
  assert.ok(reviewed.files.find(file => file.path === 'a.txt')?.diff.lines.some(line => line.kind === 'removed' && line.text === 'a0'))
  const undone = await tools.revertChanges(projectId, ['group-a1', 'group-a2', 'group-b1'], 'undo', 'group-undo', binding)
  assert.equal(undone.status, 'undone')
  assert.equal(await fs.readFile(path.join(external, 'a.txt'), 'utf8'), 'a0')
  assert.equal(await fs.readFile(path.join(external, 'b.txt'), 'utf8'), 'b0')
  const restarted = new WorkspaceFileTools({ folderService: service, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const repeatedUndo = await restarted.revertChanges(projectId, ['group-a1', 'group-a2', 'group-b1'], 'undo', 'group-undo', binding)
  assert.equal(repeatedUndo.status, 'undone')
  const redone = await restarted.revertChanges(projectId, ['group-a1', 'group-a2', 'group-b1'], 'redo', 'group-redo', binding)
  assert.equal(redone.status, 'applied')
  assert.equal(await fs.readFile(path.join(external, 'a.txt'), 'utf8'), 'a2')
  assert.equal(await fs.readFile(path.join(external, 'b.txt'), 'utf8'), 'b1')
  // A successful old request must remain read-only after a later redo.
  const replayUndo = await restarted.revertChanges(projectId, ['group-a1', 'group-a2', 'group-b1'], 'undo', 'group-undo', binding)
  assert.equal(replayUndo.status, 'applied')
  assert.equal(await fs.readFile(path.join(external, 'a.txt'), 'utf8'), 'a2')
})

test('group preflight conflicts leave every file untouched', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external } = value
  await fs.writeFile(path.join(external, 'first.txt'), 'first', 'utf8')
  await fs.writeFile(path.join(external, 'second.txt'), 'second', 'utf8')
  const firstChecksum = createHash('sha256').update(Buffer.from('first')).digest('hex')
  const secondChecksum = createHash('sha256').update(Buffer.from('second')).digest('hex')
  await tools.execute(projectId, 'workspace.patch_text', { path: 'first.txt', expectedChecksum: firstChecksum, edits: [{ oldText: 'first', newText: 'FIRST' }] }, 'conflict-first')
  await tools.execute(projectId, 'workspace.patch_text', { path: 'second.txt', expectedChecksum: secondChecksum, edits: [{ oldText: 'second', newText: 'SECOND' }] }, 'conflict-second')
  await fs.writeFile(path.join(external, 'second.txt'), 'human', 'utf8')
  const binding = await service.captureBinding(projectId)
  await expectCode(() => tools.revertChanges(projectId, ['conflict-first', 'conflict-second'], 'undo', 'conflict-group', binding), 'WORKSPACE_FILE_CHANGE_CONFLICT')
  assert.equal(await fs.readFile(path.join(external, 'first.txt'), 'utf8'), 'FIRST')
  assert.equal(await fs.readFile(path.join(external, 'second.txt'), 'utf8'), 'human')
})

test('an interrupted group resumes from durable per-path progress', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, service, projectId, external, root } = value
  await fs.writeFile(path.join(external, 'interrupt-a.txt'), 'a0', 'utf8')
  await fs.writeFile(path.join(external, 'interrupt-b.txt'), 'b0', 'utf8')
  const a0 = createHash('sha256').update(Buffer.from('a0')).digest('hex')
  const b0 = createHash('sha256').update(Buffer.from('b0')).digest('hex')
  await tools.execute(projectId, 'workspace.patch_text', { path: 'interrupt-a.txt', expectedChecksum: a0, edits: [{ oldText: 'a0', newText: 'a1' }] }, 'interrupt-a')
  await tools.execute(projectId, 'workspace.patch_text', { path: 'interrupt-b.txt', expectedChecksum: b0, edits: [{ oldText: 'b0', newText: 'b1' }] }, 'interrupt-b')
  const binding = await service.captureBinding(projectId)
  const store = (tools as unknown as { changeStore: { updateGroup: (...args: unknown[]) => Promise<unknown> } }).changeStore
  const originalUpdate = store.updateGroup
  const callOriginalUpdate = originalUpdate.bind(store)
  let progressWrites = 0
  store.updateGroup = async (...args: unknown[]) => {
    progressWrites++
    if (progressWrites === 2) throw new Error('injected group interruption')
    return callOriginalUpdate(...args)
  }
  await assert.rejects(() => tools.revertChanges(projectId, ['interrupt-a', 'interrupt-b'], 'undo', 'interrupt-group', binding), /injected group interruption/u)
  store.updateGroup = originalUpdate
  const restarted = new WorkspaceFileTools({ folderService: service, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const recovered = await restarted.revertChanges(projectId, ['interrupt-a', 'interrupt-b'], 'undo', 'interrupt-group', binding)
  assert.equal(recovered.status, 'undone')
  assert.equal(await fs.readFile(path.join(external, 'interrupt-a.txt'), 'utf8'), 'a0')
  assert.equal(await fs.readFile(path.join(external, 'interrupt-b.txt'), 'utf8'), 'b0')
})

function buildStoredZip(entries: Record<string, string | Buffer>): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8')
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(0, 8)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(nameBytes.length, 26)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(0, 10)
    dir.writeUInt32LE(data.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(nameBytes.length, 28)
    dir.writeUInt32LE(offset, 42)
    local.push(Buffer.concat([header, nameBytes, data]))
    central.push(Buffer.concat([dir, nameBytes]))
    offset += header.length + nameBytes.length + data.length
  }
  const directory = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(central.length, 8)
  eocd.writeUInt16LE(central.length, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, eocd])
}

test('workspace.read_text extracts slides, notes, labels and redacts secrets from PPTX files over 4 MB', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external } = value
  const rel = (id: string, type: string, target: string, mode = '') =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`
  const pptx = buildStoredZip({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId r:id="s1"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': `<Relationships>${rel('s1', 'slide', 'slides/slide1.xml')}</Relationships>`,
    'ppt/slides/slide1.xml': '<p:sld><p:cSld><p:spTree><p:sp><a:t>Brief line one sk-proj-abcdefghijklmnopqrstuvwxyz12345</a:t><a:hlinkClick r:id="ext1"/></p:sp><p:pic><p:nvPicPr><p:cNvPr id="2" name="Hero Bottle"/></p:nvPicPr><p:blipFill><a:blip r:embed="img1"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships>${rel('img1', 'image', '../media/hero.png')}${rel('note1', 'notesSlide', '../notesSlides/notesSlide1.xml')}${rel('ext1', 'hyperlink', 'https://example.com/brief', 'External')}</Relationships>`,
    'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:t>Keep bottle centered on frame</a:t></p:notes>',
    'ppt/media/hero.png': Buffer.from('89504e470d0a1a0a0000', 'hex'),
    'ppt/media/padding.bin': Buffer.alloc(4_500_000, 0x41),
  })
  assert.ok(pptx.length > 4 * 1024 * 1024)
  await fs.writeFile(path.join(external, 'brief-deck.pptx'), pptx)

  const read = await tools.execute(projectId, 'workspace.read_text', { path: 'brief-deck.pptx' }, 'read-pptx-full')
  assert.equal(read.extractedFrom, 'pptx')
  assert.equal(read.bytes, pptx.length)
  const text = String(read.text)
  assert.match(text, /Presentation: brief-deck\.pptx/u)
  assert.match(text, /Brief line one/u)
  assert.match(text, /\[REDACTED API KEY\]/u)
  assert.doesNotMatch(text, /sk-proj-/u)
  assert.match(text, /Keep bottle centered on frame/u)
  assert.match(text, /hero\.png/u)
  assert.match(text, /Hero Bottle/u)
  assert.match(text, /example\.com/u)

  const sliced = await tools.execute(projectId, 'workspace.read_text', { path: 'brief-deck.pptx', startLine: 3, endLine: 4, maxChars: 60 }, 'read-pptx-slice')
  assert.equal(sliced.extractedFrom, 'pptx')
  assert.equal(sliced.startLine, 3)
  assert.equal(sliced.endLine, 4)
  assert.equal(sliced.truncated, true)
})

test('workspace.read_text extracts DOCX text while still rejecting oversized plain text, binaries and corrupt PPTX', async t => {
  const value = await fixture()
  t.after(() => cleanup(value))
  const { tools, projectId, external } = value
  const docx = buildStoredZip({
    'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Docx requirement line</w:t></w:r></w:p></w:body></w:document>',
  })
  await fs.writeFile(path.join(external, 'notes.docx'), docx)
  await fs.writeFile(path.join(external, 'oversized.txt'), Buffer.alloc(4 * 1024 * 1024 + 10, 0x41))
  await fs.writeFile(path.join(external, 'raw.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  await fs.writeFile(path.join(external, 'corrupt.pptx'), Buffer.from('not a zip archive', 'utf8'))

  const readDocx = await tools.execute(projectId, 'workspace.read_text', { path: 'notes.docx' }, 'read-docx')
  assert.equal(readDocx.extractedFrom, 'docx')
  assert.match(String(readDocx.text), /Docx requirement line/u)

  await expectCode(() => tools.execute(projectId, 'workspace.read_text', { path: 'oversized.txt' }, 'read-oversized-txt'), 'WORKSPACE_FILE_TOO_LARGE')
  await expectCode(() => tools.execute(projectId, 'workspace.read_text', { path: 'raw.bin' }, 'read-raw-bin'), 'WORKSPACE_FILE_BINARY_UNSUPPORTED')
  await expectCode(() => tools.execute(projectId, 'workspace.read_text', { path: 'corrupt.pptx' }, 'read-corrupt-pptx'), 'WORKSPACE_FILE_BINARY_UNSUPPORTED')
})

