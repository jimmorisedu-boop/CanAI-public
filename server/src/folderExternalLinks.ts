import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { config } from './config.js'
import { extForMime } from './mediaTypes.js'
import { PortableMediaTools } from './portableMediaTools.js'
import type { ResolvedExternalLink } from './projectFolderPresentation.js'
import { openSafeRemote, type SafeRemoteInit, type SafeRemoteResponse } from './safeRemote.js'
import { terminateProcessTree } from './terminateProcessTree.js'
import { CANAI_EXTERNAL_REL_DIR, CANAI_FOLDER_DIR } from './workspaceFolderLayout.js'

export const MAX_EXTERNAL_FILE_BYTES = 128 * 1024 * 1024
export const MAX_EXTERNAL_TOTAL_BYTES = 512 * 1024 * 1024
export const MAX_EXTERNAL_FOLDER_FILES = 50
const EXTERNAL_DIR = CANAI_EXTERNAL_REL_DIR
const DEFAULT_USER_AGENT = 'Mozilla/5.0'
const RESERVED_WINDOWS_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu

const SAFE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'tif', 'tiff', 'svg',
  'mp4', 'mov', 'webm', 'mkv',
  'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac',
  'pdf', 'pptx', 'docx', 'xlsx', 'txt', 'md', 'csv', 'json', 'rtf', 'srt', 'vtt',
])

const UNSAFE_EXTENSIONS = new Set([
  'exe', 'bat', 'cmd', 'ps1', 'sh', 'bash', 'msi', 'dll', 'sys',
  'js', 'mjs', 'cjs', 'ts', 'vbs', 'vbe', 'jse', 'wsf', 'wsh',
  'scr', 'com', 'pif', 'lnk', 'jar', 'app', 'dmg', 'pkg', 'deb', 'rpm',
])

const EXTRA_MIME_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'pptx',
  'application/msword': 'docx',
  'application/vnd.ms-excel': 'xlsx',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/vtt': 'vtt',
  'application/x-subrip': 'srt',
  'application/json': 'json',
  'image/tiff': 'tiff',
  'video/x-matroska': 'mkv',
}

export interface FolderExternalLinkDownloadResult {
  id: string
  label: string
  host: string
  status: 'downloaded' | 'partial' | 'skipped' | 'error'
  savedFiles: string[]
  skippedFiles?: string[]
  error?: string
}

export interface ExternalLinkDownloadDeps {
  openRemote?: (url: string | URL, init?: SafeRemoteInit) => Promise<SafeRemoteResponse>
  downloadVideo?: (url: string, targetDir: string, label: string, signal?: AbortSignal) => Promise<string[]>
  signal?: AbortSignal
}

const defaultTools = new PortableMediaTools({ toolsDir: config.mediaToolsDir })

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return Boolean(rel) && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, n) => { const code = Number(n); return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '' })
    .replace(/&#x([0-9a-f]+);/giu, (_, n) => { const code = Number.parseInt(n, 16); return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '' })
}

function repairLatin1Utf8(raw: string): string {
  if (/[\u0100-\uffff]/u.test(raw) || !/[\u0080-\u00ff]/u.test(raw)) return raw
  const decoded = Buffer.from(raw, 'latin1').toString('utf8')
  return decoded.includes('\ufffd') ? raw : decoded
}

