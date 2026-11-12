import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { inspectPrivateFolderSource, readPrivateFolderSource } from './privateFolderSource.js'
import { registerPrivateFolderMedia, readPrivateFolderMedia } from './privateFolderMedia.js'
import { config } from './config.js'

test('large originals use opaque metadata without copying bytes; changed files and escaping links are refused', async t => {
  const parent = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
  await fs.mkdir(parent, { recursive: true })
  const root = await fs.mkdtemp(path.join(parent, 'lazy-folder-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const selected = path.join(root, 'selected'); await fs.mkdir(selected)
  const file = path.join(selected, 'film.mp4'), data = Buffer.alloc(128 * 1024, 42)
  await fs.writeFile(file, data)
  const source = await inspectPrivateFolderSource(selected, file)
  assert.deepEqual(await readPrivateFolderSource(source), data)
  const prepared = await registerPrivateFolderMedia(selected, file, 'video/mp4')
  const cache = path.join(path.dirname(config.projectFile), 'private-folder-media', prepared.ref.split(':')[1]!)
  await assert.rejects(fs.stat(cache + '.bin'), { code: 'ENOENT' })
  assert.deepEqual((await readPrivateFolderMedia(prepared.ref)).data, data)
  await fs.writeFile(file, Buffer.alloc(data.length, 43))
  await assert.rejects(readPrivateFolderMedia(prepared.ref), /changed/)
  const outside = path.join(root, 'outside'); await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'private.mp4'), data)
  await fs.symlink(outside, path.join(selected, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(inspectPrivateFolderSource(selected, path.join(selected, 'escape', 'private.mp4')), /changed/)
  await assert.rejects(inspectPrivateFolderSource(selected, path.join(outside, 'private.mp4')), /changed/)
  await fs.rm(file)
  await assert.rejects(readPrivateFolderSource(source))
  assert.deepEqual(await fs.readFile(path.join(outside, 'private.mp4')), data)
})
