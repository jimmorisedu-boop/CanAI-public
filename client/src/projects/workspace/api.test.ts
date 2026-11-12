import assert from 'node:assert/strict'
import test from 'node:test'
import { workspaceFolder, workspaceTransport } from './api'
import { documentTransport } from './documentTransport'
import { personalMemoryTransport } from './personalMemoryTransport'

test('private memory uses its own exact source endpoint and rejects a foreign board', async () => {
  const entry = { id: `pmem_${'a'.repeat(48)}`, projectId: 'board01', revision: 1, checksum: 'immutable', text: 'private excerpt' }
  const requests: string[] = []
  const transport = personalMemoryTransport('/v3/projects/board01/workspace', 'board01', async (url, init) => {
    requests.push(String(url)); assert.equal(init?.cache, 'no-store')
    if (String(url).endsWith(entry.id)) return Response.json({ entry })
    if (init?.method === 'PATCH') assert.deepEqual(JSON.parse(String(init.body)), { enabled: false })
    return Response.json({ enabled: init?.method !== 'PATCH', entries: [entry] })
  })
  assert.equal((await transport.load()).entries[0].text, entry.text)
  assert.equal((await transport.update({ enabled: false })).enabled, false)
  assert.equal((await transport.entry(entry.id)).checksum, entry.checksum)
  assert.ok(requests.every(url => url.includes('/personal-memory')))
  const other = personalMemoryTransport('/v3/projects/board02/workspace', 'board02', async () => Response.json({ enabled: true, entries: [entry] }))
  await assert.rejects(other.load(), /another board/)
})

test('a local board key uses the existing raw-ID API and scopes returned materials back to that board', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, '/api/projects/board01/workspace')
    return Response.json({ version: 1, projectId: 'board01', headSeq: 1, materials: [{ id: 'mat01', projectId: 'board01', title: 'Brief', revision: 1 }] })
  })
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  const manifest = await workspaceTransport('local:board01').load()
  assert.equal(manifest.projectId, 'local:board01')
  assert.equal(manifest.materials[0].projectId, 'local:board01')
})

test('a manifest from another project is rejected instead of entering the active material list', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: 1, projectId: 'other-board', headSeq: 0, materials: [] }))
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  await assert.rejects(workspaceTransport('local:board01').load(), /another board/u)
})

test('document transport sends original binary bytes, keeps board scope and downloads the original', async () => {
  const id = `doc_${'a'.repeat(48)}`
  const document = { id, projectId: 'board01', name: 'ТЗ.pdf', state: 'queued' }
  const bytes = '%PDF-1.4\noriginal bytes'
  const file = new File([bytes], document.name, { type: 'application/pdf' })
  const requests: string[] = []
  const transport = documentTransport('/api/projects/board01/workspace', 'board01', async (url, init) => {
    requests.push(String(url))
    if (init?.method === 'POST' && !String(url).endsWith('/retry')) {
      assert.equal(init.body, file, 'the request body stays binary, without a base64/JSON wrapper')
      assert.equal(new Headers(init.headers).get('x-canai-file-name'), encodeURIComponent(document.name))
      return Response.json({ document }, { status: 202 })
    }
    if (String(url).endsWith('/original')) return new Response(bytes, { headers: { 'content-type': 'application/pdf' } })
    if (String(url).endsWith('/retry')) return Response.json({ document }, { status: 202 })
    return Response.json({ documents: [document] })
  })
  assert.equal((await transport.upload(file)).id, id)
  assert.equal((await transport.list())[0].id, id)
  assert.equal((await transport.retry(id)).id, id)
  assert.equal(await (await transport.download(id)).text(), bytes)
  assert.ok(requests.every(url => url.startsWith('/api/projects/board01/workspace/documents')))
  const foreign = documentTransport('/v3/projects/other/workspace', 'other', async () => Response.json({ documents: [document] }))
  await assert.rejects(foreign.list(), /another board/)
})

