import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentGenerationCaptureReceipt,
  AgentGenerationCaptureRequest,
  AgentEnvelope,
} from '../../../packages/agent-protocol/index.js'
import type { AgentPackage, AgentPackageRegistry } from './packages.js'
import { AgentTaskJournal } from './journal.js'
import { publicTask, type AgentTaskRecord } from './types.js'
import { AgentToolBroker } from './tools.js'
import { AgentProtocolValidator } from './validation.js'
import { AgentProcessManager, type ManagedProcess } from './host-process.js'
import { AgentProtocolDispatcher } from './host-protocol.js'
import { AgentTaskLifecycle } from './host-lifecycle.js'
import { canRecoverWorkspaceLlm } from './workspace-paid-recovery.js'
import { recoverablePackageColourPlan } from './workspace-package-plan-recovery.js'
import { acknowledgeCanvasDelivery as acknowledgeCanvasDeliveryAfterSave } from './host-delivery.js'
import { verifyCheckpoint as verifyCheckpointFiles } from './host-checkpoint.js'
import { captureGenerationInputs as captureNativeGenerationInputs } from './generation-input-capture.js'
import { packageTreeIntegrity } from './package-archive.js'
import { detectRuntimeMetadata, inspectPythonRuntime, pythonLaunch, type PythonRuntimeMetadata } from './package-runtime.js'
import {
  brokerTask,
  makeHostEnvelope,
  safeEnvironment,
  startPayload,
  writeAgentEnvelope,
  writeHostAck as writeHostAckEnvelope,
  writeToolResult as writeToolResultEnvelope,
  wireReceiptForResume,
} from './host-wire.js'
import { resolveWorkspacePath } from './host-path.js'
import { AgentHostAdmission } from './host-admission.js'
import { createAgentTask } from './host-create.js'
import { AgentPaidRecovery } from './paid-recovery.js'
import { continueWorkspaceTask as queueWorkspaceContinuation, type WorkspaceTaskContinuationInput } from './workspace-host-continuation.js'
import type { WorkspaceContinuationPin } from './workspace-budget.js'
import {
  AgentHostError,
  type ControlRequest,
  type CreateAgentTaskInput,
  TERMINAL,
  checkIdentifier,
  errorPayload,
  hash,
} from './host-shared.js'

export { AgentHostError, type CreateAgentTaskInput } from './host-shared.js'

export interface AgentHostOptions {
  journal: AgentTaskJournal
  packages: AgentPackageRegistry
  broker: AgentToolBroker
  workspaceRoot: string
  stateRoot?: string
  mediaDir?: string
  validator?: AgentProtocolValidator
  now?: () => number
  /** Identity is supplied by the desktop Host, never by the browser body. */
  ownerId?: string
  controllerId?: string
  /** Portable runtime root used only after the installed pin is reverified. */
  runtimeDir?: string
  /** Shared with the package manager so lifecycle updates cannot race task pinning. */
  admission?: AgentHostAdmission
  /**
   * Workspace chat turns are created before their companion chat wrapper can
   * be persisted.  Such tasks stay queued across a restart and are started by
   * the durable wrapper only after it has been recovered; this prevents an
   * orphan Host task from running without a chat message.
   */
  deferWorkspaceWrapperTasks?: boolean
  /** Resolve the durable companion wrapper before restoring a deferred task. */
  workspaceWrapperExists?: (task: AgentTaskRecord) => Promise<boolean>
  maxCrashRecoveries?: number
  crashRecoveryBaseMs?: number
}

const DEFAULT_MAX_CRASH_RECOVERIES = 5
const DEFAULT_CRASH_RECOVERY_BASE_MS = 100

type AgentLaunch = { kind: 'node' | 'python'; executable: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }

function samePythonPin(actual: PythonRuntimeMetadata, pinned: Extract<NonNullable<AgentPackage['runtime']>, { kind: 'python' }>): boolean {
  return actual.version === pinned.version
    && actual.integrity === pinned.integrity
    && actual.environmentId === pinned.environmentId
    && actual.executableRelative === pinned.executableRelative
    && actual.stdlibIntegrity === pinned.stdlibIntegrity
    && actual.treeSha === pinned.treeSha
    && actual.archiveSha === pinned.archiveSha
}

export class AgentHost {
  private readonly processes: AgentProcessManager
  private readonly protocol: AgentProtocolDispatcher
  private readonly lifecycle: AgentTaskLifecycle
  private readonly now: () => number
  private readonly validator: AgentProtocolValidator
  private readonly admission: AgentHostAdmission
  private readonly paidRecovery: AgentPaidRecovery
  private readonly crashTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly maxCrashRecoveries: number
  private readonly crashRecoveryBaseMs: number
  private closing = false

