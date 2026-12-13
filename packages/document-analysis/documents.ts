import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { analyzeInProcess } from './process.js'
import { DOCUMENT_PARSER_VERSION, MAX_DOCUMENT_BYTES, MAX_DOCUMENT_PAGES, validDocumentAnalysis, type DocumentAnalysis, type WorkspaceDocument } from './types.js'
export type { WorkspaceDocument } from './types.js'
export class DocumentError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}
type Options = {
  root: string; packageJson: string
  publish(document: WorkspaceDocument, text: string): Promise<string>
  changed?(projectId: string): void
  persist?(document: WorkspaceDocument, original?: Buffer): Promise<void>
  persistAnalysis?(document: WorkspaceDocument, analysis: DocumentAnalysis): Promise<void>
  restore?(): AsyncIterable<{ document: WorkspaceDocument; original: Buffer; analysis?: DocumentAnalysis }>
  analyze?: typeof analyzeInProcess
}
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const safeId = (id: string) => {
  if (!/^[A-Za-z0-9_-]{1,120}$/u.test(id)) throw new DocumentError('Invalid document or project id')
  return id
}
async function atomic(file: string, data: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    await fs.rename(temporary, file)
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}) }
}
function mime(bytes: Buffer) {
  if (bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) return 'application/pdf'
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp'
  throw new DocumentError('Choose PDF, PNG, JPEG, or WebP documents.')
}
export function documentText(document: WorkspaceDocument, analysis: DocumentAnalysis) {
  const title = document.name.replace(/[\r\n]/gu, ' ')
  const hasOcr = analysis.pages.some(page => page.method !== 'text')
  const notice = hasOcr ? 'Automatically extracted text; verify OCR against the original.\n\n' : ''
  const body = analysis.pages.map(page => `## Page ${page.page} (${page.method})\n\n${page.text}\n`).join('\n')
  return `# ${title}\n\n${notice}${body}\n---\nSHA-256: ${document.checksum}\n`
}

