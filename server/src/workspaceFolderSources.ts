import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import fs from 'node:fs/promises'
import { renameWorkspaceFile } from './workspaceFileRename.js'
import path from 'node:path'
import { config } from './config.js'
import { loadProjectSnapshot } from './projects.js'
import { mediaFilePathAsync } from './storage.js'
import type { PromptChatMessageV2 } from './promptChatTypes.js'
import {
  assertSafeCanaiDir,
  CANAI_BOARD_REL,
  CANAI_CONVERSATIONS_REL_DIR,
  CANAI_DOCUMENTS_REL_DIR,
  CANAI_FOLDER_DIR,
  CANAI_MANIFEST_NAME,
  CANAI_MANIFEST_REL,
  CANAI_MEMORY_PERSONAL_REL,
  CANAI_MEMORY_PROJECT_REL,
  CANAI_REFERENCES_REL_DIR,
  CANAI_RESULTS_REL_DIR,
} from './workspaceFolderLayout.js'

interface FolderConversation { id: string; title: string; messages: PromptChatMessageV2[] }
interface FolderBoard { snapshot: unknown; revision: number }
interface ProjectionRecord { path: string; checksum: string; source: string; revision?: number; bytes?: number; targetMtimeMs?: number }
interface ProjectionManifest { version: 1; projectId: string; files: Record<string, ProjectionRecord> }
interface FolderFile { uri: string; source: string; name: string; generated?: boolean; document?: boolean }
export interface FolderSourceDependencies {
  loadBoard(projectId: string, signal?: AbortSignal): Promise<FolderBoard | null>
  loadChats(projectId: string): Promise<FolderConversation[]>
  resolveMedia(uri: string): Promise<string>
  mediaRoot: string
  mediaEntries?(projectId: string, signal?: AbortSignal): Promise<FolderFile[]>
  documentEntries?(projectId: string, signal?: AbortSignal): Promise<FolderFile[]>
  documentRoot?: string
  projectMemory?(projectId: string, signal?: AbortSignal): Promise<string | null>
  personalMemory?(projectId: string, signal?: AbortSignal): Promise<import('../../packages/personal-memory/types.js').PersonalMemory>
}
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const isInCanai = (relativePath: string) => relativePath.replace(/\\/gu, '/').toLowerCase().startsWith(`${CANAI_FOLDER_DIR.toLowerCase()}/`)

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  return Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (!signal?.aborted || !error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; cause?: unknown }
  if (candidate.name === 'AbortError') return true
  return Boolean(candidate.cause && typeof candidate.cause === 'object' && (candidate.cause as { name?: unknown }).name === 'AbortError')
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(abortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      promise.catch(() => undefined)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function fileHash(file: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const stream = createReadStream(file)
  const digest = createHash('sha256')
  const consume = (async () => {
    for await (const chunk of stream) {
      signal?.throwIfAborted()
      digest.update(chunk)
    }
    return digest.digest('hex')
  })()
  if (!signal) return consume
  const onAbort = () => {
    stream.destroy(abortError(signal))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await abortable(consume, signal)
  } finally {
    signal.removeEventListener('abort', onAbort)
    stream.on('error', () => undefined)
  }
}

async function targetPath(root: string, relative: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const parts = relative.split(/[\\/]/u)
  if (path.isAbsolute(relative) || parts.some(part => !part || part === '..' || part === '.')) throw new Error('Invalid folder export path')
  let directory = root
  for (const part of parts.slice(0, -1)) {
    signal?.throwIfAborted()
    directory = path.join(directory, part)
    await abortable(fs.mkdir(directory), signal).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
    const info = await abortable(fs.lstat(directory), signal)
    if (!info.isDirectory() || info.isSymbolicLink() || path.resolve(await abortable(fs.realpath(directory), signal)).toLowerCase() !== path.resolve(directory).toLowerCase()) {
      throw new Error('Export directories must not be links or junctions')
    }
  }
  const destination = path.join(root, ...parts)
  const info = await abortable(fs.lstat(destination), signal).catch(error => missing(error) ? null : Promise.reject(error))
  if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error('Export targets must be regular files')
  return destination
}

async function cleanupLegacyExport(root: string, legacyRelative: string | undefined, expectedChecksum: string, signal?: AbortSignal): Promise<void> {
  if (!legacyRelative || isInCanai(legacyRelative)) return
  const parts = legacyRelative.split(/[\\/]/u)
  if (path.isAbsolute(legacyRelative) || parts.some(part => !part || part === '..' || part === '.')) return
  const legacyAbs = path.join(root, ...parts)
  const info = await abortable(fs.lstat(legacyAbs), signal).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isFile()) return
  const realRoot = path.resolve(await abortable(fs.realpath(root), signal)).toLowerCase()
  const realLegacyParent = path.resolve(await abortable(fs.realpath(path.dirname(legacyAbs)), signal).catch(() => '')).toLowerCase()
  if (!realLegacyParent || (realLegacyParent !== realRoot && !realLegacyParent.startsWith(`${realRoot}${path.sep}`))) return
  const existingHash = await fileHash(legacyAbs, signal).catch(() => null)
  if (existingHash !== expectedChecksum) return
  await abortable(fs.rm(legacyAbs, { force: true }), signal).catch(() => undefined)
  if (path.resolve(path.dirname(legacyAbs)).toLowerCase() !== path.resolve(root).toLowerCase()) {
    await abortable(fs.rmdir(path.dirname(legacyAbs)), signal).catch(() => undefined)
  }
}

