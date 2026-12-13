import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import {
  captureFolderImage,
  discoverFolderImages,
  folderImageRequest,
  selectFolderImages,
  type WorkspaceFolderImageDescriptor,
} from './workspace-image-capture.js'
import type { AgentTaskRecord } from './types.js'

const TMP_ROOT = path.resolve('artifacts/.tmp')

async function fixture() {
  await fs.mkdir(TMP_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(TMP_ROOT, 'workspace-image-'))
  const media = path.join(root, 'media')
  const stat = await fs.lstat(root)
  const binding = {
    projectId: 'image-project',
    root,
    bindingId: 'image-binding',
    rootIdentity: { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs },
  }
  return { root, media, binding }
}

function taskFor(binding: Awaited<ReturnType<typeof fixture>>['binding'], images: WorkspaceFolderImageDescriptor[]): AgentTaskRecord {
  return {
    projectRef: { source: 'local', id: binding.projectId },
    workspaceBinding: binding,
    input: { workspaceFolderImages: images, workspaceFolderImageConsent: true },
  } as unknown as AgentTaskRecord
}

test('folder image discovery exposes visible image metadata without reading binary content', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  await fs.writeFile(path.join(value.root, 'photo.jpg'), bytes)
  await fs.writeFile(path.join(value.root, '.secret.jpg'), bytes)
  await fs.writeFile(path.join(value.root, 'ignored.jpg'), bytes)
  await fs.writeFile(path.join(value.root, '.gitignore'), 'ignored.jpg\n')
  const discovered = await discoverFolderImages(value.binding)
  assert.deepEqual(discovered.images.map(row => row.path), ['photo.jpg'])
  assert.deepEqual(discovered.images[0], { path: 'photo.jpg', name: 'photo.jpg', bytes: bytes.byteLength, mime: 'image/jpeg' })
  assert.equal(folderImageRequest('Please describe the image in the folder'), true)
  assert.equal(folderImageRequest('Please summarize README.md'), false)
  const selection = await selectFolderImages(value.binding, 'Please describe the image in the folder')
  assert.equal(selection.mode, 'sole')
  assert.deepEqual(selection.selected, discovered.images)
})

test('capture copies only the approved image into media and returns checksum-backed ref', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  const bytes = Buffer.from('real image bytes')
  await fs.writeFile(path.join(value.root, 'photo.png'), bytes)
  const discovered = await discoverFolderImages(value.binding)
  const task = taskFor(value.binding, discovered.images)
  const captured = await captureFolderImage(task, { path: 'photo.png' }, value.media)
  const checksum = crypto.createHash('sha256').update(bytes).digest('hex')
  assert.equal(captured.artifact.kind, 'image')
  assert.equal(captured.artifact.checksum, checksum)
  assert.equal(captured.ref.checksum, checksum)
  assert.match(captured.artifact.mediaSrc, /^\/media\/agent-folder-ref-[a-f0-9]+\.png$/u)
  const stored = await fs.readFile(path.join(value.media, path.basename(captured.artifact.mediaSrc)))
  assert.deepEqual(stored, bytes)
  await assert.rejects(
    () => captureFolderImage(task, { path: 'missing.png' }, value.media),
    (error: unknown) => (error as { code?: string }).code === 'WORKSPACE_IMAGE_SELECTION_REQUIRED',
  )
  const noConsent = { ...task, input: { workspaceFolderImages: discovered.images } }
  await assert.rejects(
    () => captureFolderImage(noConsent, { path: 'photo.png' }, value.media),
    (error: unknown) => (error as { code?: string }).code === 'WORKSPACE_IMAGE_CONSENT_REQUIRED',
  )
})

test('selection stays bounded and refuses ambiguous automatic attachment', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  const bytes = Buffer.from('image')
  await Promise.all(['one.jpg', 'two.jpg', 'three.jpg', 'four.jpg', 'five.jpg'].map(name => fs.writeFile(path.join(value.root, name), bytes)))
  const selection = await selectFolderImages(value.binding, 'Look at the images in this folder')
  assert.equal(selection.mode, 'ambiguous')
  assert.deepEqual(selection.selected, [])
  assert.equal(selection.candidates.length, 5)
  const explicit = await selectFolderImages(value.binding, 'Describe five.jpg and four.jpg and three.jpg and two.jpg and one.jpg')
  assert.equal(explicit.mode, 'explicit')
  assert.equal(explicit.selected.length, 4)
  assert.deepEqual(explicit.selected.map(row => row.name), ['five.jpg', 'four.jpg', 'three.jpg', 'two.jpg'])
})

test('explicit paths never fall back to a duplicate basename in another directory', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  await fs.mkdir(path.join(value.root, 'a'))
  await fs.mkdir(path.join(value.root, 'b'))
  await fs.writeFile(path.join(value.root, 'a', 'ref.jpg'), Buffer.from('a'))
  await fs.writeFile(path.join(value.root, 'b', 'ref.jpg'), Buffer.from('b'))
  const exact = await selectFolderImages(value.binding, 'Describe a/ref.jpg')
  assert.equal(exact.mode, 'explicit')
  assert.deepEqual(exact.selected.map(row => row.path), ['a/ref.jpg'])
  const basename = await selectFolderImages(value.binding, 'Describe ref.jpg')
  assert.equal(basename.mode, 'ambiguous')
  assert.deepEqual(basename.selected, [])
})
