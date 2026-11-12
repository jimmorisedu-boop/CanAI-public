import type { WorkspaceFolderBinding, WorkspaceFolderRootIdentity } from '../workspaceFolder.js'
import type { WorkspaceDraftStatus } from '../../../packages/workspace-drafts/contract.js'

export interface DraftBaseFile { path: string; checksum: string; bytes: number; blob: string }
export interface DraftManifest { version: 1; complete?: boolean; files: DraftBaseFile[]; directories?: string[]; policyDirectories?: string[]; copiedFiles: number; copiedBytes: number }
export interface DraftChange { path: string; beforeChecksum: string | null; afterChecksum: string | null; beforeBytes: number; afterBytes: number; beforeBlob?: string; afterBlob?: string }
export interface DraftApplyFile extends DraftChange { operationId: string; done?: boolean; changeId?: string }
export interface WorkspaceDraftRecord {
  contentPackage?: import('./content-package.js').ContentPackageRecord
  version: 1
  root: string
  identity: WorkspaceFolderRootIdentity
  mode: 'copy' | 'git-worktree'
  git?: { executable: string; repository: string; head: string }
  status: WorkspaceDraftStatus
  createdAt: number
  baseFileCount: number
  copiedBytes: number
  application?: { requestId: string; phase: 'prepared' | 'files' | 'canvas' | 'done'; files: DraftApplyFile[]; fingerprint: string; at: number; error?: string; canvasOrder?: string[] }
  history: Array<{ id: string; action: 'apply' | 'discard'; status: 'requested' | 'done' | 'error'; at: number; message?: string }>
  resolutions?: Record<string, { path: string; checksum: string | null; blob?: string; state: 'prepared' | 'done'; at: number }>
  verifications?: Record<string, { fingerprint: string; state: 'requested' | 'done' }>
  pathOperations?: Record<string, import('./path-types.js').DraftPathOperation>
  pathKeeps?: Record<string, import('./path-types.js').DraftPathKeep>
  filesystem?: import('./path-types.js').DraftFilesystem
  imageEdits?: Record<string, { itemId: string; path: string; prompt: string; beforeChecksum: string | null; sourceChecksum: string }>
  imageSeries?: { preparationId: string; requestHash: string; itemIds: string[]; materials: Array<{itemId:string;path:string;caption?:{itemId:string;path:string;text:string}}> }
}
export type DraftBinding = WorkspaceFolderBinding & { draftTaskId: string }
