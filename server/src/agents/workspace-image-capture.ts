import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentArtifact, AgentArtifactRef } from '../../../packages/agent-protocol/index.js'
import { mimeForExt } from '../mediaTypes.js'
import type { AgentTaskRecord } from './types.js'
import { AgentToolError, MAX_ARTIFACT_BYTES } from './tool-shared.js'
import type { WorkspaceFolderBinding } from '../workspaceFolder.js'
import {
  assertWorkspacePathVisible,
  isWorkspaceBuiltinIgnoredDirectory,
  isWorkspaceProtectedName,
  isWorkspaceSecretName,
  readWorkspaceIgnoreSnapshot,
  workspaceMayContainNegation,
  workspacePathPolicy,
} from '../workspaceProjectContextVisibility.js'

/** Folder images are inspected by metadata only until the user asks to use one. */
export const FOLDER_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif'])
export const MAX_FOLDER_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_FOLDER_IMAGE_CANDIDATES = 8
/** Never transfer more than a small, explicitly bounded set in one turn. */
export const MAX_FOLDER_IMAGE_SELECTION = 4
const MAX_FOLDER_IMAGE_SCAN = 5_000
const MAX_FOLDER_IMAGE_DEPTH = 8
const MAX_FOLDER_IMAGE_DURATION_MS = 1_500
const CHECKSUM = /^[a-f0-9]{64}$/u
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/u

export interface WorkspaceFolderImageDescriptor {
  path: string
  name: string
  bytes: number
  mime: string
}

export interface WorkspaceFolderImageSelection {
  candidates: WorkspaceFolderImageDescriptor[]
  selected: WorkspaceFolderImageDescriptor[]
  mode: 'none' | 'sole' | 'explicit' | 'ambiguous' | 'missing'
  truncated: boolean
}

interface Frame { absolute: string; relative: string; depth: number }

