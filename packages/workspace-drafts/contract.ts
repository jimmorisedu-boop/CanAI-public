import type { WorkspaceFileChangeDiffLine } from '../workspace-changes/contract.js'
import type { WorkspaceTaskChangesView } from '../workspace-changes/taskContract.js'

export type WorkspaceDraftStatus = 'preparing' | 'working' | 'ready' | 'applying' | 'applied' | 'discarded' | 'conflict'
export interface WorkspacePathOperationView { operationId: string; action: 'move' | 'delete'; kind: 'file' | 'directory'; source: string; target?: string; entries: number; kept?: boolean }
export interface WorkspaceDirectoryChangeView { path: string; kind: 'created' | 'deleted'; status?: 'applied' | 'undone'; conflict?: string }
export interface WorkspaceDraftFileView {
  path: string
  kind: 'created' | 'modified' | 'deleted'
  beforeChecksum: string | null
  afterChecksum: string | null
  beforeBytes: number
  afterBytes: number
  diff: { lines: WorkspaceFileChangeDiffLine[]; truncated: boolean; binary?: boolean }
  conflict?: string
}
export interface WorkspaceDraftView {
  packageCycle?:true
  cycleActive?:boolean
  refinement?:{taskId:string;itemId:string;canAdopt:boolean;adopted:boolean;conflict?:string;previous:Array<{itemId:string;snapshot:Record<string,unknown>}>}
  packageSelection?:{versions?:Array<{itemId:string;id:string;number:number;chosen:boolean;canvas:Array<{itemId:string;snapshot:Record<string,unknown>}>}>;revision:number;materials:import('../workspace-changes/contentPackage.js').PackageMaterialChoice[];canSelect:boolean;pendingRequestId?:string}
  taskId: string
  status: WorkspaceDraftStatus
  mode: 'copy' | 'git-worktree'
  createdAt: number
  files: WorkspaceDraftFileView[]
  directories?: WorkspaceDirectoryChangeView[]
  pathOperations?: WorkspacePathOperationView[]
  canvas: Array<{ itemId: string; name: string; kind: string; snapshot: Record<string, unknown>; before?: Record<string, unknown> | null; linkedPath?: string; conflict?: string }>
  canApply: boolean
  canDiscard: boolean
  conflict?: string
  requiredChecks: string[]
  checksCurrent: boolean
  keptPaths?: string[]
  appliedFileCount?: number
  pendingRequestId?: string
  pendingVerificationId?: string
  history: Array<{ id: string; action: 'apply' | 'discard'; status: 'requested' | 'done' | 'error'; at: number; message?: string }>
  appliedChanges?: WorkspaceTaskChangesView
  board?: { snapshot: unknown; revision: number }
}