export function parseContentDispositionFilename(header: string | null | undefined): string | undefined {
  if (!header) return undefined
  const extMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/u.exec(header)
  if (extMatch?.[1]) {
    try { return decodeURIComponent(extMatch[1].trim().replace(/^["']|["']$/gu, '')) } catch { /* fall back */ }
  }
  const plainMatch = /filename\s*=\s*"((?:\\.|[^"\\])*)"|filename\s*=\s*([^;\r\n]+)/iu.exec(header)
  const raw = (plainMatch?.[1] ?? plainMatch?.[2] ?? '').trim().replace(/\\(.)/gu, '$1')
  return raw ? repairLatin1Utf8(raw) : undefined
}

function extensionForMime(contentType: string | null | undefined): string | undefined {
  const mime = (contentType ?? '').split(';')[0]!.trim().toLowerCase()
  if (!mime) return undefined
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (EXTRA_MIME_EXT[mime]) return EXTRA_MIME_EXT[mime]
  const mediaExt = extForMime(mime)
  return mediaExt !== 'bin' ? mediaExt : undefined
}

export function sanitizeDownloadFilename(rawName: string | undefined, fallbackLabel: string, contentType?: string | null): string {
  const mimeExt = extensionForMime(contentType)
  if (mimeExt === 'html') throw new Error('External link returned a web page instead of a downloadable file')

  const baseCandidate = (rawName || fallbackLabel || 'download')
    .replace(/[/\\:*?"<>|\p{C}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/gu, '')
  const rawExtMatch = /\.([A-Za-z0-9]{1,12})$/u.exec(baseCandidate)
  const candidateExt = rawExtMatch?.[1]?.toLowerCase()
  if (candidateExt && UNSAFE_EXTENSIONS.has(candidateExt)) {
    throw new Error(`Refused unsafe external file type (.${candidateExt})`)
  }
  const ext = candidateExt && SAFE_EXTENSIONS.has(candidateExt)
    ? candidateExt
    : mimeExt && SAFE_EXTENSIONS.has(mimeExt)
      ? mimeExt
      : undefined
  if (!ext) {
    throw new Error(candidateExt ? `Unsupported external file type (.${candidateExt})` : 'Unsupported or unknown external file type')
  }
  let stem = rawExtMatch && candidateExt === ext
    ? baseCandidate.slice(0, -ext.length - 1).trim().replace(/^[.\s]+|[.\s]+$/gu, '')
    : baseCandidate
  if (!stem || RESERVED_WINDOWS_NAME.test(stem)) stem = `file_${createHash('sha256').update(baseCandidate || fallbackLabel).digest('hex').slice(0, 8)}`
  const maxStem = Math.max(8, 160 - ext.length - 1)
  if (stem.length > maxStem) stem = stem.slice(0, maxStem).trim()
  return `${stem}.${ext}`
}

function sanitizeSegment(raw: string, fallback = 'Folder'): string {
  const cleaned = raw
    .replace(/[/\\:*?"<>|\p{C}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/gu, '')
    .slice(0, 80)
  if (!cleaned || RESERVED_WINDOWS_NAME.test(cleaned)) return fallback
  return cleaned
}

async function ensureSafeDir(folderRoot: string, segments: readonly string[]): Promise<string> {
  const realRoot = await fs.realpath(folderRoot)
  let current = realRoot
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || /[/\\:\p{C}]/u.test(segment)) throw new Error('Invalid external folder segment')
    current = path.join(current, segment)
    const before = await fs.lstat(current).catch(err => (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : Promise.reject(err))
    if (before?.isSymbolicLink()) throw new Error('Symlinks are not allowed in project external folder')
    await fs.mkdir(current, { recursive: true })
    const after = await fs.lstat(current)
    const resolved = await fs.realpath(current)
    if (after.isSymbolicLink() || !after.isDirectory() || !insideRoot(realRoot, resolved) || !samePath(resolved, current)) {
      throw new Error('Unsafe project external folder path')
    }
  }
  return current
}

async function fileSha256(filePath: string): Promise<{ size: number; sha256: string } | null> {
  const info = await fs.lstat(filePath).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isFile()) return null
  const data = await fs.readFile(filePath)
  return { size: info.size, sha256: createHash('sha256').update(data).digest('hex') }
}

async function resolveNonClobberTarget(targetDir: string, fileName: string, tmpSize: number, tmpHash: string): Promise<{ kind: 'skip' | 'write'; destPath: string }> {
  const ext = path.extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  for (let suffix = 1; suffix <= 200; suffix++) {
    const candidateName = suffix === 1 ? fileName : `${stem} (${suffix})${ext}`
    const candidate = path.join(targetDir, candidateName)
    const existing = await fs.lstat(candidate).catch(err => (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : Promise.reject(err))
    if (!existing) return { kind: 'write', destPath: candidate }
    if (existing.isSymbolicLink() || !existing.isFile()) continue
    if (existing.size === tmpSize) {
      const hashInfo = await fileSha256(candidate)
      if (hashInfo && hashInfo.size === tmpSize && hashInfo.sha256 === tmpHash) {
        return { kind: 'skip', destPath: candidate }
      }
    }
  }
  throw new Error('Too many duplicate external files with the same name')
}

interface DownloadBudget { remainingBytes: number }

async function saveResponseToDir(
  folderRoot: string,
  targetDir: string,
  response: Response,
  fallbackName: string,
  budget: DownloadBudget,
  signal?: AbortSignal,
): Promise<{ savedPath?: string; skippedPath?: string; bytes: number }> {
  if (!response.ok) throw new Error(`External server returned HTTP ${response.status}`)
  if (!response.body) throw new Error('External server returned an empty body')

  const declared = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > MAX_EXTERNAL_FILE_BYTES) {
    await response.body.cancel().catch(() => {})
    throw new Error('External file exceeds 128 MB limit')
  }
  if (Number.isFinite(declared) && declared > budget.remainingBytes) {
    await response.body.cancel().catch(() => {})
    throw new Error('Total external download exceeds 512 MB limit')
  }

  const cdName = parseContentDispositionFilename(response.headers.get('content-disposition'))
  const ct = response.headers.get('content-type')
  const fileName = sanitizeDownloadFilename(cdName, fallbackName, ct)
  const tmpPath = path.join(targetDir, `.canai-dl-${randomUUID()}.tmp`)
  const hasher = createHash('sha256')
  let received = 0
  const maxForFile = Math.min(MAX_EXTERNAL_FILE_BYTES, budget.remainingBytes)
  const checker = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      if (received > maxForFile) {
        callback(new Error(received > MAX_EXTERNAL_FILE_BYTES ? 'External file exceeds 128 MB limit' : 'Total external download exceeds 512 MB limit'))
        return
      }
      hasher.update(chunk)
      callback(null, chunk)
    },
  })

  try {
    const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)
    await pipeline(body, checker, createWriteStream(tmpPath), { signal })
    if (received === 0) throw new Error('External server returned an empty file')
    const digest = hasher.digest('hex')
    const target = await resolveNonClobberTarget(targetDir, fileName, received, digest)
    if (target.kind === 'skip') {
      await fs.unlink(tmpPath).catch(() => {})
      return { skippedPath: path.relative(folderRoot, target.destPath).split(path.sep).join('/'), bytes: 0 }
    }
    await fs.rename(tmpPath, target.destPath)
    budget.remainingBytes = Math.max(0, budget.remainingBytes - received)
    return { savedPath: path.relative(folderRoot, target.destPath).split(path.sep).join('/'), bytes: received }
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {})
    throw error
  }
}

