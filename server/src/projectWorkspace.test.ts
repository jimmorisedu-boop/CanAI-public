import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import express from 'express'
import { createProjectWorkspaceRouter } from './projectWorkspaceRoutes.js'
import { ProjectWorkspaceRepository, WorkspaceError } from './projectWorkspace.js'

async function tempRoot(prefix: string): Promise<string> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../artifacts/.tmp')
  await fs.mkdir(root, { recursive: true })
  return fs.mkdtemp(path.join(root, prefix))
}

test('workspace creates immutable TXT/MD material, replays exact requests, and reports conflicts', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot, now: () => 1_700_000_000_000 })
  const created = await repository.create('board01', {
    requestId: 'req_create_1', title: 'Brief', kind: 'brief', format: 'markdown', text: '# Hello',
  })
  assert.equal(created.material.revision, 1)
  assert.equal(created.headSeq, 1)
  assert.deepEqual(await repository.create('board01', {
    requestId: 'req_create_1', title: 'Brief', kind: 'brief', format: 'markdown', text: '# Hello',
  }), created)
  await assert.rejects(
    repository.create('board01', {
      requestId: 'req_create_1', title: 'Changed', kind: 'brief', format: 'markdown', text: '# Hello',
    }),
    (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_REQUEST_REUSE' && error.status === 409,
  )
  const updated = await repository.patch('board01', created.material.id, {
    requestId: 'req_patch_1', expectedRevision: 1, patch: { text: 'second' },
  })
  assert.equal(updated.material.revision, 2)
  assert.equal((await repository.versions('board01', created.material.id)).length, 2)
  await assert.rejects(
    repository.patch('board01', created.material.id, {
      requestId: 'req_patch_stale', expectedRevision: 1, patch: { text: 'stale' },
    }),
    (error: unknown) => error instanceof WorkspaceError
      && error.code === 'WORKSPACE_CONFLICT'
      && error.status === 409
      && error.details?.current !== undefined
      && error.details?.headSeq === 2,
  )
  assert.equal((await repository.search('board01', 'second'))[0]?.materialId, created.material.id)
  await repository.patch('board01', created.material.id, {
    requestId: 'req_archive', expectedRevision: 2, patch: { state: 'archived' },
  })
  assert.deepEqual(await repository.search('board01', 'second'), [])
  const files = await fs.readdir(path.join(dataRoot, 'projects', 'board01', 'workspace', 'Materials'))
  assert.deepEqual(files, [`${created.material.id}.md`])
  const diskState = JSON.parse(await fs.readFile(path.join(repository.folder('board01'), 'manifest.json'), 'utf8'))
  assert.equal(diskState._requests.length, 3)
  assert.equal('_requests' in await repository.get('board01'), false)
})

test('workspace scan imports stable TXT/MD, updates mapped files, and never deletes missing records', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-scan-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot, id: () => 'scan-id-12345678' })
  const materials = path.join(dataRoot, 'projects', 'board02', 'workspace', 'Materials')
  await fs.mkdir(materials, { recursive: true })
  await fs.writeFile(path.join(materials, 'drop.md'), '# dropped', 'utf8')
  await fs.writeFile(path.join(materials, '.secret.md'), 'do not import', 'utf8')
  await fs.writeFile(path.join(materials, 'draft.tmp'), 'ignore', 'utf8')
  const first = await repository.scan('board02')
  assert.equal(first.discovered, 1)
  assert.equal(first.updated, 0)
  const manifest = await repository.get('board02')
  assert.equal(manifest.materials[0]?.title, 'drop')
  await fs.writeFile(path.join(materials, 'drop.md'), '# changed', 'utf8')
  const changed = await repository.scan('board02')
  assert.equal(changed.discovered, 0)
  assert.equal(changed.updated, 1)
  await fs.unlink(path.join(materials, 'drop.md'))
  const missing = await repository.scan('board02')
  assert.equal(missing.discovered, 0)
  assert.equal(missing.updated, 0)
  assert.equal((await repository.get('board02')).materials.length, 1)
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(dataRoot, 'outside.md'), path.join(materials, 'link.md'))
    await fs.writeFile(path.join(dataRoot, 'outside.md'), 'outside', 'utf8')
    assert.equal((await repository.scan('board02')).discovered, 0)
  }
})