  constructor(private readonly options: AgentHostOptions) {
    this.admission = options.admission ?? new AgentHostAdmission()
    this.now = options.now ?? Date.now
    this.maxCrashRecoveries = options.maxCrashRecoveries ?? DEFAULT_MAX_CRASH_RECOVERIES
    this.crashRecoveryBaseMs = options.crashRecoveryBaseMs ?? DEFAULT_CRASH_RECOVERY_BASE_MS
    this.validator = options.validator ?? new AgentProtocolValidator()
    this.paidRecovery = new AgentPaidRecovery({ recover: (task) => this.options.broker.recoverPersisted?.(task) ?? Promise.resolve() })
    this.processes = new AgentProcessManager({
      onLine: (taskId, managed, line) => this.protocol.handleLine(taskId, managed, line),
      onExit: (taskId, managed, code, signal) => this.onExit(taskId, managed, code, signal),
      onProtocolOverflow: (taskId, managed, message) => this.onProtocolOverflow(taskId, managed, message),
    })
    this.protocol = new AgentProtocolDispatcher({
      journal: this.options.journal,
      validator: this.validator,
      broker: this.options.broker,
      now: this.now,
      require: (taskId) => this.require(taskId),
      assertPermission: (task, permission) => this.assertPermission(task, permission),
      sendOrQueue: (taskId, message) => this.sendOrQueue(taskId, message),
      makeHostEnvelope,
      writeEnvelope: (managed, message) => writeAgentEnvelope(this.validator, managed, message),
      writeHostAck: (managed, messageId, cursor) => writeHostAckEnvelope(this.validator, managed, messageId, cursor),
      writeToolResult: (managed, request, receipt) => writeToolResultEnvelope(this.validator, managed, request, receipt),
      wireReceipt: wireReceiptForResume,
      startPayload: (task) => startPayload(task, this.options.broker.startAccess?.(task) ?? this.options.broker.llmStartAccess(task)),
      brokerTask: (task) => brokerTask(this.options.workspaceRoot, task),
      verifyCheckpoint: (task, checkpoint) => verifyCheckpointFiles(task, checkpoint, this.options.workspaceRoot),
      failTask: (taskId, error) => this.failTask(taskId, error),
      killProcess: (taskId) => this.processes.kill(taskId),
    })
    this.lifecycle = new AgentTaskLifecycle({
      journal: this.options.journal,
      processes: this.processes,
      actorId: () => this.identity(this.options.controllerId, 'local-host-controller'),
      now: this.now,
      require: (taskId) => this.require(taskId),
      assertResumeBinding: async (task) => this.options.broker.assertWorkspaceBinding?.(task),
      cancelExternal: (task) => this.options.broker.cancelExternal(task),
      waitForTaskOperations: (taskId) => this.protocol.waitForTaskOperations(taskId),
      start: (taskId) => this.start(taskId),
      sendOrQueue: (taskId, message) => this.sendOrQueue(taskId, message),
      makeHostEnvelope,
    })
  }