function normalizeUrlForDownload(rawUrl: string): URL {
  const parsed = new URL(rawUrl)
  const host = parsed.hostname.toLowerCase()
  if (parsed.protocol === 'http:' && (host === 'drive.google.com' || host === 'docs.google.com' || host.endsWith('.googleusercontent.com'))) {
    parsed.protocol = 'https:'
  }
  return parsed
}

function googleDriveFileId(url: URL): string | undefined {
  const host = url.hostname.toLowerCase()
  if (host === 'drive.google.com') {
    const match = /^\/file\/d\/([A-Za-z0-9_-]{10,})/u.exec(url.pathname)
    if (match?.[1]) return match[1]
    if (url.pathname === '/open' || url.pathname === '/uc') {
      const id = url.searchParams.get('id')
      if (id && /^[A-Za-z0-9_-]{10,}$/u.test(id)) return id
    }
  }
  if (host === 'drive.usercontent.google.com' && url.pathname === '/download') {
    const id = url.searchParams.get('id')
    if (id && /^[A-Za-z0-9_-]{10,}$/u.test(id)) return id
  }
  return undefined
}

function googleDriveFolderId(url: URL): string | undefined {
  if (url.hostname.toLowerCase() !== 'drive.google.com') return undefined
  const match = /^\/drive(?:\/u\/\d+)?\/folders\/([A-Za-z0-9_-]{10,})/u.exec(url.pathname)
  return match?.[1]
}