test('request receipts and paths survive a legacy receipt-write failure at the commit boundary', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-receipt-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  const rename = fs.rename.bind(fs)
  const mock = t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
    if (String(to).endsWith(`${path.sep}requests.json`)) throw Object.assign(new Error('Disk busy'), { code: 'EBUSY' })
    return rename(from, to)
  })
  const input = { requestId: 'commit-request', title: 'Brief', kind: 'brief', format: 'text', text: 'One document' }
  // The old split commit wrote the manifest, then failed to save its receipt.
  await repository.create('receipt-board', input).catch(() => {})
  mock.mock.restore()
  const restarted = new ProjectWorkspaceRepository({ dataRoot })
  const response = await restarted.create('receipt-board', input)
  const manifest = await restarted.get('receipt-board')
  assert.equal(manifest.materials.length, 1)
  assert.equal(manifest.headSeq, 1)
  assert.equal(response.material.id, manifest.materials[0].id)
  assert.equal((await restarted.scan('receipt-board')).discovered, 0)
})

test('external edits are preserved when an editor attempts to save an older file', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-external-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  const first = await repository.create('external-board', { requestId: 'first', title: 'Brief', kind: 'brief', format: 'text', text: 'Original' })
  const file = path.join(repository.folder('external-board'), 'Materials', `${first.material.id}.txt`)
  await fs.writeFile(file, 'Edited in another app')
  await assert.rejects(repository.patch('external-board', first.material.id, {
    requestId: 'editor-save', expectedRevision: 1, patch: { text: 'Older editor draft' },
  }), (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_CONFLICT')
  assert.equal(await fs.readFile(file, 'utf8'), 'Edited in another app')
  assert.equal((await repository.get('external-board')).materials[0].text, 'Original')
  await repository.scan('external-board')
  assert.deepEqual((await repository.versions('external-board', first.material.id)).map((item) => item.text).sort(), ['Edited in another app', 'Original'])
})

test('scan publishes events only after their manifest is durable', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-events-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  await repository.reveal('event-board')
  const folder = path.join(repository.folder('event-board'), 'Materials')
  await fs.mkdir(folder)
  await fs.writeFile(path.join(folder, 'brief.md'), 'Durable content')
  const reads: Array<Promise<number>> = []
  const unsubscribe = repository.subscribe('event-board', () => {
    reads.push(fs.readFile(path.join(repository.folder('event-board'), 'manifest.json'), 'utf8').then((raw) => JSON.parse(raw).headSeq))
  })
  t.after(unsubscribe)
  const result = await repository.scan('event-board')
  assert.deepEqual(await Promise.all(reads), [result.manifest.headSeq])
  assert.equal(repository.replay('event-board', 0).length, 1)
  await repository.scan('event-board')
  assert.equal(repository.replay('event-board', 0).length, 1)
})

test('a failed scan commit publishes no uncommitted material and can recover', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-failed-commit-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  await repository.reveal('failed-board')
  const folder = path.join(repository.folder('failed-board'), 'Materials')
  await fs.mkdir(folder)
  await fs.writeFile(path.join(folder, 'brief.md'), 'Keep the original file')
  let events = 0
  const unsubscribe = repository.subscribe('failed-board', () => { events++ })
  t.after(unsubscribe)
  const rename = fs.rename.bind(fs)
  const mock = t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
    if (String(to) === path.join(repository.folder('failed-board'), 'manifest.json')) throw new Error('Injected commit failure')
    return rename(from, to)
  })
  await assert.rejects(repository.scan('failed-board'))
  mock.mock.restore()
  assert.equal(events, 0)
  assert.equal((await repository.get('failed-board')).materials.length, 0)
  const recovered = await repository.scan('failed-board')
  assert.equal(recovered.discovered, 1)
  assert.equal(events, 1)
  assert.equal(await fs.readFile(path.join(folder, 'brief.md'), 'utf8'), 'Keep the original file')
})

test('mapped material paths cannot follow a replaced parent junction or symlink', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-junction-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  await repository.reveal('junction-board')
  const nested = path.join(repository.folder('junction-board'), 'Materials', 'nested')
  const outside = path.join(dataRoot, 'outside')
  await fs.mkdir(nested, { recursive: true })
  await fs.mkdir(outside)
  await fs.writeFile(path.join(nested, 'brief.md'), 'Original')
  await fs.writeFile(path.join(outside, 'brief.md'), 'Outside stays unchanged')
  const imported = await repository.scan('junction-board')
  const material = imported.manifest.materials[0]
  await fs.rename(nested, `${nested}-original`)
  try { await fs.symlink(outside, nested, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('Symlink creation is unavailable'); return } throw error }
  await assert.rejects(repository.patch('junction-board', material.id, {
    requestId: 'linked-parent', expectedRevision: 1, patch: { text: 'Must not escape' },
  }), (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_PATH_INVALID')
  assert.equal(await fs.readFile(path.join(outside, 'brief.md'), 'utf8'), 'Outside stays unchanged')
})

test('search excerpts use the text offset rather than the title offset', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-excerpt-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  await repository.create('search-board', { requestId: 'search-create', title: 'A'.repeat(190), kind: 'brief', format: 'text', text: 'Needle ' + 'x'.repeat(400) })
  assert.match((await repository.search('search-board', 'Needle'))[0].excerpt, /Needle/u)
})

