import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { importFolderDocuments } from './workspaceFolderDocuments.js'
import { FolderProjectExporter } from './workspaceFolderSources.js'

test('chosen local folder discovers PDF files, skips generated copies and private chat folders, and preserves originals on export', async t => {
  const owner = fileURLToPath(new URL('../../artifacts/.tmp/', import.meta.url))
  await fs.mkdir(owner, { recursive: true })
  const root = await fs.mkdtemp(path.join(owner, 'folder-documents-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }))
  const folder = path.join(root, 'folder')
  const canonical = path.join(root, 'canonical')
  await fs.mkdir(folder); await fs.mkdir(canonical)
  await fs.mkdir(path.join(folder, 'CanAI', 'Conversations'), { recursive: true })
  await fs.mkdir(path.join(folder, 'Conversations'))
  const bytes = Buffer.from('%PDF-1.4\nsource PDF')
  await fs.writeFile(path.join(folder, 'Brief.pdf'), bytes)
  await fs.writeFile(path.join(folder, 'CanAI', 'Conversations', 'private.pdf'), bytes)
  await fs.writeFile(path.join(folder, 'Conversations', 'legacy-private.pdf'), bytes)
  const seen: string[] = []
  const documents = { add: async (_id: string, _actor: string, name: string) => { seen.push(name); return {} as never } }
  await importFolderDocuments('board01', folder, documents)
  assert.deepEqual(seen, ['Brief.pdf'])
  await fs.writeFile(path.join(canonical, 'original.bin'), bytes)
  const exporter = new FolderProjectExporter({
    mediaRoot: canonical, documentRoot: canonical, loadBoard: async () => null, loadChats: async () => [],
    resolveMedia: async () => { throw new Error('No media expected') },
    documentEntries: async () => [{ uri: 'document01', name: 'Imported.pdf', source: path.join(canonical, 'original.bin') }],
  })
  await exporter.sync('board01', folder)
  const exported = (await fs.readdir(path.join(folder, 'CanAI', 'Documents')))[0]
  assert.deepEqual(await fs.readFile(path.join(folder, 'CanAI', 'Documents', exported)), bytes)
  seen.length = 0
  await importFolderDocuments('board01', folder, documents)
  assert.deepEqual(seen, ['Brief.pdf'], 'generated original copy must not be reimported')
  await fs.writeFile(path.join(folder, 'CanAI', 'Documents', exported), '%PDF-1.4\nMY EXTERNAL EDIT')
  await exporter.sync('board01', folder)
  assert.equal(await fs.readFile(path.join(folder, 'CanAI', 'Documents', exported), 'utf8'), '%PDF-1.4\nMY EXTERNAL EDIT')
  assert.equal((await fs.readdir(path.join(folder, 'CanAI', 'Documents'))).length, 2, 'canonical copy is restored alongside an external edit')
  assert.equal(createHash('sha256').update(await fs.readFile(path.join(canonical, 'original.bin'))).digest('hex'), createHash('sha256').update(bytes).digest('hex'))
})
