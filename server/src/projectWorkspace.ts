import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from './config.js'
import { isSafeProjectId } from './projects.js'

export type WorkspaceMaterialKind = 'brief' | 'note' | 'reference' | 'memory'
export type WorkspaceMaterialFormat = 'text' | 'markdown'
export type WorkspaceMaterialState = 'active' | 'archived'

export interface WorkspaceMaterial {
  id: string
  projectId: string
  title: string
  kind: WorkspaceMaterialKind
  format: WorkspaceMaterialFormat
  text: string
  checksum: string
  revision: number
  state: WorkspaceMaterialState
  createdAt: number
  updatedAt: number
  createdBy: string
  updatedBy: string
}

export interface WorkspaceManifest {
  version: 1
  projectId: string
  headSeq: number
  materials: WorkspaceMaterial[]
}

export interface WorkspaceSearchItem {
  materialId: string
  title: string
  revision: number
  checksum: string
  excerpt: string
  score: number
}

export interface WorkspaceMutation {
  material: WorkspaceMaterial
  headSeq: number
}

export interface WorkspacePatch {
  title?: string
  kind?: WorkspaceMaterialKind
  text?: string
  state?: WorkspaceMaterialState
}

export interface WorkspaceEvent {
  projectId: string
  headSeq: number
  requestId: string
  material: WorkspaceMaterial
}

export interface WorkspaceScanResult {
  manifest: WorkspaceManifest
  discovered: number
  updated: number
  conflicts: string[]
  errors: string[]
}

export class WorkspaceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'WORKSPACE_INVALID',
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'WorkspaceError'
  }
}

const MAX_TITLE_CHARS = 200
const MAX_TEXT_CHARS = 1_000_000
const MAX_MATERIALS = 5_000
const MAX_WORKSPACE_BYTES = 64 * 1024 * 1024
const MAX_SCAN_FILES = 5_000
const MAX_SEARCH_RESULTS = 100
const MAX_EXCERPT_CHARS = 240
const REQUEST_ID = /^[A-Za-z0-9_-]{1,160}$/u
const MATERIAL_ID = /^mat_[A-Za-z0-9_-]{8,100}$/u
const TEXT_EXTENSIONS = new Map<string, WorkspaceMaterialFormat>([
  ['.txt', 'text'],
  ['.md', 'markdown'],
  ['.markdown', 'markdown'],
])

interface WorkspacePaths {
  [materialId: string]: string
}

interface WorkspaceReceipt {
  requestId: string
  operation: 'create' | 'patch'
  payloadHash: string
  response: WorkspaceMutation
  createdAt: number
}

interface WorkspaceDiskState extends WorkspaceManifest {
  _paths?: WorkspacePaths
  _requests?: WorkspaceReceipt[]
}

export interface ProjectWorkspaceOptions {
  /** Portable data root, not the application directory. */
  dataRoot?: string
  actorId?: string
  now?: () => number
  id?: () => string
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((key) => (
    [key, stable((value as Record<string, unknown>)[key])]
  )))
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

function checksum(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

function totalTextBytes(materials: readonly WorkspaceMaterial[]): number {
  return materials.reduce((sum, material) => sum + Buffer.byteLength(material.text, 'utf8'), 0)
}

function extensionFor(format: WorkspaceMaterialFormat): string {
  return format === 'markdown' ? '.md' : '.txt'
}

function validateTitle(raw: unknown): string {
  if (typeof raw !== 'string') throw new WorkspaceError('A material title is required')
  const title = raw.trim()
  if (!title || title.length > MAX_TITLE_CHARS || /[\u0000\r\n]/u.test(title)) {
    throw new WorkspaceError(`Material titles must be 1–${MAX_TITLE_CHARS} characters`)
  }
  return title
}

function validateText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > MAX_TEXT_CHARS || Buffer.byteLength(raw, 'utf8') > MAX_TEXT_CHARS * 4) {
    throw new WorkspaceError(`Material text must be at most ${MAX_TEXT_CHARS} characters`)
  }
  return raw
}

