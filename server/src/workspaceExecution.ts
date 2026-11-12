import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from './config.js'
import type { AgentTaskRecord } from './agents/types.js'
import { AgentToolError, type ToolExecutionContext } from './agents/tool-shared.js'
import type { WorkspaceFileTools } from './workspaceFileTools.js'
import type { WorkspaceFolderService } from './workspaceFolder.js'
import { assertWorkspacePathVisible, readWorkspaceIgnoreSnapshot } from './workspaceProjectContextVisibility.js'
import { WorkspaceCanvasInputs } from './workspaceCanvasInputs.js'
import { WorkspaceExecRuntime } from './workspace-exec/runtime.js'
import { WorkspaceCommandRuns } from './workspace-exec/runs.js'
import { WorkspaceOutputPublication } from './workspace-exec/publication.js'
import { boundedRead, hash, outputFiles, safePath, relativePath } from './workspace-exec/io.js'

/** Host-owned boundary: model JSON never names executables or host paths. */
export class WorkspaceExecution {
  readonly runs: WorkspaceCommandRuns
  readonly runtime: WorkspaceExecRuntime
  private readonly publication: WorkspaceOutputPublication
  readonly canvas: WorkspaceCanvasInputs
  constructor(private readonly options: { folders: Pick<WorkspaceFolderService, 'assertBinding'>; files: WorkspaceFileTools; mediaDir?: string; stateRoot?: string; runtime?: WorkspaceExecRuntime }) {
    const root = options.stateRoot ?? path.join(path.dirname(config.agentTasksFile), 'workspace-exec')
    this.runtime = options.runtime ?? new WorkspaceExecRuntime()
    this.runs = new WorkspaceCommandRuns(path.join(root, 'runs'), this.runtime)
    this.publication = new WorkspaceOutputPublication(path.join(root, 'publications'), options.files)
    this.canvas = new WorkspaceCanvasInputs(options.mediaDir ?? config.mediaDir)
  }
  async execute(task: AgentTaskRecord, tool: string, raw: unknown, operationId: string, execution?: ToolExecutionContext): Promise<Record<string, unknown>> {
    if (!task.input.workspaceStage7 || !task.workspaceBinding || task.projectRef.source !== 'local' || task.installationId) throw new AgentToolError('WORKSPACE_EXEC_NOT_AUTHORIZED', 'This task has no local command/canvas permission')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AgentToolError('INPUT_INVALID', 'Tool arguments must be an object')
    const args = raw as Record<string, unknown>
    await execution?.assertTaskActive?.()
    await this.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding)
    const work = path.join(task.workspacePath, 'exec-work')
    await fs.mkdir(work, { recursive: true })
    if (tool !== 'workspace.run_command' && (await this.runs.list(task.taskId)).some(row => row.status === 'starting' || row.status === 'running')) {
      throw new AgentToolError('WORKSPACE_EXEC_BUSY', 'Wait for or stop the command before accessing its working files')
    }
    if (tool === 'workspace.import_canvas') return this.canvas.stage(task, work)
    if (tool === 'workspace.stage_files') {
      if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > 32) throw new AgentToolError('WORKSPACE_EXEC_ARGUMENTS_INVALID', 'Stage between one and 32 visible project files')
      const files = []
      let totalBytes = 0
      for (const rawPath of args.paths) {
        const relative = relativePath(rawPath), source = await safePath(task.workspaceBinding.root, relative)
        assertWorkspacePathVisible(task.workspaceBinding.root, source, await readWorkspaceIgnoreSnapshot(task.workspaceBinding.root, source, task.workspaceBinding.draftTaskId ? task.workspaceBinding.root : undefined))
        const bytes = await boundedRead(source), target = await safePath(work, relative, true)
        totalBytes += bytes.length
        if (totalBytes > 128 * 1024 * 1024) throw new AgentToolError('WORKSPACE_EXEC_FILE_LIMIT', 'Stage at most 128 MB per operation')
        await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, bytes)
        files.push({ path: relative, bytes: bytes.length, checksum: hash(bytes) })
      }
      return { files, isolatedCopies: true }
    }
    if (tool === 'workspace.run_command') {
      if (task.input.workspaceExecEnabled !== true || task.workspaceBinding.execEnabled !== true) throw new AgentToolError('WORKSPACE_EXEC_NOT_AUTHORIZED', 'Command execution was not included in the accepted task estimate')
      if (!Array.isArray(task.input.workspacePrograms) || !task.input.workspacePrograms.includes(args.program)) throw new AgentToolError('WORKSPACE_EXEC_NOT_AUTHORIZED', 'This runtime was not included in the accepted task estimate')
      const result = await this.runs.run(task, work, args, operationId, execution)
      return { ...result, files: await outputFiles(work) }
    }
    if (tool === 'workspace.read_output') {
      const relative = relativePath(args.path), bytes = await boundedRead(await safePath(work, relative), 4 * 1024 * 1024)
      if (bytes.includes(0)) throw new AgentToolError('WORKSPACE_EXEC_BINARY_OUTPUT', 'Use publish_output for a media result; this reader accepts UTF-8 text')
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new AgentToolError('WORKSPACE_EXEC_BINARY_OUTPUT', 'The output is not UTF-8 text') }
      return { path: relative, text: text.slice(0, 12000), checksum: hash(bytes), bytes: bytes.length, truncated: text.length > 12000 }
    }
    if (tool === 'workspace.publish_output') {
      const active = (await this.runs.list(task.taskId)).find(row => row.status === 'starting' || row.status === 'running')
      if (active) throw new AgentToolError('WORKSPACE_EXEC_BUSY', 'Wait for or stop the command before publishing its output')
      return this.publication.publish(task, work, args, operationId, execution)
    }
    throw new AgentToolError('UNSUPPORTED_TOOL', 'Unknown command workspace tool')
  }
  async stop(taskId: string, runId?: string) { await this.runs.stop(taskId, runId) }
}
