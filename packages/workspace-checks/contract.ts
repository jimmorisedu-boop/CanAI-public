export type WorkspaceCheckName = 'test' | 'build' | 'check' | 'typecheck' | 'lint'
export type WorkspaceCheckStatus = 'running' | 'passed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted'

/** Bounded output from an explicitly admitted local project check. */
export interface WorkspaceCheckRunView {
  runId: string
  operationId: string
  check: WorkspaceCheckName
  projectPath: string
  commandLabel: string
  status: WorkspaceCheckStatus
  exitCode: number | null
  signal?: string | null
  startedAt: number
  finishedAt?: number
  durationMs?: number
  stdout: string
  stderr: string
  truncated: boolean
  error?: string
}
