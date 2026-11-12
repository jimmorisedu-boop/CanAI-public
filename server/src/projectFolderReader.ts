import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { WorkspaceDocuments } from '../../packages/document-analysis/documents.js'
import type { WorkspaceDocument } from '../../packages/document-analysis/types.js'
import { asksProjectFolder, MAX_FOLDER_TEXT, type FolderContext, type FolderFile, type FolderChunk, type FolderReadProgress } from '../../packages/project-context/folder.js'
import { decodeFolderText, markupText, officeText, redactFolderCredentials } from './projectFolderText.js'
import { registerPrivateFolderMedia, snapshotFolderMedia, touchPrivateFolderMedia } from './privateFolderMedia.js'
import { MAX_REVIEW_FILES, MAX_DOCUMENT_TEXT_CHARS, MAX_MEDIA_FILE_BYTES, type FolderMedia } from '../../packages/project-context/media.js'
import { mimeForExt } from './mediaTypes.js'
import { ProjectContextError } from '../../packages/project-context/retrieval.js'
import { prepareFolderPresentation } from './projectFolderPresentation.js'
import { MAX_PRESENTATION_BYTES } from './presentationParts.js'
import { measureVideoCuts } from './videoCuts.js'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const TEXT = /(?:\.(?:txt|md|markdown|html?|jsonl?|csv|tsv|xml|svg|ya?ml|log|srt|vtt|ass|js|jsx|ts|tsx|py|css|scss|sql|toml|ini|tex)|(?:^|[\\/])(?:readme|license|makefile))$/iu
const OFFICE = /\.(?:docx|xlsx|pptx)$/iu
const OCR = /\.(?:pdf|png|jpe?g|webp|tiff?)$/iu
const NATIVE = /\.(?:png|jpe?g|webp|mp4|mov|webm|mp3|wav|m4a|aac|ogg|flac)$/iu
const nativeKind = (file: string) => /\.(?:mp4|mov|webm)$/iu.test(file) ? 'video' as const : /\.(?:png|jpe?g|webp)$/iu.test(file) ? 'image' as const : 'audio' as const
const secret = (name: string) => name.startsWith('.') || /^(?:node_modules|runtime|credentials|secrets?|id_rsa|id_ed25519)(?:\.|$)/iu.test(name) || /\.(?:pem|key|p12|pfx|kdbx)$/iu.test(name)
const inside = (root: string, file: string) => { const relative = path.relative(root, file); return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) }
const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
interface Entry extends FolderFile { file: string; mtime: number }
interface Indexed { entry: Entry; text: string; checksum: string }