function isNotFound(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' }

function relativeOutput(root: string, absolute: string): string {
  const value = path.relative(root, absolute).split(path.sep).join('/')
  return value || '.'
}

function imageExtension(file: string): string {
  return path.extname(file).slice(1).toLocaleLowerCase()
}

function imageMime(file: string): string {
  return mimeForExt(imageExtension(file))
}

function isImageFile(file: string): boolean {
  return FOLDER_IMAGE_EXTENSIONS.has(imageExtension(file))
}

function normaliseRelativeImagePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500 || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new AgentToolError('INPUT_INVALID', 'workspace.capture_image.path must be a relative image path')
  }
  const value = raw.trim().replace(/[\\/]+/gu, path.sep)
  if (path.isAbsolute(value) || /^[\\/]/u.test(value) || /^(?:[A-Za-z]:|[\\/]{2})/u.test(value)) {
    throw new AgentToolError('PATH_INVALID', 'Image paths must stay inside the connected folder')
  }
  const parts = value.split(path.sep)
  if (parts.some(part => !part || part === '..' || part === '.' || /[\u0000-\u001f\u007f<>:"|?*]/u.test(part) || /[. ]$/u.test(part))) {
    throw new AgentToolError('PATH_INVALID', 'Image paths must be normal relative paths')
  }
  if (parts.some(part => isWorkspaceProtectedName(part) || isWorkspaceSecretName(part))) {
    throw new AgentToolError('PATH_INVALID', 'Hidden and private folder files are not available to the assistant')
  }
  const normal = path.normalize(value)
  if (normal === '..' || normal.startsWith(`..${path.sep}`) || path.isAbsolute(normal)) {
    throw new AgentToolError('PATH_INVALID', 'Image paths must stay inside the connected folder')
  }
  return normal.split(path.sep).join('/')
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function descriptor(root: string, absolute: string, bytes: number): WorkspaceFolderImageDescriptor {
  const relative = relativeOutput(root, absolute)
  return { path: relative, name: path.basename(relative), bytes, mime: imageMime(relative) }
}

/** Bounded metadata-only discovery. It never opens an image or computes its checksum. */
export async function discoverFolderImages(
  binding: WorkspaceFolderBinding,
  options: { maxCandidates?: number; maxDurationMs?: number } = {},
): Promise<{ images: WorkspaceFolderImageDescriptor[]; truncated: boolean }> {
  const root = path.resolve(binding.root)
  const maxCandidates = Math.max(1, Math.min(MAX_FOLDER_IMAGE_CANDIDATES, options.maxCandidates ?? MAX_FOLDER_IMAGE_CANDIDATES))
  const deadline = Date.now() + Math.max(50, Math.min(MAX_FOLDER_IMAGE_DURATION_MS, options.maxDurationMs ?? MAX_FOLDER_IMAGE_DURATION_MS))
  const ignoreCache = new Map<string, Awaited<ReturnType<typeof readWorkspaceIgnoreSnapshot>>>()
  const getIgnore = async (directory: string) => {
    const key = path.resolve(directory)
    const prior = ignoreCache.get(key)
    if (prior) return prior
    const snapshot = await readWorkspaceIgnoreSnapshot(root, key, binding.draftTaskId ? root : undefined)
    ignoreCache.set(key, snapshot)
    return snapshot
  }
  await fs.lstat(root).then(info => {
    if (!info.isDirectory() || info.isSymbolicLink()) throw new AgentToolError('WORKSPACE_FOLDER_MISSING', 'The connected project folder is unavailable')
  }).catch(error => { if (error instanceof AgentToolError) throw error; if (isNotFound(error)) throw new AgentToolError('WORKSPACE_FOLDER_MISSING', 'The connected project folder is unavailable'); throw error })
  assertWorkspacePathVisible(root, root, await getIgnore(root), true)
  const stack: Frame[] = [{ absolute: root, relative: '.', depth: 0 }]
  const images: WorkspaceFolderImageDescriptor[] = []
  let scanned = 0
  let truncated = false
  while (stack.length && images.length < maxCandidates) {
    if (Date.now() >= deadline || scanned >= MAX_FOLDER_IMAGE_SCAN) { truncated = true; break }
    const frame = stack.shift()!
    let directory: import('node:fs').Dir
    try { directory = await fs.opendir(frame.absolute) } catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'EACCES') continue; throw error }
    try {
      const names: string[] = []
      for await (const entry of directory) names.push(entry.name)
      names.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }))
      for (const name of names) {
        if (Date.now() >= deadline || scanned >= MAX_FOLDER_IMAGE_SCAN) { truncated = true; break }
        scanned++
        const child = path.join(frame.absolute, name)
        const info = await fs.lstat(child).catch(error => isNotFound(error) ? null : Promise.reject(error))
        if (!info || info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) continue
        const isDirectory = info.isDirectory()
        if (isWorkspaceProtectedName(name) || isWorkspaceSecretName(name)) continue
        if (isDirectory && isWorkspaceBuiltinIgnoredDirectory(name)) continue
        const snapshot = await getIgnore(frame.absolute)
        const policy = workspacePathPolicy(root, child, snapshot, isDirectory)
        if (policy === 'ignored' && !(isDirectory && workspaceMayContainNegation(snapshot, child))) continue
        if (isDirectory) {
          if (frame.depth < MAX_FOLDER_IMAGE_DEPTH) stack.push({ absolute: child, relative: relativeOutput(root, child), depth: frame.depth + 1 })
          else truncated = true
          continue
        }
        if (policy !== 'visible' || !info.isFile() || !isImageFile(name)) continue
        images.push(descriptor(root, child, info.size))
        if (images.length >= maxCandidates) { truncated = stack.length > 0; break }
      }
    } finally { await directory.close().catch(() => undefined) }
  }
  images.sort((left, right) => left.path.localeCompare(right.path, undefined, { sensitivity: 'base' }))
  return { images, truncated }
}

