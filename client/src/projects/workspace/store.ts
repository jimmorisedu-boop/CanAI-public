import type { MaterialInput, MaterialPatch, WorkspaceChange, WorkspaceManifest, WorkspaceMaterial, WorkspaceTransport } from './types'
import { newId } from '../../ui/ids'

interface Pending {
  requestId: string
  materialId: string
  material: WorkspaceMaterial
}
export interface WorkspaceSnapshot {
  materials: Array<WorkspaceMaterial & { saving?: boolean }>
  loading: boolean
  reconnecting: boolean
  headSeq: number
  error: unknown
  accessDenied: boolean
}

/** Canonical revisions plus pending local edits; late responses never replace a newer revision. */
export class WorkspaceStore {
  private canonical = new Map<string, WorkspaceMaterial>()
  private pending = new Map<string, Pending>()
  private retryIds = new Map<string, string>()
  private listeners = new Set<() => void>()
  private loadNumber = 0
  private accessEpoch = 0
  private snapshot: WorkspaceSnapshot = { materials: [], loading: true, reconnecting: false, headSeq: 0, error: null, accessDenied: false }

  constructor(readonly projectId: string, private transport: WorkspaceTransport, private id: () => string = newId) {}

  getSnapshot = (): WorkspaceSnapshot => this.snapshot
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(patch: Partial<WorkspaceSnapshot> = {}): void {
    const visible = new Map<string, WorkspaceMaterial & { saving?: boolean }>(this.canonical)
    for (const entry of this.pending.values()) visible.set(entry.materialId, { ...entry.material, saving: true })
    this.snapshot = {
      ...this.snapshot, ...patch,
      materials: [...visible.values()].filter((item) => item.state === 'active').sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
    }
    for (const listener of this.listeners) listener()
  }

  private accept(material: WorkspaceMaterial): void {
    if (!material || material.projectId !== this.projectId) return
    const current = this.canonical.get(material.id)
    if (!current || material.revision >= current.revision) this.canonical.set(material.id, material)
  }

  applyManifest(manifest: WorkspaceManifest): void {
    if (manifest.projectId !== this.projectId) return
    for (const material of manifest.materials) this.accept(material)
    this.emit({ headSeq: Math.max(this.snapshot.headSeq, manifest.headSeq), loading: false, error: null, accessDenied: false })
  }

  receive = (event: WorkspaceChange): void => {
    if (event.projectId !== this.projectId || this.snapshot.accessDenied) return
    this.accept(event.material)
    this.pending.delete(event.requestId)
    this.emit({ headSeq: Math.max(this.snapshot.headSeq, event.headSeq) })
  }

  async load(): Promise<void> {
    const number = ++this.loadNumber
    try {
      const manifest = await this.transport.load()
      if (number === this.loadNumber) this.applyManifest(manifest)
    } catch (error) {
      if (number !== this.loadNumber) return
      const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
      if (status === 401 || status === 403 || status === 404) {
        this.accessEpoch++
        this.canonical.clear()
        this.pending.clear()
        this.retryIds.clear()
        this.emit({ loading: false, error, accessDenied: true })
        return
      }
      this.emit({ loading: false, error })
    }
  }

  connect(): () => void {
    return this.transport.subscribe?.(this.receive, () => {
      this.emit({ reconnecting: false })
      void this.load()
    }, () => {
      if (this.snapshot.reconnecting) return
      this.emit({ reconnecting: true })
      // EventSource hides HTTP status. Recheck ACL once per disconnect, so a
      // revoked stream cannot leave cached project content on screen.
      void this.load()
    }) ?? (() => {})
  }

  create(input: MaterialInput): Promise<WorkspaceMaterial> {
    const retryKey = JSON.stringify(['create', input.title, input.kind, input.format, input.text])
    const requestId = this.retryIds.get(retryKey) ?? this.id()
    const time = Date.now()
    const material: WorkspaceMaterial = {
      ...input, id: `pending:${requestId}`, projectId: this.projectId, checksum: '', revision: 0,
      state: 'active', createdAt: time, updatedAt: time, createdBy: '', updatedBy: '',
    }
    return this.mutate({ requestId, materialId: material.id, material }, () => this.transport.create(requestId, input), retryKey)
  }

  update(material: WorkspaceMaterial, patch: MaterialPatch): Promise<WorkspaceMaterial> {
    if ([...this.pending.values()].some((entry) => entry.materialId === material.id)) return Promise.reject(new Error('This document is still saving.'))
    const retryKey = JSON.stringify(['update', material.id, material.revision, patch.title, patch.kind, patch.text, patch.state])
    const requestId = this.retryIds.get(retryKey) ?? this.id()
    return this.mutate({ requestId, materialId: material.id, material: { ...material, ...patch, updatedAt: Date.now() } }, () => (
      this.transport.update(material.id, requestId, material.revision, patch)
    ), retryKey)
  }

  private async mutate(entry: Pending, send: () => Promise<Pick<WorkspaceChange, 'material' | 'headSeq'>>, retryKey: string): Promise<WorkspaceMaterial> {
    if (this.snapshot.accessDenied) throw Object.assign(new Error('Project material access has changed.'), { status: 403 })
    const epoch = this.accessEpoch
    this.pending.set(entry.requestId, entry)
    this.emit({ error: null }) // Synchronous UI feedback precedes network I/O.
    try {
      const result = await send()
      if (epoch !== this.accessEpoch || this.snapshot.accessDenied) throw Object.assign(new Error('Project material access has changed.'), { status: 403 })
      this.accept(result.material)
      this.pending.delete(entry.requestId)
      this.retryIds.delete(retryKey)
      this.emit({ headSeq: Math.max(this.snapshot.headSeq, result.headSeq) })
      return result.material
    } catch (error) {
      if (epoch !== this.accessEpoch) throw error
      this.pending.delete(entry.requestId)
      const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0
      if (!status || status >= 500) {
        // The server may have committed before its reply was lost. An exact
        // retry uses the same receipt; deliberately creating again after a
        // successful response still receives a fresh ID.
        this.retryIds.set(retryKey, entry.requestId)
        while (this.retryIds.size > 8) this.retryIds.delete(this.retryIds.keys().next().value!)
      }
      this.emit({ error }) // Roll back this operation only; newer peer edits remain.
      void this.load()
      throw error
    }
  }
}