async function readManifest(root: string, projectId: string, signal?: AbortSignal): Promise<{ manifest: ProjectionManifest; fromLegacy: boolean }> {
  signal?.throwIfAborted()
  const canaiDir = await abortable(assertSafeCanaiDir(root, false), signal)
  const parse = async (file: string): Promise<ProjectionManifest | null> => {
    const info = await abortable(fs.lstat(file), signal).catch(error => missing(error) ? null : Promise.reject(error))
    if (!info) return null
    if (!info.isFile() || info.isSymbolicLink() || info.size > 8_000_000) throw new Error('Invalid project export manifest')
    const value = JSON.parse(await abortable(fs.readFile(file, { encoding: 'utf8', signal }), signal)) as ProjectionManifest
    if (value.version !== 1 || value.projectId !== projectId || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) throw new Error('Invalid project export manifest')
    return value
  }
  if (canaiDir) {
    const current = await parse(path.join(root, CANAI_MANIFEST_REL))
    if (current) return { manifest: current, fromLegacy: false }
  }
  const legacy = await parse(path.join(root, CANAI_MANIFEST_NAME))
  if (legacy) return { manifest: legacy, fromLegacy: true }
  return { manifest: { version: 1, projectId, files: {} }, fromLegacy: false }
}

async function atomicText(file: string, text: string): Promise<void> {
  const temporary = path.join(path.dirname(file), `.canai-export-${randomUUID()}.tmp`)
  try { await fs.writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' }); await renameWorkspaceFile(temporary, file) }
  finally { await fs.rm(temporary, { force: true }).catch(() => undefined) }
}

function collisionPath(relative: string, checksum: string, suffix: number): string {
  const extension = path.extname(relative)
  return `${relative.slice(0, relative.length - extension.length)}-canai-${checksum.slice(0, 12)}${suffix ? `-${suffix}` : ''}${extension}`
}

function mediaUris(value: unknown): string[] {
  const result = new Set<string>()
  const queue: unknown[] = [value]
  const seen = new Set<object>()
  while (queue.length) {
    const current = queue.pop()
    if (typeof current === 'string') {
      const match = /^\/media\/[A-Za-z0-9._-]+(?:\?[^\s]*)?$/u.exec(current)
      if (match) result.add(current.split('?')[0])
    } else if (current && typeof current === 'object' && !seen.has(current)) {
      seen.add(current)
      if (seen.size > 100_000) throw new Error('The project is too large to export in one pass')
      queue.push(...Object.values(current))
    }
  }
  return [...result]
}

export class FolderProjectExporter {
  private readonly signatures = new Map<string, { signature: string; checksum: string }>()
  constructor(private readonly deps: FolderSourceDependencies) {}

  async sync(projectId: string, root: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const { manifest, fromLegacy } = await readManifest(root, projectId, signal)
    const files = { ...manifest.files }
    const writeText = async (key: string, desired: string, text: string, revision?: number) => {
      signal?.throwIfAborted()
      const checksum = hash(text)
      const previous = files[key]
      const legacyPath = previous?.path && !isInCanai(previous.path) ? previous.path : undefined
      let relative = previous?.path && isInCanai(previous.path) ? previous.path : desired
      let destination = await targetPath(root, relative, signal)
      const existingHash = await fileHash(destination, signal).catch(error => missing(error) ? null : Promise.reject(error))
      if (existingHash !== checksum) {
        if (existingHash !== null && existingHash !== previous?.checksum) {
          let suffix = 0
          do {
            relative = collisionPath(desired, checksum, suffix++)
            destination = await targetPath(root, relative, signal)
            const existing = await fileHash(destination, signal).catch(error => missing(error) ? null : Promise.reject(error))
            if (existing === checksum) break
            if (existing === null) { await abortable(fs.writeFile(destination, text, { encoding: 'utf8', flag: 'wx', signal }), signal); break }
          } while (suffix < 100)
          if (suffix >= 100) throw new Error('Project export has too many conflicting files')
        } else if (existingHash === null) await abortable(fs.writeFile(destination, text, { encoding: 'utf8', flag: 'wx', signal }), signal)
        else await abortable(atomicText(destination, text), signal)
      }
      if (legacyPath && previous) await cleanupLegacyExport(root, legacyPath, previous.checksum, signal)
      files[key] = { path: relative, checksum, source: key, ...(revision === undefined ? {} : { revision }) }
    }

    signal?.throwIfAborted()
    const board = await abortable(this.deps.loadBoard(projectId, signal), signal)
    signal?.throwIfAborted()
    const chats = await abortable(this.deps.loadChats(projectId), signal)
    if (board?.snapshot) await writeText('board', CANAI_BOARD_REL, `${JSON.stringify({ projectId, revision: board.revision, snapshot: board.snapshot }, null, 2)}\n`, board.revision)

    for (const chat of chats) {
      signal?.throwIfAborted()
      if (!/^[A-Za-z0-9_-]+$/u.test(chat.id)) throw new Error('Invalid conversation export identity')
      if (!chat.messages.length) continue
      const text = [`# ${chat.title}`, '', ...chat.messages.flatMap(message => [
        `## ${message.role === 'user' ? 'User' : 'Assistant'} · ${new Date(message.createdAt).toISOString()}`,
        message.reply || message.text,
        ...(message.prompts ?? []).map(prompt => `${prompt.title}\n\n${prompt.prompt}`),
        ...(message.attachments ?? []).map(attachment => `${attachment.label}: ${attachment.text ?? attachment.src ?? ''}`), '',
      ])].join('\n')
      await writeText(`conversation:${chat.id}`, `${CANAI_CONVERSATIONS_REL_DIR}/${chat.id}.md`, text)
    }
    if (this.deps.projectMemory) {
      const text = await abortable(this.deps.projectMemory(projectId, signal), signal)
      if (text) await writeText('project-memory', CANAI_MEMORY_PROJECT_REL, text)
    }
    if (this.deps.personalMemory) {
      const memory = await abortable(this.deps.personalMemory(projectId, signal), signal)
      const text = ['# Personal Assistant memory — only you', '', `Automatic memory: ${memory.enabled ? 'on' : 'off'}`, '',
        ...memory.entries.filter(entry => entry.state === 'active').flatMap(entry => [`## ${entry.title}`, entry.text, '']),
      ].join('\n')
      await writeText('personal-memory', CANAI_MEMORY_PERSONAL_REL, text)
    }

    const generated = new Set<string>()
    const snapshot = board?.snapshot as { items?: Array<{ src?: string; sourceLaunch?: unknown; modelId?: string }> } | undefined
    for (const item of snapshot?.items ?? []) if (typeof item.src === 'string' && (item.sourceLaunch || item.modelId)) generated.add(item.src.split('?')[0])
    const uris = new Set([...mediaUris(board?.snapshot), ...chats.flatMap(chat => mediaUris(chat.messages))])
    signal?.throwIfAborted()
    const mediaEntries = this.deps.mediaEntries
      ? await abortable(this.deps.mediaEntries(projectId, signal), signal)
      : await abortable(Promise.all([...uris].map(async uri => ({ uri, source: await this.deps.resolveMedia(uri), name: path.basename(uri), generated: generated.has(uri) }))), signal)
    signal?.throwIfAborted()
    const documents = this.deps.documentEntries ? await abortable(this.deps.documentEntries(projectId, signal), signal) : []
    const entries: FolderFile[] = [...mediaEntries, ...documents.map(entry => ({ ...entry, document: true }))]
    for (const entry of entries) {
      signal?.throwIfAborted()
      const { uri, source } = entry
      const info = await abortable(fs.lstat(source), signal)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Source media must be a regular file')
      const sourceRoot = entry.document ? this.deps.documentRoot : this.deps.mediaRoot
      if (!sourceRoot) throw new Error('Document originals have no canonical storage root')
      const realRoot = path.resolve(await abortable(fs.realpath(sourceRoot), signal))
      const realSource = path.resolve(await abortable(fs.realpath(source), signal))
      const relativeSource = path.relative(realRoot, realSource)
      if (relativeSource.startsWith('..') || path.isAbsolute(relativeSource)) throw new Error('Media export escaped the local media store')
      const signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
      const cached = this.signatures.get(source)
      const checksum = cached?.signature === signature ? cached.checksum : await fileHash(source, signal)
      this.signatures.set(source, { signature, checksum })
      const key = `${entry.document ? 'document' : 'asset'}:${uri}:${checksum}`
      const name = path.basename(entry.name)
      const extension = path.extname(name)
      const stem = path.basename(name, extension).slice(0, 80)
      const category = entry.document ? CANAI_DOCUMENTS_REL_DIR : entry.generated ? CANAI_RESULTS_REL_DIR : CANAI_REFERENCES_REL_DIR
      const previous = files[key]
      const legacyPath = previous?.path && !isInCanai(previous.path) ? previous.path : undefined
      const desired = `${category}/${stem}-${checksum.slice(0, 12)}${extension}`
      let relative = previous?.path && isInCanai(previous.path) ? previous.path : desired
      let destination = await targetPath(root, relative, signal)
      const destinationInfo = await abortable(fs.stat(destination), signal).catch(error => missing(error) ? null : Promise.reject(error))
      if (destinationInfo) {
        if ((files[key]?.bytes === destinationInfo.size && files[key]?.targetMtimeMs === destinationInfo.mtimeMs) || await fileHash(destination, signal) === checksum) {
          if (legacyPath && previous) await cleanupLegacyExport(root, legacyPath, previous.checksum, signal)
          files[key] = { path: relative, checksum, source: uri, bytes: destinationInfo.size, targetMtimeMs: destinationInfo.mtimeMs }
          continue
        }
        relative = collisionPath(desired, checksum, Date.now())
        destination = await targetPath(root, relative, signal)
      }
      signal?.throwIfAborted()
      const temporary = path.join(path.dirname(destination), `.canai-export-${randomUUID()}.tmp`)
      try {
        await abortable(fs.copyFile(source, temporary, constants.COPYFILE_EXCL), signal)
        const after = await abortable(fs.lstat(source), signal)
        if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.isSymbolicLink()) throw new Error('Media changed during export; retry after the file is saved')
        signal?.throwIfAborted()
        await abortable(fs.copyFile(temporary, destination, constants.COPYFILE_EXCL), signal)
      } finally { await fs.rm(temporary, { force: true }).catch(() => undefined) }
      if (legacyPath && previous) await cleanupLegacyExport(root, legacyPath, previous.checksum, signal)
      files[key] = { path: relative, checksum, source: uri, bytes: info.size, targetMtimeMs: (await abortable(fs.stat(destination), signal)).mtimeMs }
    }
    signal?.throwIfAborted()
    const next: ProjectionManifest = { ...manifest, files }
    if (fromLegacy || JSON.stringify(next) !== JSON.stringify(manifest)) {
      const manifestDest = await targetPath(root, CANAI_MANIFEST_REL, signal)
      await abortable(atomicText(manifestDest, `${JSON.stringify(next, null, 2)}\n`), signal)
    }
    if (fromLegacy) {
      const legacyManifest = path.join(root, CANAI_MANIFEST_NAME)
      const info = await abortable(fs.lstat(legacyManifest), signal).catch(() => null)
      if (info && info.isFile() && !info.isSymbolicLink()) {
        await abortable(fs.rm(legacyManifest, { force: true }), signal).catch(() => undefined)
      }
    }
  }
}