  async restore(): Promise<void> {
    const loaded = await this.options.journal.load()
    const tasks: AgentTaskRecord[] = []
    const blockedRecovery = new Set<string>()
    for (const task of loaded) {
      const legacyWorkspaceWrapperTask = typeof task.input.conversationId === 'string'
        && task.input.conversationId.length > 0
        && typeof task.input.responseMessageId === 'string'
        && task.input.responseMessageId.length > 0
      const deferredWorkspaceTask = this.options.deferWorkspaceWrapperTasks === true
        && task.packageId === 'canai.workspace-assistant'
        && task.taskType === 'workspace-chat'
        && (task.input.workspaceWrapperRequired === true
          || (this.options.workspaceWrapperExists !== undefined && legacyWorkspaceWrapperTask))
        && task.projectRef.source === 'local'
      if (deferredWorkspaceTask) {
        let wrapperExists = false
        if (this.options.workspaceWrapperExists) {
          try { wrapperExists = await this.options.workspaceWrapperExists(task) }
          catch { wrapperExists = false }
        }
        if (wrapperExists) {
          // A healthy wrapper is restored normally, including the paid
          // recovery ledger below.  Only a proven orphan is held back.
        } else {
          // Keep the durable task in the journal, but do not feed it to paid
          // recovery or automatic process start.  The companion chat wrapper
          // will explicitly start it after it has proven that the wrapper is
          // present; an orphan therefore cannot submit a second request.
          tasks.push(task)
          blockedRecovery.add(task.taskId)
          continue
        }
      }
      // Validate the connected folder before paid recovery as well as before
      // process spawn.  A rebound folder must never receive an automatic fal
      // resume under the old quote/model pin.
      let bindingValid = true
      if (task.workspaceBinding && this.options.broker.assertWorkspaceBinding && task.state!=='succeeded' && task.state!=='cancelled') {
        try {
          await this.options.broker.assertWorkspaceBinding(task)
        } catch (error) {
          // A paused task must survive an offline authority/folder check.
          // Defer paid recovery until the binding can be checked again.
          const status=(error as {status?:number;statusCode?:number})?.status??(error as {statusCode?:number})?.statusCode
          const temporary=task.state==='paused'&&(status===0||[429,502,503,504].includes(status??-1)||error instanceof Error&&error.message.startsWith('The CanAI server did not respond:'))
          if(temporary)blockedRecovery.add(task.taskId)
          else await this.failTask(task.taskId, errorPayload(error))
          bindingValid = false
        }
      }
      let current = task
      const colourPlan=bindingValid?recoverablePackageColourPlan(task):undefined
      if(colourPlan)current=await this.options.journal.mutate(task.taskId,entry=>{
        entry.receipts.push({...colourPlan,receiptId:'receipt-'+crypto.randomUUID(),status:'uncertain',createdAt:this.now(),error:{code:'WORKSPACE_PACKAGE_PLAN_RETRY',message:'The saved local package plan can be retried with normalized HEX colours. No new model request is needed.',retryable:true}})
        entry.state='paused';entry.error={code:'WORKSPACE_PACKAGE_PLAN_RETRY',message:'Continue the saved local package plan without a new model request.',retryable:true};entry.revision+=1
      },{type:'workspace.package_plan.recovery_ready',payload:{operationId:colourPlan.operationId,originalReceiptId:colourPlan.receiptId,newModelCalls:0}})
      if(bindingValid&&task.state==='failed'&&canRecoverWorkspaceLlm(task))current=await this.options.journal.mutate(task.taskId,entry=>{entry.state='paused';entry.error={code:'LLM_OUTCOME_UNCERTAIN',message:'Saved model request can be recovered. Continue this task without resubmitting the request.',retryable:true};entry.revision+=1},{type:'workspace.llm.recovery_ready',payload:{sameProviderRequest:true}})
      if (bindingValid && !TERMINAL.has(task.state) && task.state !== 'paused') {
        current = await this.options.journal.mutate(task.taskId, (entry) => {
          entry.recoveryCount = (entry.recoveryCount ?? 0) + 1
          entry.lastRecoveryAt = this.now()
        }, { type: 'execution.recovery', payload: { automatic: true } })
      }
      if (!bindingValid) current = (await this.options.journal.get(task.taskId)) ?? task
      tasks.push(current)
    }
    this.paidRecovery.start(tasks.filter(task=>!blockedRecovery.has(task.taskId)))
    for (const task of tasks) {
      if (TERMINAL.has(task.state) || task.state === 'paused' || blockedRecovery.has(task.taskId)) continue
            void this.start(task.taskId).catch(() => undefined)
    }
  }

  async list(): Promise<AgentTaskRecord[]> { return this.options.journal.list() }
  async get(taskId: string): Promise<AgentTaskRecord | null> { return this.options.journal.get(taskId) }

  hasPinnedPackage(task: AgentTaskRecord): boolean {
    try { this.pinnedPackage(task); return true }
    catch (error) {
      if (error instanceof AgentHostError && error.code === 'PACKAGE_PIN_MISMATCH') return false
      throw error
    }
  }

  async create(input: CreateAgentTaskInput): Promise<AgentTaskRecord> {
    return createAgentTask({
      journal: this.options.journal, packages: this.options.packages, broker: this.options.broker,
      workspaceRoot: this.options.workspaceRoot, mediaDir: this.options.mediaDir, admission: this.admission, ownerId: this.options.ownerId,
      controllerId: this.options.controllerId, now: this.now, identity: (value, fallback) => this.identity(value, fallback),
      start: (taskId) => this.start(taskId),
    }, input)
  }