function requestedImageNames(text: string): string[] {
  const matches = text.match(/[\p{L}\p{N}_.\-\\/]+\.(?:jpe?g|png|webp|gif)\b/giu) ?? []
  return [...new Set(matches.map(value => value.replace(/[\\]+/gu, '/').replace(/^\.\//u, '').toLocaleLowerCase()))].slice(0, MAX_FOLDER_IMAGE_CANDIDATES)
}

export function folderImageRequest(text: string): boolean {
  return /\b(?:image|photo|picture|visual|jpg|jpeg|png|webp|gif|look|see|describe|what(?:'s| is) in)\b|картин\p{L}*|фот\p{L}*|изображ\p{L}*|посмотр\p{L}*|опиш\p{L}*/iu.test(text)
}

export async function selectFolderImages(binding: WorkspaceFolderBinding, text: string): Promise<WorkspaceFolderImageSelection> {
  if (!folderImageRequest(text)) return { candidates: [], selected: [], mode: 'none', truncated: false }
  const discovered = await discoverFolderImages(binding)
  const names = requestedImageNames(text)
  if (names.length > 0) {
    const selected: WorkspaceFolderImageDescriptor[] = []
    for (const name of names) {
      if (selected.length >= MAX_FOLDER_IMAGE_SELECTION) break
      const exact = discovered.images.filter(candidate => candidate.path.toLocaleLowerCase() === name)
      if (exact.length > 0) {
        if (!selected.some(candidate => candidate.path === exact[0]!.path)) selected.push(exact[0]!)
        continue
      }
      // A bare filename is safe only when it identifies one visible image.
      // Never let `dir-a/ref.jpg` fall back to an unrelated `dir-b/ref.jpg`.
      if (!name.includes('/')) {
        const basenameMatches = discovered.images.filter(candidate => candidate.name.toLocaleLowerCase() === name)
        if (basenameMatches.length === 1 && !selected.some(candidate => candidate.path === basenameMatches[0]!.path)) selected.push(basenameMatches[0]!)
        else if (basenameMatches.length > 1) return { candidates: discovered.images, selected: [], mode: 'ambiguous', truncated: discovered.truncated }
      }
    }
    return { candidates: discovered.images, selected: selected.slice(0, MAX_FOLDER_IMAGE_SELECTION), mode: selected.length > 0 ? 'explicit' : 'missing', truncated: discovered.truncated }
  }
  if (discovered.images.length === 1 && !discovered.truncated) return { candidates: discovered.images, selected: discovered.images, mode: 'sole', truncated: discovered.truncated }
  return { candidates: discovered.images, selected: [], mode: discovered.images.length > 0 ? 'ambiguous' : 'none', truncated: discovered.truncated }
}

function refKey(ref: AgentArtifactRef): string { return `${ref.artifactId}\0${ref.revision}\0${ref.checksum}` }

/** Copy one approved folder image into Host media storage and issue a durable ref. */
export async function captureFolderImage(
  task: AgentTaskRecord,
  rawArguments: unknown,
  mediaDir: string,
): Promise<{ artifact: AgentArtifact; ref: AgentArtifactRef; source: WorkspaceFolderImageDescriptor }> {
  if (!task.workspaceBinding || task.projectRef.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Folder images are available only for a local bound folder')
  if (!rawArguments || typeof rawArguments !== 'object' || Array.isArray(rawArguments)) throw new AgentToolError('INPUT_INVALID', 'workspace.capture_image.arguments must be an object')
  const args = rawArguments as Record<string, unknown>
  if (Object.keys(args).some(key => key !== 'path')) throw new AgentToolError('INPUT_INVALID', 'workspace.capture_image accepts only path')
  const relative = normaliseRelativeImagePath(args.path)
  if (task.input.workspaceFolderImageConsent !== true) throw new AgentToolError('WORKSPACE_IMAGE_CONSENT_REQUIRED', 'A quoted image selection is required before transfer')
  const approved = Array.isArray(task.input.workspaceFolderImages) ? task.input.workspaceFolderImages : []
  const approvedDescriptor = approved.find((value: unknown) => value && typeof value === 'object' && (value as { path?: unknown }).path === relative) as WorkspaceFolderImageDescriptor | undefined
  if (!approvedDescriptor) throw new AgentToolError('WORKSPACE_IMAGE_SELECTION_REQUIRED', 'This image was not explicitly selected for transfer')
  if (!FOLDER_IMAGE_EXTENSIONS.has(imageExtension(relative))) throw new AgentToolError('WORKSPACE_IMAGE_UNSUPPORTED', 'Only JPG, PNG, WebP and GIF folder images can be captured')
  const root = path.resolve(task.workspaceBinding.root)
  const sourcePath = path.resolve(root, relative)
  if (!inside(root, sourcePath)) throw new AgentToolError('PATH_INVALID', 'Image path escaped the connected folder')
  const ignore = await readWorkspaceIgnoreSnapshot(root, path.dirname(sourcePath), task.workspaceBinding.draftTaskId ? root : undefined)
  assertWorkspacePathVisible(root, sourcePath, ignore, false)
  const before = await fs.lstat(sourcePath).catch(error => isNotFound(error) ? null : Promise.reject(error))
  if (!before?.isFile() || before.isSymbolicLink() || before.nlink > 1) throw new AgentToolError('WORKSPACE_IMAGE_NOT_AVAILABLE', 'The selected image is missing or linked')
  if (before.size < 1 || before.size > MAX_FOLDER_IMAGE_BYTES || before.size > MAX_ARTIFACT_BYTES) throw new AgentToolError('WORKSPACE_IMAGE_TOO_LARGE', 'The selected image is too large')
  const bytes = await fs.readFile(sourcePath)
  const after = await fs.lstat(sourcePath).catch(() => null)
  if (!after?.isFile() || after.isSymbolicLink() || after.nlink > 1 || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new AgentToolError('WORKSPACE_IMAGE_CHANGED', 'The selected image changed; choose it again')
  const checksum = crypto.createHash('sha256').update(bytes).digest('hex')
  if (!CHECKSUM.test(checksum)) throw new AgentToolError('WORKSPACE_IMAGE_CAPTURE_FAILED', 'Could not checksum the selected image')
  const ext = imageExtension(relative)
  const id = `agent-folder-ref-${crypto.createHash('sha256').update(`${task.projectRef.id}\0${relative}\0${checksum}`).digest('hex').slice(0, 48)}`
  if (!SAFE_ID.test(id)) throw new AgentToolError('WORKSPACE_IMAGE_CAPTURE_FAILED', 'Could not issue a safe image reference')
  const destinationName = `${id}.${ext === 'jpeg' ? 'jpg' : ext}`
  const mediaRoot = path.resolve(mediaDir)
  await fs.mkdir(mediaRoot, { recursive: true })
  const destination = path.resolve(mediaRoot, destinationName)
  if (!inside(mediaRoot, destination)) throw new AgentToolError('MEDIA_UNAVAILABLE', 'Host media storage is invalid')
  const temporary = `${destination}.${process.pid}-${crypto.randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx' })
    try { await fs.rename(temporary, destination) } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
      const existing = await fs.readFile(destination)
      if (!existing.equals(bytes)) throw new AgentToolError('WORKSPACE_IMAGE_CAPTURE_FAILED', 'A captured image reference already contains different bytes')
    }
  } finally { await fs.unlink(temporary).catch(() => undefined) }
  const artifact: AgentArtifact = {
    artifactId: id,
    revision: 1,
    checksum,
    kind: 'image',
    caption: approvedDescriptor.name.slice(0, 200),
    mimeType: imageMime(relative),
    sizeBytes: bytes.byteLength,
    mediaSrc: `/media/${destinationName}`,
    provenance: 'reference',
  }
  return { artifact, ref: { artifactId: artifact.artifactId, revision: artifact.revision, checksum: artifact.checksum }, source: { ...approvedDescriptor, bytes: bytes.byteLength, mime: artifact.mimeType } }
}

export function sameFolderImage(a: WorkspaceFolderImageDescriptor, b: WorkspaceFolderImageDescriptor): boolean {
  return a.path === b.path && a.bytes === b.bytes && a.mime === b.mime
}

export function sameArtifactRef(a: AgentArtifactRef, b: AgentArtifactRef): boolean { return refKey(a) === refKey(b) }