export const localFolderProjectExporter = new FolderProjectExporter({
  projectMemory: async projectId => {
    const { projectWorkspace } = await import('./projectWorkspace.js')
    return (await projectWorkspace.get(projectId)).materials.find(item => item.state === 'active' && item.kind === 'memory' && item.text.startsWith('<!-- CANAI_PROJECT_MEMORY_V1 -->'))?.text ?? null
  },
  personalMemory: async projectId => (await import('./personalMemory.js')).personalMemory.get(projectId),
  documentRoot: path.join(path.dirname(config.projectFile), 'workspace-documents'),
  documentEntries: async projectId => {
    const { workspaceDocuments } = await import('./workspaceDocuments.js')
    return Promise.all((await workspaceDocuments.list(projectId)).map(async document => ({
      uri: `workspace-document:${document.id}`, name: document.name, source: (await workspaceDocuments.original(projectId, document.id)).file,
    })))
  },
  loadBoard: loadProjectSnapshot,
  loadChats: async projectId => {
    const { promptChatRepository } = await import('./promptChatDelivery.js')
    const index = await promptChatRepository.readIndexIfExists(projectId)
    if (!index) return []
    const chats: FolderConversation[] = []
    for (const conversation of index.conversations) {
      chats.push({ id: conversation.id, title: conversation.title, messages: await promptChatRepository.loadAll(projectId, conversation.id) })
    }
    return chats
  },
  resolveMedia: mediaFilePathAsync,
  mediaRoot: config.mediaDir,
})