  async continueWorkspaceTask(input: WorkspaceTaskContinuationInput): Promise<AgentTaskRecord> {
    return queueWorkspaceContinuation({
      journal: this.options.journal,
      now: this.now,
      require: (taskId) => this.require(taskId),
      assertWorkspaceBinding: async (task) => {
        this.pinnedPackage(task)
        await this.options.broker.assertWorkspaceBinding?.(task)
      },
      assertWorkspaceModel: async (task, expectedModelId, expectedCatalogRevision) => {
        const catalog = this.options.broker.llmCatalog()
        const model = catalog.models.find((candidate) => candidate.id === expectedModelId && candidate.active)
        const pricing = task.llmBudget?.pricing
        if (catalog.connection.status !== 'ready' || catalog.revision !== expectedCatalogRevision
          || !model?.textPricing || !pricing
          || model.textPricing.inputPerMillion !== pricing.inputPerMillion
          || model.textPricing.outputPerMillion !== pricing.outputPerMillion) {
          throw new AgentHostError('WORKSPACE_CONTINUATION_STALE', 'Assistant model catalog changed; request a fresh estimate', 409)
        }
      },
    }, input)
  }

  /**
   * Upgrade one old generic Stage9 task to the durable continuation pin used
   * by current prompt-chat turns.  The journal lock makes this idempotent;
   * callers still revalidate the resulting pin before admitting a turn.
   */
  async migrateWorkspaceContinuation(taskId: string, continuation: WorkspaceContinuationPin): Promise<AgentTaskRecord> {
    checkIdentifier(taskId, 'taskId')
    return this.options.journal.withTaskLock(taskId, async () => {
      const current = await this.require(taskId)
      if ((current.workspaceBinding as (NonNullable<AgentTaskRecord['workspaceBinding']> & { continuation?: WorkspaceContinuationPin }) | undefined)?.continuation) return current
      return this.options.journal.mutate(taskId, (entry) => {
        if ((entry.workspaceBinding as (NonNullable<AgentTaskRecord['workspaceBinding']> & { continuation?: WorkspaceContinuationPin }) | undefined)?.continuation) return
        entry.workspaceBinding = { ...entry.workspaceBinding!, continuation } as NonNullable<AgentTaskRecord['workspaceBinding']>
        entry.revision += 1
      }, { type: 'workspace.continuation.migrated', payload: { lineageId: continuation.lineageId } })
    })
  }

  async start(taskId: string): Promise<AgentTaskRecord> {
    return this.admission.withStartLock(taskId, () => this.admission.withPackageLifecycleLock(() => this.startUnlocked(taskId)))
  }

