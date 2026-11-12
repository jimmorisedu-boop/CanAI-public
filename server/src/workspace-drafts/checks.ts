import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskRecord } from '../agents/types.js'
import { AgentToolError, type ToolExecutionContext } from '../agents/tool-shared.js'
import type { WorkspaceExecution } from '../workspaceExecution.js'
import type { WorkspaceCheckName, WorkspaceCheckRunView } from '../../../packages/workspace-checks/contract.js'
import { atomicJson, boundedRead, hash, safePath } from '../workspace-exec/io.js'
import { scanDraft } from './snapshot.js'

const CHECKS: WorkspaceCheckName[] = ['test', 'build', 'check', 'typecheck', 'lint']
interface SavedCheck { operationId: string; argumentsHash: string; check: WorkspaceCheckName; projectPath: string; startedAt: number; inputFingerprint: string; sourceFingerprint?: string; result?: WorkspaceCheckRunView }
export class WorkspaceDraftChecks {
  constructor(private readonly execution: WorkspaceExecution) {}
  private async manifest(task: AgentTaskRecord, raw: Record<string, unknown>) {
    const root = task.workspaceBinding!.root
    const projectPath = raw.projectPath === undefined || raw.projectPath === '.' ? '.' : String(raw.projectPath)
    const file = await safePath(root, projectPath === '.' ? 'package.json' : `${projectPath}/package.json`)
    const bytes = await boundedRead(file, 1_000_000), value = JSON.parse(bytes.toString('utf8')) as { scripts?: Record<string, unknown> }
    return { projectPath, scripts: value.scripts ?? {}, manifestHash: hash(bytes) }
  }
  async execute(task: AgentTaskRecord, tool: 'workspace.list_checks' | 'workspace.run_check', args: Record<string, unknown>, operationId: string, context?: ToolExecutionContext): Promise<Record<string, unknown>> {
    if (!task.workspaceDraft || !task.workspaceBinding?.draftTaskId || task.workspaceBinding.checksEnabled !== true || task.input.checksEnabled !== true) throw new AgentToolError('WORKSPACE_CHECKS_NOT_ENABLED', 'Draft project checks were not included in this task')
    const allowed = tool === 'workspace.list_checks' ? ['projectPath'] : ['projectPath', 'check', 'timeoutMs']
    if (Object.keys(args).some(key => !allowed.includes(key))) throw new AgentToolError('INPUT_INVALID', 'Unexpected project-check argument')
    const manifest = await this.manifest(task, args)
    if (tool === 'workspace.list_checks') return { ...manifest, scripts: undefined, checks: CHECKS.map(check => ({ check, available: typeof manifest.scripts[check] === 'string', ...(typeof manifest.scripts[check] === 'string' ? { script: manifest.scripts[check] } : {}) })), executionNote: 'Runs only in the private draft under Windows AppContainer; network is blocked; dependencies are copied, never installed.' }
    const check = args.check as WorkspaceCheckName
    if (!CHECKS.includes(check) || typeof manifest.scripts[check] !== 'string') throw new AgentToolError('WORKSPACE_CHECK_UNAVAILABLE', 'This draft has no requested npm script')
    const owner = path.dirname(task.workspaceDraft.root), records = path.join(owner, 'checks'), file = path.join(records, hash(operationId) + '.json')
    const argsHash = hash(JSON.stringify({ projectPath: manifest.projectPath, check, timeoutMs: args.timeoutMs ?? 120000, manifestHash: manifest.manifestHash }))
    let saved = await fs.readFile(file, 'utf8').then(text => JSON.parse(text) as SavedCheck).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null })
    if (saved && saved.argumentsHash !== argsHash) throw new AgentToolError('OPERATION_CONFLICT', 'The check operation was already used with other arguments')
    if (saved?.result) return { ...saved.result, sourceFingerprint: saved.sourceFingerprint }
    const logPath = path.join(task.workspaceDraft.root, '.canai-home', 'npm-cache', '_logs', '0000-00-00T00_00_00_000Z-debug-0.log')
    if (process.platform === 'win32' && logPath.length >= 260) {
      throw new AgentToolError('WORKSPACE_CHECK_RUNTIME', 'The draft check-data path is too long on Windows. Move CanAI or its data folder to a shorter path.')
    }
    if (!saved) {
      if ((await this.listRuns(task)).length >= 6) throw new AgentToolError('WORKSPACE_CHECK_LIMIT', 'The draft reached its six-check allowance')
      saved = { operationId, argumentsHash: argsHash, projectPath: manifest.projectPath, check, startedAt: Date.now(), inputFingerprint: (await scanDraft(task.workspaceDraft.root)).fingerprint }
      await atomicJson(file, saved)
    }
    const priorRun = (await this.execution.runs.list(task.taskId)).find(row => row.operationId === operationId)
    const npm = priorRun ? '.canai-runtime/npm/bin/npm-cli.js' : await this.stageNpm(task.workspaceDraft.root)
    const native = await this.execution.runs.run(task, task.workspaceDraft.root, {
      program: 'node', args: [npm, '--offline', '--no-audit', '--no-fund', '--prefix', manifest.projectPath, 'run', check], timeoutMs: args.timeoutMs ?? 120000,
    }, operationId, context)
    const source = await scanDraft(task.workspaceDraft.root)
    const result: WorkspaceCheckRunView = {
      runId: native.runId, operationId, projectPath: manifest.projectPath, check, commandLabel: `npm run ${check}`,
      status: native.status === 'passed' ? 'passed' : ['timed_out', 'cancelled', 'interrupted'].includes(native.status) ? native.status as 'timed_out' | 'cancelled' | 'interrupted' : 'failed',
      exitCode: native.exitCode ?? null, startedAt: saved.startedAt, finishedAt: Date.now(),
      stdout: native.stdout, stderr: native.stderr, truncated: native.truncated,
      ...(native.error ? { error: native.error } : {}),
    }
    await atomicJson(file, { ...saved, result, sourceFingerprint: saved.inputFingerprint })
    return { ...result, sourceFingerprint: saved.inputFingerprint, sourceChangedDuringCheck: source.fingerprint !== saved.inputFingerprint }
  }
  async listRuns(task: AgentTaskRecord): Promise<WorkspaceCheckRunView[]> {
    if (!task.workspaceDraft) return []
    const directory = path.join(path.dirname(task.workspaceDraft.root), 'checks'), result: WorkspaceCheckRunView[] = []
    for (const name of await fs.readdir(directory).catch(() => [])) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue
      const row = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8')) as SavedCheck
      if (row.result) result.push(row.result)
      else {
        const native = (await this.execution.runs.list(task.taskId)).find(run => run.operationId === row.operationId)
        result.push({ runId: native?.runId ?? hash(row.operationId).slice(0, 32), operationId: row.operationId, check: row.check, projectPath: row.projectPath, commandLabel: `npm run ${row.check}`, status: native && !['starting', 'running'].includes(native.status) ? 'interrupted' : 'running', exitCode: native?.exitCode ?? null, startedAt: row.startedAt, stdout: native?.stdout ?? '', stderr: native?.stderr ?? '', truncated: native?.truncated ?? false })
      }
    }
    return result.sort((a, b) => a.startedAt - b.startedAt)
  }
  async current(task: AgentTaskRecord, fingerprint: string, required: string[]): Promise<boolean> {
    if (!required.length) return true
    if (!task.workspaceDraft) return false
    const directory = path.join(path.dirname(task.workspaceDraft.root), 'checks'), latest = new Map<string, SavedCheck>()
    for (const name of await fs.readdir(directory).catch(() => [])) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue
      const row = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8')) as SavedCheck
      if (!latest.has(row.check) || latest.get(row.check)!.startedAt < row.startedAt) latest.set(row.check, row)
    }
    return required.every(name => latest.get(name)?.result?.status === 'passed' && latest.get(name)?.sourceFingerprint === fingerprint)
  }
  private async stageNpm(root: string): Promise<string> {
    const source = path.join(path.dirname(process.execPath), 'node_modules', 'npm'), target = path.join(root, '.canai-runtime', 'npm')
    let files = 0, bytes = 0
    const copy = async (from: string, to: string, depth: number): Promise<void> => {
      if (depth > 32) throw new AgentToolError('WORKSPACE_CHECK_RUNTIME', 'The bundled npm runtime exceeds its staging limit')
      const info = await fs.lstat(from)
      if (info.isSymbolicLink()) throw new AgentToolError('WORKSPACE_CHECK_RUNTIME', 'The bundled npm runtime contains links')
      await safePath(root, path.relative(root, to).split(path.sep).join('/'), true, true)
      if (info.isDirectory()) { await fs.mkdir(to, { recursive: true }); for (const name of await fs.readdir(from)) await copy(path.join(from, name), path.join(to, name), depth + 1) }
      else if (info.isFile()) {
        files++; bytes += info.size
        if (files > 4000 || bytes > 64 * 1024 * 1024) throw new AgentToolError('WORKSPACE_CHECK_RUNTIME', 'The bundled npm runtime exceeds its staging limit')
        const original = await fs.readFile(from)
        if (!(await fs.readFile(to).then(body => hash(body) === hash(original)).catch(() => false))) await fs.writeFile(to, original)
      }
    }
    await copy(source, target, 0)
    return '.canai-runtime/npm/bin/npm-cli.js'
  }
}
