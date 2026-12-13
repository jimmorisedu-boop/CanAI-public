export type MaterialKind = 'brief' | 'note' | 'reference' | 'memory'
import type { WorkspaceDocument } from '../../../../packages/document-analysis/types'
import type { PersonalMemoryTransport } from './personalMemoryTransport'
export type { WorkspaceDocument } from '../../../../packages/document-analysis/types'
export interface WorkspaceDocumentTransport {
  list(): Promise<WorkspaceDocument[]>
  upload(file: File): Promise<WorkspaceDocument>
  retry(id: string): Promise<WorkspaceDocument>
  download(id: string): Promise<Blob>
  pageImage?(id: string, page: number): Promise<Blob>
  pageImageUrl?(id: string, page: number): string
}
export interface WorkspaceMaterial {
  id: string
  projectId: string
  title: string
  kind: MaterialKind
  format: 'text' | 'markdown'
  text: string
  checksum: string
  revision: number
  state: 'active' | 'archived'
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
export type MaterialInput = Pick<WorkspaceMaterial, 'title' | 'kind' | 'format' | 'text'>
export type MaterialPatch = Partial<Pick<WorkspaceMaterial, 'title' | 'kind' | 'text' | 'state'>>
export interface WorkspaceChange {
  projectId: string
  headSeq: number
  requestId: string
  material: WorkspaceMaterial
}
export interface WorkspaceTransport {
  personalMemory?: PersonalMemoryTransport
  documents?: WorkspaceDocumentTransport
  versions?(id: string): Promise<{ versions: WorkspaceMaterial[] }>
  load(): Promise<WorkspaceManifest>
  create(requestId: string, input: MaterialInput): Promise<Pick<WorkspaceChange, 'material' | 'headSeq'>>
  update(id: string, requestId: string, expectedRevision: number, patch: MaterialPatch): Promise<Pick<WorkspaceChange, 'material' | 'headSeq'>>
  subscribe?(change: (event: WorkspaceChange) => void, opened: () => void, failed: () => void): () => void
}