test('Cloud mutation keeps the scoped gateway URL and the server compare-and-swap revision', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/projects/cloud%3Ateam-board/workspace/materials/mat01')
    assert.equal(options?.method, 'PATCH')
    assert.deepEqual(JSON.parse(String(options?.body)), { requestId: 'retry-01', expectedRevision: 7, patch: { text: 'My edit' } })
    return Response.json({ material: { id: 'mat01', projectId: 'team-board', revision: 8, text: 'My edit' }, headSeq: 12 })
  })
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  const saved = await workspaceTransport('cloud:team-board').update('mat01', 'retry-01', 7, { text: 'My edit' })
  assert.equal(saved.material.projectId, 'cloud:team-board')
  assert.equal(saved.material.revision, 8)
})

test('Cloud live events are normalized to the active board and foreign events cannot enter its list', (t) => {
  const callbacks = new Map<string, (event: { data: string }) => void>()
  let closed = false
  class FakeEventSource {
    onopen = null
    onerror = null
    constructor(url: string) { assert.equal(url, '/api/projects/cloud%3Ateam-board/workspace/events') }
    addEventListener(name: string, callback: (event: { data: string }) => void) { callbacks.set(name, callback) }
    close() { closed = true }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: FakeEventSource })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'EventSource', descriptor); else Reflect.deleteProperty(globalThis, 'EventSource') })
  const changes: Array<{ projectId: string; material: { projectId: string } }> = []
  const unsubscribe = workspaceTransport('cloud:team-board').subscribe!(event => changes.push(event), () => {}, () => assert.fail('Valid stream frame failed'))
  callbacks.get('workspace.changed')!({ data: JSON.stringify({ projectId: 'team-board', material: { id: 'mat01', projectId: 'team-board' }, requestId: 'peer', headSeq: 3 }) })
  callbacks.get('workspace.changed')!({ data: JSON.stringify({ projectId: 'other-board', material: { id: 'mat02', projectId: 'other-board' }, requestId: 'other', headSeq: 4 }) })
  assert.equal(changes.length, 1)
  assert.equal(changes[0].projectId, 'cloud:team-board')
  assert.equal(changes[0].material.projectId, 'cloud:team-board')
  unsubscribe()
  assert.equal(closed, true)
})

test('native folder picker cancellation is preserved and its timeout permits normal user selection', async (t) => {
  let timeout = 0
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    setTimeout: (callback: () => void, delay: number) => { timeout = delay; return setTimeout(callback, delay) }, clearTimeout,
  } })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/projects/board01/workspace/folder/browse')
    assert.equal(init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(init?.body)), {})
    return Response.json({ cancelled: true })
  })
  assert.deepEqual(await workspaceFolder.browse('local:board01'), { cancelled: true })
  assert.equal(timeout, 310_000)
})

test('folder binding sends only a native selection token and unsupported device status drops filesystem paths', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init?.method === 'POST') {
      assert.equal(url, '/api/projects/board01/workspace/folder/bind')
      assert.deepEqual(JSON.parse(String(init.body)), { selectionId: 'native-selection' })
      return Response.json({ supported: true, connected: true, status: 'ready', path: 'F:\\Проекты\\Ролик' })
    }
    return Response.json({ supported: false, connected: false, status: 'unselected', path: 'private-host-path' })
  })
  assert.equal((await workspaceFolder.bind('local:board01', 'native-selection')).path, 'F:\\Проекты\\Ролик')
  assert.equal((await workspaceFolder.status('local:board01')).path, undefined)
})

test('malformed folder status cannot be shown as a successful connection', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ path: '/somewhere', connected: 'yes' }))
  await assert.rejects(workspaceFolder.status('board01'), /Invalid project-folder status/u)
})

test('local and network folder progress survives transport until copying really finishes', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'window', descriptor); else Reflect.deleteProperty(globalThis, 'window') })
  let syncing = true
  t.mock.method(globalThis, 'fetch', async () => Response.json({ supported: true, connected: true, status: 'ready', syncing, path: 'F:\\Проекты\\Ролик' }))
  for (const id of ['local:board01', 'cloud:board01']) {
    assert.equal((await workspaceFolder.bind(id, 'native-selection')).syncing, true)
    assert.equal((await workspaceFolder.status(id)).syncing, true)
  }
  syncing = false
  assert.equal((await workspaceFolder.status('cloud:board01')).syncing, false)
})
