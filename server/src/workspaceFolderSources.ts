import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import fs from 'node:fs/promises'
import { renameWorkspaceFile } from './workspaceFileRename.js'
import path from 'node:path'
import { config } from './config.js'
import { loadProjectSnapshot } from './projects.js'
import { mediaFilePathAsync } from './storage.js'
import type { PromptChatMessageV2 } from './promptChatTypes.js'

interface FolderConversation { id: string; title: string; messages: PromptChatMessageV2[] }
interface FolderBoard { snapshot: unknown; revision: number }
interface ProjectionRecord { path: string; checksum: string; source: string; revision?: number; bytes?: number; targetMtimeMs?: number }
interface ProjectionManifest { version: 1; projectId: string; files: Record<string, ProjectionRecord> }
interface FolderFile { uri: string; source: string; name: string; generated?: boolean; document?: boolean }
export interface FolderSourceDependencies {
  loadBoard(projectId: string): Promise<FolderBoard | null>
  loadChats(projectId: string): Promise<FolderConversation[]>
  resolveMedia(uri: string): Promise<string>
  mediaRoot: string
  mediaEntries?(projectId: string): Promise<FolderFile[]>
  documentEntries?(projectId: string): Promise<FolderFile[]>
  documentRoot?: string
  projectMemory?(projectId: string): Promise<string | null>
  personalMemory?(projectId: string): Promise<import('../../packages/personal-memory/types.js').PersonalMemory>
}
const MANIFEST = '.canai-project-files.json'
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

async function fileHash(file: string): Promise<string> {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

async function targetPath(root: string, relative: string): Promise<string> {
  const parts = relative.split(/[\\/]/u)
  if (path.isAbsolute(relative) || parts.some(part => !part || part === '..' || part === '.')) throw new Error('Invalid folder export path')
  let directory = root
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part)
    await fs.mkdir(directory).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
    const info = await fs.lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || path.resolve(await fs.realpath(directory)).toLowerCase() !== path.resolve(directory).toLowerCase()) {
      throw new Error('Export directories must not be links or junctions')
    }
  }
  const destination = path.join(root, ...parts)
  const info = await fs.lstat(destination).catch(error => missing(error) ? null : Promise.reject(error))
  if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error('Export targets must be regular files')
  return destination
}

