import type { WorkspaceChangeAction, WorkspaceFileChangeView } from './contract.js'

/** A task-level review contains only changes proved by trusted tool receipts. */
export interface WorkspaceTaskChangesView {
  packageMaterials?:import('./contentPackage.js').PackageMaterialChoice[]
  taskId: string
  status: 'applied' | 'undone' | 'mixed' | 'conflict'
  files: WorkspaceFileChangeView[]
  directories?: import('../workspace-drafts/contract.js').WorkspaceDirectoryChangeView[]
  pathOperations?: import('../workspace-drafts/contract.js').WorkspacePathOperationView[]
  canvas?: Array<{ itemId: string; materialId?:string; name: string; kind: string; status: 'applied' | 'undone' | 'conflict'; before: Record<string, unknown> | null; after: Record<string, unknown>; linkedPath?: string; conflict?: string }>
  canvasLegacy?: boolean
  pendingAction?: { requestId: string; action: WorkspaceChangeAction; message?: string }
  board?: { snapshot: unknown; revision: number }
  canUndo: boolean
  canRedo: boolean
  conflict?: string
  history: Array<{ id: string; action: WorkspaceChangeAction; status: 'done' | 'error'; at: number; message?: string }>
}
