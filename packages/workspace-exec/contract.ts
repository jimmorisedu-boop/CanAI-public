/** Public command state contains no host executable or absolute workspace path. */
export type WorkspaceProgram = 'node' | 'ffmpeg' | 'python'
export type WorkspaceRunStatus = 'starting' | 'running' | 'passed' | 'failed' | 'cancelled' | 'timed_out' | 'output_limit' | 'interrupted'
export interface WorkspaceRunView {
  runId: string
  operationId: string
  program: WorkspaceProgram
  args: string[]
  status: WorkspaceRunStatus
  exitCode?: number
  startedAt?: string
  finishedAt?: string
  stdout: string
  stderr: string
  truncated: boolean
  sandbox: 'windows-appcontainer'
  network: 'disabled'
  error?: string
}
export const WORKSPACE_EXEC_TOOLS = ['workspace.import_canvas', 'workspace.stage_files', 'workspace.run_command', 'workspace.read_output', 'workspace.publish_output'] as const
export type WorkspaceExecTool = typeof WORKSPACE_EXEC_TOOLS[number]
