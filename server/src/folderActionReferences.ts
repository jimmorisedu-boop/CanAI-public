import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { FolderContext } from '../../packages/project-context/folder.js'
import { safeFolderReferencePath, type CheckedFolderReference } from '../../packages/prompt-chat/actions.js'
import { readPrivateFolderMedia } from './privateFolderMedia.js'
import { saveBuffer } from './storage.js'
import { WorkspaceError } from './projectWorkspace.js'

export function parseCheckedFolderReferences(raw: unknown): CheckedFolderReference[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 16) throw new WorkspaceError('Choose 1–16 project references', 400)
  const refs: CheckedFolderReference[] = []
  for (const value of raw) {
    if (!value || !safeFolderReferencePath(value.path) || typeof value.checksum !== 'string' || !/^[a-f0-9]{64}$/u.test(value.checksum)
      || !['image', 'video', 'audio'].includes(value.kind) || typeof value.role !== 'string' || !value.role.trim()
      || value.role.length > 200 || /[\p{C}]/u.test(value.role) || refs.some(ref => ref.path === value.path)) throw new WorkspaceError('Invalid project reference', 400)
    refs.push({ path: value.path, checksum: value.checksum, kind: value.kind, role: value.role })
  }
  return refs
}
const allowed = /^(?:image\/(?:png|jpeg|webp|gif)|video\/(?:mp4|webm|quicktime)|audio\/(?:mpeg|mp4|wav|x-wav|ogg|webm|flac))$/u
export async function resolveFolderActionReferences(folder: FolderContext | undefined, refs: CheckedFolderReference[]) {
  if (!folder) throw new WorkspaceError('Connect a project folder on this computer first', 409)
  const files = refs.map(ref => {
    const legacyInCanai = /^(?:References|Results|Documents)\//iu.test(ref.path) ? `CanAI/${ref.path}` : null
    const file = folder.media?.find(file =>
      (file.path === ref.path || (legacyInCanai !== null && file.path === legacyInCanai))
      && file.kind === ref.kind
      && file.checksum === ref.checksum,
    )
    if (!file) throw new WorkspaceError(`The project reference changed or is no longer available: ${ref.path}. Ask Assistant to prepare it again.`, 409)
    return file
  })
  if (files.reduce((sum, file) => sum + file.bytes, 0) > 256 * 1024 * 1024) throw new WorkspaceError('Selected project references exceed 256 MB', 413)
  const result = []
  for (const [index, file] of files.entries()) {
    const value = await readPrivateFolderMedia(file.ref)
    if (!allowed.test(value.mime) || value.data.length !== file.bytes || createHash('sha256').update(value.data).digest('hex') !== file.checksum
      || !value.mime.startsWith(`${file.kind}/`)) throw new WorkspaceError('Project reference contents changed or are unsupported', 409)
    let dimensions: { w?: number; h?: number } = {}
    if (file.kind === 'image') {
      const data = value.data
      const bitmap = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        || data[0] === 255 && data[1] === 216 && data[2] === 255
        || data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP'
        || /^GIF8[79]a$/u.test(data.toString('ascii', 0, 6))
      if (!bitmap) throw new WorkspaceError('Unsupported project image', 400)
      const info = await sharp(value.data, { limitInputPixels: 40_000_000 }).metadata()
      if (!['png', 'jpeg', 'webp', 'gif'].includes(info.format ?? '')) throw new WorkspaceError('Unsupported project image', 400)
      dimensions = { w: info.width, h: info.height }
    }
    result.push({ ...value, reference: refs[index]!, dimensions })
  }
  return result
}
export async function prepareFolderActionReferences(folder: FolderContext | undefined, refs: CheckedFolderReference[]) {
  const resolved = await resolveFolderActionReferences(folder, refs)
  const result = []
  for (const file of resolved) {
    const id = `folder-ref-${randomUUID()}`
    const saved = await saveBuffer(file.data, file.mime, id)
    result.push({ shapeId: `asset:${id}`, kind: file.reference.kind, label: file.reference.path,
      src: saved.url, mime: saved.mime, ...file.dimensions })
  }
  return result
}
