import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { spawn as defaultSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import path from 'node:path'
import { config } from './config.js'
import { terminateProcessTree as defaultTerminateProcessTree } from './terminateProcessTree.js'
import { AgentToolError, type WorkspaceFileExecutionOptions } from './agents/tool-shared.js'
import type { AgentTaskRecord } from './agents/types.js'
import { workspaceFolderService, type WorkspaceFolderService } from './workspaceFolder.js'
import type { WorkspaceCheckName, WorkspaceCheckRunView } from '../../packages/workspace-checks/contract.js'

const CHECKS: readonly WorkspaceCheckName[] = ['test', 'build', 'check', 'typecheck', 'lint']
const PACKAGE_MAX_BYTES = 1_000_000
const OUTPUT_MAX_CHARS = 12_000
const RECORD_MAX_BYTES = 1_000_000
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 300_000
const DEFAULT_MAX_RUNS = 6
const TERMINATION_GRACE_MS = 1_000
const RUN_STATUSES = new Set<WorkspaceCheckRunView['status']>(['running', 'passed', 'failed', 'cancelled', 'timed_out', 'interrupted'])

type CheckTool = 'workspace.list_checks' | 'workspace.run_check'

interface ManifestPin {
  projectPath: string
  manifestHash: string
  scriptHashes: Partial<Record<WorkspaceCheckName, string>>
  capturedAt: number
}

interface InternalRun extends WorkspaceCheckRunView {
  taskId: string
  argumentsHash: string
}

interface CheckDocument {
  version: 1
  taskId: string
  manifests: Record<string, ManifestPin>
  runs: InternalRun[]
}

interface SpawnedRun {
  taskId: string
  run: InternalRun
  child: ChildProcess
  stopReason?: 'cancelled' | 'interrupted' | 'timed_out'
  stopPromise?: Promise<void>
  promise: Promise<WorkspaceCheckRunView>
  resolve: (view: WorkspaceCheckRunView) => void
}

interface SpawnAdmission {
  active: SpawnedRun
  completion: Promise<WorkspaceCheckRunView>
}

interface WorkspaceProjectChecksOptions {
  folderService?: Pick<WorkspaceFolderService, 'assertBinding' | 'withBinding'>
  dataRoot?: string
  nodeExecutable?: string
  npmCli?: string
  now?: () => number
  platform?: NodeJS.Platform
  maxOutputChars?: number
  maxRuns?: number
  /** Test seam; production always uses node:child_process.spawn. */
  spawnProcess?: typeof defaultSpawn
  /** Backwards-compatible alias for focused tests. */
  spawn?: typeof defaultSpawn
  /** Test seam; production only terminates children held in activeRuns. */
  terminateProcessTree?: (child: ChildProcess) => Promise<void>
  terminate?: (child: ChildProcess) => Promise<void>
}

interface ProjectManifest {
  packagePath: string
  projectPath: string
  manifestHash: string
  scripts: Partial<Record<WorkspaceCheckName, string>>
  scriptHashes: Partial<Record<WorkspaceCheckName, string>>
}

interface PreparedRun {
  taskId: string
  projectId: string
  binding: NonNullable<AgentTaskRecord['workspaceBinding']>
  root: string
  projectPath: string
  packagePath: string
  check: WorkspaceCheckName
  script: string
  argumentsHash: string
  run: InternalRun
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stable(nested)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function stripAnsi(value: string): string {
  return value
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/gu, '')
    .replace(/[\u001B\u009B]\[[0-?]*[ -/]*[@-~]/gu, '')
}

function normalizeProjectPath(raw: unknown): string {
  if (raw === undefined) return '.'
  if (typeof raw !== 'string' || !raw.trim()) throw new AgentToolError('WORKSPACE_CHECK_PATH_INVALID', 'projectPath must be a relative folder')
  const input = raw.trim().replace(/\\/gu, '/')
  if (path.posix.isAbsolute(input) || /^[A-Za-z]:(?:\/|$)/u.test(input)) {
    throw new AgentToolError('WORKSPACE_CHECK_PATH_INVALID', 'projectPath must be relative to the approved project folder')
  }
  const normalized = path.posix.normalize(input)
  if (normalized === '..' || normalized.startsWith('../') || normalized.split('/').some(part => part === '..')) {
    throw new AgentToolError('WORKSPACE_CHECK_PATH_INVALID', 'projectPath must stay inside the approved project folder')
  }
  return normalized === '' ? '.' : normalized
}

function checkName(raw: unknown): WorkspaceCheckName {
  if (typeof raw !== 'string' || !(CHECKS as readonly string[]).includes(raw)) {
    throw new AgentToolError('WORKSPACE_CHECK_INVALID', 'check must be one of test, build, check, typecheck, or lint')
  }
  return raw as WorkspaceCheckName
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AgentToolError('WORKSPACE_CHECK_ARGUMENTS_INVALID', `${label} must be an object`)
  return value as Record<string, unknown>
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const known = new Set(allowed)
  const unknown = Object.keys(value).find(key => !known.has(key))
  if (unknown) throw new AgentToolError('WORKSPACE_CHECK_ARGUMENTS_INVALID', `Unsupported argument: ${unknown}`)
}

function commandLabel(check: WorkspaceCheckName): string {
  return `npm run ${check}`
}

function viewOf(run: InternalRun): WorkspaceCheckRunView {
  const { taskId: _taskId, argumentsHash: _argumentsHash, ...view } = run
  return clone(view)
}

function validManifestPin(value: unknown): value is ManifestPin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const pin = value as Partial<ManifestPin>
  return typeof pin.projectPath === 'string'
    && typeof pin.manifestHash === 'string'
    && Number.isFinite(pin.capturedAt)
    && Boolean(pin.scriptHashes && typeof pin.scriptHashes === 'object' && !Array.isArray(pin.scriptHashes))
}

function validRun(value: unknown): value is InternalRun {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const run = value as Partial<InternalRun>
  return typeof run.taskId === 'string'
    && typeof run.runId === 'string'
    && typeof run.operationId === 'string'
    && typeof run.argumentsHash === 'string'
    && typeof run.projectPath === 'string'
    && typeof run.check === 'string' && (CHECKS as readonly string[]).includes(run.check)
    && typeof run.commandLabel === 'string'
    && typeof run.status === 'string' && RUN_STATUSES.has(run.status)
    && (run.exitCode === null || typeof run.exitCode === 'number')
    && typeof run.startedAt === 'number'
    && typeof run.stdout === 'string'
    && typeof run.stderr === 'string'
    && typeof run.truncated === 'boolean'
}

export class WorkspaceProjectChecks {
  private readonly folderService: Pick<WorkspaceFolderService, 'assertBinding' | 'withBinding'>
  private readonly dataRoot: string
  private readonly recordsRoot: string
  private readonly nodeExecutable?: string
  private readonly npmCli?: string
  private readonly now: () => number
  private readonly platform: NodeJS.Platform
  private readonly maxOutputChars: number
  private readonly maxRuns: number
  private readonly spawnProcess: typeof defaultSpawn
  private readonly terminateProcessTree: (child: ChildProcess) => Promise<void>
  private readonly documents = new Map<string, CheckDocument>()
  private readonly documentLoads = new Map<string, Promise<CheckDocument>>()
  private readonly taskLocks = new Map<string, Promise<void>>()
  private readonly activeRuns = new Map<string, SpawnedRun>()
  private readonly persistTails = new Map<string, Promise<void>>()
  private readonly persistPumps = new Map<string, Promise<void>>()
  private readonly persistDirty = new Set<string>()
  private closed = false

  constructor(options: WorkspaceProjectChecksOptions = {}) {
    // workspaceFolder.ts is a leaf service and does not import the agent
    // runtime; retaining this default keeps the class usable by diagnostics
    // and focused tests while production can still inject its service.
    this.folderService = options.folderService ?? workspaceFolderService
    this.dataRoot = path.resolve(options.dataRoot ?? path.dirname(config.projectFile))
    this.recordsRoot = path.join(this.dataRoot, 'agent-checks')
    this.nodeExecutable = options.nodeExecutable
    this.npmCli = options.npmCli
    this.now = options.now ?? Date.now
    this.platform = options.platform ?? process.platform
    this.maxOutputChars = Math.max(1_000, Math.min(64_000, options.maxOutputChars ?? OUTPUT_MAX_CHARS))
    this.maxRuns = Math.max(1, Math.min(DEFAULT_MAX_RUNS, options.maxRuns ?? DEFAULT_MAX_RUNS))
    this.spawnProcess = options.spawnProcess ?? options.spawn ?? defaultSpawn
    this.terminateProcessTree = options.terminateProcessTree ?? options.terminate ?? defaultTerminateProcessTree
  }

  async execute(
    task: AgentTaskRecord,
    tool: CheckTool,
    rawArguments: unknown,
    operationId: string,
    execution?: WorkspaceFileExecutionOptions,
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new AgentToolError('WORKSPACE_CHECKS_CLOSED', 'Project checks are shutting down')
    if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 200) {
      throw new AgentToolError('WORKSPACE_CHECK_OPERATION_INVALID', 'A valid operationId is required')
    }
    const args = record(rawArguments, 'arguments')
    if (tool === 'workspace.list_checks') return this.listChecks(task, args, execution)
    return this.runCheck(task, args, operationId, execution)
  }

  async listRuns(task: AgentTaskRecord): Promise<WorkspaceCheckRunView[]> {
    this.assertBoundTask(task)
    const document = await this.loadDocument(task.taskId)
    return document.runs.map(viewOf)
  }

  async cancelTask(taskId: string): Promise<void> {
    const active = [...this.activeRuns.values()].filter(entry => entry.taskId === taskId)
    await Promise.all(active.map(entry => this.stopActive(entry, 'cancelled')))
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const active = [...this.activeRuns.values()]
    await Promise.all(active.map(entry => this.stopActive(entry, 'interrupted')))
    await Promise.all([...this.persistTails.values()])
    await Promise.all([...this.persistPumps.values()])
  }

  private assertBoundTask(task: AgentTaskRecord): NonNullable<AgentTaskRecord['workspaceBinding']> {
    if (task.projectRef?.source !== 'local') throw new AgentToolError('WORKSPACE_LOCAL_ONLY', 'Project checks are available only for local projects')
    if (!task.workspaceBinding) throw new AgentToolError('WORKSPACE_BINDING_REQUIRED', 'This task has no pinned local workspace folder')
    if (task.workspaceBinding.projectId !== task.projectRef.id) throw new AgentToolError('WORKSPACE_FOLDER_REBOUND', 'The approved project folder belongs to another board')
    return task.workspaceBinding
  }

  private assertRunTask(task: AgentTaskRecord): NonNullable<AgentTaskRecord['workspaceBinding']> {
    const binding = this.assertBoundTask(task)
    if (binding.checksEnabled !== true || task.input?.checksEnabled !== true) throw new AgentToolError('WORKSPACE_CHECKS_NOT_ENABLED', 'Project checks were not enabled for this task')
    if (task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.installationId !== undefined) {
      throw new AgentToolError('WORKSPACE_CHECKS_FORBIDDEN', 'Project checks are restricted to the built-in workspace assistant')
    }
    return binding
  }

  private async listChecks(task: AgentTaskRecord, args: Record<string, unknown>, execution?: WorkspaceFileExecutionOptions): Promise<Record<string, unknown>> {
    assertKeys(args, ['projectPath'])
    const binding = this.assertBoundTask(task)
    const projectPath = normalizeProjectPath(args.projectPath)
    await execution?.assertTaskActive?.()
    return this.withBinding(task, binding, async () => {
      const manifest = await this.discoverManifest(task, binding, projectPath, true)
      const document = await this.loadDocument(task.taskId)
      const pin = document.manifests[projectPath]
      const changed = Boolean(pin && (pin.manifestHash !== manifest.manifestHash || stable(pin.scriptHashes) !== stable(manifest.scriptHashes)))
      return {
        projectPath,
        manifestHash: manifest.manifestHash,
        manifestChanged: changed,
        checks: CHECKS.map(check => ({
          check,
          available: typeof manifest.scripts[check] === 'string',
          commandLabel: commandLabel(check),
          ...(manifest.scripts[check] !== undefined ? { script: manifest.scripts[check] } : {}),
        })),
        executionNote: 'Runs with the current user permissions; no OS sandbox is provided.',
      }
    })
  }

  private async runCheck(task: AgentTaskRecord, args: Record<string, unknown>, operationId: string, execution?: WorkspaceFileExecutionOptions): Promise<Record<string, unknown>> {
    assertKeys(args, ['projectPath', 'check', 'timeoutMs'])
    const binding = this.assertRunTask(task)
    const projectPath = normalizeProjectPath(args.projectPath)
    const check = checkName(args.check)
    const timeoutMs = args.timeoutMs === undefined
      ? DEFAULT_TIMEOUT_MS
      : (Number.isSafeInteger(args.timeoutMs) && Number(args.timeoutMs) > 0 && Number(args.timeoutMs) <= MAX_TIMEOUT_MS
        ? Number(args.timeoutMs)
        : (() => { throw new AgentToolError('WORKSPACE_CHECK_TIMEOUT_INVALID', `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`) })())
    await execution?.assertTaskActive?.()

    const argsHash = sha256(stable({ projectPath, check, timeoutMs }))
    const prepared = await this.withTaskLock(task.taskId, async () => {
      const document = await this.loadDocument(task.taskId)
      const existing = document.runs.find(run => run.operationId === operationId)
      if (existing) {
        if (existing.argumentsHash !== argsHash) throw new AgentToolError('WORKSPACE_CHECK_OPERATION_REUSE', 'operationId was already used with different check arguments')
        const active = existing.status === 'running' ? this.activeRuns.get(existing.runId) : undefined
        if (active) return { existing: await active.promise, prepared: undefined }
        return { existing: viewOf(existing) as WorkspaceCheckRunView, prepared: undefined }
      }
      if ([...this.activeRuns.values()].some(entry => entry.taskId === task.taskId && entry.stopReason !== undefined && entry.run.status !== 'running')) {
        throw new AgentToolError('WORKSPACE_CHECK_PROCESS_UNCERTAIN', 'A previous project check has not confirmed process termination; wait before starting another check')
      }
      const manifest = await this.withBinding(task, binding, () => this.discoverManifest(task, binding, projectPath, true))
      const pin = document.manifests[projectPath]
      if (pin && (pin.manifestHash !== manifest.manifestHash || stable(pin.scriptHashes) !== stable(manifest.scriptHashes))) {
        throw new AgentToolError('WORKSPACE_CHECK_MANIFEST_CHANGED', 'package.json changed since this project was first discovered; list checks again before running')
      }
      const script = manifest.scripts[check]
      if (typeof script !== 'string') throw new AgentToolError('WORKSPACE_CHECK_UNAVAILABLE', `The project does not define an npm ${check} script`)
      if (document.runs.length >= Math.min(this.maxRuns, binding.maxCheckRuns ?? DEFAULT_MAX_RUNS)) {
        throw new AgentToolError('WORKSPACE_CHECK_RUN_LIMIT', 'This task has reached its project-check run limit')
      }
      const run: InternalRun = {
        taskId: task.taskId,
        runId: randomUUID(),
        operationId,
        check,
        projectPath,
        commandLabel: commandLabel(check),
        status: 'running',
        exitCode: null,
        signal: null,
        startedAt: this.now(),
        stdout: '',
        stderr: '',
        truncated: false,
        argumentsHash: argsHash,
      }
      document.runs.push(run)
      await this.persistDocument(task.taskId, document)
      return { existing: undefined, prepared: {
        taskId: task.taskId,
        projectId: task.projectRef.id,
        binding,
        root: await this.folderService.assertBinding(task.projectRef.id, binding),
        projectPath,
        packagePath: manifest.packagePath,
        check,
        script,
        argumentsHash: argsHash,
        run,
      } satisfies PreparedRun }
    })
    if (prepared.existing) return prepared.existing as unknown as Record<string, unknown>
    return this.launchPrepared(task, prepared.prepared!, timeoutMs, execution)
  }

  private async launchPrepared(task: AgentTaskRecord, prepared: PreparedRun, timeoutMs: number, execution?: WorkspaceFileExecutionOptions): Promise<Record<string, unknown>> {
    try {
      const admission = await this.withBinding(task, prepared.binding, async () => {
        await execution?.assertTaskActive?.()
        const current = await this.discoverManifest(task, prepared.binding, prepared.projectPath, false)
        const pin = (await this.loadDocument(task.taskId)).manifests[prepared.projectPath]
        if (!pin || pin.manifestHash !== current.manifestHash || stable(pin.scriptHashes) !== stable(current.scriptHashes)) {
          throw new AgentToolError('WORKSPACE_CHECK_MANIFEST_CHANGED', 'package.json changed before the check started')
        }
        // Admit only the synchronous child spawn under the Host journal lock;
        // the returned completion promise is deliberately awaited after the
        // folder/journal gates are released so cancel can acquire the task lock.
        return this.spawnAndWait(task, prepared, timeoutMs, execution?.canCommit)
      })
      const view = await admission.completion
      return view as unknown as Record<string, unknown>
    } catch (error) {
      const document = await this.loadDocument(task.taskId)
      const run = document.runs.find(entry => entry.runId === prepared.run.runId)
      if (run && run.status === 'running') {
        run.status = 'failed'; run.error = error instanceof Error ? error.message : String(error); run.finishedAt = this.now(); run.durationMs = Math.max(0, run.finishedAt - run.startedAt)
        await this.persistDocument(task.taskId, document)
      }
      throw error
    }
  }

  private async spawnAndWait(
    task: AgentTaskRecord,
    prepared: PreparedRun,
    timeoutMs: number,
    canCommit?: <T>(operation: () => Promise<T>) => Promise<T>,
  ): Promise<SpawnAdmission> {
    const executable = await this.resolveNodeExecutable()
    const npmCli = await this.resolveNpmCli(executable)
    // npm can stall during startup on Windows when its isolated HOME/config
    // or log paths exceed MAX_PATH. Keep task/run identities in the receipt;
    // use one bounded, collision-resistant directory for their temporary data.
    const runKey = sha256(stable({ taskId: task.taskId, runId: prepared.run.runId })).slice(0, 32)
    const runDir = path.join(this.recordsRoot, 'tmp', runKey)
    const logPath = path.join(runDir, 'cache', '_logs', '0000-00-00T00_00_00_000Z-debug-0.log')
    if (this.platform === 'win32' && logPath.length >= 260) {
      throw new AgentToolError('WORKSPACE_CHECK_RUNTIME_UNAVAILABLE', 'The check-data path is too long on Windows. Move CanAI or its data folder to a shorter path.')
    }
    await fs.mkdir(path.join(runDir, 'tmp'), { recursive: true })
    const userConfig = path.join(runDir, 'user.npmrc')
    const globalConfig = path.join(runDir, 'global.npmrc')
    await fs.writeFile(userConfig, 'offline=true\naudit=false\nfund=false\nupdate-notifier=false\n', 'utf8')
    await fs.writeFile(globalConfig, 'offline=true\naudit=false\nfund=false\nupdate-notifier=false\n', 'utf8')
    const nodeDir = path.dirname(executable)
    const runtimeDir = path.dirname(nodeDir)
    const pathValue = this.platform === 'win32' ? `${nodeDir};${runtimeDir}` : `${nodeDir}:${runtimeDir}`
    const baseEnv: NodeJS.ProcessEnv = {}
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT'] as const) {
      if (process.env[key]) baseEnv[key] = process.env[key]
    }
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      PATH: pathValue,
      HOME: runDir,
      USERPROFILE: runDir,
      TEMP: path.join(runDir, 'tmp'),
      TMP: path.join(runDir, 'tmp'),
      npm_config_userconfig: userConfig,
      npm_config_globalconfig: globalConfig,
      npm_config_cache: path.join(runDir, 'cache'),
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      npm_config_progress: 'false',
      NPM_CONFIG_USERCONFIG: userConfig,
      NPM_CONFIG_GLOBALCONFIG: globalConfig,
    }
    const options: SpawnOptions = {
      cwd: path.dirname(prepared.packagePath),
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
    const spawnChild = (): ChildProcess => {
      try {
        // No await occurs in this operation: canCommitWorkspace therefore
        // holds the Host task lock only across the actual spawn admission.
        return this.spawnProcess(executable, [npmCli, '--offline', '--no-audit', '--no-fund', 'run', prepared.check], options)
      } catch (error) {
        throw new AgentToolError('WORKSPACE_CHECK_RUNTIME_UNAVAILABLE', error instanceof Error ? error.message : String(error))
      }
    }
    const child = canCommit ? await canCommit(() => Promise.resolve(spawnChild())) : spawnChild()

    let resolve!: (view: WorkspaceCheckRunView) => void
    const promise = new Promise<WorkspaceCheckRunView>(r => { resolve = r })
    const active: SpawnedRun = { taskId: task.taskId, run: prepared.run, child, promise, resolve }
    this.activeRuns.set(prepared.run.runId, active)
    const timeout = setTimeout(() => { void this.stopActive(active, 'timed_out') }, timeoutMs)
    timeout.unref?.()
    const append = (field: 'stdout' | 'stderr', chunk: unknown) => {
      const text = stripAnsi(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
      const run = active.run
      const remaining = Math.max(0, this.maxOutputChars - run[field].length)
      if (remaining > 0) run[field] += text.slice(0, remaining)
      if (text.length > remaining) run.truncated = true
      this.schedulePersist(task.taskId)
    }
    child.stdout?.on('data', chunk => append('stdout', chunk))
    child.stderr?.on('data', chunk => append('stderr', chunk))
    child.once('error', error => {
      if (active.run.status !== 'running') return
      active.run.error = error instanceof Error ? error.message : String(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timeout)
      const run = active.run
      if (run.status !== 'running') {
        // A bounded cancellation fallback may have already resolved the
        // receipt; the eventual close still releases the in-memory child.
        this.activeRuns.delete(run.runId)
        return
      }
      const reason = active.stopReason
      run.finishedAt = this.now()
      run.durationMs = Math.max(0, run.finishedAt - run.startedAt)
      run.signal = signal ? String(signal) : null
      if (reason === 'cancelled') { run.status = 'cancelled'; run.error = 'Check cancelled' }
      else if (reason === 'interrupted') { run.status = 'interrupted'; run.error = 'Check interrupted during shutdown' }
      else if (reason === 'timed_out') { run.status = 'timed_out'; run.error = `Check timed out after ${timeoutMs} ms` }
      else { run.exitCode = typeof code === 'number' ? code : null; run.status = code === 0 ? 'passed' : 'failed' }
      void (async () => {
        // Do not resolve the tool receipt until the final bounded output and
        // terminal status have reached the atomic durable record. This makes a
        // new Host instance opened immediately after execute() see the same
        // terminal run rather than recovering a stale `running` receipt.
        await this.persistDocument(task.taskId, this.documents.get(task.taskId)!).catch(() => undefined)
        this.activeRuns.delete(run.runId)
        resolve(viewOf(run))
      })()
    })
    return { active, completion: promise }
  }

  private async stopActive(active: SpawnedRun, reason: 'cancelled' | 'interrupted' | 'timed_out'): Promise<void> {
    if (active.run.status !== 'running') {
      // A prior bounded fallback left this own child unresolved. Re-attempt a
      // best-effort owned kill during close/cancel without changing the honest
      // terminal receipt or touching any persisted PID.
      if (active.stopReason) {
        try { active.child.kill() } catch { /* already exited */ }
        void this.terminateProcessTree(active.child).catch(() => undefined)
      }
      return
    }
    active.stopReason = reason
    if (!active.stopPromise) {
      active.stopPromise = this.terminateProcessTree(active.child).catch(() => undefined)
    }
    let settled = false
    await Promise.race([
      active.promise.then(() => { settled = true }),
      new Promise<void>(resolve => setTimeout(resolve, TERMINATION_GRACE_MS)),
    ])
    if (settled) return
    // A test seam or a platform task-kill helper can fail to report the
    // child's close event. Never leave the Host awaiting forever, and never
    // claim a cancellation that was not confirmed by a close event: expose an
    // interrupted/timed-out receipt with an explicit uncertainty note while
    // retaining the child in activeRuns until its eventual close.
    if (active.run.status === 'running') {
      // terminateProcessTree is the preferred verified tree kill. If a
      // platform helper or test seam fails to settle, still make a best-effort
      // direct kill of this child that we spawned; never target persisted or
      // unrelated PIDs.
      try { active.child.kill() } catch { /* the child may already have exited */ }
      void this.terminateProcessTree(active.child).catch(() => undefined)
      active.run.status = reason === 'timed_out' ? 'timed_out' : 'interrupted'
      active.run.error = `${reason === 'timed_out' ? 'Check timed out' : 'Check interruption'}; process termination was not confirmed`
      active.run.finishedAt = this.now()
      active.run.durationMs = Math.max(0, active.run.finishedAt - active.run.startedAt)
      await this.persistDocument(active.taskId, this.documents.get(active.taskId)!).catch(() => undefined)
      active.resolve(viewOf(active.run))
    }
  }

  private async discoverManifest(task: AgentTaskRecord, binding: NonNullable<AgentTaskRecord['workspaceBinding']>, projectPath: string, capturePin: boolean): Promise<ProjectManifest> {
    const root = await this.folderService.assertBinding(task.projectRef.id, binding)
    const projectRoot = await this.validatePhysicalDirectory(root, projectPath)
    const packagePath = path.join(projectRoot, 'package.json')
    const packageInfo = await fs.lstat(packagePath).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!packageInfo || !packageInfo.isFile() || packageInfo.isSymbolicLink()) throw new AgentToolError('WORKSPACE_CHECK_MANIFEST_INVALID', 'package.json must be a regular file')
    if (packageInfo.size > PACKAGE_MAX_BYTES) throw new AgentToolError('WORKSPACE_CHECK_MANIFEST_INVALID', 'package.json is too large')
    const bytes = await fs.readFile(packagePath)
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new AgentToolError('WORKSPACE_CHECK_MANIFEST_INVALID', 'package.json must be valid UTF-8') }
    let parsed: unknown
    try { parsed = JSON.parse(text.replace(/^\uFEFF/u, '')) } catch { throw new AgentToolError('WORKSPACE_CHECK_MANIFEST_INVALID', 'package.json is not valid JSON') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AgentToolError('WORKSPACE_CHECK_MANIFEST_INVALID', 'package.json must contain an object')
    const rawScripts = (parsed as Record<string, unknown>).scripts
    const scripts: Partial<Record<WorkspaceCheckName, string>> = {}
    if (rawScripts && typeof rawScripts === 'object' && !Array.isArray(rawScripts)) {
      for (const check of CHECKS) if (typeof (rawScripts as Record<string, unknown>)[check] === 'string') scripts[check] = (rawScripts as Record<string, string>)[check]
    }
    const scriptHashes: Partial<Record<WorkspaceCheckName, string>> = Object.fromEntries(Object.entries(scripts).map(([check, script]) => [check, sha256(script ?? '')])) as Partial<Record<WorkspaceCheckName, string>>
    const relative = path.relative(root, projectRoot).replaceAll(path.sep, '/') || '.'
    const manifest: ProjectManifest = { packagePath, projectPath: relative, manifestHash: sha256(bytes), scripts, scriptHashes }
    if (capturePin) {
      const document = await this.loadDocument(task.taskId)
      if (!document.manifests[projectPath]) {
        document.manifests[projectPath] = { projectPath, manifestHash: manifest.manifestHash, scriptHashes, capturedAt: this.now() }
        await this.persistDocument(task.taskId, document)
      }
    }
    return manifest
  }

  private async validatePhysicalDirectory(root: string, projectPath: string): Promise<string> {
    const rootInfo = await fs.lstat(root).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw new AgentToolError('WORKSPACE_FOLDER_INVALID', 'The approved project folder is not a real directory')
    const target = path.resolve(root, projectPath)
    const relative = path.relative(path.resolve(root), target)
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new AgentToolError('WORKSPACE_CHECK_PATH_INVALID', 'projectPath leaves the approved project folder')
    let current = path.resolve(root)
    for (const segment of relative ? relative.split(path.sep) : []) {
      current = path.join(current, segment)
      const info = await fs.lstat(current).catch(error => isNotFound(error) ? null : Promise.reject(error))
      if (!info?.isDirectory() || info.isSymbolicLink()) throw new AgentToolError('WORKSPACE_CHECK_PATH_INVALID', 'Project check folders must not contain symlinks or junctions')
    }
    const real = await fs.realpath(target).catch(error => isNotFound(error) ? null : Promise.reject(error))
    const canonical = (value: string) => this.platform === 'win32' ? path.resolve(value).toLocaleLowerCase() : path.resolve(value)
    if (!real || canonical(real) !== canonical(target)) throw new AgentToolError('WORKSPACE_CHECK_PATH_INVALID', 'Project check folders must not contain symlinks or junctions')
    return target
  }

  private async withBinding<T>(task: AgentTaskRecord, binding: NonNullable<AgentTaskRecord['workspaceBinding']>, operation: () => Promise<T>): Promise<T> {
    const projectId = task.projectRef.id
    return this.folderService.withBinding
      ? this.folderService.withBinding(projectId, binding, operation)
      : (await this.folderService.assertBinding(projectId, binding), operation())
  }

  private taskFile(taskId: string): string { return path.join(this.recordsRoot, `task-${sha256(taskId)}.json`) }

  private async loadDocument(taskId: string): Promise<CheckDocument> {
    const cached = this.documents.get(taskId)
    if (cached) return cached
    const loading = this.documentLoads.get(taskId)
    if (loading) return loading
    const promise = (async () => {
      const file = this.taskFile(taskId)
      let document: CheckDocument | null = null
      try {
        const info = await fs.lstat(file)
        if (info.isSymbolicLink() || !info.isFile() || info.size > RECORD_MAX_BYTES) throw new AgentToolError('WORKSPACE_CHECK_RECORD_INVALID', 'Project check records are invalid')
        document = JSON.parse(await fs.readFile(file, 'utf8')) as CheckDocument
      } catch (error) {
        if (!isNotFound(error)) {
          if (error instanceof AgentToolError) throw error
          throw new AgentToolError('WORKSPACE_CHECK_RECORD_INVALID', error instanceof Error ? error.message : String(error))
        }
      }
      if (!document) document = { version: 1, taskId, manifests: {}, runs: [] }
      else if (document.version !== 1 || document.taskId !== taskId || !Array.isArray(document.runs) || !document.runs.every(validRun) || !document.manifests || typeof document.manifests !== 'object' || Array.isArray(document.manifests) || !Object.values(document.manifests).every(validManifestPin)) {
        throw new AgentToolError('WORKSPACE_CHECK_RECORD_INVALID', 'Project check records are invalid')
      }
      let recovered = false
      for (const run of document.runs) {
        if (run.status !== 'running') continue
        run.status = 'interrupted'; run.error = 'Check interrupted by a server restart'; run.finishedAt = this.now(); run.durationMs = Math.max(0, run.finishedAt - run.startedAt); recovered = true
      }
      this.documents.set(taskId, document)
      if (recovered) await this.persistDocument(taskId, document)
      return document
    })()
    this.documentLoads.set(taskId, promise)
    try { return await promise } finally { this.documentLoads.delete(taskId) }
  }

  private async persistDocument(taskId: string, document: CheckDocument): Promise<void> {
    const body = `${JSON.stringify(document, null, 2)}\n`
    if (Buffer.byteLength(body, 'utf8') > RECORD_MAX_BYTES) throw new AgentToolError('WORKSPACE_CHECK_RECORD_INVALID', 'Project check records exceed the durable size limit')
    const file = this.taskFile(taskId)
    const temporary = `${file}.tmp-${randomUUID()}`
    const previous = this.persistTails.get(taskId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(async () => {
      await fs.mkdir(this.recordsRoot, { recursive: true })
      await fs.writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, file)
    }).finally(() => { void fs.rm(temporary, { force: true }).catch(() => undefined) })
    this.persistTails.set(taskId, current)
    await current
  }

  private schedulePersist(taskId: string): void {
    if (this.closed) return
    const document = this.documents.get(taskId)
    if (!document) return
    this.persistDirty.add(taskId)
    if (this.persistPumps.has(taskId)) return
    const pump = (async () => {
      while (this.persistDirty.has(taskId)) {
        this.persistDirty.delete(taskId)
        const current = this.documents.get(taskId)
        if (current) await this.persistDocument(taskId, current).catch(() => undefined)
        if (this.closed) break
      }
    })().finally(() => {
      this.persistPumps.delete(taskId)
      if (!this.closed && this.persistDirty.has(taskId)) this.schedulePersist(taskId)
    })
    this.persistPumps.set(taskId, pump)
  }

  private async withTaskLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.taskLocks.get(taskId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    this.taskLocks.set(taskId, current)
    await previous
    try { return await operation() } finally {
      release()
      if (this.taskLocks.get(taskId) === current) this.taskLocks.delete(taskId)
    }
  }

  private async resolveNodeExecutable(): Promise<string> {
    let candidate = this.nodeExecutable ?? path.join(config.runtimeDir, 'node', this.platform === 'win32' ? 'node.exe' : 'bin/node')
    let info = await fs.lstat(candidate).catch(error => isNotFound(error) ? null : Promise.reject(error))
    // A clean source installation may use the documented pinned Node from PATH.
    // Reuse only the exact running version; do not resolve an arbitrary PATH command.
    if (!info && !this.nodeExecutable && process.version === 'v22.23.1') {
      candidate = process.execPath
      info = await fs.lstat(candidate).catch(error => isNotFound(error) ? null : Promise.reject(error))
    }
    if (!info?.isFile() || info.isSymbolicLink()) throw new AgentToolError('WORKSPACE_CHECK_RUNTIME_UNAVAILABLE', 'The pinned Node runtime is unavailable')
    return path.resolve(candidate)
  }

  private async resolveNpmCli(nodeExecutable: string): Promise<string> {
    const nodeDir = path.dirname(nodeExecutable)
    const candidates = this.npmCli ? [this.npmCli] : [
      path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ]
    for (const candidate of candidates) {
      const info = await fs.lstat(candidate).catch(() => null)
      if (info?.isFile() && !info.isSymbolicLink()) return path.resolve(candidate)
    }
    throw new AgentToolError('WORKSPACE_CHECK_RUNTIME_UNAVAILABLE', 'The pinned npm CLI is unavailable')
  }
}

export type { WorkspaceProjectChecksOptions }