  private async startUnlocked(taskId: string): Promise<AgentTaskRecord> {
    if (this.closing) return this.require(taskId)
    const task = await this.require(taskId)
    if (TERMINAL.has(task.state)) return task
    if (task.projectRef.source !== 'local') throw new AgentHostError('CLOUD_AGENT_DELIVERY_UNSUPPORTED', 'The local Host cannot execute a shared Cloud task', 409)
        if (task.workspaceBinding && this.options.broker.assertWorkspaceBinding) {
      try {
        await this.options.broker.assertWorkspaceBinding(task)
      } catch (error) {
        this.admission.release(taskId)
        await this.failTask(taskId, errorPayload(error))
        throw error
      }
    }
    if (this.processes.has(taskId)) return task
    const savedReply=await this.options.broker.recoverContentPackageReply?.(task)??await this.options.broker.recoverMaterialRevisionReply?.(task)
    if(savedReply)return this.options.journal.withTaskLock(taskId,()=>this.options.journal.mutate(taskId,entry=>{
      if(!['queued','running'].includes(entry.state))return {changed:false}
      entry.state='succeeded';entry.workspaceDraft!.status='ready';entry.output={reply:savedReply};delete entry.error;entry.revision+=1
    },{type:task.input.workspaceStage16===true?'workspace.content_package.recovered_from_receipts':'workspace.material.recovered_from_receipts',payload:{reusedFinalAnswer:true,newPaidCalls:0}}))
    let pkg
    let workspacePath: string
    let launch: AgentLaunch
    try {
      pkg = this.pinnedPackage(task)
      launch = await this.verifyPinnedPackage(pkg)
      this.admission.reservePackage(this.admission.packageKey(pkg), taskId, pkg.manifest.runtime.maxParallelTasks)
      workspacePath = await resolveWorkspacePath(this.options.workspaceRoot, task.workspacePath, true)
    } catch (error) {
      if (error instanceof AgentHostError && error.code === 'PACKAGE_BUSY') throw error
      this.admission.release(taskId)
      await this.failTask(taskId, errorPayload(error))
      throw error
    }
    const executionId = `execution-${crypto.randomUUID()}`
    let running: AgentTaskRecord
    try {
      running = await this.options.journal.withTaskLock(taskId, () => this.options.journal.mutate(taskId, (entry) => {
        if (entry.state !== 'queued' && entry.state !== 'running') throw new AgentHostError('START_ABORTED', 'Task changed before launch', 409)
        entry.currentExecutionId = executionId
        entry.state = 'running'
        entry.revision += 1
        delete entry.error
      }, { type: 'execution.started', payload: { executionId } }))
    } catch (error) {
      this.admission.release(taskId)
      const current = await this.require(taskId)
      if (current.state === 'pausing') {
        return this.options.journal.mutate(taskId, (entry) => {
          if (entry.state === 'pausing') { entry.state = 'paused'; entry.revision += 1 }
        }, { type: 'task.paused', payload: { reason: 'Launch stopped before process creation' } })
      }
      if (current.state === 'cancelling') {
        return this.options.journal.mutate(taskId, (entry) => {
          if (entry.state === 'cancelling') { entry.state = 'cancelled'; entry.revision += 1 }
        }, { type: 'task.cancelled', payload: { reason: 'Launch stopped before process creation' } })
      }
      if (TERMINAL.has(current.state) || error instanceof AgentHostError && error.code === 'START_ABORTED') return current
      await this.failTask(taskId, errorPayload(error))
      throw error
    }
    try { workspacePath = await resolveWorkspacePath(this.options.workspaceRoot, running.workspacePath, true) }
    catch (error) {
      this.admission.release(taskId)
      await this.failTask(taskId, errorPayload(error))
      throw error
    }
    if (this.closing) {
      this.admission.release(taskId)
      return this.require(taskId)
    }
    let managed: ManagedProcess | undefined
    try {
      const packageId = pkg.manifest?.id ?? task.packageId
      const stateRoot = this.options.stateRoot ?? path.join(path.dirname(this.options.workspaceRoot), 'agents', 'state')
      const stateDir = path.resolve(stateRoot, packageId)
      if (this.options.mediaDir && (stateDir === path.resolve(this.options.mediaDir) || stateDir.startsWith(path.resolve(this.options.mediaDir) + path.sep))) {
        throw new AgentHostError('STATE_DIR_INVALID', 'State directory cannot be inside mediaDir', 500)
      }
      await fs.mkdir(stateDir, { recursive: true })
      const current = await this.options.journal.withTaskLock(taskId, async () => {
        const fresh = await this.options.journal.get(taskId)
        if (!fresh || fresh.state !== 'running' || fresh.currentExecutionId !== executionId) return fresh
        managed = this.processes.spawnProcess({ taskId, package: pkg, executionId, cwd: workspacePath, env: safeEnvironment(taskId, executionId, workspacePath, { packageDir: pkg.root, stateDir }), launch })
        return fresh
      })
      if (!current || current.state !== 'running' || current.currentExecutionId !== executionId) {
        this.admission.release(taskId)
        if (current?.state === 'pausing') {
          return this.options.journal.mutate(taskId, (entry) => {
            if (entry.state === 'pausing') { entry.state = 'paused'; entry.revision += 1 }
          }, { type: 'task.paused', payload: { reason: 'Launch stopped before process creation' } })
        }
        if (current?.state === 'cancelling') {
          return this.options.journal.mutate(taskId, (entry) => {
            if (entry.state === 'cancelling') { entry.state = 'cancelled'; entry.revision += 1 }
          }, { type: 'task.cancelled', payload: { reason: 'Launch stopped before process creation' } })
        }
        return current ?? this.require(taskId)
      }
      if (!managed) throw new AgentHostError('START_ABORTED', 'Agent process was not created', 409)
    } catch (error) {
      this.admission.release(taskId)
      await this.failTask(taskId, errorPayload(error))
      throw error
    }
    const managedProcess = managed
    const handshakeTimer = setTimeout(() => {
      if (!managedProcess.hello && this.processes.get(taskId) === managedProcess) {
        managedProcess.closing = true
        managedProcess.child.kill()
        void this.failTask(taskId, { code: 'PROTOCOL_UNSUPPORTED', message: 'Agent did not send hello in time', retryable: false })
      }
    }, 10_000)
    handshakeTimer.unref()
    return running
  }

  async control(taskId: string, action: ControlRequest['action'], request: Omit<ControlRequest, 'action'>): Promise<AgentTaskRecord> {
    return this.lifecycle.control(taskId, action, request)
  }

