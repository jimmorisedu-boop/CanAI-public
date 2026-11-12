/** Public, filesystem-free contract for assistant workspace file changes. */
export type WorkspaceChangeAction = 'undo' | 'redo'

export interface WorkspaceFileChangeDiffLine {
  kind: 'context' | 'added' | 'removed'
  text: string
  oldLine?: number
  newLine?: number
}

export interface WorkspaceFileChangeView {
  changeId: string
  operationId: string
  path: string
  kind: 'created' | 'modified' | 'deleted'
  status: 'applied' | 'undone'
  beforeChecksum: string | null
  afterChecksum: string | null
  diff: {
    lines: WorkspaceFileChangeDiffLine[]
    truncated: boolean
    binary?: boolean
  }
  canUndo: boolean
  canRedo: boolean
  conflict?: string
  history: Array<{
    id: string
    action: 'write' | WorkspaceChangeAction
    status: 'done' | 'error'
    at: number
    message?: string
  }>
}