async function scanPagePreviews(pagesDir: string): Promise<number[]> {
  try {
    const entries = await fs.readdir(pagesDir, { withFileTypes: true })
    return entries
      .map(entry => (entry.isFile() ? /^page-(\d+)\.png$/u.exec(entry.name)?.[1] : undefined))
      .filter((num): num is string => Boolean(num))
      .map(num => Number.parseInt(num, 10))
      .filter(num => Number.isInteger(num) && num >= 1 && num <= MAX_DOCUMENT_PAGES)
      .sort((a, b) => a - b)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Durable immutable originals plus a single bounded analysis queue. */
export class WorkspaceDocuments {
  private pending = new Set<string>()
  private running = false
  private stopped = false
  private active: AbortController | undefined
  private locks = new Map<string, Promise<unknown>>()
  constructor(private options: Options) {}
  private directory(projectId: string, id?: string) { return path.join(this.options.root, safeId(projectId), ...(id ? [safeId(id)] : [])) }
  private async save(document: WorkspaceDocument, original?: Buffer) {
    await this.options.persist?.(document, original)
    await atomic(path.join(this.directory(document.projectId, document.id), 'document.json'), document)
  }
  private async lock<T>(key: string, work: () => Promise<T>) {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(work)
    this.locks.set(key, task)
    try { return await task } finally { if (this.locks.get(key) === task) this.locks.delete(key) }
  }
  private async ensure(directory: string, create = true) {
    await fs.mkdir(this.options.root, { recursive: true, mode: 0o700 })
    const root = await fs.realpath(this.options.root)
    const relative = path.relative(this.options.root, directory)
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new DocumentError('Unsafe document directory', 403)
    let current = this.options.root
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part)
      try {
        const stat = await fs.lstat(current)
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new DocumentError('Document links are not supported', 403)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw error
        await fs.mkdir(current, { mode: 0o700 }).catch(failure => { if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure })
        const created = await fs.lstat(current)
        if (created.isSymbolicLink() || !created.isDirectory()) throw new DocumentError('Document links are not supported', 403)
      }
    }
    const real = await fs.realpath(directory)
    if (!(real === root || real.startsWith(root + path.sep))) throw new DocumentError('Unsafe document directory', 403)
  }
  async list(projectId: string): Promise<WorkspaceDocument[]> {
    const directory = this.directory(projectId)
    await this.ensure(directory)
    const entries = await fs.readdir(directory, { withFileTypes: true })
    const result: WorkspaceDocument[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^doc_[a-f0-9]{48}$/u.test(entry.name)) continue
      try { result.push(await this.get(projectId, entry.name)) } catch (error) {
        if (!(error instanceof DocumentError) || error.status !== 404) throw error
      }
    }
    return result.sort((a, b) => b.createdAt - a.createdAt)
  }
  async get(projectId: string, id: string): Promise<WorkspaceDocument> {
    if (!/^doc_[a-f0-9]{48}$/u.test(id)) throw new DocumentError('Document not found', 404)
    const directory = this.directory(projectId, id)
    try {
      await this.ensure(directory, false)
      const value = JSON.parse(await fs.readFile(path.join(directory, 'document.json'), 'utf8')) as WorkspaceDocument
      if (value.projectId !== projectId || value.id !== id) throw new DocumentError('Document not found', 404)
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DocumentError('Document not found', 404)
      throw error
    }
  }
  async add(projectId: string, actor: string, name: string, bytes: Buffer): Promise<WorkspaceDocument> {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_DOCUMENT_BYTES) throw new DocumentError('Documents must be between 1 byte and 32 MB.', 413)
    const checksum = hash(bytes)
    const id = `doc_${hash(`${projectId}:${checksum}`).slice(0, 48)}`
    const contentType = mime(bytes)
    const cleanName = path.basename(String(name).replaceAll('\\', '/')).replace(/[\p{C}]/gu, '').slice(0, 200)
    if (!cleanName) throw new DocumentError('A document name is required')
    return this.lock(projectId, async () => {
      const documents = await this.list(projectId)
      const existing = documents.find(item => item.id === id)
      if (existing) {
        if (existing.state === 'ready' && existing.pagePreviews === undefined) {
          const queued: WorkspaceDocument = { ...existing, state: 'queued', error: undefined, updatedAt: Date.now() }
          await this.save(queued)
          this.options.changed?.(projectId)
          this.enqueue(projectId, id)
          return queued
        }
        return existing
      }
      if (documents.length >= 100 || documents.reduce((sum, document) => sum + document.bytes, bytes.length) > 256 * 1024 * 1024) {
        throw new DocumentError('Project documents are limited to 100 files and 256 MB.', 413)
      }
      const directory = this.directory(projectId, id)
      await this.ensure(directory)
      const file = path.join(directory, 'original.bin')
      try { await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || hash(await fs.readFile(file)) !== checksum) throw error
      }
      const record: WorkspaceDocument = { id, projectId, name: cleanName, mime: contentType, checksum, bytes: bytes.length, state: 'queued', createdBy: actor, createdAt: Date.now(), updatedAt: Date.now() }
      await this.save(record, bytes)
      this.options.changed?.(projectId)
      this.enqueue(projectId, id)
      return record
    })
  }
  async original(projectId: string, id: string) {
    const document = await this.get(projectId, id)
    const file = path.join(this.directory(projectId, id), 'original.bin')
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== document.bytes || hash(await fs.readFile(file)) !== document.checksum) {
      throw new DocumentError('The original document changed. Reimport the original file.', 409)
    }
    return { document, file }
  }
  async pagePreview(projectId: string, id: string, page: number): Promise<{ file: string; mime: string; name: string }> {
    if (!Number.isInteger(page) || page < 1 || page > MAX_DOCUMENT_PAGES) throw new DocumentError('Page preview not found', 404)
    const document = await this.get(projectId, id)
    if (document.mime.startsWith('image/') && page === 1) {
      const original = await this.original(projectId, id)
      return { file: original.file, mime: original.document.mime, name: original.document.name }
    }
    const pagesDir = path.join(this.directory(projectId, id), 'pages')
    try {
      await this.ensure(pagesDir, false)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DocumentError('Page preview not found', 404)
      throw error
    }
    const file = path.join(pagesDir, `page-${page}.png`)
    let stat
    try {
      stat = await fs.lstat(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DocumentError('Page preview not found', 404)
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_DOCUMENT_BYTES) {
      throw new DocumentError('Page preview not found', 404)
    }
    const realPages = await fs.realpath(pagesDir)
    const realFile = await fs.realpath(file)
    if (!realFile.startsWith(realPages + path.sep)) throw new DocumentError('Unsafe document directory', 403)
    const stem = path.parse(document.name).name.replace(/[\r\n]/gu, ' ').trim() || 'document'
    return { file, mime: 'image/png', name: `${stem}-page-${page}.png` }
  }
  async retry(projectId: string, id: string) {
    return this.lock(projectId, async () => {
      const document = await this.get(projectId, id)
      if (document.state === 'ready' && document.parserVersion === DOCUMENT_PARSER_VERSION && document.pagePreviews !== undefined) return document
      if (document.state === 'processing') throw new DocumentError('This document is already being read.', 409)
      const queued: WorkspaceDocument = { ...document, state: 'queued', error: undefined, updatedAt: Date.now() }
      await this.save(queued)
      this.options.changed?.(projectId)
      this.enqueue(projectId, id)
      return queued
    })
  }
  async start() {
    await fs.mkdir(this.options.root, { recursive: true, mode: 0o700 })
    if (this.options.restore) for await (const item of this.options.restore()) {
      if (this.stopped) return
      const document = item.document
      if (document.bytes !== item.original.length || hash(item.original) !== document.checksum
        || document.id !== `doc_${hash(`${document.projectId}:${document.checksum}`).slice(0, 48)}`) throw new DocumentError('The restored document does not match its checksum', 500)
      const directory = this.directory(document.projectId, document.id)
      await this.ensure(directory)
      const original = path.join(directory, 'original.bin')
      const stat = await fs.lstat(original).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error })
      if (stat?.isSymbolicLink()) throw new DocumentError('Document links are not supported', 403)
      if (!stat || stat.size !== document.bytes || hash(await fs.readFile(original)) !== document.checksum) {
        const temporary = `${original}.${randomUUID()}.tmp`
        try { await fs.writeFile(temporary, item.original, { flag: 'wx', mode: 0o600 }); await fs.rename(temporary, original) }
        finally { await fs.rm(temporary, { force: true }).catch(() => {}) }
      }
      await atomic(path.join(directory, 'document.json'), document)
      if (item.analysis && validDocumentAnalysis(item.analysis)) {
        await atomic(path.join(directory, `${DOCUMENT_PARSER_VERSION}.json`), { sourceChecksum: document.checksum, analysis: item.analysis })
      }
    }
    for (const entry of await fs.readdir(this.options.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9_-]{1,120}$/u.test(entry.name)) continue
      for (const document of await this.list(entry.name)) {
        if (document.state === 'queued' || document.state === 'processing') this.enqueue(document.projectId, document.id)
      }
    }
  }
  dispose() { this.stopped = true; this.pending.clear(); this.active?.abort() }
  private enqueue(projectId: string, id: string) {
    this.pending.add(`${projectId}/${id}`)
    if (!this.running && !this.stopped) void this.drain()
  }
  private async drain() {
    this.running = true
    try {
      while (this.pending.size && !this.stopped) {
        const key = this.pending.values().next().value!
        this.pending.delete(key)
        const [projectId, id] = key.split('/')
        await this.process(projectId, id).catch(() => {})
      }
    } finally { this.running = false }
  }
  private async process(projectId: string, id: string) {
    const initial = await this.get(projectId, id)
    if (initial.state === 'ready') return
    const record = { ...initial, state: 'processing' as WorkspaceDocument['state'], updatedAt: Date.now() }
    const directory = this.directory(projectId, id)
    await this.save(record)
    try {
      const original = await this.original(projectId, id)
      this.active = new AbortController()
      const analysisFile = path.join(directory, `${DOCUMENT_PARSER_VERSION}.json`)
      const pagesDir = path.join(directory, 'pages')
      const cached = await fs.readFile(analysisFile, 'utf8').then(text => JSON.parse(text) as { sourceChecksum: string; analysis: DocumentAnalysis }).catch(() => null)
      const cachedValid = cached?.sourceChecksum === record.checksum && validDocumentAnalysis(cached.analysis)
      let pagePreviews = record.mime.startsWith('image/') ? [1] : await scanPagePreviews(pagesDir)
      const needsPdfRenders = cachedValid && record.mime === 'application/pdf' && pagePreviews.length === 0 && cached!.analysis.pages.some(page => page.hasImage || page.method !== 'text')
      const analysis = cachedValid && !needsPdfRenders
        ? cached!.analysis
        : await (this.options.analyze ?? analyzeInProcess)({
            file: original.file, mime: record.mime, packageJson: this.options.packageJson,
            runtime: path.join(this.options.root, '_runtime'), pagesDir, signal: this.active.signal,
          })
      if (!cachedValid || needsPdfRenders) {
        pagePreviews = record.mime.startsWith('image/') ? [1] : await scanPagePreviews(pagesDir)
      }
      if (this.stopped) throw new Error('Document analysis was interrupted.')
      if (!validDocumentAnalysis(analysis)) throw new Error('Document analysis returned an invalid result.')
      await atomic(analysisFile, { sourceChecksum: record.checksum, analysis })
      await this.options.persistAnalysis?.(record, analysis)
      const materialId = await this.options.publish(record, documentText(record, analysis))
      await this.save({ ...record, state: 'ready', parserVersion: analysis.parserVersion, materialId, pages: analysis.pages.length, pagePreviews, updatedAt: Date.now(), error: undefined })
    } catch (error) {
      const detail = error instanceof Error ? error.message : ''
      const message = /^(Documents |Choose |No readable |PDF documents |Extracted text |Document analysis |The original |Password-protected PDF)/u.test(detail)
        ? detail : 'Could not read this document. The original is preserved; try an unlocked PDF or a clearer scan.'
      await this.save({ ...record, state: this.stopped ? 'queued' : 'error', error: this.stopped ? undefined : message.slice(0, 500), updatedAt: Date.now() })
    } finally { this.active = undefined; this.options.changed?.(projectId) }
  }
}
