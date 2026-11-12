import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { AgentToolError } from '../agents/tool-shared.js'

export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
export const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export const inside = (root: string, file: string) => file === root || file.startsWith(root + path.sep)
export function relativePath(raw: unknown, internal = false): string {
  if (typeof raw !== 'string' || !raw || raw.length > 240 || /^[\/]|^[A-Za-z]:/u.test(raw) || /[\u0000-\u001f<>:"|?*]/u.test(raw)) throw new AgentToolError('WORKSPACE_EXEC_PATH_INVALID', 'Use a relative file path inside the command workspace')
  const parts = raw.replace(/\\/gu, '/').split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || (!internal && part.startsWith('.canai-')) || /[. ]$/u.test(part) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part))) throw new AgentToolError('WORKSPACE_EXEC_PATH_INVALID', 'This command workspace path is unavailable')
  return parts.join('/')
}
export async function safePath(root: string, raw: unknown, missing = false, internal = false): Promise<string> {
  const rootInfo = await fs.lstat(root)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new AgentToolError('WORKSPACE_EXEC_LINK_BLOCKED', 'The command workspace cannot be a link')
  const relative = relativePath(raw, internal), absolute = path.resolve(root, relative)
  if (!inside(root, absolute)) throw new AgentToolError('WORKSPACE_EXEC_PATH_INVALID', 'The file is outside the command workspace')
  let current = root
  for (const part of relative.split('/')) {
    current = path.join(current, part)
    const info = await fs.lstat(current).catch(error => { if (missing && error.code === 'ENOENT') return null; throw error })
    if (!info) continue
    if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) throw new AgentToolError('WORKSPACE_EXEC_LINK_BLOCKED', 'Linked command files cannot be staged or published')
  }
  return absolute
}
export async function boundedRead(file: string, max = MAX_OUTPUT_BYTES): Promise<Buffer> {
  const info = await fs.lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1 || info.size > max) throw new AgentToolError('WORKSPACE_EXEC_FILE_INVALID', 'The command file is linked, missing or exceeds the size limit')
  const handle = await fs.open(file, 'r')
  try {
    const data = Buffer.allocUnsafe(info.size + 1)
    let offset = 0
    while (offset < data.length) { const row = await handle.read(data, offset, data.length - offset, offset); if (!row.bytesRead) break; offset += row.bytesRead }
    const after = await handle.stat()
    if (offset !== info.size || after.size !== info.size || after.nlink > 1 || !after.isFile()) throw new AgentToolError('WORKSPACE_EXEC_FILE_CHANGED', 'The command file changed while being read')
    return data.subarray(0, offset)
  } finally { await handle.close() }
}
export async function atomicJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try { await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 }); await fs.rename(temporary, file) }
  finally { await fs.rm(temporary, { force: true }).catch(() => undefined) }
}
export async function readJson<T>(file: string): Promise<T | null> {
  const info = await fs.stat(file).catch(() => null)
  if (!info) return null
  if (info.size > 2_000_000) throw new AgentToolError('WORKSPACE_EXEC_RECORD_INVALID', 'Command state exceeds its size limit')
  return JSON.parse(await fs.readFile(file, 'utf8')) as T
}
export async function outputFiles(root: string): Promise<Array<{ path: string; bytes: number }>> {
  const rows: Array<{ path: string; bytes: number }> = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12 || rows.length >= 128) return
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.canai-') || entry.isSymbolicLink() || rows.length >= 128) continue
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(file, depth + 1)
      else if (entry.isFile()) { const info = await fs.lstat(file); if (info.nlink === 1) rows.push({ path: path.relative(root, file).split(path.sep).join('/'), bytes: info.size }) }
    }
  }
  await walk(root, 0)
  return rows
}

export async function validateWorkTree(root: string): Promise<void> {
  let count = 0, bytes = 0
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 24) throw new AgentToolError('WORKSPACE_EXEC_LIMIT', 'The isolated file tree exceeds its depth limit')
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const absolute = await safePath(root, path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'), false, true)
      const info = await fs.lstat(absolute)
      if (++count > 10000) throw new AgentToolError('WORKSPACE_EXEC_LIMIT', 'The isolated workspace exceeds its file count limit')
      if (info.isDirectory()) await walk(absolute, depth + 1)
      else if (info.isFile()) { bytes += info.size; if (bytes > 768 * 1024 * 1024) throw new AgentToolError('WORKSPACE_EXEC_LIMIT', 'The isolated workspace exceeds its size limit') }
      else throw new AgentToolError('WORKSPACE_EXEC_FILE_INVALID', 'The isolated workspace contains an unsupported file type')
    }
  }
  await walk(root, 0)
}