function googleDocExportUrl(url: URL): { url: string; fallbackName: string } | undefined {
  if (url.hostname.toLowerCase() !== 'docs.google.com') return undefined
  const match = /^\/(presentation|document|spreadsheets)\/d\/([A-Za-z0-9_-]{10,})/u.exec(url.pathname)
  if (!match) return undefined
  const ext = match[1] === 'presentation' ? 'pptx' : match[1] === 'document' ? 'docx' : 'xlsx'
  return {
    url: `https://docs.google.com/${match[1]}/d/${match[2]}/export?format=${ext}`,
    fallbackName: `document.${ext}`,
  }
}

function parseYandexDiskTarget(url: URL): { publicKey: string; path?: string; fallbackName?: string } | undefined {
  const host = url.hostname.toLowerCase()
  if (host === 'docs.yandex.ru') {
    const rawParam = url.searchParams.get('url') ?? ''
    if (!rawParam.startsWith('ya-disk-public://')) return undefined
    const inner = rawParam.slice('ya-disk-public://'.length)
    const sep = inner.indexOf(':/')
    const publicKey = (sep >= 0 ? inner.slice(0, sep) : inner).replace(/ /gu, '+')
    const filePath = sep >= 0 ? inner.slice(sep + 1) : undefined
    const nameParam = url.searchParams.get('name') ?? undefined
    return { publicKey, ...(filePath ? { path: filePath } : {}), ...(nameParam ? { fallbackName: nameParam } : {}) }
  }
  if (host === 'disk.yandex.ru' || host === 'disk.yandex.com' || host === 'yadi.sk') {
    return { publicKey: url.toString() }
  }
  return undefined
}

function isVideoPlatformUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return /(?:^|\.)(?:youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|instagram\.com)$/u.test(host)
}

async function readBoundedText(response: Response, maxBytes = 256 * 1024): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      received += next.value.byteLength
      if (received > maxBytes) {
        chunks.push(next.value.subarray(0, next.value.byteLength - (received - maxBytes)))
        break
      }
      chunks.push(next.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')
}

function parseGoogleDriveConfirmForm(html: string): string | undefined {
  const formMatch = /<form[^>]+(?:id="download-form"|action="https:\/\/drive\.usercontent\.google\.com\/download")[^>]*>([\s\S]*?)<\/form>/iu.exec(html)
  if (!formMatch) return undefined
  const actionMatch = /action="([^"]+)"/iu.exec(formMatch[0])
  const action = decodeHtmlEntities(actionMatch?.[1] ?? 'https://drive.usercontent.google.com/download')
  const url = new URL(action)
  for (const input of formMatch[1]!.matchAll(/<input\b([^>]+)>/giu)) {
    const attrs = input[1]!
    const type = (/type="([^"]+)"/iu.exec(attrs)?.[1] ?? 'text').toLowerCase()
    if (type !== 'hidden') continue
    const name = /name="([^"]+)"/iu.exec(attrs)?.[1]
    const value = /value="([^"]*)"/iu.exec(attrs)?.[1]
    if (name && value !== undefined) url.searchParams.set(decodeHtmlEntities(name), decodeHtmlEntities(value))
  }
  return url.toString()
}

function looksLikeGoogleAuthHtml(html: string, finalUrl: URL): boolean {
  if (finalUrl.hostname.toLowerCase() === 'accounts.google.com') return true
  return /ServiceLogin|accounts\.google\.com|Request access|You need access|Запросить доступ|Нет доступа/iu.test(html)
}

