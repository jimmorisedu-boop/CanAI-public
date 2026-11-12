import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import express from 'express'
import { once } from 'node:events'
import type { FolderContext } from '../../packages/project-context/folder.js'
import type { WorkspaceFolderService } from './workspaceFolder.js'

test('selected folder references: exact bytes, private preview, local and account-scoped network preparation', async t => {
  const localEdition = await fs.readFile(new URL('../../PUBLIC-SOURCE-MANIFEST.json', import.meta.url), 'utf8')
    .then(raw => (JSON.parse(raw) as { edition?: string }).edition === 'local', error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    })
  const parent = path.resolve('artifacts/.tmp')
  await fs.mkdir(parent, { recursive: true })
  const root = await fs.mkdtemp(path.join(parent, 'folder-actions-'))
  process.env.CANAI_DATA_DIR = root
  process.env.CANAI_ENV_FILE = path.join(root, 'missing.env')
  process.env.CANAI_MOCK = '1'
  const [{ snapshotFolderMedia }, { prepareFolderActionReferences, parseCheckedFolderReferences }, { createProjectWorkspaceRouter }] = await Promise.all([
    import('./privateFolderMedia.js'), import('./folderActionReferences.js'), import('./projectWorkspaceRoutes.js')])
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y2sAAAAASUVORK5CYII=', 'base64')
  const checksum = createHash('sha256').update(png).digest('hex')
  const media = { path: 'heroine/face.png', kind: 'image' as const, bytes: png.length, checksum, ref: await snapshotFolderMedia(png, 'image/png') }
  const folder: FolderContext = { version: 1, totalFiles: 1, indexedFiles: 0, truncated: false, chunks: [], files: [{ ...media, state: 'media-ready' }], media: [media] }
  const references = [{ path: media.path, kind: 'image' as const, checksum, role: 'Appearance' }]
  assert.throws(() => parseCheckedFolderReferences([{ ...references[0], path: '../outside.png' }]), /Invalid/)
  assert.throws(() => parseCheckedFolderReferences(Array(17).fill(references[0])), /1–16/)
  await assert.rejects(prepareFolderActionReferences(folder, [{ ...references[0]!, checksum: 'f'.repeat(64) }]), /changed/)
  let account = 'owner', reads = 0, checks = 0
  const service = { readContext: async (id: string) => { assert.ok(['local01', 'cloud01'].includes(id)); reads++; return folder } } as unknown as WorkspaceFolderService
  const app = express(); app.use(express.json())
  app.use((req, res, next) => { if (req.get('x-test-tablet')) res.locals.remoteTablet = true; next() })
  app.use('/api', createProjectWorkspaceRouter({ folderService: service, projectExists: async () => true,
    cloudFolders: { run: async (id: string, operation: (service: WorkspaceFolderService, id: string) => Promise<unknown>) => {
      checks++; if (account !== 'owner') throw Object.assign(new Error('Cloud session changed'), { status: 403 })
      return operation(service, id)
    } } as never }))
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(root, { recursive: true, force: true }) })
  const address = server.address() as { port: number }
  const call = (project: string, mode: string, extra: Record<string, string> = {}) => fetch(`http://127.0.0.1:${address.port}/api/projects/${encodeURIComponent(project)}/workspace/folder/references/${mode}`,
    { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify({ references }) })
  const preview = await call('local01', 'preview')
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('cache-control'), 'no-store')
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png)
  for (const project of localEdition ? ['local01'] : ['local01', 'cloud:cloud01']) {
    const response = await call(project, 'prepare'); assert.equal(response.status, 200, await response.clone().text())
    const prepared = await response.json() as { refs: Array<{ src: string; w: number; label: string }> }
    assert.equal(prepared.refs[0]!.label, media.path)
    assert.equal(prepared.refs[0]!.w, 1)
    const { mediaFilePathAsync } = await import('./storage.js')
    assert.deepEqual(await fs.readFile(await mediaFilePathAsync(prepared.refs[0]!.src)), png)
  }
  if (localEdition) assert.equal(checks, 0, 'the public local edition never opens Cloud folders')
  else assert.ok(checks > 0)
  const beforeDenied = reads
  account = 'other'
  assert.equal((await call('cloud:cloud01', 'prepare')).status, localEdition ? 503 : 403)
  assert.equal(reads, beforeDenied, 'another account cannot touch the selected folder')
  assert.equal((await call('local01', 'prepare', { 'x-test-tablet': '1' })).status, 403)
})
