import { apiRequest } from '../../api'
import { documentTransport } from './documentTransport'
import { personalMemoryTransport } from './personalMemoryTransport'
import type { MaterialInput, MaterialPatch, WorkspaceChange, WorkspaceManifest, WorkspaceMaterial, WorkspaceTransport } from './types'

const deviceTransports = new Map<string, WorkspaceTransport>()
export function registerWorkspaceTransport(projectId: string, transport: WorkspaceTransport): () => void {
  deviceTransports.set(projectId, transport)
  return () => { if (deviceTransports.get(projectId) === transport) deviceTransports.delete(projectId) }
}

export function workspacePath(projectId: string): string {
  const serverId = projectId.startsWith('local:') ? projectId.slice(6) : projectId
  return `/api/projects/${encodeURIComponent(serverId)}/workspace`
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

export function workspaceTransport(projectId: string): WorkspaceTransport {
  const device = deviceTransports.get(projectId)
  if (device) return device
  const base = workspacePath(projectId)
  const sourceId = /^(?:cloud|local):/u.test(projectId) ? projectId.slice(6) : projectId
  const scoped = (material: WorkspaceMaterial): WorkspaceMaterial => {
    if (material.projectId !== sourceId && material.projectId !== projectId) throw new Error('The document belongs to another board.')
    return { ...material, projectId }
  }
  const result = (value: Pick<WorkspaceChange, 'material' | 'headSeq'>) => ({ ...value, material: scoped(value.material) })
  return {
    documents: documentTransport(base, sourceId),
    personalMemory: personalMemoryTransport(base, sourceId),
    load: async () => {
      const manifest = await apiRequest<WorkspaceManifest>(base)
      if (manifest.projectId !== sourceId && manifest.projectId !== projectId) throw new Error('The materials belong to another board.')
      return { ...manifest, projectId, materials: manifest.materials.map(scoped) }
    },
    create: async (requestId: string, input: MaterialInput) => result(await apiRequest<Pick<WorkspaceChange, 'material' | 'headSeq'>>(`${base}/materials`, json('POST', { requestId, ...input }))),
    update: async (id: string, requestId: string, expectedRevision: number, patch: MaterialPatch) => result(
      await apiRequest<Pick<WorkspaceChange, 'material' | 'headSeq'>>(`${base}/materials/${encodeURIComponent(id)}`, json('PATCH', { requestId, expectedRevision, patch })),
    ),
    subscribe(change, opened, failed) {
      const source = new EventSource(`${base}/events`)
      source.onopen = opened
      source.onerror = failed
      source.addEventListener('workspace.changed', (message) => {
        try {
          const event = JSON.parse((message as MessageEvent<string>).data) as WorkspaceChange
          if (event.material && Number.isSafeInteger(event.headSeq) && (event.projectId === sourceId || event.projectId === projectId)) {
            change({ ...event, projectId, material: scoped(event.material) })
          }
        } catch { failed() }
      })
      return () => source.close()
    },
  }
}

export const workspaceFiles = {
  scan: (projectId: string) => apiRequest<{ manifest: WorkspaceManifest; discovered: number; updated: number; conflicts: unknown[]; errors: unknown[] }>(`${workspacePath(projectId)}/scan`, json('POST', {})),
  reveal: (projectId: string) => apiRequest(`${workspacePath(projectId)}/reveal`, json('POST', {})),
  versions: (projectId: string, materialId: string) => deviceTransports.get(projectId)?.versions?.(materialId)
    ?? apiRequest<{ versions: WorkspaceMaterial[] }>(`${workspacePath(projectId)}/materials/${encodeURIComponent(materialId)}/versions`),
}

export function workspacePersonalMemory(projectId: string) {
  return deviceTransports.get(projectId)?.personalMemory ?? personalMemoryTransport(workspacePath(projectId), /^(?:cloud|local):/u.test(projectId) ? projectId.slice(6) : projectId)
}

export interface WorkspaceFolderStatus {
  supported: boolean
  connected: boolean
  fileToolsReady?: boolean
  status: 'unselected' | 'ready' | 'missing' | 'error'
  displayName?: string
  path?: string
  lastSyncAt?: number
  notice?: string
  syncEdits?: boolean
  pendingEdits?: number
  offline?: boolean
  syncing?: boolean
  conflicts?: Array<{ materialId: string; title: string; relativePath: string; localChecksum: string; remoteRevision: number; localText: string; remoteText: string }>
}

export interface WorkspaceFolderSelection {
  selectionId: string
  path: string
  displayName: string
}

function folderStatus(value: unknown): WorkspaceFolderStatus {
  if (!value || typeof value !== 'object') throw new Error('Invalid project-folder status')
  const status = value as Record<string, unknown>
  if (typeof status.supported !== 'boolean' || typeof status.connected !== 'boolean'
    || !['unselected', 'ready', 'missing', 'error'].includes(String(status.status))) {
    throw new Error('Invalid project-folder status')
  }
  // An unsupported device never exposes another computer's filesystem path.
  return {
    supported: status.supported,
    connected: status.connected,
    ...(typeof status.fileToolsReady === 'boolean' ? { fileToolsReady: status.fileToolsReady } : {}),
    status: status.status as WorkspaceFolderStatus['status'],
    ...(status.supported && typeof status.path === 'string' ? { path: status.path } : {}),
    ...(typeof status.displayName === 'string' ? { displayName: status.displayName } : {}),
    ...(typeof status.lastSyncAt === 'number' ? { lastSyncAt: status.lastSyncAt } : {}),
    ...(typeof status.notice === 'string' ? { notice: status.notice } : {}),
    ...(typeof status.syncEdits === 'boolean' ? { syncEdits: status.syncEdits } : {}),
    ...(typeof status.pendingEdits === 'number' ? { pendingEdits: status.pendingEdits } : {}),
    ...(typeof status.offline === 'boolean' ? { offline: status.offline } : {}),
    ...(typeof status.syncing === 'boolean' ? { syncing: status.syncing } : {}),
    ...(status.supported && Array.isArray(status.conflicts) ? { conflicts: status.conflicts as WorkspaceFolderStatus['conflicts'] } : {}),
  }
}

export const workspaceFolder = {
  status: async (projectId: string) => folderStatus(await apiRequest<unknown>(`${workspacePath(projectId)}/folder`)),
  browse: async (projectId: string): Promise<WorkspaceFolderSelection | { cancelled: true }> => {
    const value = await apiRequest<WorkspaceFolderSelection | { cancelled: true }>(`${workspacePath(projectId)}/folder/browse`, json('POST', {}), 310_000)
    if (value && 'cancelled' in value && value.cancelled === true) return { cancelled: true }
    if (!value || !('selectionId' in value) || typeof value.selectionId !== 'string' || !value.selectionId
      || typeof value.path !== 'string' || !value.path || typeof value.displayName !== 'string') {
      throw new Error('Invalid project-folder selection')
    }
    return value
  },
  bind: async (projectId: string, selectionId: string) => folderStatus(await apiRequest<unknown>(`${workspacePath(projectId)}/folder/bind`, json('POST', { selectionId }))),
  reconnect: async (projectId: string) => folderStatus(await apiRequest<unknown>(`${workspacePath(projectId)}/folder/reconnect`, json('POST', {}))),
  sync: async (projectId: string) => folderStatus(await apiRequest<unknown>(`${workspacePath(projectId)}/folder/sync`, json('POST', {}))),
  setting: async (projectId: string, syncEdits: boolean) => folderStatus(await apiRequest<unknown>(`${workspacePath(projectId)}/folder/settings`, json('POST', { syncEdits }))),
  resolve: async (projectId: string, input: { materialId: string; localChecksum: string; remoteRevision: number; choice: 'local' | 'shared' }) => folderStatus(await apiRequest<unknown>(`${workspacePath(projectId)}/folder/resolve`, json('POST', input))),
  reveal: (projectId: string) => apiRequest(`${workspacePath(projectId)}/folder/reveal`, json('POST', {})),
}
