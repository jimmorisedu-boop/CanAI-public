import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { config } from './config.js'
import { MAX_MEDIA_FILE_BYTES } from '../../packages/project-context/media.js'
import { inspectPrivateFolderSource, readPrivateFolderSource, type PrivateFolderSource } from './privateFolderSource.js'

const root = path.join(path.dirname(config.projectFile), 'private-folder-media')
const prefix = 'private-folder-media:'
const MAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024
let writes = Promise.resolve()
let cachedBytes = 0, lastSweep = 0
/** Keep recent quotes and all durable jobs; retire only unreferenced old snapshots. */
async function cacheBytes(): Promise<number> {
  if (Date.now() - lastSweep < 60_000) return cachedBytes
  const { jobs } = await import('./jobs.js')
  const pinned = new Set(jobs.all().flatMap(job => [
    ...job.refs.map(ref => ref.src),
    ...(job.target?.kind === 'prompt-chat' ? job.target.preparation?.mediaReview?.batches.flatMap(batch => batch.files.map(file => file.ref)) ?? [] : []),
  ]))
  let total = 0
  const statIfPresent = async (file: string) => {
    try { return await fs.stat(file) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  for (const name of await fs.readdir(root)) {
    if (/^[a-f0-9]{64}\.json$/u.test(name) && !pinned.has(prefix + name.slice(0, -5))) {
      const file = path.join(root, name), info = await statIfPresent(file)
      if (!info) continue
      if (Date.now() - info.mtimeMs > 7 * 86400_000) {
        const metadata = JSON.parse(await fs.readFile(file, 'utf8')) as { source?: unknown }
        if (metadata.source) await fs.rm(file)
      }
    }
    if (!/^[a-f0-9]{64}\.bin$/u.test(name)) continue
    const file = path.join(root, name), info = await statIfPresent(file)
    if (!info) continue
    if (!pinned.has(prefix + name.slice(0, -4)) && Date.now() - info.mtimeMs > 7 * 86400_000) {
      await fs.rm(file)
      await fs.rm(path.join(root, name.replace(/\.bin$/u, '.json')), { force: true })
    } else total += info.size
  }
  cachedBytes = total; lastSweep = Date.now()
  return total
}
export const isPrivateFolderMedia = (src: string) => src.startsWith(prefix)
/** Large originals remain in the chosen folder. The opaque private capability
 * pins their identity/checksum, never a URL or a client-provided filesystem path. */
export async function registerPrivateFolderMedia(rootPath: string, file: string, mime: string): Promise<{ ref: string; checksum: string; bytes: number }> {
  const source = await inspectPrivateFolderSource(rootPath, file)
  const id = randomBytes(32).toString('hex')
  await fs.mkdir(root, { recursive: true })
  await cacheBytes()
  await fs.writeFile(path.join(root, `${id}.json`), JSON.stringify({ mime, bytes: source.bytes, checksum: source.checksum, source }), { flag: 'wx', mode: 0o600 })
  return { ref: prefix + id, checksum: source.checksum, bytes: source.bytes }
}
/** Opaque server-only capability. Never exposed as a board asset or public URL. */
export async function snapshotFolderMedia(bytes: Buffer, mime: string): Promise<string> {
  if (!bytes.length || bytes.length > MAX_MEDIA_FILE_BYTES) throw new Error('Project media file exceeds 128 MB')
  let release!: () => void
  const prior = writes
  writes = new Promise<void>(resolve => { release = resolve })
  await prior
  try {
  await fs.mkdir(root, { recursive: true })
  if (await cacheBytes() + bytes.length > MAX_CACHE_BYTES) throw new Error('Private project-media cache is full (4 GB). Finish active analysis or remove old private cache files before retrying.')
  const id = randomBytes(32).toString('hex')
  await fs.writeFile(path.join(root, `${id}.bin`), bytes, { flag: 'wx', mode: 0o600 })
  await fs.writeFile(path.join(root, `${id}.json`), JSON.stringify({ mime, bytes: bytes.length,
    checksum: createHash('sha256').update(bytes).digest('hex') }), { flag: 'wx', mode: 0o600 })
  cachedBytes += bytes.length
  return prefix + id
  } finally { release() }
}
export async function touchPrivateFolderMedia(src: string): Promise<boolean> {
  const id = src.slice(prefix.length)
  if (!/^[a-f0-9]{64}$/u.test(id)) return false
  const now = new Date()
  try {
    const info = JSON.parse(await fs.readFile(path.join(root, `${id}.json`), 'utf8')) as { source?: unknown }
    if (!info.source) await fs.utimes(path.join(root, `${id}.bin`), now, now)
    await fs.utimes(path.join(root, `${id}.json`), now, now)
    return true
  } catch { return false }
}
export async function readPrivateFolderMedia(src: string): Promise<{ data: Buffer; mime: string }> {
  const id = src.slice(prefix.length)
  if (!isPrivateFolderMedia(src) || !/^[a-f0-9]{64}$/u.test(id)) throw new Error('Invalid private project media')
  const info = JSON.parse(await fs.readFile(path.join(root, `${id}.json`), 'utf8')) as { mime: string; bytes: number; checksum: string; source?: PrivateFolderSource }
  if (info.source && (info.source.checksum !== info.checksum || info.source.bytes !== info.bytes)) throw new Error('Invalid private project media source')
  const data = info.source ? await readPrivateFolderSource(info.source) : await fs.readFile(path.join(root, `${id}.bin`))
  if (data.length !== info.bytes || data.length > MAX_MEDIA_FILE_BYTES || createHash('sha256').update(data).digest('hex') !== info.checksum)
    throw new Error('Prepared project media changed. Prepare the request again.')
  return { data, mime: info.mime }
}
