import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WorkspaceStore } from './store'
import type { WorkspaceMaterial, WorkspaceManifest, WorkspaceTransport, WorkspaceChange } from './types'

const input = { title: 'Brief', kind: 'brief', format: 'markdown', text: 'Keep the product name.' } as const
function material(id = 'one', revision = 1, text: string = input.text): WorkspaceMaterial {
  return { ...input, id, projectId: 'board', revision, text, state: 'active', checksum: 'a'.repeat(64), createdAt: 1, updatedAt: revision, createdBy: 'me', updatedBy: 'me' }
}
function manifest(materials: WorkspaceMaterial[], headSeq = 1): WorkspaceManifest {
  return { version: 1, projectId: 'board', headSeq, materials }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function transport(overrides: Partial<WorkspaceTransport> = {}): WorkspaceTransport {
  return { load: async () => manifest([]), create: async () => ({ material: material(), headSeq: 1 }), update: async () => ({ material: material('one', 2), headSeq: 2 }), ...overrides }
}

test('new material appears before the network settles and its event/ack do not duplicate it', async () => {
  const network = deferred<Pick<WorkspaceChange, 'material' | 'headSeq'>>()
  const store = new WorkspaceStore('board', transport({ create: () => network.promise }), () => 'create-1')
  const saving = store.create(input)
  assert.equal(store.getSnapshot().materials[0].text, input.text)
  assert.equal(store.getSnapshot().materials[0].saving, true)
  store.receive({ projectId: 'board', requestId: 'create-1', material: material(), headSeq: 1 })
  assert.equal(store.getSnapshot().materials.length, 1)
  assert.equal(store.getSnapshot().materials[0].id, 'one')
  network.resolve({ material: material(), headSeq: 1 })
  await saving
  assert.equal(store.getSnapshot().materials.length, 1)
  assert.equal(store.getSnapshot().materials[0].saving, undefined)
})

test('stale in-flight manifest cannot overwrite a peer revision or an optimistic edit', async () => {
  const bootstrap = deferred<WorkspaceManifest>()
  const update = deferred<Pick<WorkspaceChange, 'material' | 'headSeq'>>()
  const store = new WorkspaceStore('board', transport({ load: () => bootstrap.promise, update: () => update.promise }), () => 'edit-1')
  store.applyManifest(manifest([material()]))
  const loading = store.load()
  const saving = store.update(material(), { text: 'My draft' })
  store.receive({ projectId: 'board', requestId: 'peer-edit', material: material('one', 2, 'Peer text'), headSeq: 2 })
  bootstrap.resolve(manifest([material()], 1))
  await loading
  assert.equal(store.getSnapshot().materials[0].text, 'My draft')
  update.reject(Object.assign(new Error('Conflict'), { status: 409 }))
  await assert.rejects(saving)
  assert.equal(store.getSnapshot().materials[0].text, 'Peer text')
  assert.equal(store.getSnapshot().headSeq, 2)
})

test('a rejected operation preserves unrelated peer changes and another pending creation', async () => {
  const update = deferred<Pick<WorkspaceChange, 'material' | 'headSeq'>>()
  const create = deferred<Pick<WorkspaceChange, 'material' | 'headSeq'>>()
  let sequence = 0
  const store = new WorkspaceStore('board', transport({ update: () => update.promise, create: () => create.promise }), () => `request-${++sequence}`)
  store.applyManifest(manifest([material('one'), material('two')]))
  const editing = store.update(material('one'), { text: 'Rejected draft' })
  const adding = store.create(input)
  store.receive({ projectId: 'board', headSeq: 2, requestId: 'peer', material: material('two', 2, 'Latest peer text') })
  update.reject(new Error('Offline'))
  await assert.rejects(editing)
  assert.equal(store.getSnapshot().materials.find((item) => item.id === 'two')?.text, 'Latest peer text')
  assert.equal(store.getSnapshot().materials.find((item) => item.id === 'pending:request-2')?.saving, true)
  create.resolve({ material: material('three'), headSeq: 3 })
  await adding
  assert.equal(store.getSnapshot().materials.length, 3)
})

test('late own acknowledgement cannot replace a newer peer version', async () => {
  const network = deferred<Pick<WorkspaceChange, 'material' | 'headSeq'>>()
  const store = new WorkspaceStore('board', transport({ update: () => network.promise }), () => 'mine')
  store.applyManifest(manifest([material()]))
  const saving = store.update(material(), { text: 'Mine' })
  store.receive({ projectId: 'board', headSeq: 3, requestId: 'peer', material: material('one', 3, 'Newer') })
  network.resolve({ material: material('one', 2, 'Mine'), headSeq: 2 })
  await saving
  assert.equal(store.getSnapshot().materials[0].text, 'Newer')
  assert.equal(store.getSnapshot().headSeq, 3)
})

test('revoked access clears visible content; events for another project are ignored', async () => {
  const store = new WorkspaceStore('board', transport({ load: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }) } }))
  store.applyManifest(manifest([material()]))
  store.receive({ projectId: 'other', headSeq: 90, requestId: 'other', material: material('two') })
  assert.equal(store.getSnapshot().materials.length, 1)
  await store.load()
  assert.equal(store.getSnapshot().materials.length, 0)
  assert.equal(store.getSnapshot().loading, false)
})

