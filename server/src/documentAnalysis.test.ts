import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import sharp from 'sharp'
import { analyzeInProcess } from '../../packages/document-analysis/process.js'
import { WorkspaceDocuments, documentText } from '../../packages/document-analysis/documents.js'
import { DOCUMENT_PARSER_VERSION } from '../../packages/document-analysis/types.js'

function pdf(objects: Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(parts.reduce((sum, part) => sum + part.length, 0))
    parts.push(Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n'))
  }
  const start = parts.reduce((sum, part) => sum + part.length, 0)
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`))
  return Buffer.concat(parts)
}
const stream = (content: Buffer, dictionary = '') => Buffer.concat([
  Buffer.from(`<< /Length ${content.length} ${dictionary} >>\nstream\n`), content, Buffer.from('\nendstream'),
])

test('bounded document subprocess reads text PDFs, scanned PDFs and Russian/English images without a provider', { timeout: 120_000 }, async t => {
  const owner = fileURLToPath(new URL('../../artifacts/.tmp/', import.meta.url))
  await fs.mkdir(owner, { recursive: true })
  const directory = await fs.mkdtemp(path.join(owner, 'document-analysis-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }))
  const analyze = (name: string, mime: string, timeoutMs?: number, pagesDir?: string) => analyzeInProcess({
    file: path.join(directory, name), mime, packageJson: fileURLToPath(new URL('../package.json', import.meta.url)),
    runtime: path.join(directory, 'runtime'), pagesDir, timeoutMs,
  })
  const text = Buffer.from('BT /F1 24 Tf 40 200 Td (Project Alpha approved brief 2026) Tj ET')
  await fs.writeFile(path.join(directory, 'text.pdf'), pdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'), stream(text),
  ]))
  const digital = await analyze('text.pdf', 'application/pdf')
  assert.equal(digital.pages[0].method, 'text')
  assert.match(digital.pages[0].text, /Project Alpha approved brief 2026/)
  assert.equal(digital.pages[0].page, 1)
  const jpeg = await sharp(Buffer.from('<svg width="1600" height="600" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/><g fill="black" font-family="Arial" font-size="80"><text x="60" y="180">PROJECT ALPHA 2026</text><text x="60" y="360">Сохранить материалы проекта</text></g></svg>')).jpeg().toBuffer()
  await fs.writeFile(path.join(directory, 'image.jpg'), jpeg)
  const image = await analyze('image.jpg', 'image/jpeg')
  assert.equal(image.pages[0].method, 'ocr')
  assert.match(image.pages[0].text, /PROJECT ALPHA 2026/)
  assert.match(image.pages[0].text, /материалы проекта/iu)
  await fs.writeFile(path.join(directory, 'scan.pdf'), pdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 300] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>'),
    stream(jpeg, '/Type /XObject /Subtype /Image /Width 1600 /Height 600 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode'),
    stream(Buffer.from('q 800 0 0 300 0 0 cm /Im1 Do Q')),
  ]))
  const scanPagesDir = path.join(directory, 'scan-pages')
  const scanned = await analyze('scan.pdf', 'application/pdf', undefined, scanPagesDir)
  assert.match(scanned.pages[0].text, /PROJECT ALPHA 2026/)
  assert.match(scanned.pages[0].text, /материалы проекта/iu)
  assert.equal(scanned.pages[0].method, 'ocr')
  assert.equal(scanned.pages[0].hasImage, true)
  const renderedPng = await fs.readFile(path.join(scanPagesDir, 'page-1.png'))
  assert.ok(renderedPng.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'visual PDF page is saved as PNG')
  const formattedText = documentText({
    id: `doc_${'a'.repeat(48)}`, projectId: 'local:test', name: 'scan.pdf', mime: 'application/pdf',
    checksum: 'b'.repeat(64), bytes: 100, state: 'ready', createdBy: 'local', createdAt: 1, updatedAt: 1,
  }, { parserVersion: DOCUMENT_PARSER_VERSION, pages: [{ page: 1, method: 'text', text: 'Clean body text' }] })
  assert.ok(!formattedText.includes('Original document:'), 'technical metadata stays out of note header')
  assert.ok(formattedText.includes('b'.repeat(64)), 'checksum stays preserved in footer')
  const docService = new WorkspaceDocuments({
    root: path.join(directory, 'docs-service'),
    packageJson: fileURLToPath(new URL('../package.json', import.meta.url)),
    publish: async () => 'mat_test_1',
  })
  try {
    const added = await docService.add('local-doc', 'local', 'scan.pdf', await fs.readFile(path.join(directory, 'scan.pdf')))
    let current = added
    for (let attempt = 0; attempt < 400 && current.state !== 'ready'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      current = await docService.get('local-doc', added.id)
    }
    assert.equal(current.state, 'ready')
    assert.deepEqual(current.pagePreviews, [1])
    const preview = await docService.pagePreview('local-doc', added.id, 1)
    assert.equal(preview.mime, 'image/png')
    assert.equal(preview.name, 'scan-page-1.png')
    assert.ok((await fs.readFile(preview.file)).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
  } finally {
    docService.dispose()
  }
  await fs.writeFile(path.join(directory, 'broken.pdf'), 'not a PDF')
  await assert.rejects(analyze('broken.pdf', 'application/pdf'), /not a PDF/)
  await assert.rejects(analyze('image.jpg', 'image/svg+xml'), /Choose PDF/)
  await assert.rejects(analyze('scan.pdf', 'application/pdf', 1), /took too long/)
  assert.ok((await fs.stat(path.join(directory, 'scan.pdf'))).size > 0, 'failure never removes the original')
})
