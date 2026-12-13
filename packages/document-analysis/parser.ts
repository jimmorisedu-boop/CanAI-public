import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { localOcr } from './ocr.js'
import { DOCUMENT_PARSER_VERSION, MAX_DOCUMENT_BYTES, MAX_DOCUMENT_PAGES, MAX_EXTRACTED_CHARS, type DocumentAnalysis, type DocumentPage } from './types.js'

export async function analyzeDocument(input: {
  file: string; mime: string; packageJson: string; runtime: string; pagesDir?: string
}): Promise<DocumentAnalysis> {
  const require = createRequire(input.packageJson)
  const stat = await fs.stat(input.file)
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_DOCUMENT_BYTES) throw new Error('Documents must be between 1 byte and 32 MB.')
  const bytes = await fs.readFile(input.file)
  let ocr: Awaited<ReturnType<typeof localOcr>> | undefined
  const recognize = async (image: Buffer) => {
    ocr ??= await localOcr(require, input.runtime)
    return ocr.read(image)
  }
  const pages: DocumentPage[] = []
  const add = (page: DocumentPage) => {
    if (pages.reduce((total, item) => total + item.text.length, page.text.length) > MAX_EXTRACTED_CHARS) {
      throw new Error('Extracted text exceeds 500,000 characters. Split the document into smaller files.')
    }
    pages.push(page)
  }
  try {
    if (input.mime !== 'application/pdf') {
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/tiff'].includes(input.mime)) throw new Error('Choose PDF, PNG, JPEG, WebP, or TIFF documents.')
      add({ page: 1, method: 'ocr', hasImage: true, ...await recognize(bytes) })
    } else {
      if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error('This file is not a PDF document.')
      const pdfRoot = path.dirname(require.resolve('pdfjs-dist/package.json'))
      const pdf = await import(pathToFileURL(path.join(pdfRoot, 'legacy/build/pdf.mjs')).href)
      const assetPath = (folder: string) => path.join(pdfRoot, folder).replaceAll('\\', '/') + '/'
      const loading = pdf.getDocument({
        data: new Uint8Array(bytes), isEvalSupported: false, enableXfa: false,
        cMapUrl: assetPath('cmaps'), cMapPacked: true,
        standardFontDataUrl: assetPath('standard_fonts'),
        wasmUrl: assetPath('wasm'),
        maxImageSize: 16_000_000, disableAutoFetch: true, useWorkerFetch: false,
      })
      try {
        const document = await loading.promise
        if (document.numPages > MAX_DOCUMENT_PAGES) throw new Error('PDF documents can contain up to 80 pages. Split this document into smaller files.')
        for (let number = 1; number <= document.numPages; number++) {
          const page = await document.getPage(number)
          try {
            const content = await page.getTextContent()
            const text = content.items.map((item: { str?: string; hasEOL?: boolean }) => `${item.str ?? ''}${item.hasEOL ? '\n' : ' '}`).join('').trim()
            const operators = await page.getOperatorList()
            const images = operators.fnArray.some((operation: number) => [pdf.OPS.paintImageXObject, pdf.OPS.paintInlineImageXObject, pdf.OPS.paintImageXObjectRepeat].includes(operation))
            if (text.replace(/\s/gu, '').length >= 12 && !images) {
              add({ page: number, method: 'text', text })
              continue
            }
            const base = page.getViewport({ scale: 1 })
            const scale = Math.min(2, 2400 / Math.max(base.width, base.height), Math.sqrt(4_000_000 / (base.width * base.height)))
            const viewport = page.getViewport({ scale })
            const canvas = document.canvasFactory.create(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)))
            try {
              await page.render({ canvasContext: canvas.context, viewport }).promise
              const renderedPng = canvas.canvas.toBuffer('image/png')
              if (images && input.pagesDir && renderedPng.length > 0 && renderedPng.length <= MAX_DOCUMENT_BYTES) {
                await fs.mkdir(input.pagesDir, { recursive: true, mode: 0o700 })
                await fs.writeFile(path.join(input.pagesDir, `page-${number}.png`), renderedPng, { mode: 0o600 })
              }
              const read = await recognize(renderedPng)
              const normalize = (value: string) => value.replace(/\s+/gu, '').toLowerCase()
              const combined = text && read.text && !normalize(read.text).includes(normalize(text))
              add({
                page: number, method: combined ? 'text+ocr' : read.text ? 'ocr' : 'text',
                text: combined ? `${text}\n\n[Text recognized from the rendered page]\n${read.text}` : read.text || text,
                ...(images ? { hasImage: true } : {}),
                ...(read.text ? { confidence: read.confidence } : {}),
              })
            } finally { document.canvasFactory.destroy(canvas) }
          } finally { page.cleanup() }
        }
      } finally { await loading.destroy() }
    }
    if (!pages.some(page => page.text.trim())) throw new Error('No readable text was found. The original document is preserved; try a clearer scan.')
    return { parserVersion: DOCUMENT_PARSER_VERSION, pages }
  } finally { await ocr?.close() }
}
