import type { WorkspaceTaskChangesView } from '../../../../packages/workspace-changes/taskContract'

export type TaskChangeResponse = { changes: WorkspaceTaskChangesView }
export type TaskChangeBoardRunner = (run: (revision: number) => Promise<TaskChangeResponse>) => Promise<TaskChangeResponse>
let active: { projectId: string; run: TaskChangeBoardRunner } | null = null

export function registerTaskChangeBoard(projectId: string, run: TaskChangeBoardRunner): () => void {
  const registration = { projectId: projectId.replace(/^local:/u, ''), run }
  active = registration
  return () => { if (active === registration) active = null }
}

export function runTaskChangeOnBoard(projectId: string, run: (revision: number) => Promise<TaskChangeResponse>): Promise<TaskChangeResponse> {
  if (!active || active.projectId !== projectId.replace(/^local:/u, '')) return Promise.reject(new Error('Wait for the local board to finish loading'))
  return active.run(run)
}