/** Private per-device reading cache. No writes to the chosen folder, and no publication to shared materials. */
export class ProjectFolderReader {
  private documents: WorkspaceDocuments
  private starting?: Promise<void>
  private cache = new Map<string, { size: number; mtime: number; text: string; checksum: string; sourcePath?: string; media?: FolderMedia[]; files?: FolderFile[] }>()
  private mediaCache = new Map<string, { size: number; mtime: number; media: FolderMedia }>()
  private reading = new Map<string, Promise<void>>()
  private disposed = false
  private presentationAbort = new AbortController()
  constructor(private readonly cacheRoot: string, analyze?: ConstructorParameters<typeof WorkspaceDocuments>[0]['analyze'], private readonly measureCuts: (file: string) => Promise<number[] | undefined> = measureVideoCuts) {
    this.documents = new WorkspaceDocuments({ root: path.join(cacheRoot, 'documents'),
      packageJson: fileURLToPath(new URL('../package.json', import.meta.url)), analyze,
      publish: async (document, text) => {
        const directory = path.join(cacheRoot, 'text', document.projectId)
        await fs.mkdir(directory, { recursive: true })
        await fs.writeFile(path.join(directory, `${document.id}.txt`), text, { mode: 0o600 })
        return document.id
      },
    })
  }
  dispose() { this.disposed = true; this.presentationAbort.abort(); this.documents.dispose(); this.cache.clear(); this.mediaCache.clear() }
  private async stableRead(root: string, file: string, limit: number): Promise<Buffer> {
    const real = await fs.realpath(file)
    const before = await fs.lstat(file)
    if (!inside(root, real) || !same(real, file) || before.isSymbolicLink() || !before.isFile() || before.size > limit) throw new Error('Unsafe or oversized file')
    const handle = await fs.open(file, 'r')
    try {
      const bytes = Buffer.alloc(before.size + 1)
      let offset = 0
      while (offset < bytes.length) { const read = await handle.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) break; offset += read.bytesRead }
      const after = await fs.lstat(file)
      const opened = await handle.stat()
      if (after.isSymbolicLink() || offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
        || opened.ino !== before.ino || opened.dev !== before.dev || !same(await fs.realpath(file), real)) throw new Error('File changed while reading')
      return bytes.subarray(0, offset)
    } finally { await handle.close() }
  }
  async read(root: string, projectId: string, query: string, progress?: (value: FolderReadProgress) => void): Promise<FolderContext> {
    const key = `${root}:${projectId}`, prior = this.reading.get(key) ?? Promise.resolve()
    let release!: () => void
    const tail = new Promise<void>(resolve => { release = resolve })
    this.reading.set(key, tail)
    await prior
    try { return await this.readUnlocked(root, projectId, query, progress) }
    finally { release(); if (this.reading.get(key) === tail) this.reading.delete(key) }
  }
  private async readUnlocked(root: string, projectId: string, query: string, progress?: (value: FolderReadProgress) => void): Promise<FolderContext> {
    if (this.disposed) throw new ProjectContextError('Project-folder preparation stopped. Send again to retry.')
    root = await fs.realpath(root)
    const key = `folder_${hash(`${projectId}:${root}`).slice(0, 48)}`
    // Own conversation/memory/board exports are already supplied through chat and
    // project memory. Keep text retrieval, but never pay to analyze that loop: the
    // board export changes every turn and would also defeat reusing the review.
    const ownExports = new Map<string, string>()
    try {
      const ledger = JSON.parse((await this.stableRead(root, path.join(root, '.canai-project-files.json'), 4 * 1024 * 1024)).toString('utf8'))
      if (ledger.version === 1 && ledger.projectId === projectId && ledger.files && typeof ledger.files === 'object') {
        for (const [id, value] of Object.entries(ledger.files) as Array<[string, { source?: string; path?: string; checksum?: string }]>) {
          const expected = id.startsWith('conversation:') && /^[A-Za-z0-9_-]+$/u.test(id.slice(13)) ? `Conversations/${id.slice(13)}.md`
            : id === 'personal-memory' ? 'Memory/assistant-notes.md' : id === 'project-memory' ? 'Memory/project-memory.md' : id === 'board' ? 'Board/board.json' : null
          if (expected && value?.source === id && value.path === expected && /^[a-f0-9]{64}$/u.test(value.checksum ?? '')) ownExports.set(expected, value.checksum!)
        }
      }
    } catch { /* Missing, edited or invalid ledger grants no exclusion. */ }
    const entries: Entry[] = []
    let visited = 0, limited = false
    const deadline = Date.now() + 8_000
    const walk = async (directory: string, depth = 0): Promise<void> => {
      if (depth > 12 || visited >= 5000 || Date.now() > deadline) { limited = true; return }
      if (!same(await fs.realpath(directory), directory) || !inside(root, directory)) return
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (++visited > 5000 || Date.now() > deadline) { limited = true; return }
        if (secret(entry.name) || entry.isSymbolicLink()) continue
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) { await walk(file, depth + 1).catch(() => { limited = true }); continue }
        if (!entry.isFile()) continue
        const info = await fs.lstat(file).catch(() => null)
        if (!info || !info.isFile() || info.isSymbolicLink()) continue
        const relative = path.relative(root, file).split(path.sep).join('/')
        if (relative.length > 500 || /[\p{C}:]/u.test(relative)) continue
        entries.push({ file, path: relative, mtime: info.mtimeMs, bytes: info.size, kind: path.extname(file).slice(1).toLowerCase() || 'file',
          state: TEXT.test(file) || OFFICE.test(file) || OCR.test(file) ? 'not-read' : 'unsupported' })
      }
    }
    await walk(root)
    if (limited || entries.length > MAX_REVIEW_FILES) throw new ProjectContextError('The project-folder inventory is incomplete (scan deadline, nesting or 5000-file safety limit). No paid analysis was started.')
    const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0, 40)
    const rank = (entry: Entry) => words.reduce((n, word) => n + (entry.path.toLowerCase().includes(word) ? 5 : 0), 0)
      + (/переписк|\bchat\b|correspondence/iu.test(query) && /messages?[^/]*\.html?$/iu.test(entry.path) ? 10 : 0)
      - (entry.path.startsWith('Board/') && !/\bboard\b|снимок|холст/iu.test(query) ? 5 : 0)
    entries.sort((a, b) => rank(b) - rank(a) || Number(TEXT.test(b.file)) - Number(TEXT.test(a.file)) || b.mtime - a.mtime || a.path.localeCompare(b.path))
    const mediaEntries = entries.filter(entry => NATIVE.test(entry.file))
    const media: FolderMedia[] = []
    let completed = entries.filter(entry => entry.state === 'unsupported' && !NATIVE.test(entry.file)).length
    const report = () => progress?.({ phase: 'reading', completed, total: entries.length })
    report()
    // A folder of long videos must not hold the request: the rest go without a list.
    const cutsDeadline = Date.now() + 60_000
    for (const entry of mediaEntries) {
      if (this.disposed) throw new ProjectContextError('Project-folder preparation stopped. Send again to retry.')
      if (entry.bytes < 1 || entry.bytes > MAX_MEDIA_FILE_BYTES) { entry.state = 'too-large'; completed++; report(); continue }
      let cached = this.mediaCache.get(entry.file)
      if (cached?.media.path !== entry.path) cached = undefined
      if (cached && !await touchPrivateFolderMedia(cached.media.ref)) cached = undefined
      if (!cached || cached.size !== entry.bytes || cached.mtime !== entry.mtime) {
        const prepared = entry.bytes > 64 * 1024
          ? await registerPrivateFolderMedia(root, entry.file, mimeForExt(entry.kind))
          : await this.stableRead(root, entry.file, MAX_MEDIA_FILE_BYTES).then(async bytes => ({ ref: await snapshotFolderMedia(bytes, mimeForExt(entry.kind)), checksum: hash(bytes), bytes: bytes.length }))
        if (prepared.bytes !== entry.bytes) throw new ProjectContextError('A project file changed during preparation. Send again to refresh the sources and price.')
        const kind = nativeKind(entry.file)
        const cuts = kind === 'video' && Date.now() < cutsDeadline ? await this.measureCuts(entry.file) : undefined
        cached = { size: entry.bytes, mtime: entry.mtime, media: { path: entry.path, kind, ...prepared, ...(cuts ? { cuts } : {}) } }
        this.mediaCache.set(entry.file, cached)
        while (this.mediaCache.size > MAX_REVIEW_FILES) this.mediaCache.delete(this.mediaCache.keys().next().value!)
      }
      media.push(cached.media); entry.state = 'media-ready'
      completed++; report()
    }
    const indexed: Indexed[] = []
    const presentationFiles: FolderFile[] = []
    let retrievalBytes = 0, indexedFiles = 0
    let documents: WorkspaceDocument[] | undefined
    for (const entry of entries) {
      if (this.disposed) throw new ProjectContextError('Project-folder preparation stopped. Send again to retry.')
      if (NATIVE.test(entry.file)) continue
      if (entry.state === 'unsupported') continue
      const isPresentation = /\.pptx$/iu.test(entry.file)
      const limit = isPresentation ? MAX_PRESENTATION_BYTES : OCR.test(entry.file) || OFFICE.test(entry.file) ? 32 * 1024 * 1024 : 4 * 1024 * 1024
      if (entry.bytes > limit) { entry.state = 'too-large'; completed++; report(); continue }
      try {
        let cached = this.cache.get(entry.file)
        if (isPresentation && cached?.sourcePath !== entry.path) cached = undefined
        if (cached?.media && !(await Promise.all(cached.media.map(file => touchPrivateFolderMedia(file.ref)))).every(Boolean)) cached = undefined
        if (!cached || cached.size !== entry.bytes || cached.mtime !== entry.mtime) {
          const bytes = await this.stableRead(root, entry.file, limit)
          const checksum = hash(bytes)
          let text: string
          let presentation: Awaited<ReturnType<typeof prepareFolderPresentation>> | undefined
          if (isPresentation) {
            presentation = await prepareFolderPresentation(bytes, entry.path, path.join(this.cacheRoot, 'presentations'), undefined, this.presentationAbort.signal)
            text = presentation.text
          } else if (OCR.test(entry.file)) {
            this.starting ??= this.documents.start()
            await this.starting
            documents ??= await this.documents.list(key)
            let document = documents.find(item => item.checksum === checksum)
            if (!document) { document = await this.documents.add(key, 'device-folder', entry.path, bytes); documents.push(document) }
            const waitingUntil = Date.now() + 10 * 60_000
            while (!this.disposed && document.state !== 'ready' && document.state !== 'error' && Date.now() < waitingUntil) {
              await new Promise(resolve => setTimeout(resolve, 250))
              document = await this.documents.get(key, document.id)
              report()
            }
            if (this.disposed) throw new ProjectContextError('Project-folder preparation stopped. Send again to retry.')
            if (document.state !== 'ready') { entry.state = document.state === 'error' ? 'unreadable' : 'processing'; continue }
            text = await fs.readFile(path.join(this.cacheRoot, 'text', key, `${document.id}.txt`), 'utf8')
          } else text = OFFICE.test(entry.file) ? officeText(bytes) : /\.(?:html?|xml|svg)$/iu.test(entry.file) ? markupText(decodeFolderText(bytes)) : decodeFolderText(bytes)
          if (text.length > MAX_DOCUMENT_TEXT_CHARS) { entry.state = 'too-large'; continue }
          cached = { size: entry.bytes, mtime: entry.mtime, text: redactFolderCredentials(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, ' '), checksum, sourcePath: entry.path,
            ...(presentation ? { media: presentation.media, files: presentation.files } : {}) }
          this.cache.set(entry.file, cached)
          while (this.cache.size > 300 || [...this.cache.values()].reduce((n, item) => n + item.text.length, 0) > 16_000_000
            || [...this.cache.values()].reduce((n, item) => n + (item.media?.length ?? 0), 0) > MAX_REVIEW_FILES) this.cache.delete(this.cache.keys().next().value!)
        }
        if (entries.length + presentationFiles.length + (cached.files?.length ?? 0) > MAX_REVIEW_FILES) throw new ProjectContextError('Project-folder inventory including presentation media exceeds 5000 entries. No paid analysis was started.')
        media.push(...cached.media ?? []); presentationFiles.push(...cached.files ?? [])
        entry.state = 'indexed'; indexedFiles++
        // Count the text, not the file: a 77 MB deck is mostly pictures around 20 KB of brief.
        if (retrievalBytes + cached.text.length <= 32 * 1024 * 1024) {
          indexed.push({ entry, text: cached.text, checksum: cached.checksum }); retrievalBytes += cached.text.length
        }
        if (cached.text.trim() && ownExports.get(entry.path) !== cached.checksum) {
          let prepared = this.mediaCache.get(entry.file)
          if (!prepared || prepared.media.path !== entry.path || prepared.size !== entry.bytes || prepared.mtime !== entry.mtime || !await touchPrivateFolderMedia(prepared.media.ref)) {
            const textBytes = Buffer.from(cached.text, 'utf8')
            prepared = { size: entry.bytes, mtime: entry.mtime, media: { path: entry.path, kind: 'text', ref: await snapshotFolderMedia(textBytes, 'text/plain'), bytes: textBytes.length, checksum: hash(textBytes), textLength: cached.text.length } }
            this.mediaCache.set(entry.file, prepared)
            while (this.mediaCache.size > MAX_REVIEW_FILES) this.mediaCache.delete(this.mediaCache.keys().next().value!)
          }
          media.push(prepared.media)
        }
      } catch (error) {
        if (this.disposed) throw new ProjectContextError('Project-folder preparation stopped. Send again to retry.')
        if (error instanceof ProjectContextError) throw error
        if (error instanceof Error && error.message.startsWith('Private project-media cache is full')) throw new ProjectContextError(error.message)
        entry.state = 'unreadable'
      }
      finally { completed++; report() }
    }
    const candidates: Array<{ chunk: FolderChunk; score: number }> = []
    for (const item of indexed) for (let start = 0; start < item.text.length; start += 1600) {
      const text = item.text.slice(start, start + 1600), lower = text.toLowerCase()
      const score = rank(item.entry) + words.reduce((n, word) => n + (lower.includes(word) ? 1 : 0), 0)
        + (asksProjectFolder(query) ? (start === 0 ? 0.5 : 0.05) : 0)
        + (/переписк|\bchat\b|correspondence/iu.test(query) && start + 1600 >= item.text.length ? 1 : 0)
      if (score <= 0) continue
      candidates.push({ score, chunk: { id: `file_${hash(item.entry.path).slice(0, 40)}`, path: item.entry.path,
        checksum: item.checksum, revision: Math.max(1, Math.floor(item.entry.mtime)), start, text } })
    }
    candidates.sort((a, b) => b.score - a.score || a.chunk.path.localeCompare(b.chunk.path) || a.chunk.start - b.chunk.start)
    const first: typeof candidates = [], rest: typeof candidates = [], seen = new Set<string>()
    for (const candidate of candidates) { (seen.has(candidate.chunk.id) ? rest : first).push(candidate); seen.add(candidate.chunk.id) }
    const chunks: FolderChunk[] = []
    let chars = 0
    const own = (candidate: typeof candidates[number]) => ownExports.get(candidate.chunk.path) === candidate.chunk.checksum
    const documentsFirst = [first, rest].flatMap(group => group.filter(candidate => !own(candidate))).concat([first, rest].flatMap(group => group.filter(own)))
    for (const candidate of documentsFirst) {
      if (chunks.length >= 24 || chars + candidate.chunk.text.length > MAX_FOLDER_TEXT) continue
      chunks.push(candidate.chunk); chars += candidate.chunk.text.length
    }
    const included = new Set([...chunks.map(chunk => chunk.path), ...media.map(file => file.path)])
    const files = [...entries.filter(entry => included.has(entry.path)), ...entries.filter(entry => !included.has(entry.path)), ...presentationFiles]
      .map(({ path: relative, kind, state, bytes }) => ({ path: relative, kind, state, bytes }))
    return { version: 1, totalFiles: files.length, indexedFiles, truncated: limited, files, chunks, ...(media.length ? { media } : {}) }
  }
}