async function readManifest(root: string, projectId: string): Promise<ProjectionManifest> {
  const file = path.join(root, MANIFEST)
  const info = await fs.lstat(file).catch(error => missing(error) ? null : Promise.reject(error))
  if (!info) return { version: 1, projectId, files: {} }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 8_000_000) throw new Error('Invalid project export manifest')
  const value = JSON.parse(await fs.readFile(file, 'utf8')) as ProjectionManifest
  if (value.version !== 1 || value.projectId !== projectId || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) throw new Error('Invalid project export manifest')
  return value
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

  async sync(projectId: string, root: string): Promise<void> {
    const manifest = await readManifest(root, projectId)
    const files = { ...manifest.files }
    const writeText = async (key: string, desired: string, text: string, revision?: number) => {
      const checksum = hash(text)
      const previous = files[key]
      let relative = previous?.path ?? desired
      let destination = await targetPath(root, relative)
      const existingHash = await fileHash(destination).catch(error => missing(error) ? null : Promise.reject(error))
      if (existingHash !== checksum) {
        if (existingHash !== null && existingHash !== previous?.checksum) {
          let suffix = 0
          do {
            relative = collisionPath(desired, checksum, suffix++)
            destination = await targetPath(root, relative)
            const existing = await fileHash(destination).catch(error => missing(error) ? null : Promise.reject(error))
            if (existing === checksum) break
            if (existing === null) { await fs.writeFile(destination, text, { encoding: 'utf8', flag: 'wx' }); break }
          } while (suffix < 100)
          if (suffix >= 100) throw new Error('Project export has too many conflicting files')
        } else if (existingHash === null) await fs.writeFile(destination, text, { encoding: 'utf8', flag: 'wx' })
        else await atomicText(destination, text)
      }
      files[key] = { path: relative, checksum, source: key, ...(revision === undefined ? {} : { revision }) }
    }

    const board = await this.deps.loadBoard(projectId)
    const chats = await this.deps.loadChats(projectId)
    if (board?.snapshot) await writeText('board', 'Board/board.json', `${JSON.stringify({ projectId, revision: board.revision, snapshot: board.snapshot }, null, 2)}\n`, board.revision)

    for (const chat of chats) {
      if (!/^[A-Za-z0-9_-]+$/u.test(chat.id)) throw new Error('Invalid conversation export identity')
      if (!chat.messages.length) continue
      const text = [`# ${chat.title}`, '', ...chat.messages.flatMap(message => [
        `## ${message.role === 'user' ? 'User' : 'Assistant'} · ${new Date(message.createdAt).toISOString()}`,
        message.reply || message.text,
        ...(message.prompts ?? []).map(prompt => `${prompt.title}\n\n${prompt.prompt}`),
        ...(message.attachments ?? []).map(attachment => `${attachment.label}: ${attachment.text ?? attachment.src ?? ''}`), '',
      ])].join('\n')
      await writeText(`conversation:${chat.id}`, `Conversations/${chat.id}.md`, text)
    }
    if (this.deps.projectMemory) {
      const text = await this.deps.projectMemory(projectId)
      if (text) await writeText('project-memory', 'Memory/project-memory.md', text)
    }
    if (this.deps.personalMemory) {
      const memory = await this.deps.personalMemory(projectId)
      const text = ['# Personal Assistant memory — only you', '', `Automatic memory: ${memory.enabled ? 'on' : 'off'}`, '',
        ...memory.entries.filter(entry => entry.state === 'active').flatMap(entry => [`## ${entry.title}`, entry.text, '']),
      ].join('\n')
      await writeText('personal-memory', 'Memory/assistant-notes.md', text)
    }

    const generated = new Set<string>()
    const snapshot = board?.snapshot as { items?: Array<{ src?: string; sourceLaunch?: unknown; modelId?: string }> } | undefined
    for (const item of snapshot?.items ?? []) if (typeof item.src === 'string' && (item.sourceLaunch || item.modelId)) generated.add(item.src.split('?')[0])
    const uris = new Set([...mediaUris(board?.snapshot), ...chats.flatMap(chat => mediaUris(chat.messages))])
    const mediaEntries = this.deps.mediaEntries
      ? await this.deps.mediaEntries(projectId)
      : await Promise.all([...uris].map(async uri => ({ uri, source: await this.deps.resolveMedia(uri), name: path.basename(uri), generated: generated.has(uri) })))
    const documents = this.deps.documentEntries ? await this.deps.documentEntries(projectId) : []
    const entries: FolderFile[] = [...mediaEntries, ...documents.map(entry => ({ ...entry, document: true }))]
    for (const entry of entries) {
      const { uri, source } = entry
      const info = await fs.lstat(source)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Source media must be a regular file')
      const sourceRoot = entry.document ? this.deps.documentRoot : this.deps.mediaRoot
      if (!sourceRoot) throw new Error('Document originals have no canonical storage root')
      const realRoot = path.resolve(await fs.realpath(sourceRoot))
      const realSource = path.resolve(await fs.realpath(source))
      const relativeSource = path.relative(realRoot, realSource)
      if (relativeSource.startsWith('..') || path.isAbsolute(relativeSource)) throw new Error('Media export escaped the local media store')
      const signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
      const cached = this.signatures.get(source)
      const checksum = cached?.signature === signature ? cached.checksum : await fileHash(source)
      this.signatures.set(source, { signature, checksum })
      const key = `${entry.document ? 'document' : 'asset'}:${uri}:${checksum}`
      const name = path.basename(entry.name)
      const extension = path.extname(name)
      const stem = path.basename(name, extension).slice(0, 80)
      const category = entry.document ? 'Documents' : entry.generated ? 'Results' : 'References'
      let relative = files[key]?.path ?? `${category}/${stem}-${checksum.slice(0, 12)}${extension}`
      let destination = await targetPath(root, relative)
      const destinationInfo = await fs.stat(destination).catch(error => missing(error) ? null : Promise.reject(error))
      if (destinationInfo) {
        if ((files[key]?.bytes === destinationInfo.size && files[key]?.targetMtimeMs === destinationInfo.mtimeMs) || await fileHash(destination) === checksum) {
          files[key] = { path: relative, checksum, source: uri, bytes: destinationInfo.size, targetMtimeMs: destinationInfo.mtimeMs }
          continue
        }
        relative = collisionPath(relative, checksum, Date.now())
        destination = await targetPath(root, relative)
      }
      const temporary = path.join(path.dirname(destination), `.canai-export-${randomUUID()}.tmp`)
      try {
        await fs.copyFile(source, temporary, constants.COPYFILE_EXCL)
        const after = await fs.lstat(source)
        if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.isSymbolicLink()) throw new Error('Media changed during export; retry after the file is saved')
        await fs.copyFile(temporary, destination, constants.COPYFILE_EXCL)
      } finally { await fs.rm(temporary, { force: true }).catch(() => undefined) }
      files[key] = { path: relative, checksum, source: uri, bytes: info.size, targetMtimeMs: (await fs.stat(destination)).mtimeMs }
    }
    const next: ProjectionManifest = { ...manifest, files }
    if (JSON.stringify(next) !== JSON.stringify(manifest)) await atomicText(path.join(root, MANIFEST), `${JSON.stringify(next, null, 2)}\n`)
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
