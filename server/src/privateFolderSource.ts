import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { MAX_MEDIA_FILE_BYTES } from '../../packages/project-context/media.js'

export interface PrivateFolderSource {
  root: string; file: string; bytes: number; mtime: number; ino: number; dev: number; checksum: string
}
const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const changed = () => new Error('A quoted project file changed. Prepare and confirm the review again.')

/** A capability can name only an inspected file under the selected real root.
 * Hashing is streamed; large folders are never buffered or copied as a whole. */
async function inspect(root: string, file: string, expected?: PrivateFolderSource): Promise<{ source: PrivateFolderSource; data?: Buffer }> {
  if (!path.isAbsolute(root) || !path.isAbsolute(file)) throw changed()
  const relative = path.relative(root, file)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    || !same(await fs.realpath(root), root) || !same(await fs.realpath(file), file)) throw changed()
  const before = await fs.lstat(file)
  if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > MAX_MEDIA_FILE_BYTES) throw changed()
  if (expected && (before.size !== expected.bytes || before.mtimeMs !== expected.mtime || before.ino !== expected.ino || before.dev !== expected.dev)) throw changed()
  const handle = await fs.open(file, 'r')
  try {
    const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024)
    const data = expected ? Buffer.alloc(before.size) : undefined
    let offset = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      if (!bytesRead) break
      if (offset + bytesRead > before.size) throw changed()
      hash.update(buffer.subarray(0, bytesRead))
      if (data) buffer.copy(data, offset, 0, bytesRead)
      offset += bytesRead
    }
    const after = await fs.lstat(file), opened = await handle.stat()
    if (offset !== before.size || after.isSymbolicLink() || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || opened.ino !== before.ino || opened.dev !== before.dev || after.ino !== before.ino || after.dev !== before.dev
      || !same(await fs.realpath(root), root) || !same(await fs.realpath(file), file)) throw changed()
    const checksum = hash.digest('hex')
    if (expected && checksum !== expected.checksum) throw changed()
    return { source: { root, file, bytes: before.size, mtime: before.mtimeMs, ino: before.ino, dev: before.dev, checksum }, ...(data ? { data } : {}) }
  } finally { await handle.close() }
}
export async function inspectPrivateFolderSource(root: string, file: string): Promise<PrivateFolderSource> {
  return (await inspect(root, file)).source
}
export async function readPrivateFolderSource(source: PrivateFolderSource): Promise<Buffer> {
  return (await inspect(source.root, source.file, source)).data!
}