function validateKind(raw: unknown): WorkspaceMaterialKind {
  if (raw === 'brief' || raw === 'note' || raw === 'reference' || raw === 'memory') return raw
  throw new WorkspaceError('Invalid material kind')
}

function validateFormat(raw: unknown): WorkspaceMaterialFormat {
  if (raw === 'text' || raw === 'markdown') return raw
  throw new WorkspaceError('Invalid material format')
}

function validateState(raw: unknown): WorkspaceMaterialState {
  if (raw === 'active' || raw === 'archived') return raw
  throw new WorkspaceError('Invalid material state')
}

function validateRequestId(raw: unknown): string {
  if (typeof raw !== 'string' || !REQUEST_ID.test(raw)) throw new WorkspaceError('A valid requestId is required')
  return raw
}

function validateProjectId(projectId: string): void {
  if (!isSafeProjectId(projectId)) throw new WorkspaceError('Invalid local project id', 400, 'WORKSPACE_PATH_INVALID')
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function writeAtomic(file: string, data: string): Promise<void> {
  const temp = `${file}.tmp-${randomUUID()}`
  await fs.mkdir(path.dirname(file), { recursive: true })
  try {
    await fs.writeFile(temp, data, 'utf8')
    await fs.rename(temp, file)
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined)
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    if ((await fs.lstat(file)).isSymbolicLink()) throw new WorkspaceError('Workspace metadata must not be a symbolic link', 409, 'WORKSPACE_PATH_INVALID')
    return JSON.parse(await fs.readFile(file, 'utf8')) as T
  } catch (error) {
    if (isNotFound(error)) return null
    if (error instanceof WorkspaceError) throw error
    throw new WorkspaceError(`Workspace metadata is unreadable: ${path.basename(file)}`, 500, 'WORKSPACE_CORRUPT')
  }
}

async function ensureDirectory(dir: string): Promise<void> {
  try {
    const info = await fs.lstat(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new WorkspaceError('Workspace path must be a real directory', 409, 'WORKSPACE_PATH_INVALID')
    }
  } catch (error) {
    if (!isNotFound(error)) throw error
    await fs.mkdir(dir, { recursive: true })
  }
}

function extensionOf(relative: string): WorkspaceMaterialFormat | null {
  return TEXT_EXTENSIONS.get(path.extname(relative).toLowerCase()) ?? null
}

function safeMappedPath(relative: string | undefined): string | null {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(/[\\/]/u).includes('..')) return null
  const normalized = path.normalize(relative)
  const prefix = `Materials${path.sep}`
  if (!normalized.startsWith(prefix) || normalized.includes(`..${path.sep}`)) return null
  return normalized
}

function ignoredName(name: string): boolean {
  return name.startsWith('.') || name.startsWith('~$') || name.endsWith('~')
    || /\.(?:tmp|part|partial|swp|secret)$/iu.test(name)
  || /^\.?(?:env|secret)(?:\.|$)/iu.test(name)
}

export class ProjectWorkspaceRepository {
  private readonly dataRoot: string
  private readonly actorId: string
  private readonly now: () => number
  private readonly id: () => string
  private readonly locks = new Map<string, Promise<void>>()
  private readonly listeners = new Map<string, Set<(event: WorkspaceEvent) => void>>()
  private readonly history = new Map<string, WorkspaceEvent[]>()

  constructor(options: ProjectWorkspaceOptions = {}) {
    this.dataRoot = path.resolve(options.dataRoot ?? path.dirname(config.projectFile))
    this.actorId = options.actorId?.trim() || 'local'
    this.now = options.now ?? (() => Date.now())
    this.id = options.id ?? (() => randomUUID())
  }

  folder(projectId: string): string {
    validateProjectId(projectId)
    return path.join(this.dataRoot, 'projects', projectId, 'workspace')
  }

  subscribe(projectId: string, listener: (event: WorkspaceEvent) => void): () => void {
    validateProjectId(projectId)
    const set = this.listeners.get(projectId) ?? new Set<(event: WorkspaceEvent) => void>()
    set.add(listener)
    this.listeners.set(projectId, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(projectId)
    }
  }