async function fetchGoogleDriveFile(
  fileId: string,
  openRemote: NonNullable<ExternalLinkDownloadDeps['openRemote']>,
  signal?: AbortSignal,
): Promise<Response> {
  const directUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`
  const first = await openRemote(directUrl, { method: 'GET', headers: { 'User-Agent': DEFAULT_USER_AGENT }, signal })
  const ct = (first.response.headers.get('content-type') ?? '').toLowerCase()
  if (!ct.includes('text/html')) return first.response
  const html = await readBoundedText(first.response)
  const confirmUrl = parseGoogleDriveConfirmForm(html)
  if (confirmUrl) {
    const second = await openRemote(confirmUrl, { method: 'GET', headers: { 'User-Agent': DEFAULT_USER_AGENT }, signal })
    const secondCt = (second.response.headers.get('content-type') ?? '').toLowerCase()
    if (!secondCt.includes('text/html')) return second.response
    const secondHtml = await readBoundedText(second.response)
    if (looksLikeGoogleAuthHtml(secondHtml, second.finalUrl)) {
      throw new Error('Google Drive file requires sign-in or public link access')
    }
    throw new Error('Google Drive did not return a downloadable file')
  }
  if (looksLikeGoogleAuthHtml(html, first.finalUrl)) {
    throw new Error('Google Drive file requires sign-in or public link access')
  }
  throw new Error('Google Drive did not return a downloadable file')
}

export function parseEmbeddedGoogleDriveFolderEntries(html: string): Array<{ id: string; name: string }> {
  const entries: Array<{ id: string; name: string }> = []
  const seen = new Set<string>()
  const anchorRe = /<a[^>]+href="https:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})\/[^"]*"[^>]*>[\s\S]*?<div[^>]+class="[^"]*flip-entry-title[^"]*"[^>]*>([^<]+)<\/div>/giu
  for (const match of html.matchAll(anchorRe)) {
    const id = match[1]!
    const name = decodeHtmlEntities(match[2]!).trim()
    if (!seen.has(id)) {
      seen.add(id)
      entries.push({ id, name: name || `${id}` })
    }
  }
  if (entries.length) return entries
  for (const match of html.matchAll(/https:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})\//gu)) {
    const id = match[1]!
    if (!seen.has(id)) {
      seen.add(id)
      entries.push({ id, name: id })
    }
  }
  return entries
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const current = cursor++
      await worker(items[current]!)
    }
  })
  await Promise.all(runners)
}

async function defaultDownloadVideo(url: string, targetDir: string, _label: string, signal?: AbortSignal): Promise<string[]> {
  let executable: string
  try {
    executable = await defaultTools.locate('yt-dlp')
  } catch {
    throw new Error('Install portable media tools (yt-dlp) in Settings to download streaming video links')
  }
  const before = new Set(await fs.readdir(targetDir).catch(() => []))
  await new Promise<void>((resolve, reject) => {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--restrict-filenames',
      '--max-filesize', `${MAX_EXTERNAL_FILE_BYTES}`,
      '-o', path.join(targetDir, '%(title).80B [%(id)s].%(ext)s'),
      url,
    ]
    const child = spawn(executable, args, { windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString('utf8') })
    const abort = () => { void terminateProcessTree(child).finally(() => reject(new Error('Download cancelled'))) }
    if (signal?.aborted) { abort(); return }
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => { void terminateProcessTree(child).finally(() => reject(new Error('Video link download timed out'))) }, 180_000)
    timer.unref()
    child.once('error', err => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(err) })
    child.once('exit', code => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort)
      if (code === 0) resolve()
      else reject(new Error(stderr.trim().split('\n').at(-1) || `yt-dlp exited with code ${code ?? 'unknown'}`))
    })
  })
  const after = await fs.readdir(targetDir)
  return after.filter(name => !before.has(name) && !name.startsWith('.'))
}

async function downloadSingleLink(
  link: ResolvedExternalLink,
  folderRoot: string,
  externalDir: string,
  budget: DownloadBudget,
  deps: ExternalLinkDownloadDeps,
): Promise<FolderExternalLinkDownloadResult> {
  const openRemote = deps.openRemote ?? openSafeRemote
  const downloadVideo = deps.downloadVideo ?? defaultDownloadVideo
  const savedFiles: string[] = []
  const skippedFiles: string[] = []

  try {
    deps.signal?.throwIfAborted()
    const normalized = normalizeUrlForDownload(link.url)

    const driveFolderId = googleDriveFolderId(normalized)
    if (driveFolderId) {
      const listingUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(driveFolderId)}#list`
      const { response, finalUrl } = await openRemote(listingUrl, { method: 'GET', timeoutMs: 30_000, headers: { 'User-Agent': DEFAULT_USER_AGENT }, signal: deps.signal })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Could not open Google Drive folder (HTTP ${response.status})`)
      }
      const html = await readBoundedText(response, 1024 * 1024)
      if (looksLikeGoogleAuthHtml(html, finalUrl)) throw new Error('Google Drive folder requires sign-in or public link access')
      const entries = parseEmbeddedGoogleDriveFolderEntries(html)
      if (!entries.length) throw new Error('Google Drive folder has no downloadable files or is unavailable without sign-in')
      const subDirName = sanitizeSegment(link.label, `drive-${driveFolderId.slice(0, 8)}`)
      const subDir = await ensureSafeDir(folderRoot, [CANAI_FOLDER_DIR, 'External', subDirName])
      const limitedEntries = entries.slice(0, MAX_EXTERNAL_FOLDER_FILES)
      const errors: string[] = []
      await runPool(limitedEntries, 3, async entry => {
        try {
          const resp = await fetchGoogleDriveFile(entry.id, openRemote, deps.signal)
          const saved = await saveResponseToDir(folderRoot, subDir, resp, entry.name, budget, deps.signal)
          if (saved.savedPath) savedFiles.push(saved.savedPath)
          if (saved.skippedPath) skippedFiles.push(saved.skippedPath)
        } catch (err) {
          errors.push(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      if (!savedFiles.length && !skippedFiles.length) {
        throw new Error(errors[0] || 'Could not download files from Google Drive folder')
      }
      const overflowNote = entries.length > MAX_EXTERNAL_FOLDER_FILES ? `Downloaded first ${MAX_EXTERNAL_FOLDER_FILES} of ${entries.length} files.` : undefined
      const partialErr = [overflowNote, errors[0]].filter(Boolean).join(' ')
      return {
        id: link.id,
        label: link.label,
        host: link.host,
        status: errors.length || entries.length > MAX_EXTERNAL_FOLDER_FILES ? 'partial' : savedFiles.length ? 'downloaded' : 'skipped',
        savedFiles,
        ...(skippedFiles.length ? { skippedFiles } : {}),
        ...(partialErr ? { error: partialErr } : {}),
      }
    }

    const driveFileId = googleDriveFileId(normalized)
    if (driveFileId) {
      const resp = await fetchGoogleDriveFile(driveFileId, openRemote, deps.signal)
      const saved = await saveResponseToDir(folderRoot, externalDir, resp, link.label, budget, deps.signal)
      if (saved.savedPath) savedFiles.push(saved.savedPath)
      if (saved.skippedPath) skippedFiles.push(saved.skippedPath)
      return {
        id: link.id, label: link.label, host: link.host,
        status: savedFiles.length ? 'downloaded' : 'skipped',
        savedFiles, ...(skippedFiles.length ? { skippedFiles } : {}),
      }
    }

    const googleExport = googleDocExportUrl(normalized)
    if (googleExport) {
      const { response, finalUrl } = await openRemote(googleExport.url, { method: 'GET', headers: { 'User-Agent': DEFAULT_USER_AGENT }, signal: deps.signal })
      if ((response.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
        const html = await readBoundedText(response)
        if (looksLikeGoogleAuthHtml(html, finalUrl)) throw new Error('Google document requires sign-in or public link access')
        throw new Error('Could not export Google document')
      }
      const saved = await saveResponseToDir(folderRoot, externalDir, response, googleExport.fallbackName, budget, deps.signal)
      if (saved.savedPath) savedFiles.push(saved.savedPath)
      if (saved.skippedPath) skippedFiles.push(saved.skippedPath)
      return {
        id: link.id, label: link.label, host: link.host,
        status: savedFiles.length ? 'downloaded' : 'skipped',
        savedFiles, ...(skippedFiles.length ? { skippedFiles } : {}),
      }
    }

    const yandex = parseYandexDiskTarget(normalized)
    if (yandex) {
      const apiUrl = new URL('https://cloud-api.yandex.net/v1/disk/public/resources/download')
      apiUrl.searchParams.set('public_key', yandex.publicKey)
      if (yandex.path) apiUrl.searchParams.set('path', yandex.path)
      const apiResp = await openRemote(apiUrl, { method: 'GET', timeoutMs: 25_000, headers: { 'User-Agent': DEFAULT_USER_AGENT }, signal: deps.signal })
      const apiText = await readBoundedText(apiResp.response, 64 * 1024)
      if (!apiResp.response.ok) {
        throw new Error(`Yandex Disk returned HTTP ${apiResp.response.status}`)
      }
      const payload = JSON.parse(apiText) as { href?: unknown }
      if (typeof payload.href !== 'string' || !payload.href.startsWith('https://')) {
        throw new Error('Yandex Disk did not return a download URL')
      }
      const dlResp = await openRemote(payload.href, { method: 'GET', headers: { 'User-Agent': DEFAULT_USER_AGENT }, signal: deps.signal })
      const saved = await saveResponseToDir(folderRoot, externalDir, dlResp.response, yandex.fallbackName || link.label, budget, deps.signal)
      if (saved.savedPath) savedFiles.push(saved.savedPath)
      if (saved.skippedPath) skippedFiles.push(saved.skippedPath)
      return {
        id: link.id, label: link.label, host: link.host,
        status: savedFiles.length ? 'downloaded' : 'skipped',
        savedFiles, ...(skippedFiles.length ? { skippedFiles } : {}),
      }
    }

    if (isVideoPlatformUrl(normalized)) {
      const createdNames = await downloadVideo(normalized.toString(), externalDir, link.label, deps.signal)
      for (const name of createdNames) {
        const ext = path.extname(name).slice(1).toLowerCase()
        if (!SAFE_EXTENSIONS.has(ext)) {
          await fs.unlink(path.join(externalDir, name)).catch(() => {})
          continue
        }
        const info = await fs.lstat(path.join(externalDir, name)).catch(() => null)
        if (!info || info.isSymbolicLink() || !info.isFile() || info.size > MAX_EXTERNAL_FILE_BYTES) {
          await fs.unlink(path.join(externalDir, name)).catch(() => {})
          continue
        }
        savedFiles.push(`${EXTERNAL_DIR}/${name}`)
      }
      if (!savedFiles.length) throw new Error('No downloadable media file produced')
      return { id: link.id, label: link.label, host: link.host, status: 'downloaded', savedFiles }
    }

    const { response } = await openRemote(normalized, { method: 'GET', headers: { 'User-Agent': DEFAULT_USER_AGENT }, signal: deps.signal })
    const saved = await saveResponseToDir(folderRoot, externalDir, response, link.label, budget, deps.signal)
    if (saved.savedPath) savedFiles.push(saved.savedPath)
    if (saved.skippedPath) skippedFiles.push(saved.skippedPath)
    return {
      id: link.id, label: link.label, host: link.host,
      status: savedFiles.length ? 'downloaded' : 'skipped',
      savedFiles, ...(skippedFiles.length ? { skippedFiles } : {}),
    }
  } catch (error) {
    return {
      id: link.id,
      label: link.label,
      host: link.host,
      status: 'error',
      savedFiles,
      ...(skippedFiles.length ? { skippedFiles } : {}),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function downloadExternalLinksToFolder(input: {
  folderRoot: string
  links: readonly ResolvedExternalLink[]
  deps?: ExternalLinkDownloadDeps
}): Promise<FolderExternalLinkDownloadResult[]> {
  if (!input.links.length) return []
  const realRoot = await fs.realpath(input.folderRoot)
  const externalDir = await ensureSafeDir(realRoot, [CANAI_FOLDER_DIR, 'External'])
  const budget: DownloadBudget = { remainingBytes: MAX_EXTERNAL_TOTAL_BYTES }
  const results: FolderExternalLinkDownloadResult[] = []
  for (const link of input.links) {
    results.push(await downloadSingleLink(link, realRoot, externalDir, budget, input.deps ?? {}))
  }
  return results
}
