import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { createHash } from 'node:crypto'

// This file owns an isolated config before importing privateFolderMedia. The
// production server/data tree must never be touched by the regression.
const tempParent = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
await fs.mkdir(tempParent, { recursive: true })
const dataRoot = await fs.mkdtemp(path.join(tempParent, 'private-folder-media-cache-'))
process.env.CANAI_DATA_DIR = dataRoot
process.env.CANAI_ENV_FILE = path.join(dataRoot, 'missing.env')
process.env.CANAI_MOCK = '1'
const { config } = await import('./config.js')
const { snapshotFolderMedia, readPrivateFolderMedia } = await import('./privateFolderMedia.js')

test('cache sweep tolerates a stale metadata entry after retiring an old binary snapshot', async t => {
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }))
  const cacheDir = path.join(path.dirname(config.projectFile), 'private-folder-media')
  await fs.mkdir(cacheDir, { recursive: true })
  const oldId = 'a'.repeat(64)
  const oldRef = `private-folder-media:${oldId}`
  await fs.writeFile(path.join(cacheDir, `${oldId}.bin`), 'old private source')
  await fs.writeFile(path.join(cacheDir, `${oldId}.json`), JSON.stringify({ mime: 'text/plain', bytes: 17, checksum: '0'.repeat(64) }))
  const old = new Date(Date.now() - 8 * 86400_000)
  await fs.utimes(path.join(cacheDir, `${oldId}.bin`), old, old)
  await fs.utimes(path.join(cacheDir, `${oldId}.json`), old, old)

  const pinnedId = 'c'.repeat(64), pinnedBytes = Buffer.from('pinned source')
  const pinnedRef = `private-folder-media:${pinnedId}`
  await fs.writeFile(path.join(cacheDir, `${pinnedId}.bin`), pinnedBytes)
  await fs.writeFile(path.join(cacheDir, `${pinnedId}.json`), JSON.stringify({ mime: 'text/plain', bytes: pinnedBytes.length, checksum: createHash('sha256').update(pinnedBytes).digest('hex') }))
  await fs.utimes(path.join(cacheDir, `${pinnedId}.bin`), old, old)
  await fs.utimes(path.join(cacheDir, `${pinnedId}.json`), old, old)
  const { jobs } = await import('./jobs.js')
  const pinnedJob = jobs.create('text', 'Pinned test source', [{ kind: 'text', src: pinnedRef }])
  t.after(() => jobs.remove(pinnedJob.id))

  // Force the problematic enumeration order, independent of filesystem sorting.
  const readdir = fs.readdir.bind(fs)
  t.mock.method(fs, 'readdir', async (...args: Parameters<typeof fs.readdir>) => {
    const names = await readdir(...args)
    return args[0] === cacheDir ? [...names].sort() : names
  })

  const nextRef = await snapshotFolderMedia(Buffer.from('fresh private source'), 'text/plain')
  assert.notEqual(nextRef, oldRef)
  await assert.rejects(readPrivateFolderMedia(oldRef), /ENOENT|no such file|Invalid private project media/)
  assert.deepEqual((await readPrivateFolderMedia(nextRef)).data, Buffer.from('fresh private source'))
  assert.deepEqual((await readPrivateFolderMedia(pinnedRef)).data, pinnedBytes)
  const names = await fs.readdir(cacheDir)
  assert.equal(names.some(name => name.startsWith(oldId)), false)
})