  private emit(event: WorkspaceEvent): void {
    const entries = this.history.get(event.projectId) ?? []
    entries.push(clone(event))
    this.history.set(event.projectId, entries.slice(-256))
    for (const listener of this.listeners.get(event.projectId) ?? []) {
      try { listener(event) } catch { /* subscriber failure cannot abort a commit */ }
    }
  }

  replay(projectId: string, afterHeadSeq: number): WorkspaceEvent[] {
    validateProjectId(projectId)
    return (this.history.get(projectId) ?? []).filter((event) => event.headSeq > afterHeadSeq).map(clone)
  }

  private async locked<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.locks.set(projectId, current)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (this.locks.get(projectId) === current) this.locks.delete(projectId)
    }
  }

  private async ensureLayout(projectId: string): Promise<string> {
    const workspace = this.folder(projectId)
    await ensureDirectory(path.join(this.dataRoot, 'projects'))
    await ensureDirectory(path.dirname(workspace))
    await ensureDirectory(workspace)
    const marker = path.join(workspace, '.canai-workspace.json')
    if (!(await readJson<Record<string, unknown>>(marker))) {
      await writeJson(marker, { version: 1, projectId, source: 'local', createdAt: this.now() })
    }
    const manifestFile = path.join(workspace, 'manifest.json')
    if (!(await readJson<WorkspaceManifest>(manifestFile))) {
      await writeJson(manifestFile, { version: 1, projectId, headSeq: 0, materials: [] } satisfies WorkspaceManifest)
    }
    return workspace
  }

  private async manifest(projectId: string): Promise<WorkspaceManifest> {
    const workspace = await this.ensureLayout(projectId)
    const value = await readJson<WorkspaceManifest>(path.join(workspace, 'manifest.json'))
    if (!value || value.version !== 1 || value.projectId !== projectId || !Array.isArray(value.materials)) {
      throw new WorkspaceError('Workspace manifest is invalid', 500, 'WORKSPACE_CORRUPT')
    }
    return { version: 1, projectId: value.projectId, headSeq: value.headSeq, materials: value.materials }
  }

  private async paths(workspace: string): Promise<WorkspacePaths> {
    const state = await readJson<WorkspaceDiskState>(path.join(workspace, 'manifest.json'))
    if (state?._paths) return state._paths
    await ensureDirectory(path.join(workspace, 'state'))
    return (await readJson<WorkspacePaths>(path.join(workspace, 'state', 'paths.json'))) ?? {}
  }

  private async receipts(workspace: string): Promise<WorkspaceReceipt[]> {
    const state = await readJson<WorkspaceDiskState>(path.join(workspace, 'manifest.json'))
    if (state?._requests) return state._requests
    await ensureDirectory(path.join(workspace, 'state'))
    return (await readJson<WorkspaceReceipt[]>(path.join(workspace, 'state', 'requests.json'))) ?? []
  }

  private async receiptResponse(
    workspace: string,
    requestId: string,
    operation: WorkspaceReceipt['operation'],
    payload: unknown,
  ): Promise<WorkspaceMutation | null> {
    const existing = (await this.receipts(workspace)).find((item) => item.requestId === requestId)
    if (!existing) return null
    const payloadHash = hashPayload(payload)
    if (existing.operation !== operation || existing.payloadHash !== payloadHash) {
      throw new WorkspaceError('This requestId was already used with different content', 409, 'WORKSPACE_REQUEST_REUSE')
    }
    return clone(existing.response)
  }

  private async writeMaterialFile(workspace: string, material: WorkspaceMaterial, text = material.text): Promise<string> {
    const relative = path.join('Materials', `${material.id}${extensionFor(material.format)}`)
    await ensureDirectory(path.join(workspace, 'Materials'))
    await writeAtomic(path.join(workspace, relative), text)
    return relative
  }

  private async mappedFile(workspace: string, relative: string): Promise<string> {
    const safe = safeMappedPath(relative)
    if (!safe) throw new WorkspaceError('Invalid material path', 409, 'WORKSPACE_PATH_INVALID')
    let current = workspace
    const segments = safe.split(path.sep)
    for (const segment of segments.slice(0, -1)) {
      current = path.join(current, segment)
      await ensureDirectory(current)
    }
    const file = path.join(workspace, safe)
    const info = await fs.lstat(file).catch((error) => { if (isNotFound(error)) return null; throw error })
    if (info && (info.isSymbolicLink() || !info.isFile())) throw new WorkspaceError('Material must be a regular file', 409, 'WORKSPACE_PATH_INVALID')
    return file
  }

  private async writeVersion(workspace: string, material: WorkspaceMaterial): Promise<void> {
    await ensureDirectory(path.join(workspace, 'state'))
    await ensureDirectory(path.join(workspace, 'state', 'versions'))
    await ensureDirectory(path.join(workspace, 'state', 'versions', material.id))
    const file = path.join(workspace, 'state', 'versions', material.id, `${material.revision}.json`)
    const current = await readJson<WorkspaceMaterial>(file)
    if (current) {
      if (hashPayload(current) === hashPayload(material)) return
      const published = await readJson<WorkspaceManifest>(path.join(workspace, 'manifest.json'))
      const revision = published?.materials.find((item) => item.id === material.id)?.revision ?? 0
      if (revision >= material.revision) throw new WorkspaceError('Workspace version is immutable', 500, 'WORKSPACE_CORRUPT')
      // An interrupted operation may have prepared this unpublished version.
      // Published versions remain immutable; the manifest is the commit point.
    }
    await writeJson(file, material)
  }

  private async writeManifest(workspace: string, value: WorkspaceManifest, paths?: WorkspacePaths, receipt?: WorkspaceReceipt): Promise<void> {
    const entries = await this.receipts(workspace)
    const requests = receipt ? [...entries.filter((item) => item.requestId !== receipt.requestId), receipt] : entries
    // The content revision, file identity and replay receipt share one atomic commit.
    await writeJson(path.join(workspace, 'manifest.json'), {
      ...value, _paths: paths ?? await this.paths(workspace), _requests: requests.slice(-512),
    } satisfies WorkspaceDiskState)
  }

  async get(projectId: string): Promise<WorkspaceManifest> {
    return this.locked(projectId, async () => clone(await this.manifest(projectId)))
  }

  async create(
    projectId: string,
    input: { requestId: string; title: unknown; kind: unknown; format: unknown; text: unknown },
  ): Promise<WorkspaceMutation> {
    validateProjectId(projectId)
    const requestId = validateRequestId(input.requestId)
    const title = validateTitle(input.title)
    const kind = validateKind(input.kind)
    const format = validateFormat(input.format)
    const text = validateText(input.text)
    const payload = { title, kind, format, text }
    return this.locked(projectId, async () => {
      const workspace = await this.ensureLayout(projectId)
      const replay = await this.receiptResponse(workspace, requestId, 'create', payload)
      if (replay) return replay
      const manifest = await this.manifest(projectId)
      if (manifest.materials.length >= MAX_MATERIALS) throw new WorkspaceError('Workspace material limit reached', 413, 'WORKSPACE_LIMIT')
      if (totalTextBytes(manifest.materials) + Buffer.byteLength(text, 'utf8') > MAX_WORKSPACE_BYTES) {
        throw new WorkspaceError('Workspace text size limit reached', 413, 'WORKSPACE_LIMIT')
      }
      const material: WorkspaceMaterial = {
        id: `mat_${this.id().replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 48)}`,
        projectId,
        title,
        kind,
        format,
        text,
        checksum: checksum(text),
        revision: 1,
        state: 'active',
        createdAt: this.now(),
        updatedAt: this.now(),
        createdBy: this.actorId,
        updatedBy: this.actorId,
      }
      await ensureDirectory(path.join(workspace, 'Materials'))
      await this.writeMaterialFile(workspace, material)
      await this.writeVersion(workspace, material)
      const next: WorkspaceManifest = { ...manifest, headSeq: manifest.headSeq + 1, materials: [...manifest.materials, material] }
      const paths = await this.paths(workspace)
      paths[material.id] = path.join('Materials', `${material.id}${extensionFor(material.format)}`)
      const response = { material: clone(material), headSeq: next.headSeq }
      await this.writeManifest(workspace, next, paths, { requestId, operation: 'create', payloadHash: hashPayload(payload), response, createdAt: this.now() })
      this.emit({ projectId, headSeq: next.headSeq, requestId, material: clone(material) })
      return response
    })
  }

  async patch(
    projectId: string,
    materialId: string,
    input: { requestId: string; expectedRevision: unknown; patch: unknown },
  ): Promise<WorkspaceMutation> {
    validateProjectId(projectId)
    if (!MATERIAL_ID.test(materialId)) throw new WorkspaceError('Invalid material id')
    const requestId = validateRequestId(input.requestId)
    const expectedRevision = Number(input.expectedRevision)
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw new WorkspaceError('Invalid expectedRevision')
    if (!input.patch || typeof input.patch !== 'object' || Array.isArray(input.patch)) throw new WorkspaceError('A material patch is required')
    const rawPatch = input.patch as Record<string, unknown>
    const patch: WorkspacePatch = {}
    if ('title' in rawPatch) patch.title = validateTitle(rawPatch.title)
    if ('kind' in rawPatch) patch.kind = validateKind(rawPatch.kind)
    if ('text' in rawPatch) patch.text = validateText(rawPatch.text)
    if ('state' in rawPatch) patch.state = validateState(rawPatch.state)
    if (Object.keys(patch).length === 0) throw new WorkspaceError('The material patch is empty')
    const payload = { materialId, expectedRevision, patch }
    return this.locked(projectId, async () => {
      const workspace = await this.ensureLayout(projectId)
      const replay = await this.receiptResponse(workspace, requestId, 'patch', payload)
      if (replay) return replay
      const manifest = await this.manifest(projectId)
      const index = manifest.materials.findIndex((item) => item.id === materialId)
      if (index < 0) throw new WorkspaceError('Material not found', 404, 'WORKSPACE_NOT_FOUND')
      const current = manifest.materials[index]
      if (current.revision !== expectedRevision) {
        throw new WorkspaceError('Material changed on another device', 409, 'WORKSPACE_CONFLICT', {
          current: clone(current), headSeq: manifest.headSeq,
        })
      }
      const material: WorkspaceMaterial = {
        ...current,
        ...patch,
        checksum: patch.text === undefined ? current.checksum : checksum(patch.text),
        revision: current.revision + 1,
        updatedAt: this.now(),
        updatedBy: this.actorId,
      }
      const nextMaterials = manifest.materials.map((item, itemIndex) => itemIndex === index ? material : item)
      if (totalTextBytes(nextMaterials) > MAX_WORKSPACE_BYTES) {
        throw new WorkspaceError('Workspace text size limit reached', 413, 'WORKSPACE_LIMIT')
      }
      const paths = await this.paths(workspace)
      if (patch.text !== undefined) {
        const mapped = safeMappedPath(paths[material.id])
        if (mapped) {
          const file = await this.mappedFile(workspace, mapped)
          const disk = await fs.readFile(file, 'utf8').catch((error) => { if (isNotFound(error)) return null; throw error })
          if (disk !== null && checksum(disk) !== current.checksum) {
            throw new WorkspaceError('The file changed in the project folder. Check the folder before saving.', 409, 'WORKSPACE_CONFLICT', { current: clone(current), headSeq: manifest.headSeq })
          }
          await writeAtomic(file, material.text)
        } else {
          paths[material.id] = await this.writeMaterialFile(workspace, material)
        }
      }
      await this.writeVersion(workspace, material)
      const next: WorkspaceManifest = {
        ...manifest,
        headSeq: manifest.headSeq + 1,
        materials: nextMaterials,
      }
      const response = { material: clone(material), headSeq: next.headSeq }
      await this.writeManifest(workspace, next, paths, { requestId, operation: 'patch', payloadHash: hashPayload(payload), response, createdAt: this.now() })
      this.emit({ projectId, headSeq: next.headSeq, requestId, material: clone(material) })
      return response
    })
  }

  async versions(projectId: string, materialId: string): Promise<WorkspaceMaterial[]> {
    validateProjectId(projectId)
    if (!MATERIAL_ID.test(materialId)) throw new WorkspaceError('Invalid material id')
    return this.locked(projectId, async () => {
      const workspace = await this.ensureLayout(projectId)
      const current = (await this.manifest(projectId)).materials.find((item) => item.id === materialId)
      if (!current) throw new WorkspaceError('Material not found', 404, 'WORKSPACE_NOT_FOUND')
      let entries: WorkspaceMaterial[] = []
      try {
        const versionsDir = path.join(workspace, 'state', 'versions', materialId)
        await ensureDirectory(path.join(workspace, 'state'))
        await ensureDirectory(path.join(workspace, 'state', 'versions'))
        await ensureDirectory(versionsDir)
        for (const name of await fs.readdir(versionsDir)) {
          if (!/^\d+\.json$/u.test(name)) continue
          const revision = Number(name.slice(0, -5))
          if (revision > current.revision) continue // Prepared versions are invisible until the manifest commits.
          const value = await readJson<WorkspaceMaterial>(path.join(versionsDir, name))
          if (value && value.id === materialId && value.projectId === projectId && value.revision === revision) entries.push(value)
        }
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
      if (entries.length === 0) entries = [current]
      return entries.sort((a, b) => a.revision - b.revision).map(clone)
    })
  }

  async search(projectId: string, query: string): Promise<WorkspaceSearchItem[]> {
    validateProjectId(projectId)
    if (typeof query !== 'string' || query.length > 200) throw new WorkspaceError('Search query is too long')
    const q = query.trim().toLocaleLowerCase()
    if (!q) return []
    return this.locked(projectId, async () => {
      const manifest = await this.manifest(projectId)
      const terms = q.split(/\s+/u).filter(Boolean)
      const rows = manifest.materials.filter((item) => item.state === 'active').flatMap((item) => {
        const haystack = `${item.title}\n${item.text}`.toLocaleLowerCase()
        const exact = haystack.includes(q)
        const hits = terms.filter((term) => haystack.includes(term)).length
        if (!exact && hits === 0) return []
        const score = (exact ? 100 : 0) + hits * 10 + (item.title.toLocaleLowerCase().includes(q) ? 25 : 0)
        const textAt = item.text.toLocaleLowerCase().indexOf(q)
        const at = Math.max(0, textAt)
        const start = Math.max(0, at - 60)
        const excerpt = item.text.slice(start, start + MAX_EXCERPT_CHARS)
        return [{ materialId: item.id, title: item.title, revision: item.revision, checksum: item.checksum, excerpt, score }]
      })
      return rows.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title) || a.materialId.localeCompare(b.materialId)).slice(0, MAX_SEARCH_RESULTS)
    })
  }

  private async stableFile(file: string): Promise<{ text: string; format: WorkspaceMaterialFormat } | 'skip' | null> {
    const format = extensionOf(file)
    if (!format) return null
    try {
      const first = await fs.lstat(file)
      if (first.isSymbolicLink() || !first.isFile() || first.size > MAX_TEXT_CHARS * 4) return 'skip'
      const text = await fs.readFile(file, 'utf8')
      const second = await fs.lstat(file)
      if (second.isSymbolicLink() || second.size !== first.size || second.mtimeMs !== first.mtimeMs) return 'skip'
      if (text.length > MAX_TEXT_CHARS) return 'skip'
      return { text, format }
    } catch (error) {
      return isNotFound(error) ? null : 'skip'
    }
  }

  private async scanFiles(dir: string, depth = 0, result: string[] = []): Promise<string[]> {
    if (depth > 4 || result.length >= MAX_SCAN_FILES) return result
    let entries: import('node:fs').Dirent[]
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return result }
    for (const entry of entries) {
      if (result.length >= MAX_SCAN_FILES || ignoredName(entry.name)) continue
      const absolute = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) await this.scanFiles(absolute, depth + 1, result)
      else if (entry.isFile() && extensionOf(entry.name)) result.push(absolute)
    }
    return result
  }

  async scan(projectId: string): Promise<WorkspaceScanResult> {
    validateProjectId(projectId)
    return this.locked(projectId, async () => {
      const workspace = await this.ensureLayout(projectId)
      const materialsDir = path.join(workspace, 'Materials')
      try { await ensureDirectory(materialsDir) } catch {
        return { manifest: await this.manifest(projectId), discovered: 0, updated: 0, conflicts: [], errors: ['Materials folder is not available'] }
      }
      const manifest = await this.manifest(projectId)
      const paths = await this.paths(workspace)
      const files = await this.scanFiles(materialsDir)
      let imported = 0
      let updated = 0
      const errors: string[] = []
      const conflicts: string[] = []
      const events: WorkspaceEvent[] = []
      let headSeq = manifest.headSeq
      let materials = [...manifest.materials]
      for (const file of files) {
        const relative = path.relative(workspace, file)
        const read = await this.stableFile(file)
        if (!read || read === 'skip') { errors.push(`Skipped unstable or unreadable file: ${path.relative(materialsDir, file)}`); continue }
        const id = Object.entries(paths).find(([, mapped]) => mapped === relative)?.[0]
        const currentIndex = id ? materials.findIndex((item) => item.id === id) : -1
        if (currentIndex < 0) {
          if (materials.length >= MAX_MATERIALS) { errors.push('Workspace material limit reached'); continue }
          if (totalTextBytes(materials) + Buffer.byteLength(read.text, 'utf8') > MAX_WORKSPACE_BYTES) {
            errors.push('Workspace text size limit reached')
            continue
          }
          const title = path.basename(file, path.extname(file)).slice(0, MAX_TITLE_CHARS) || 'Imported note'
          const material: WorkspaceMaterial = {
            id: `mat_${this.id().replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 48)}`,
            projectId,
            title,
            kind: 'note',
            format: read.format,
            text: read.text,
            checksum: checksum(read.text),
            revision: 1,
            state: 'active',
            createdAt: this.now(),
            updatedAt: this.now(),
            createdBy: 'scan',
            updatedBy: 'scan',
          }
          materials.push(material)
          paths[material.id] = relative
          await this.writeVersion(workspace, material)
          imported++
          headSeq++
          events.push({ projectId, headSeq, requestId: `scan:${randomUUID()}`, material: clone(material) })
          continue
        }
        const current = materials[currentIndex]
        if (current.checksum === checksum(read.text)) continue
        const material: WorkspaceMaterial = {
          ...current,
          text: read.text,
          format: read.format,
          checksum: checksum(read.text),
          revision: current.revision + 1,
          updatedAt: this.now(),
          updatedBy: 'scan',
        }
        const candidate = materials.map((item, itemIndex) => itemIndex === currentIndex ? material : item)
        if (totalTextBytes(candidate) > MAX_WORKSPACE_BYTES) {
          errors.push('Workspace text size limit reached')
          continue
        }
        materials[currentIndex] = material
        await this.writeVersion(workspace, material)
        updated++
        headSeq++
        events.push({ projectId, headSeq, requestId: `scan:${randomUUID()}`, material: clone(material) })
      }
      if (imported || updated) {
        await this.writeManifest(workspace, { ...manifest, headSeq, materials }, paths)
        for (const event of events) this.emit(event)
      }
      return {
        manifest: clone({ ...manifest, headSeq, materials }),
        discovered: imported,
        updated,
        conflicts,
        errors,
      }
    })
  }

  async reveal(projectId: string): Promise<string> {
    const workspace = await this.ensureLayout(projectId)
    return workspace
  }
}

export const projectWorkspace = new ProjectWorkspaceRepository()