test('version history excludes a prepared revision when its manifest commit failed', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-unpublished-')
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  const first = await repository.create('history-board', { requestId: 'original', title: 'Brief', kind: 'brief', format: 'text', text: 'Published' })
  const rename = fs.rename.bind(fs)
  const mock = t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
    if (String(to) === path.join(repository.folder('history-board'), 'manifest.json')) throw new Error('Injected failure')
    return rename(from, to)
  })
  await assert.rejects(repository.patch('history-board', first.material.id, { requestId: 'failed', expectedRevision: 1, patch: { text: 'Prepared' } }))
  mock.mock.restore()
  assert.deepEqual((await repository.versions('history-board', first.material.id)).map((item) => item.text), ['Published'])
  await repository.scan('history-board')
  assert.deepEqual((await repository.versions('history-board', first.material.id)).map((item) => item.text), ['Published', 'Prepared'])
})

test('HTTP material commits reach both live SSE clients and unknown boards create no folders', { timeout: 8000 }, async (t) => {
  const dataRoot = await tempRoot('canai-workspace-http-')
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  const app = express()
  app.use(express.json())
  app.use('/api', createProjectWorkspaceRouter({ repository, projectExists: async (id) => id === 'live-board' }))
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/api/projects`
  const stop = new AbortController()
  const timeout = setTimeout(() => stop.abort(), 5000)
  t.after(async () => { clearTimeout(timeout); stop.abort(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) })
  const streams = await Promise.all([0, 1].map(async () => {
    const response = await fetch(`${base}/live-board/workspace/events`, { signal: stop.signal })
    assert.equal(response.status, 200)
    const reader = response.body!.getReader()
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: workspace.ready/u)
    return reader
  }))
  const response = await fetch(`${base}/live-board/workspace/materials`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'http-create', title: 'Live brief', kind: 'brief', format: 'text', text: 'Both peers see this' }),
  })
  assert.equal(response.status, 200)
  const result = await response.json() as { material: { id: string } }
  for (const reader of streams) {
    const frame = new TextDecoder().decode((await reader.read()).value)
    assert.match(frame, /event: workspace.changed/u)
    assert.ok(frame.includes(result.material.id))
    assert.match(frame, /http-create/u)
  }
  assert.equal((await fetch(`${base}/missing-board/workspace`)).status, 404)
  assert.equal(await fs.stat(repository.folder('missing-board')).then(() => true, () => false), false)
})

test('projectWorkspaceRouter disables device folder binding when folderEnabled is false', async (t) => {
  const dataRoot = await tempRoot('canai-workspace-folder-disabled-')
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  const app = express()
  app.use(express.json())
  app.use('/api', createProjectWorkspaceRouter({ repository, folderEnabled: false, projectExists: async () => true }))
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/api/projects/local-board/workspace/folder`

  const statusRes = await fetch(base)
  assert.equal(statusRes.status, 200)
  assert.deepEqual(await statusRes.json(), { supported: false, connected: false, status: 'unselected' })

  const browseRes = await fetch(`${base}/browse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(browseRes.status, 503)
  assert.equal((await browseRes.json()).code, 'WORKSPACE_FOLDER_UNAVAILABLE')
})

test('workspace SSE enforces per-board stream limit 32 and closeWorkspaceEventStreams drains prompt server close', { timeout: 10_000 }, async (t) => {
  const { closeWorkspaceEventStreams } = await import('./projectWorkspaceRoutes.js')
  const dataRoot = await tempRoot('canai-workspace-sse-cap-')
  const repository = new ProjectWorkspaceRepository({ dataRoot })
  const app = express()
  app.use('/api', createProjectWorkspaceRouter({ repository, projectExists: async () => true }))
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/api/projects/cap-board/workspace/events`

  const controllers: AbortController[] = []
  let closedCleanly = false
  t.after(async () => {
    for (const c of controllers) c.abort()
    if (!closedCleanly) {
      closeWorkspaceEventStreams()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })

  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
  for (let i = 0; i < 32; i++) {
    const ac = new AbortController()
    controllers.push(ac)
    const res = await fetch(url, { signal: ac.signal })
    assert.equal(res.status, 200)
    const reader = res.body!.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    readers.push(reader)
  }

  const overCap = await fetch(url)
  assert.equal(overCap.status, 429)
  assert.equal((await overCap.json()).code, 'WORKSPACE_STREAM_LIMIT')

  closeWorkspaceEventStreams('cap-board')
  await Promise.race([
    new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('server.close deadlocked on workspace SSE streams')), 2000)),
  ])
  closedCleanly = true
  for (const r of readers) void r.cancel().catch(() => undefined)
})
