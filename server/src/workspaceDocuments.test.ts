import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { WorkspaceDocuments, DocumentError } from '../../packages/document-analysis/documents.js'
import { DOCUMENT_PARSER_VERSION } from '../../packages/document-analysis/types.js'
import { ProjectWorkspaceRepository } from './projectWorkspace.js'
import { publishExtractedDocument } from './workspaceDocuments.js'

test('immutable documents, restart recovery, idempotent publishing and recoverable analysis failures', async t => {
  const owner = fileURLToPath(new URL('../../artifacts/.tmp/', import.meta.url))
  await fs.mkdir(owner, { recursive: true })
  const root = await fs.mkdtemp(path.join(owner, 'workspace-documents-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot: path.join(root, 'data') })
  let failure = true
  let processing = 0
  let maximum = 0
  const options = {
    root: path.join(root, 'documents'), packageJson: fileURLToPath(new URL('../package.json', import.meta.url)),
    analyze: async () => {
      maximum = Math.max(maximum, ++processing)
      try {
        await new Promise(resolve => setTimeout(resolve, 10))
        if (failure) throw new Error('/private/server/path should never appear in a user error')
        return { parserVersion: DOCUMENT_PARSER_VERSION, pages: [{ page: 1, method: 'text' as const, text: 'Approved document fact' }] }
      } finally { processing-- }
    },
    publish: async (document: { projectId: string; id: string; name: string }, text: string) => (await repository.create(document.projectId, {
      requestId: `extract_${document.id}_v1`, title: document.name, kind: 'reference', format: 'markdown', text,
    })).material.id,
  }
  const service = new WorkspaceDocuments(options)
  t.after(() => service.dispose())
  const bytes = Buffer.from('%PDF-1.4\nimmutable source document')
  const uploaded = await service.add('board01', 'local', '../Brief.pdf', bytes)
  assert.equal(uploaded.name, 'Brief.pdf')
  const wait = async (store: WorkspaceDocuments, id: string, state: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const value = await store.get('board01', id)
      if (value.state === state) return value
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail(`Document did not reach ${state}`)
  }
  const failed = await wait(service, uploaded.id, 'error')
  assert.ok(!failed.error?.includes('/private/'))
  assert.deepEqual(await fs.readFile((await service.original('board01', uploaded.id)).file), bytes)
  assert.equal((await service.add('board01', 'local', 'Duplicate.pdf', bytes)).id, uploaded.id)
  assert.equal((await service.list('board01')).length, 1)
  assert.equal((await repository.get('board01')).materials.length, 0)
  failure = false
  await service.retry('board01', uploaded.id)
  const ready = await wait(service, uploaded.id, 'ready')
  assert.equal(ready.pages, 1)
  const materials = (await repository.get('board01')).materials
  assert.equal(materials.length, 1)
  assert.equal(materials[0].id, ready.materialId)
  assert.match(materials[0].text, /## Page 1 \(text\)/)
  assert.ok(materials[0].text.includes(uploaded.checksum))
  assert.match(materials[0].text, /Approved document fact/)
  // Simulate a crash after canonical publication but before the ready marker.
  service.dispose()
  const record = path.join(options.root, 'board01', uploaded.id, 'document.json')
  await fs.writeFile(record, JSON.stringify({ ...ready, state: 'processing' }))
  const restarted = new WorkspaceDocuments(options)
  t.after(() => restarted.dispose())
  await restarted.start()
  await wait(restarted, uploaded.id, 'ready')
  assert.equal((await repository.get('board01')).materials.length, 1, 'the durable request receipt prevents a duplicate material')
  assert.equal(maximum, 1)
  await assert.rejects(restarted.get('board02', uploaded.id), error => error instanceof DocumentError && error.status === 404)
  await assert.rejects(restarted.add('../escape', 'local', 'x.pdf', bytes), /Invalid document/)
  await assert.rejects(restarted.add('board01', 'local', 'fake.png', Buffer.from('not an image')), /Choose PDF/)
  await fs.writeFile((await restarted.original('board01', uploaded.id)).file, 'tampered')
  await assert.rejects(restarted.original('board01', uploaded.id), /original document changed/)
})

test('legacy document backfill reuses existing material without requestId reuse conflict', async t => {
  const owner = fileURLToPath(new URL('../../artifacts/.tmp/', import.meta.url))
  await fs.mkdir(owner, { recursive: true })
  const root = await fs.mkdtemp(path.join(owner, 'workspace-documents-backfill-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot: path.join(root, 'data') })
  const wait = async (store: WorkspaceDocuments, id: string, state: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const value = await store.get('board01', id)
      if (value.state === state) return value
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail(`Document did not reach ${state}`)
  }
  const bytes = Buffer.from('%PDF-1.4\nlegacy backfill source')
  let forceFail = false
  let customText: string | null = 'Legacy header format'
  const options = {
    root: path.join(root, 'documents'),
    packageJson: fileURLToPath(new URL('../package.json', import.meta.url)),
    analyze: async () => {
      if (forceFail) throw new Error('temporary read failure')
      return {
        parserVersion: DOCUMENT_PARSER_VERSION,
        pages: [{ page: 1, method: 'text' as const, text: 'Legacy extracted body', hasImage: true }],
      }
    },
    publish: (document: Parameters<typeof publishExtractedDocument>[1], text: string) => (
      publishExtractedDocument(repository, document, customText ?? text)
    ),
  }
  const service = new WorkspaceDocuments(options)
  t.after(() => service.dispose())
  const doc = await service.add('board01', 'local', 'Brief.pdf', bytes)
  const docId = doc.id
  customText = `# Brief.pdf\n\nOriginal document: ${docId} · Parser: local-pdf-ocr-v1 · SHA-256: ${doc.checksum}\n\n## Page 1 (text)\n\nLegacy extracted body\n`
  const ready = await wait(service, docId, 'ready')
  assert.ok(ready.materialId)
  const initialMaterials = (await repository.get('board01')).materials
  assert.equal(initialMaterials.length, 1)

  // Case 1: retry when document.materialId is already populated and new documentText() format differs.
  customText = null
  const documentFile = path.join(options.root, 'board01', docId, 'document.json')
  const legacySaved = { ...ready }
  delete (legacySaved as { pagePreviews?: number[] }).pagePreviews
  await fs.writeFile(documentFile, JSON.stringify({ ...legacySaved, state: 'error', error: 'previous error' }))
  await service.retry('board01', docId)
  const retriedWithMaterialId = await wait(service, docId, 'ready')
  assert.equal(retriedWithMaterialId.materialId, ready.materialId)
  assert.equal((await repository.get('board01')).materials.length, 1)

  // Case 2: crash recovery after canonical publish when document.materialId was not yet saved and text format changed.
  const withoutMaterialId = { ...legacySaved, state: 'queued', error: undefined }
  delete (withoutMaterialId as { materialId?: string }).materialId
  await fs.writeFile(documentFile, JSON.stringify(withoutMaterialId))
  await service.retry('board01', docId)
  const retriedWithoutMaterialId = await wait(service, docId, 'ready')
  assert.equal(retriedWithoutMaterialId.materialId, ready.materialId)
  assert.equal((await repository.get('board01')).materials.length, 1)
  assert.equal(forceFail, false)
})