test('retry after a committed creation loses its reply does not create a second document', async () => {
  const receipts = new Map<string, { material: WorkspaceMaterial; headSeq: number }>()
  let lost = true
  let sequence = 0
  const store = new WorkspaceStore('board', transport({
    load: async () => manifest([...receipts.values()].map((value) => value.material), receipts.size),
    create: async (requestId) => {
      if (!receipts.has(requestId)) receipts.set(requestId, { material: material(`created-${receipts.size + 1}`), headSeq: receipts.size + 1 })
      if (lost) { lost = false; throw new Error('Reply lost after commit') }
      return receipts.get(requestId)!
    },
  }), () => `request-${++sequence}`)
  await assert.rejects(store.create(input))
  await store.load()
  await store.create(input)
  assert.equal(receipts.size, 1)
  assert.equal(store.getSnapshot().materials.length, 1)
  await store.create(input) // An intentional second creation after success is allowed.
  assert.equal(receipts.size, 2)
})

test('retry of an update with a lost reply reuses its receipt even after the committed version was refreshed', async () => {
  const original = material()
  const receipts = new Map<string, { material: WorkspaceMaterial; headSeq: number }>()
  let current = original
  let lost = true
  let sequence = 0
  const store = new WorkspaceStore('board', transport({
    load: async () => manifest([current], current.revision),
    update: async (_id, requestId, expectedRevision, patch) => {
      if (!receipts.has(requestId)) {
        assert.equal(current.revision, expectedRevision)
        current = { ...current, ...patch, revision: current.revision + 1 }
        receipts.set(requestId, { material: current, headSeq: current.revision })
      }
      if (lost) { lost = false; throw new Error('Reply lost after commit') }
      return receipts.get(requestId)!
    },
  }), () => `request-${++sequence}`)
  store.applyManifest(manifest([original]))
  await assert.rejects(store.update(original, { text: 'Saved once' }))
  await store.load()
  await store.update(original, { text: 'Saved once' })
  assert.equal(current.revision, 2)
  assert.equal(receipts.size, 1)
})

test('stream failure rechecks permissions once and late acknowledgements cannot restore revoked content', async () => {
  const update = deferred<Pick<WorkspaceChange, 'material' | 'headSeq'>>()
  let disconnected!: () => void
  let loads = 0
  const store = new WorkspaceStore('board', transport({
    update: () => update.promise,
    load: async () => { loads++; throw Object.assign(new Error('Forbidden'), { status: 403 }) },
    subscribe: (_change, _opened, failed) => { disconnected = failed; return () => {} },
  }), () => 'pending-before-revocation')
  store.applyManifest(manifest([material()]))
  store.connect()
  const saving = store.update(material(), { text: 'Pending text' })
  disconnected()
  disconnected()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(loads, 1)
  assert.equal(store.getSnapshot().accessDenied, true)
  assert.equal(store.getSnapshot().materials.length, 0)
  store.receive({ projectId: 'board', headSeq: 3, requestId: 'late-peer', material: material('one', 3) })
  update.resolve({ headSeq: 2, material: material('one', 2, 'Late response') })
  await assert.rejects(saving, (error: unknown) => Boolean(error && typeof error === 'object' && 'status' in error && error.status === 403))
  assert.equal(store.getSnapshot().materials.length, 0)
  assert.equal(loads, 1)
  await assert.rejects(store.create(input))
})
