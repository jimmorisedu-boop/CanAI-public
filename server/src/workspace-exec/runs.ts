import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { WorkspaceProgram, WorkspaceRunStatus, WorkspaceRunView } from '../../../packages/workspace-exec/contract.js'
import type { AgentTaskRecord } from '../agents/types.js'
import type { ToolExecutionContext } from '../agents/tool-shared.js'
import { AgentToolError } from '../agents/tool-shared.js'
import { WorkspaceExecRuntime } from './runtime.js'
import { atomicJson, hash, readJson, validateWorkTree } from './io.js'

interface RunRecord { taskId: string; operationId: string; runId: string; program: WorkspaceProgram; args: string[]; timeoutMs: number; argsHash: string; createdAt: number; helper?: string }
interface NativeResult { status: WorkspaceRunStatus; exitCode?: number; startedAt?: string; finishedAt?: string; updatedAt?: string; error?: string; helperPid?: number; helperTicks?: string }
const TERMINAL = new Set<WorkspaceRunStatus>(['passed', 'failed', 'cancelled', 'timed_out', 'output_limit', 'interrupted'])
export class WorkspaceCommandRuns {
  private readonly locks = new Map<string, Promise<WorkspaceRunView>>()
  private readonly activeTasks = new Set<string>()
  constructor(private readonly root: string, private readonly runtime = new WorkspaceExecRuntime()) {}
  private taskRoot(taskId: string) { return path.join(this.root, hash(taskId)) }
  private runRoot(taskId: string, operationId: string) { return path.join(this.taskRoot(taskId), hash(operationId)) }
  async run(task: AgentTaskRecord, work: string, raw: Record<string, unknown>, operationId: string, execution?: ToolExecutionContext): Promise<WorkspaceRunView> {
    const program = raw.program
    if (program !== 'node' && program !== 'ffmpeg' && program !== 'python') throw new AgentToolError('WORKSPACE_EXEC_PROGRAM_INVALID', 'Choose an available Node.js, Python or FFmpeg runtime')
    if (!Array.isArray(raw.args) || raw.args.length > 64 || raw.args.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 16000) || JSON.stringify(raw.args).length > 60000) throw new AgentToolError('WORKSPACE_EXEC_ARGUMENTS_INVALID', 'Command arguments exceed their limits')
    const timeoutMs = raw.timeoutMs ?? 60000
    if (!Number.isInteger(timeoutMs) || Number(timeoutMs) < 100 || Number(timeoutMs) > 300000) throw new AgentToolError('WORKSPACE_EXEC_TIMEOUT_INVALID', 'Command timeout must be between 100 and 300000 ms')
    // Node 22's test worker pipes hang in AppContainer (libuv #5181).
    // Keep OS isolation and run test files in one Node process instead.
    const args=[...(raw.args as string[])]
    const [uvMajor,uvMinor]=process.versions.uv.split('.').map(Number)
    if(process.platform==='win32'&&(uvMajor<1||uvMajor===1&&uvMinor<53)&&program==='node'&&args.includes('--test')){
      if(args.some(arg=>arg.startsWith('--experimental-test-isolation='))){if(!args.includes('--experimental-test-isolation=none'))throw new AgentToolError('WORKSPACE_EXEC_NODE_IPC','Use --experimental-test-isolation=none in Windows AppContainer')}
      else args.unshift('--experimental-test-isolation=none')
    }
    const key = `${task.taskId}:${operationId}`
    const prior = this.locks.get(key)
    if (prior) return prior
    if (this.activeTasks.has(task.taskId)) throw new AgentToolError('WORKSPACE_EXEC_BUSY', 'Only one command may run in a task at a time')
    this.activeTasks.add(task.taskId)
    const promise = this.execute(task, work, { taskId: task.taskId, operationId, runId: hash(key).slice(0, 32), program, args, timeoutMs: Number(timeoutMs), argsHash: hash(JSON.stringify({ program, args, timeoutMs })), createdAt: Date.now() }, execution)
    this.locks.set(key, promise)
    try { return await promise } finally { this.locks.delete(key); this.activeTasks.delete(task.taskId) }
  }
  private async execute(task: AgentTaskRecord, work: string, proposed: RunRecord, execution?: ToolExecutionContext): Promise<WorkspaceRunView> {
    const dir = this.runRoot(task.taskId, proposed.operationId), file = path.join(dir, 'run.json')
    let record = await readJson<RunRecord>(file)
    if (record && record.argsHash !== proposed.argsHash) throw new AgentToolError('OPERATION_CONFLICT', 'The command operation was already used with different arguments')
    if (!record) {
      const previousRuns = await this.list(task.taskId)
      if (previousRuns.length >= 8) throw new AgentToolError('WORKSPACE_EXEC_LIMIT', 'The task reached its eight-command allowance')
      const active = previousRuns.find(row => !TERMINAL.has(row.status))
      if (active) throw new AgentToolError('WORKSPACE_EXEC_BUSY', 'Wait for or stop the active project command')
      await execution?.assertTaskActive?.()
      const helper = await this.runtime.helper(), executable = await this.runtime.stage(proposed.program, work)
      await validateWorkTree(work)
      await fs.mkdir(path.join(work, '.canai-home'), { recursive: true })
      record = { ...proposed, helper }
      await atomicJson(file, record)
      await atomicJson(path.join(dir, 'manifest.json'), {
        work, executable, args: proposed.program === 'node' ? ['--preserve-symlinks', '--preserve-symlinks-main', ...proposed.args] : proposed.args,
        timeoutMs: proposed.timeoutMs, identity: proposed.runId, environment: this.runtime.environment(work, executable),
      })
      const launch = async () => {
        const child = spawn(helper, [path.join(dir, 'manifest.json')], { windowsHide: true, detached: true, stdio: 'ignore' })
        await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
        child.unref()
      }
      try { if (execution?.canCommit) await execution.canCommit(launch); else await launch() }
      catch (error) { await atomicJson(path.join(dir, 'result.json'), { status: 'failed', exitCode: 125, error: error instanceof Error ? error.message : String(error), finishedAt: new Date().toISOString() }); throw error }
    }
    let stopping = false
    while (true) {
      const result = await readJson<NativeResult>(path.join(dir, 'result.json'))
      if (result && TERMINAL.has(result.status)) return this.view(record, result, dir)
      const stale = Date.now() - Math.max(record.createdAt, Date.parse(result?.updatedAt ?? result?.startedAt ?? '') || 0) > (result?.status === 'running' ? 8000 : 60000)
      if (stale && !(result?.helperPid && result.helperTicks && record.helper && await this.runtime.alive(result.helperPid, result.helperTicks, record.helper))) {
        await fs.writeFile(path.join(dir, 'cancel'), 'Runner interrupted; do not start again')
        const interrupted: NativeResult = { status: 'interrupted', error: 'The command runner stopped. It was not started again automatically.', finishedAt: new Date().toISOString() }
        await atomicJson(path.join(dir, 'result.json'), interrupted)
        await this.runtime.cleanup(record.runId)
        return this.view(record, interrupted, dir)
      }
      if (!stopping && execution?.assertTaskActive) {
        try { await execution.assertTaskActive() } catch { stopping = true; await fs.writeFile(path.join(dir, 'cancel'), 'Task paused or stopped') }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  private async view(record: RunRecord, result: NativeResult | null, dir: string): Promise<WorkspaceRunView> {
    const read = async (name: string) => {
      const handle = await fs.open(path.join(dir, name), 'r').catch(() => null)
      if (!handle) return { text: '', truncated: false }
      try { const info = await handle.stat(), bytes = Buffer.alloc(Math.min(info.size, 12000)); await handle.read(bytes, 0, bytes.length, Math.max(0, info.size - bytes.length)); return { text: bytes.toString('utf8'), truncated: info.size > bytes.length } }
      finally { await handle.close() }
    }
    const [stdout, stderr] = await Promise.all([read('stdout.log'), read('stderr.log')])
    return { runId: record.runId, operationId: record.operationId, program: record.program, args: record.args, status: result?.status ?? 'starting', ...(result?.exitCode !== undefined ? { exitCode: result.exitCode } : {}), ...(result?.startedAt ? { startedAt: result.startedAt } : {}), ...(result?.finishedAt ? { finishedAt: result.finishedAt } : {}), ...(result?.error ? { error: result.error } : {}), stdout: stdout.text, stderr: stderr.text, truncated: stdout.truncated || stderr.truncated, sandbox: 'windows-appcontainer', network: 'disabled' }
  }
  async list(taskId: string): Promise<WorkspaceRunView[]> {
    const root = this.taskRoot(taskId), rows: Array<{ createdAt: number; view: WorkspaceRunView }> = []
    for (const name of await fs.readdir(root).catch(() => [])) {
      if (!/^[a-f0-9]{64}$/u.test(name)) continue
      const dir = path.join(root, name), record = await readJson<RunRecord>(path.join(dir, 'run.json'))
      if (record?.taskId === taskId) {
        let result = await readJson<NativeResult>(path.join(dir, 'result.json'))
        if ((!result || !TERMINAL.has(result.status)) && Date.now() - (Date.parse(result?.updatedAt ?? result?.startedAt ?? '') || record.createdAt) > (result ? 8000 : 60000)
          && !(result?.helperPid && result.helperTicks && record.helper && await this.runtime.alive(result.helperPid, result.helperTicks, record.helper))) {
          await fs.writeFile(path.join(dir, 'cancel'), 'Runner interrupted; do not start again')
          result = { status: 'interrupted', error: 'The command runner stopped. No automatic rerun was admitted.', finishedAt: new Date().toISOString() }
          await atomicJson(path.join(dir, 'result.json'), result)
          await this.runtime.cleanup(record.runId)
        }
        rows.push({ createdAt: record.createdAt, view: await this.view(record, result, dir) })
      }
    }
    return rows.sort((a, b) => a.createdAt - b.createdAt).slice(-32).map(row => row.view)
  }
  async stop(taskId: string, runId?: string): Promise<void> {
    for (const row of await this.list(taskId)) if ((!runId || row.runId === runId) && !TERMINAL.has(row.status)) await fs.writeFile(path.join(this.runRoot(taskId, row.operationId), 'cancel'), 'Stopped by the user')
  }
}
