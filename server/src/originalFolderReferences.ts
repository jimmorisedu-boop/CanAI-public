import { createHash } from 'node:crypto'
import sharp from 'sharp'
import type { FolderContext } from '../../packages/project-context/folder.js'
import { resolveOriginalAssets, type OriginalAsset, type OriginalSelection } from '../../packages/project-context/originals.js'
import type { FolderMedia } from '../../packages/project-context/media.js'
import type { CheckedFolderReference } from '../../packages/prompt-chat/actions.js'
import { readPrivateFolderMedia } from './privateFolderMedia.js'
import { prepareFolderActionReferences, parseCheckedFolderReferences } from './folderActionReferences.js'
import { WorkspaceError } from './projectWorkspace.js'

export interface ResolvedOriginalBytes {
  asset: OriginalAsset
  data: Buffer
  mime: string
  reference: CheckedFolderReference
  dimensions?: { w?: number; h?: number }
}

function originals(folder: FolderContext | undefined): FolderMedia[] {
  return folder?.media?.filter(file => file.kind === 'image' && file.provenance?.type === 'pptx-embedded') ?? []
}

/** Resolve only source-provenanced PPTX assets.  This is intentionally a thin
 * server adapter around the deterministic package resolver so no model or paid
 * media route can participate. */
export function resolveFolderOriginals(folder: FolderContext | undefined, query: string): OriginalSelection | undefined {
  return resolveOriginalAssets(folder, query)
}

function findOriginal(folder: FolderContext | undefined, reference: CheckedFolderReference): { file: FolderMedia; asset: OriginalAsset } {
  const file = originals(folder).find(item => item.path === reference.path && item.checksum === reference.checksum)
  if (!file || !file.provenance) throw new WorkspaceError(`The verified original changed or is no longer available: ${reference.path}. Prepare it again.`, 409, 'ORIGINAL_NOT_AVAILABLE')
  const selection = resolveOriginalAssets([file], `original ${reference.path}`)
  const asset = selection?.candidates[0]
  if (!asset || asset.path !== file.path || asset.checksum !== file.checksum) throw new WorkspaceError('The selected source is not a verified embedded PPTX original', 409, 'ORIGINAL_NOT_AVAILABLE')
  return { file, asset }
}

/** Recheck immutable path/checksum/provenance before bytes leave the private
 * folder.  It is safe to call this from an approval/materialization route. */
export async function resolveFolderOriginalBytes(folder: FolderContext | undefined, refs: CheckedFolderReference[]): Promise<ResolvedOriginalBytes[]> {
  if (!folder) throw new WorkspaceError('Connect a project folder on this computer first', 409, 'WORKSPACE_FOLDER_NOT_SELECTED')
  if (!refs.length || refs.length > 16) throw new WorkspaceError('Choose 1–16 project originals', 400, 'ORIGINAL_INVALID')
  const selected = refs.map(reference => ({ reference, ...findOriginal(folder, reference) }))
  if (selected.reduce((sum, item) => sum + item.file.bytes, 0) > 256 * 1024 * 1024) throw new WorkspaceError('Selected project originals exceed 256 MB', 413, 'ORIGINAL_LIMIT')
  const result: ResolvedOriginalBytes[] = []
  for (const item of selected) {
    const value = await readPrivateFolderMedia(item.file.ref)
    if (!/^image\/(?:png|jpeg|webp|gif)$/u.test(value.mime) || value.data.length !== item.file.bytes
      || createHash('sha256').update(value.data).digest('hex') !== item.file.checksum) throw new WorkspaceError('Project original contents changed or are unsupported', 409, 'ORIGINAL_CHANGED')
    const dimensions = await sharp(value.data, { limitInputPixels: 40_000_000 }).metadata()
    if (!['png', 'jpeg', 'webp', 'gif'].includes(dimensions.format ?? '') || !dimensions.width || !dimensions.height) throw new WorkspaceError('Unsupported project original image', 400, 'ORIGINAL_UNSUPPORTED')
    result.push({ asset: item.asset, data: value.data, mime: value.mime, reference: item.reference, dimensions: { w: dimensions.width, h: dimensions.height } })
  }
  return result
}

/** Materialize approved originals through the existing folder-action storage
 * path.  No generation or consent state is changed here. */
export async function materializeFolderOriginals(folder: FolderContext | undefined, refs: CheckedFolderReference[]) {
  // Resolve bytes first so a malformed/changed source cannot be copied by the
  // generic action helper.  The helper then writes the same verified bytes to
  // the normal local media store for canvas delivery.
  await resolveFolderOriginalBytes(folder, refs)
  return prepareFolderActionReferences(folder, refs)
}

export function parseOriginalReferences(raw: unknown): CheckedFolderReference[] {
  return parseCheckedFolderReferences(raw)
}