  /**
   * Apply a previously quoted workspace budget extension in the durable Host
   * journal.  This is deliberately Host-only (the child package has no tool
   * permission to grow its own allowance) and is idempotent by the synthetic
   * workspace.extend_budget receipt operationId.
   */
  async extendWorkspaceBudget(input: {
    taskId: string
    requestId: string
    quoteId: string
    expectedRevision: number
    expectedCatalogRevision: number
    expectedModelId: string
    expectedBindingId: string
    expectedConversationId: string
    expectedRequestFingerprint: string
    additionalCalls: number
    additionalCostMicros: number
    quoteIssuedAt?: number
    quoteExpiresAt?: number
  }): Promise<AgentTaskRecord> {
    checkIdentifier(input.taskId, 'taskId')
    checkIdentifier(input.requestId, 'requestId')
    checkIdentifier(input.quoteId, 'quoteId')
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
      || !Number.isSafeInteger(input.expectedCatalogRevision) || input.expectedCatalogRevision < 0
      || typeof input.expectedModelId !== 'string' || !input.expectedModelId
      || typeof input.expectedBindingId !== 'string' || !input.expectedBindingId
      || typeof input.expectedConversationId !== 'string' || !input.expectedConversationId
      || !/^[a-f0-9]{64}$/u.test(input.expectedRequestFingerprint)
      || !Number.isSafeInteger(input.additionalCalls) || input.additionalCalls < 1 || input.additionalCalls > 24
      || !Number.isSafeInteger(input.additionalCostMicros) || input.additionalCostMicros < 1) {
      throw new AgentHostError('WORKSPACE_BUDGET_INVALID', 'Workspace budget extension is invalid', 400)
    }
    return this.options.journal.withTaskLock(input.taskId, async () => {
      const current = await this.require(input.taskId)
      if (current.packageId !== 'canai.workspace-assistant' || current.taskType !== 'workspace-chat'
        || current.projectRef.source !== 'local' || !current.workspaceBinding || !current.llmBudget) {
        throw new AgentHostError('WORKSPACE_TASK_NOT_FOUND', 'Workspace task budget is unavailable', 404)
      }
      const binding = current.workspaceBinding
      if (binding.bindingId !== input.expectedBindingId
        || binding.conversationId !== input.expectedConversationId
        || binding.requestFingerprint !== input.expectedRequestFingerprint
        || binding.modelId !== input.expectedModelId
        || binding.catalogRevision !== input.expectedCatalogRevision
        || current.llmBudget.modelId !== input.expectedModelId
        || current.llmBudget.catalogRevision !== input.expectedCatalogRevision) {
        throw new AgentHostError('WORKSPACE_BUDGET_STALE', 'Workspace task pins changed; request a fresh budget quote', 409)
      }
      const catalog = this.options.broker.llmCatalog()
      const model = catalog.models.find((candidate) => candidate.id === input.expectedModelId && candidate.active)
      if (catalog.connection.status !== 'ready' || catalog.revision !== input.expectedCatalogRevision
        || !model?.textPricing
        || model.textPricing.inputPerMillion !== current.llmBudget.pricing.inputPerMillion
        || model.textPricing.outputPerMillion !== current.llmBudget.pricing.outputPerMillion) {
        throw new AgentHostError('WORKSPACE_BUDGET_STALE', 'Assistant model catalog changed; request a fresh budget quote', 409)
      }
      const operationId = `workspace-budget-${input.requestId}`
      const existing = current.receipts.find((receipt) => receipt.operationId === operationId)
      if (existing) {
        if (existing.tool !== 'workspace.extend_budget' || existing.status !== 'succeeded'
          || existing.result?.quoteId !== input.quoteId
          || existing.result?.additionalCalls !== input.additionalCalls
          || existing.result?.additionalCostMicros !== input.additionalCostMicros) {
          throw new AgentHostError('OPERATION_CONFLICT', 'Budget extension request was already used with different parameters', 409)
        }
        return current
      }
      if (current.state !== 'paused') throw new AgentHostError('WORKSPACE_BUDGET_NOT_PAUSED', 'Pause the workspace task before extending its budget', 409)
      if (current.revision !== input.expectedRevision) throw new AgentHostError('REVISION_CONFLICT', 'Workspace task changed; request a fresh budget quote', 409)
      const budget = current.llmBudget
      if (budget.modelId !== input.expectedModelId || budget.catalogRevision !== input.expectedCatalogRevision) {
        throw new AgentHostError('WORKSPACE_BUDGET_STALE', 'Assistant model catalog changed; request a fresh budget quote', 409)
      }
      if (budget.maxCalls + input.additionalCalls > 40 || budget.maxCostMicros + input.additionalCostMicros > 1_000_000_000_000) {
        throw new AgentHostError('WORKSPACE_BUDGET_LIMIT', 'Workspace budget extension exceeds the Host limit', 409)
      }
      const receipt = {
        operationId,
        tool: 'workspace.extend_budget' as const,
        receiptId: `receipt-${crypto.randomUUID()}`,
        status: 'succeeded' as const,
        result: {
          quoteId: input.quoteId,
          additionalCalls: input.additionalCalls,
          additionalCostMicros: input.additionalCostMicros,
          previousMaxCalls: budget.maxCalls,
          previousMaxCostMicros: budget.maxCostMicros,
          maxCalls: budget.maxCalls + input.additionalCalls,
          maxCostMicros: budget.maxCostMicros + input.additionalCostMicros,
          ...(Number.isSafeInteger(input.quoteIssuedAt) ? { issuedAt: input.quoteIssuedAt } : {}),
          ...(Number.isSafeInteger(input.quoteExpiresAt) ? { expiresAt: input.quoteExpiresAt } : {}),
        },
        argumentsHash: hash({
          quoteId: input.quoteId,
          expectedRevision: input.expectedRevision,
          expectedCatalogRevision: input.expectedCatalogRevision,
          expectedModelId: input.expectedModelId,
          expectedBindingId: input.expectedBindingId,
          expectedConversationId: input.expectedConversationId,
          expectedRequestFingerprint: input.expectedRequestFingerprint,
          additionalCalls: input.additionalCalls,
          additionalCostMicros: input.additionalCostMicros,
        }),
        createdAt: this.now(),
      }
      return this.options.journal.mutate(input.taskId, (entry) => {
        const currentBudget = entry.llmBudget
        if (!currentBudget) throw new AgentHostError('WORKSPACE_BUDGET_INVALID', 'LLM budget disappeared', 409)
        currentBudget.maxCalls += input.additionalCalls
        currentBudget.maxCostMicros += input.additionalCostMicros
        currentBudget.status = 'active'
        if (entry.spendBudget) {
          entry.spendBudget.maxCalls += input.additionalCalls
          entry.spendBudget.maxCostMicros += input.additionalCostMicros
          entry.spendBudget.status = 'active'
        }
        if (Number.isSafeInteger(entry.input.maxIterations)) {
          entry.input.maxIterations = Math.max(Number(entry.input.maxIterations), currentBudget.maxCalls)
        }
        entry.receipts.push(receipt)
        entry.revision += 1
      }, { type: 'workspace.budget.extended', payload: { operationId, additionalCalls: input.additionalCalls, additionalCostMicros: input.additionalCostMicros } })
    })
  }

  /** Revalidate a task's captured folder binding before issuing a new quote. */
  async assertWorkspaceBinding(task: AgentTaskRecord): Promise<void> {
    await this.options.broker.assertWorkspaceBinding?.(task)
  }

  async decide(taskId: string, reviewId: string, input: Parameters<AgentTaskLifecycle['decide']>[2], opts: Parameters<AgentTaskLifecycle['decide']>[3] = {}): Promise<AgentTaskRecord> {
    return this.lifecycle.decide(taskId, reviewId, input, opts)
  }

  async acknowledgeCanvasDelivery(projectId: string, snapshot: unknown): Promise<void> {
    return acknowledgeCanvasDeliveryAfterSave({ journal: this.options.journal, protocol: this.protocol, projectId, snapshot })
  }

  async close(): Promise<void> {
    this.closing = true
    for (const timer of this.crashTimers) clearTimeout(timer)
    this.crashTimers.clear()
    this.paidRecovery.close()
    await this.processes.close()
    await this.options.broker.closeWorkspaceChecks?.()
    this.admission.clear()
  }
  events(taskId: string, after: number) { return this.options.journal.events(taskId, after) }
  subscribe(taskId: string, listener: Parameters<AgentTaskJournal['subscribe']>[1]) { return this.options.journal.subscribe(taskId, listener) }
  view(task: AgentTaskRecord) { return publicTask(task) }
  llmCatalog() { return this.options.broker.llmCatalog() }
  generationCatalog() { return this.options.broker.generationCatalog() }
  async captureGenerationInputs(request: AgentGenerationCaptureRequest): Promise<AgentGenerationCaptureReceipt[]> {
    return captureNativeGenerationInputs(request, this.options.mediaDir)
  }

  private async require(taskId: string): Promise<AgentTaskRecord> {
    checkIdentifier(taskId, 'taskId')
    const task = await this.options.journal.get(taskId)
    if (!task) throw new AgentHostError('TASK_NOT_FOUND', 'Agent task not found', 404)
    return task
  }

  private identity(value: string | undefined, fallback: string): string {
    return checkIdentifier(value ?? fallback, 'Host identity')
  }

  private pinnedPackage(task: AgentTaskRecord) {
    try { return this.options.packages.getPinned(task) }
    catch { throw new AgentHostError('PACKAGE_PIN_MISMATCH', 'Pinned agent package version is no longer available', 409) }
  }

  private async verifyPinnedPackage(pkg: ReturnType<AgentHost['pinnedPackage']>): Promise<AgentLaunch> {
    if (!pkg.installationId || !pkg.runtime) return { kind: 'node', executable: process.execPath, args: [pkg.entrypoint] }
    try {
      const tree = await packageTreeIntegrity(pkg.root)
      if (tree.packageSha !== pkg.packageSha) throw new Error('package pin changed')
      if (pkg.runtime.kind === 'python') {
        if (!this.options.runtimeDir) throw new Error('portable Python runtime is not configured')
        const status = await inspectPythonRuntime(this.options.runtimeDir)
        if (!status.ready || !status.runtime || !samePythonPin(status.runtime, pkg.runtime)) throw new Error('python runtime pin changed')
        const launch = pythonLaunch(status.runtime, this.options.runtimeDir, pkg.entrypointModule ?? pkg.entrypoint, pkg.entrypointKind === 'module', pkg.root)
        return { kind: 'python', ...launch }
      }
      const runtime = await detectRuntimeMetadata()
      if (runtime.version !== pkg.runtime.version || runtime.integrity !== pkg.runtime.integrity || runtime.environmentId !== pkg.runtime.environmentId) throw new Error('node runtime pin changed')
      return { kind: 'node', executable: process.execPath, args: [pkg.entrypoint] }
    } catch {
      throw new AgentHostError('PACKAGE_PIN_MISMATCH', 'Pinned installation failed the integrity/runtime recheck', 409)
    }
  }

  private assertPermission(task: AgentTaskRecord, permission: string): void {
    const requiredPermission = permission === 'generation.quote' ? 'generation.request' : permission
    const pkg = this.pinnedPackage(task)
    if (!pkg.manifest.permissions.includes(requiredPermission)) {
      throw new AgentHostError('PERMISSION_DENIED', `Package did not request permission ${requiredPermission}`, 403)
    }
  }


  private sendOrQueue(taskId: string, message: AgentEnvelope): void {
    const managed = this.processes.get(taskId)
    if (!managed || !managed.hello) { managed?.pending.push(message); return }
    writeAgentEnvelope(this.validator, managed, message)
  }

  private async failTask(taskId: string, error: { code: string; message: string; retryable: boolean }): Promise<void> {
    const task = await this.options.journal.get(taskId)
    if (!task || TERMINAL.has(task.state)) return
    await this.options.journal.mutate(taskId, (entry) => { entry.state = 'failed'; entry.error = error; entry.revision += 1 }, { type: 'task.failed', payload: { error } })
  }

  private onProtocolOverflow(taskId: string, managed: ManagedProcess, message: string): void {
    managed.closing = true
    managed.child.kill()
    void this.failTask(taskId, { code: 'PROTOCOL_INVALID', message, retryable: false })
  }

  private async onExit(taskId: string, managed: ManagedProcess, code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    this.admission.release(taskId)
    if (this.closing) return
    const task = await this.options.journal.get(taskId)
    if (!task || TERMINAL.has(task.state) || task.state === 'paused') return
    // A terminal child may be marked closing while its final ACK is draining.
    // If a same-task continuation queued the record in that small window,
    // still hand it to the next Host execution instead of leaving it queued.
    if (managed.closing && task.state !== 'queued') return
    await this.options.journal.mutate(taskId, (entry) => {
      if (entry.state === 'cancelling') entry.state = 'cancelled'
      else if (entry.state === 'pausing') entry.state = 'paused'
      else {
        const nextCount = (entry.recoveryCount ?? 0) + 1
        entry.recoveryCount = nextCount
        entry.lastRecoveryAt = this.now()
        if (nextCount > this.maxCrashRecoveries) {
          entry.state = 'failed'
          entry.error = { code: 'AGENT_CRASH_LOOP', message: 'Agent process exited repeatedly', retryable: false }
        } else {
          entry.state = 'queued'
        }
      }
      entry.revision += 1
    }, { type: 'execution.exited', payload: { code, signal } })
    const next = await this.options.journal.get(taskId)
    if (next && next.state === 'queued' && !this.closing) {
      const delay = Math.min(5_000, this.crashRecoveryBaseMs * 2 ** Math.max(0, (next.recoveryCount ?? 1) - 1))
      const timer = setTimeout(() => {
        this.crashTimers.delete(timer)
        if (!this.closing) void this.start(taskId).catch(() => undefined)
      }, delay)
      timer.unref?.()
      this.crashTimers.add(timer)
    }
  }
}
