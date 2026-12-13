import { validateSeriesReview } from './workspace-series-review.js'
import crypto from 'node:crypto'
import { canonicalAgentCanvasItem } from '../../../packages/workspace-changes/canvas.js'
import type {
  AgentCheckpointPayload,
  AgentDecisionPayload,
  AgentEnvelope,
  AgentMessageType,
  AgentReviewPayload,
  AgentStartPayload,
  AgentTaskState,
  AgentTool,
} from '../../../packages/agent-protocol/index.js'
import { AGENT_MAX_MESSAGE_BYTES } from '../../../packages/agent-protocol/index.js'
import { AgentTaskJournal } from './journal.js'
import type { AgentTaskRecord } from './types.js'
import { AgentToolBroker } from './tools.js'
import { AgentProtocolError, AgentProtocolValidator } from './validation.js'
import { ManagedProcess } from './host-process.js'
import { AgentHostError, TERMINAL, checkIdentifier, clone, errorPayload, hash, outcomeState } from './host-shared.js'
import { assertFinishedState, assertProgressState, assertToolState } from './host-state.js'
import { sameRefs } from './generation-broker-helpers.js'
import { safeWorkspacePathForLog, type WorkspaceFileTool } from '../workspaceFileTools.js'

export interface HostProtocolContext {
  readonly journal: AgentTaskJournal
  readonly validator: AgentProtocolValidator
  readonly broker: AgentToolBroker
  now(): number
  require(taskId: string): Promise<AgentTaskRecord>
  assertPermission(task: AgentTaskRecord, permission: string): void
  sendOrQueue(taskId: string, message: AgentEnvelope): void
  makeHostEnvelope(task: AgentTaskRecord, type: AgentMessageType, payload: Record<string, unknown>): AgentEnvelope
  writeEnvelope(managed: ManagedProcess, message: AgentEnvelope): void
  writeHostAck(managed: ManagedProcess, acceptedMessageId: string, eventCursor: number): void
  writeToolResult(managed: ManagedProcess, request: AgentEnvelope, receipt: AgentTaskRecord['receipts'][number]): void
  wireReceipt(receipt: AgentTaskRecord['receipts'][number], options?: { preserveResult?: boolean }): Record<string, unknown>
  startPayload(task: AgentTaskRecord): AgentStartPayload
  brokerTask(task: AgentTaskRecord): AgentTaskRecord
  verifyCheckpoint(task: AgentTaskRecord, checkpoint: AgentCheckpointPayload): Promise<void>
  failTask(taskId: string, error: { code: string; message: string; retryable: boolean }): Promise<void>
  killProcess?(taskId: string): void
}

interface PendingToolRequest {
  managed: ManagedProcess
  request: AgentEnvelope
}

function assertGenerationSpecEcho(spec: AgentReviewPayload['generationSpec']): void {
  // Missing legacy echoes are retained for journal readability; the broker
  // refuses to use such a review for a new paid generation request.
  if (!spec) return
  if (spec.prompt !== undefined && (typeof spec.prompt !== 'string' || hash(spec.prompt) !== spec.promptHash)) {
    throw new AgentProtocolError('PROTOCOL_INVALID', 'generationSpec.prompt does not match promptHash')
  }
  if (spec.params !== undefined && (!spec.params || typeof spec.params !== 'object' || Array.isArray(spec.params) || hash(spec.params) !== spec.paramsHash)) {
    throw new AgentProtocolError('PROTOCOL_INVALID', 'generationSpec.params does not match paramsHash')
  }
  if (spec.estimateMicros !== undefined && (!Number.isSafeInteger(spec.estimateMicros) || spec.estimateMicros < 1)) {
    throw new AgentProtocolError('PROTOCOL_INVALID', 'generationSpec.estimateMicros has an invalid value')
  }
}

function isWorkspaceTool(tool: AgentTool): tool is Extract<AgentTool, `workspace.${string}`> {
  return tool.startsWith('workspace.')
}

/** Validates and dispatches the NDJSON protocol; task lifecycle stays in AgentHost. */
export class AgentProtocolDispatcher {
  private readonly pendingTools = new Map<string, PendingToolRequest>()
  /** Broker calls outlive the child-process message that admitted them. */
  private readonly inFlight = new Map<string, Set<Promise<unknown>>>()
  /**
   * The protocol callback must not hold AgentTaskJournal.withTaskLock while a
   * broker performs an external call: the broker itself needs durable journal
   * mutations for reservations and provider request IDs.  This lock keeps a
   * single operation idempotent without creating that nested-lock deadlock.
   */
  private readonly operationLocks = new Map<string, Promise<void>>()

  constructor(private readonly context: HostProtocolContext) {}

  /** Complete a pending canvas delivery after the browser saved its snapshot. */
  completePendingTool(taskId: string, operationId: string, receipt: AgentTaskRecord['receipts'][number]): void {
    const key = `${taskId}:${operationId}`
    const pending = this.pendingTools.get(key)
    if (!pending) return
    this.pendingTools.delete(key)
    this.context.writeToolResult(pending.managed, pending.request, receipt)
  }

  /** Lifecycle uses this before finalising a no-process cancellation. */
  async waitForTaskOperations(taskId: string): Promise<void> {
    while (true) {
      const pending = this.inFlight.get(taskId)
      if (!pending || pending.size === 0) return
      await Promise.allSettled([...pending])
    }
  }

  async handleLine(taskId: string, managed: ManagedProcess, line: string): Promise<void> {
    let value: unknown
    try { value = JSON.parse(line) } catch { return this.protocolFailure(taskId, managed, 'Invalid JSON from the agent') }
    let message: AgentEnvelope
    try {
      message = this.context.validator.assertEnvelope(value, 'agent-to-host')
      this.context.validator.assertTaskBinding(message, { taskId, executionId: managed.executionId })
    } catch (error) {
      return this.protocolFailure(taskId, managed, error instanceof Error ? error.message : String(error))
    }
    let task: AgentTaskRecord
    try { task = await this.context.require(taskId) } catch (error) {
      return this.protocolFailure(taskId, managed, error instanceof Error ? error.message : String(error))
    }
    const prior = task.currentMessageAcks[message.messageId]
    if (prior !== undefined) {
      this.context.writeHostAck(managed, message.messageId, prior)
      return
    }
    try {
      if (message.type === 'hello') { await this.onHello(task, managed, message); return }
      if (!managed.hello) throw new AgentProtocolError('PROTOCOL_INVALID', 'hello must be the first message')
      if (message.type === 'task.progress') { await this.onProgress(task, managed, message); return }
      if (message.type === 'task.checkpoint') { await this.onCheckpoint(task, managed, message); return }
      if (message.type === 'tool.request') { await this.onToolRequest(task, managed, message); return }
      if (message.type === 'review.request') { await this.onReviewRequest(task, managed, message); return }
      if (message.type === 'task.paused') { await this.onPaused(task, managed, message); return }
      if (message.type === 'task.finished') { await this.onFinished(task, managed, message); return }
      if (message.type === 'heartbeat') { await this.accept(task, message, 'agent.heartbeat', message.payload); this.context.writeHostAck(managed, message.messageId, (await this.context.require(taskId)).eventCursor); return }
    } catch (error) {
      const payload = errorPayload(error)
      const accepted = await this.accept(task, message, 'agent.error', { error: payload })
      this.context.writeHostAck(managed, message.messageId, accepted.eventCursor)
      this.context.sendOrQueue(taskId, this.context.makeHostEnvelope(task, 'protocol.error', { error: payload, fatal: false }))
    }
  }

  private async onHello(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope): Promise<void> {
    const payload = message.payload as Record<string, unknown>
    const versions = Array.isArray(payload.supportedProtocolVersions) ? payload.supportedProtocolVersions : []
    if (!versions.includes('1.0')) throw new AgentProtocolError('PROTOCOL_UNSUPPORTED', 'Agent does not support protocol 1.0')
    managed.hello = true
    const accepted = await this.accept(task, message, 'agent.hello', { capabilities: payload.capabilities ?? [] })
    this.context.writeHostAck(managed, message.messageId, accepted.eventCursor)
    const fresh = await this.context.require(task.taskId)
    const start = this.context.startPayload(fresh)
    if (fresh.checkpoint) {
      const checkpointState = fresh.checkpoint.state && typeof fresh.checkpoint.state === 'object'
        ? fresh.checkpoint.state as Record<string, unknown>
        : {}
      const preserveReceiptIds = new Set<string>()
      const pendingToolPlan = Array.isArray(checkpointState.pendingToolPlan) ? checkpointState.pendingToolPlan : []
      for (const row of pendingToolPlan) {
        if (row && typeof row === 'object' && typeof (row as Record<string, unknown>).operationId === 'string') preserveReceiptIds.add((row as Record<string, unknown>).operationId as string)
      }
      const cursor = checkpointState.cursor && typeof checkpointState.cursor === 'object' ? checkpointState.cursor as Record<string, unknown> : null
      const iteration = cursor && Number.isSafeInteger(cursor.iteration) ? Number(cursor.iteration) : Number(checkpointState.iteration)
      const operationIds = checkpointState.operationIds && typeof checkpointState.operationIds === 'object' ? checkpointState.operationIds as Record<string, unknown> : {}
      const pendingLlm = (checkpointState.phase === 'thinking' || cursor?.phase === 'before-llm') && typeof operationIds[`llm-${iteration}`] === 'string'
        ? operationIds[`llm-${iteration}`] as string
        : undefined
      if (pendingLlm) preserveReceiptIds.add(pendingLlm)
      this.context.sendOrQueue(task.taskId, this.context.makeHostEnvelope(fresh, 'task.resume', {
        start,
        checkpoint: fresh.checkpoint,
        decisions: fresh.decisions,
        receipts: fresh.receipts.map((receipt) => this.context.wireReceipt(receipt, { preserveResult: preserveReceiptIds.has(receipt.operationId) })),
        eventCursor: fresh.eventCursor,
      }))
    } else {
      this.context.sendOrQueue(task.taskId, this.context.makeHostEnvelope(fresh, 'task.start', start as unknown as Record<string, unknown>))
    }
    for (const pending of managed.pending.splice(0)) this.context.writeEnvelope(managed, pending)
  }

  private async onProgress(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope): Promise<void> {
    await this.context.journal.withTaskLock(task.taskId, async () => {
      const current = await this.context.require(task.taskId)
      const payload = message.payload as Record<string, unknown>
      this.context.validator.assertProgress(payload)
      const state = (payload.status === 'awaiting_review'
        ? 'awaiting_review'
        : payload.status === 'awaiting_input'
          ? 'awaiting_input'
          : payload.status === 'awaiting_connection' ? 'awaiting_connection' : 'running') as AgentTaskState
      assertProgressState(current, state)
      const updated = await this.accept(current, message, 'agent.progress', { ...payload, state }, (entry) => {
        assertProgressState(entry, state)
        entry.progress = {
          stageId: String(payload.stageId),
          label: String(payload.label),
          status: String(payload.status),
          ...(payload.completed !== undefined ? { completed: Number(payload.completed) } : {}),
          ...(payload.total !== undefined ? { total: Number(payload.total) } : {}),
        }
        entry.state = state
      })
      this.context.writeHostAck(managed, message.messageId, updated.eventCursor)
    })
  }

  private async onCheckpoint(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope): Promise<void> {
    const payload = message.payload as Record<string, unknown>
    this.context.validator.assertCheckpointFiles(payload)
    const checkpoint = payload as unknown as AgentCheckpointPayload
    await this.context.verifyCheckpoint(task, checkpoint)
    const file = await this.context.journal.writeCheckpoint(task, checkpoint, (value) => this.context.verifyCheckpoint(task, value))
    const updated = await this.accept(task, message, 'agent.checkpoint', { checkpointId: checkpoint.checkpointId }, (entry) => {
      entry.checkpoint = clone(checkpoint)
      entry.checkpointFile = file
    })
    this.context.writeHostAck(managed, message.messageId, updated.eventCursor)
  }

  private async onToolRequest(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope): Promise<void> {
    const payload = message.payload as Record<string, unknown>
    const operationId = checkIdentifier(payload.operationId, 'operationId')
    return this.trackOperation(task.taskId, () => this.withOperationLock(`${task.taskId}:${operationId}`, () => this.executeToolRequest(task, managed, message, operationId)))
  }

  private trackOperation<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const pending = this.inFlight.get(taskId) ?? new Set<Promise<unknown>>()
    this.inFlight.set(taskId, pending)
    const promise = Promise.resolve().then(operation)
    pending.add(promise)
    const remove = () => {
      pending.delete(promise)
      if (pending.size === 0 && this.inFlight.get(taskId) === pending) this.inFlight.delete(taskId)
    }
    void promise.then(remove, remove)
    return promise
  }

  private async executeToolRequest(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope, operationId: string): Promise<void> {
    const current = await this.context.require(task.taskId)
    const payload = message.payload as Record<string, unknown>
    const tool = payload.tool as AgentTool
    const args = payload.arguments
    this.context.assertPermission(current, tool)
    const argumentsHash = hash({ tool, arguments: args })
    const intent = current.operationIntents[operationId]
    const existing = [...current.receipts].reverse().find((receipt) => receipt.operationId === operationId)
    if (intent && (intent.argumentsHash !== argumentsHash || intent.tool !== tool)) throw new AgentHostError('OPERATION_CONFLICT', 'operationId was already used with different arguments', 409)
    if (existing && existing.status !== 'uncertain') {
      this.context.writeToolResult(managed, message, existing)
      if (existing.status === 'pending') this.pendingTools.set(`${task.taskId}:${operationId}`, { managed, request: message })
      const replayed = await this.accept(current, message, 'tool.replayed', { operationId, receiptId: existing.receiptId })
      this.context.writeHostAck(managed, message.messageId, replayed.eventCursor)
      return
    }
    // Replaying a durable receipt is side-effect free and remains valid after
    // a pause/review.  Only a fresh/uncertain operation needs the state gate.
    assertToolState(current, tool)
    if (!intent) await this.context.journal.mutate(task.taskId, (entry) => { entry.operationIntents[operationId] = { tool, argumentsHash, createdAt: this.context.now() } }, { type: 'tool.intent', payload: { operationId, tool } })
    const fresh = await this.context.require(task.taskId)
    let executed: Awaited<ReturnType<AgentToolBroker['execute']>>
    try {
      const workspaceExecution = isWorkspaceTool(tool) || (fresh.input.workspaceStage7 === true && (tool === 'artifact.publish' || tool === 'canvas.create_results'))
        ? {
          assertTaskActive: () => this.assertTaskActive(task.taskId),
          canCommit: <T>(operation: () => Promise<T>) => this.canCommitWorkspace(task.taskId, operation),
        }
        : undefined
      executed = await this.context.broker.execute(this.context.brokerTask(fresh), tool, args, operationId, workspaceExecution)
    } catch (error) {
      const failure = errorPayload(error)
      const uncertain = failure.code === 'WORKSPACE_PACKAGE_STAGE_INTERRUPTED' || failure.code === 'CLOUD_OUTCOME_UNCERTAIN' || failure.code === 'LLM_OUTCOME_UNCERTAIN' || failure.code === 'LLM_COST_INVALID' || failure.code === 'GENERATION_OUTCOME_UNCERTAIN' || failure.code === 'GENERATION_COST_INVALID' || tool === 'workspace.stage_image_edit' && (fresh.input.workspaceStage13 === true || fresh.input.workspaceStage14 === true) && failure.code === 'WORKSPACE_IMAGE_STAGE_INTERRUPTED'
      const path = isWorkspaceTool(tool) ? safeWorkspacePathForLog(tool as WorkspaceFileTool, args) : undefined
      const receipt = { operationId, tool, receiptId: `receipt-${crypto.randomUUID()}`, status: uncertain ? 'uncertain' as const : 'failed' as const, error: failure, ...(path ? { result: { path } } : {}), argumentsHash, createdAt: this.context.now() }
      const updated = await this.context.journal.mutate(task.taskId, (entry) => { entry.receipts.push(receipt) }, { type: 'tool.result', payload: receipt as unknown as Record<string, unknown> })
      this.context.writeToolResult(managed, message, receipt)
      const accepted = await this.accept(updated, message, 'tool.failed', { operationId })
      this.context.writeHostAck(managed, message.messageId, accepted.eventCursor)
      return
    }
    if (executed.pending) {
      const pending = {
        operationId,
        tool,
        receiptId: `receipt-${crypto.randomUUID()}`,
        status: 'pending' as const,
        result: { waitId: executed.pending.waitId },
        argumentsHash,
        createdAt: this.context.now(),
      }
      const updated = await this.context.journal.mutate(task.taskId, (entry) => {
        entry.receipts.push(pending)
        if (tool === 'canvas.create_results' && entry.projectRef.source === 'local') {
          entry.workspaceCanvasChanges ??= []
          for (const item of executed.canvasItems ?? []) if (!entry.workspaceCanvasChanges.some(row => row.itemId === item.itemId)) {
            entry.workspaceCanvasChanges.push({ itemId: item.itemId, operationId, after: canonicalAgentCanvasItem(item, task.taskId), delivered: false, applied: true })
          }
        }
        if (tool === 'canvas.create_results' && Array.isArray(executed.result.items)) {
          const items = executed.result.items as Array<Record<string, unknown>>
          const workspaceId = typeof executed.result.workspaceId === 'string' ? executed.result.workspaceId : ''
          for (const item of items) {
            if (typeof item.slotId !== 'string' || typeof item.itemId !== 'string' || typeof item.artifactId !== 'string') continue
            entry.pendingCanvasItems.push({
              operationId,
              waitId: executed.pending!.waitId,
              workspaceId,
              slotId: item.slotId,
              itemId: item.itemId,
              revision: Number(item.revision),
              artifactId: item.artifactId,
              ...(executed.canvasItems?.find(row => row.itemId === item.itemId) ? {
                x: executed.canvasItems.find(row => row.itemId === item.itemId)!.x,
                y: executed.canvasItems.find(row => row.itemId === item.itemId)!.y,
                snapshot: canonicalAgentCanvasItem(executed.canvasItems.find(row => row.itemId === item.itemId)!, task.taskId),
              } : {}),
            })
          }
        }
      }, { type: 'tool.pending', payload: pending as unknown as Record<string, unknown> })
      this.pendingTools.set(`${task.taskId}:${operationId}`, { managed, request: message })
      this.context.writeToolResult(managed, message, pending)
      const accepted = await this.accept(updated, message, 'tool.accepted', { operationId, receiptId: pending.receiptId, status: 'pending' })
      this.context.writeHostAck(managed, message.messageId, accepted.eventCursor)
      return
    }
    const result: Record<string, unknown> = tool === 'workspace.write_text' || tool === 'workspace.patch_text' || tool === 'workspace.edit_canvas_text' || tool === 'workspace.move_path' || tool === 'workspace.delete_path'
      ? { ...executed.result, committedAt: this.context.now() }
      : executed.result
    const receipt = { operationId, tool, receiptId: `receipt-${crypto.randomUUID()}`, status: 'succeeded' as const, result, argumentsHash, createdAt: this.context.now() }
    const render = tool === 'media.render' ? executed.mediaRender : undefined
    // Монтаж идёт минуты, и задачу за это время могли снять. Состояние
    // сверяем в ТОЙ ЖЕ записи журнала, что и квитанцию: проверка снаружи
    // оставила бы окно, в которое отменённая задача получает новый артефакт.
    const late = {
      operationId, tool, receiptId: receipt.receiptId, status: 'failed' as const,
      error: { code: 'TASK_NOT_RUNNING', message: 'Render finished after the task stopped and was not accepted', retryable: false },
      argumentsHash, createdAt: receipt.createdAt,
    }
    let rejected = false
    const updated = await this.context.journal.mutate(task.taskId, (entry) => {
      if (render && (TERMINAL.has(entry.state) || entry.state === 'cancelling')) {
        rejected = true
        entry.receipts.push(late)
        return { event: { type: 'tool.result', payload: late as unknown as Record<string, unknown> } }
      }
      entry.receipts.push(receipt)
      if (tool === 'artifact.publish' && result.artifact && typeof result.artifact === 'object') entry.artifacts.push(clone(result.artifact) as AgentTaskRecord['artifacts'][number])
      if (tool === 'workspace.capture_image' && result.artifact && typeof result.artifact === 'object') {
        const artifact = clone(result.artifact) as AgentTaskRecord['artifacts'][number]
        const ref = { artifactId: artifact.artifactId, revision: artifact.revision, checksum: artifact.checksum }
        if (!entry.artifacts.some((candidate) => candidate.artifactId === ref.artifactId && candidate.revision === ref.revision && candidate.checksum === ref.checksum)) entry.artifacts.push(artifact)
        // A captured image is eligible for a paid call only when that task
        // already carries the matching explicit transfer consent.  Preserve
        // capture order so a later generation request cannot reorder refs.
        if (entry.llmBudget?.mediaTransferConsent === true) {
          entry.llmBudget.artifactRefs ??= []
          if (!entry.llmBudget.artifactRefs.some((candidate) => candidate.artifactId === ref.artifactId && candidate.revision === ref.revision && candidate.checksum === ref.checksum)) entry.llmBudget.artifactRefs.push(ref)
        }
        if (entry.generationBudget) {
          entry.generationBudget.artifactRefs ??= []
          if (!entry.generationBudget.artifactRefs.some((candidate) => candidate.artifactId === ref.artifactId && candidate.revision === ref.revision && candidate.checksum === ref.checksum)) entry.generationBudget.artifactRefs.push(ref)
        }
      }
      if (render) {
        const artifact = clone(render.artifact)
        const ref = { artifactId: artifact.artifactId, revision: artifact.revision, checksum: artifact.checksum }
        // Повтор после сбоя записи приходит с тем же артефактом — второй раз
        // в список он не ложится.
        if (!entry.artifacts.some((candidate) => candidate.artifactId === ref.artifactId && candidate.revision === ref.revision && candidate.checksum === ref.checksum)) {
          entry.artifacts.push(artifact)
        }
        entry.mediaRenderOperations = (entry.mediaRenderOperations ?? []).filter((operation) => operation.operationId !== operationId)
        entry.mediaRenderOperations.push({
          operationId,
          receiptId: receipt.receiptId,
          argumentsHash,
          manifestHash: render.manifestHash,
          sourceRefs: clone(render.sourceRefs),
          artifact: ref,
          manifest: clone(render.manifest),
          createdAt: receipt.createdAt,
          updatedAt: receipt.createdAt,
        })
      }
      if (tool === 'canvas.create_results' && Array.isArray(result.items)) {
        if (entry.input.workspaceStage9 !== true) entry.canvasItems.push(...clone(result.items) as AgentTaskRecord['canvasItems'])
        if (entry.projectRef.source === 'local') {
          entry.workspaceCanvasChanges ??= []
          for (const item of executed.canvasItems ?? []) if (!entry.workspaceCanvasChanges.some(row => row.itemId === item.itemId)) {
            entry.workspaceCanvasChanges.push({ itemId: item.itemId, operationId, after: canonicalAgentCanvasItem(item, task.taskId), delivered: entry.input.workspaceStage9 !== true, applied: entry.input.workspaceStage9 !== true, index: item.index })
          }
        }
      }
    }, { type: 'tool.result', payload: receipt as unknown as Record<string, unknown> })
    if (rejected && render) {
      // Без ссылки из журнала выпущенный файл — мусор в медиа.
      await render.discard().catch(() => undefined)
      this.context.writeToolResult(managed, message, late)
      const refused = await this.accept(updated, message, 'tool.failed', { operationId })
      this.context.writeHostAck(managed, message.messageId, refused.eventCursor)
      return
    }
    this.context.writeToolResult(managed, message, receipt)
    const accepted = await this.accept(updated, message, 'tool.accepted', { operationId, receiptId: receipt.receiptId })
    this.context.writeHostAck(managed, message.messageId, accepted.eventCursor)
  }

  /** Fast lifecycle check for read operations and operation admission. */
  private async assertTaskActive(taskId: string): Promise<void> {
    await this.context.journal.withTaskLock(taskId, async () => {
      const current = await this.context.require(taskId)
      if (TERMINAL.has(current.state) || current.state !== 'running') {
        throw new AgentHostError('TASK_NOT_RUNNING', 'New workspace actions are forbidden in the current task state', 409)
      }
    })
  }

  /** Hold the Host task lock across the visible filesystem commit. */
  private async canCommitWorkspace<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    return this.context.journal.withTaskLock(taskId, async () => {
      const current = await this.context.require(taskId)
      if (TERMINAL.has(current.state) || current.state !== 'running') {
        throw new AgentHostError('TASK_NOT_RUNNING', 'Workspace commit was stopped with the task', 409)
      }
      return operation()
    })
  }

  private async withOperationLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operationLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const chain = previous.then(() => current)
    this.operationLocks.set(key, chain)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (this.operationLocks.get(key) === chain) this.operationLocks.delete(key)
    }
  }

  private async onReviewRequest(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope): Promise<void> {
    if(message.payload.stageId==='workspace-content-package'){
      const plan=task.workspaceDraft?.contentPackage
      if(task.input.workspaceStage16!==true||!plan||message.payload.reviewId!==plan.reviewId||message.payload.revision!==1)throw new AgentHostError('WORKSPACE_PACKAGE_REVIEW_INVALID','Review the exact saved content-package plan',409)
    }
    await this.context.journal.withTaskLock(task.taskId, async () => {
      const current = await this.context.require(task.taskId)
      const payload = message.payload as unknown as AgentReviewPayload
      this.context.assertPermission(current, 'review.request')
      if (TERMINAL.has(current.state) || current.state === 'cancelling' || current.state === 'pausing' || current.state === 'paused') throw new AgentHostError('TASK_NOT_RUNNING', 'New approvals are forbidden in the current task state', 409)
      if (!Array.isArray(payload.decisions) || payload.decisions.length < 3) throw new AgentProtocolError('PROTOCOL_INVALID', 'review.decisions must contain 3 decisions')
      if(payload.generationSpecs)validateSeriesReview(current,payload,args=>this.context.broker.computeGenerationSpec(current,args))
      if (Boolean(current.generationBudget?.pins?.length) && payload.generationSpec) {
        const spec = payload.generationSpec
        if (
          typeof spec.prompt !== 'string' ||
          !spec.params || typeof spec.params !== 'object' || Array.isArray(spec.params) ||
          typeof spec.estimateMicros !== 'number'
        ) {
          throw new AgentHostError('GENERATION_SPEC_INVALID', 'generationSpec is missing required prompt, params, or estimateMicros', 400)
        }
        let hostSpec
        try {
          hostSpec = this.context.broker.computeGenerationSpec(current, {
            kind: spec.kind,
            prompt: spec.prompt,
            params: spec.params,
            refs: spec.refs,
            modelId: spec.modelId,
          })
        } catch (error) {
          throw new AgentHostError('GENERATION_SPEC_INVALID', error instanceof Error ? error.message : 'generationSpec is invalid', 400)
        }
        if (
          spec.kind !== hostSpec.kind ||
          spec.modelId !== hostSpec.modelId ||
          spec.catalogRevision !== hostSpec.catalogRevision ||
          spec.promptHash !== hostSpec.promptHash ||
          spec.paramsHash !== hostSpec.paramsHash ||
          spec.estimateMicros !== hostSpec.estimateMicros ||
          !sameRefs(spec.refs ?? [], hostSpec.refs)
        ) {
          throw new AgentHostError('GENERATION_SPEC_INVALID', 'generationSpec does not match the Host calculation', 400)
        }
      } else {
        assertGenerationSpecEcho(payload.generationSpec)
      }
      const existing = current.reviews.find((review) => review.reviewId === payload.reviewId && review.revision === payload.revision)
      const updated = await this.accept(current, message, existing ? 'review.replayed' : 'review.request', { reviewId: payload.reviewId, revision: payload.revision }, (entry) => {
        if (existing) {
          if (entry.reviews.some((review) => review.reviewId === payload.reviewId && review.revision === payload.revision && review.status === 'pending')) entry.state = 'awaiting_review'
          return
        }
        if (TERMINAL.has(entry.state) || entry.state === 'cancelling' || entry.state === 'pausing' || entry.state === 'paused') throw new AgentHostError('TASK_NOT_RUNNING', 'New approvals are forbidden in the current task state', 409)
        for (const review of entry.reviews) if (review.status === 'pending') review.status = 'superseded'
        entry.reviews.push({ ...clone(payload), status: 'pending', createdAt: this.context.now() })
        entry.state = 'awaiting_review'
        entry.revision += 1
      })
      this.context.writeHostAck(managed, message.messageId, updated.eventCursor)
    })
  }

  private async onPaused(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope): Promise<void> {
    await this.context.journal.withTaskLock(task.taskId, async () => {
      const current = await this.context.require(task.taskId)
      const checkpointId = (message.payload as Record<string, unknown>).checkpointId
      if (TERMINAL.has(current.state) || current.state === 'cancelling') throw new AgentHostError('TASK_NOT_RUNNING', 'Pause received after the task finished or was cancelled', 409)
      if (typeof checkpointId !== 'string' || current.checkpoint?.checkpointId !== checkpointId) throw new AgentProtocolError('CHECKPOINT_INVALID', 'task.paused refers to an unapproved checkpoint')
      const updated = await this.accept(current, message, 'task.paused', { checkpointId }, (entry) => { if (TERMINAL.has(entry.state) || entry.state === 'cancelling') throw new AgentHostError('TASK_NOT_RUNNING', 'Pause received after the task finished or was cancelled', 409); entry.state = 'paused'; entry.revision += 1 })
      this.context.writeHostAck(managed, message.messageId, updated.eventCursor)
    })
  }

  private async onFinished(task: AgentTaskRecord, managed: ManagedProcess, message: AgentEnvelope): Promise<void> {
    await this.context.journal.withTaskLock(task.taskId, async () => {
      const current = await this.context.require(task.taskId)
      const payload = message.payload as Record<string, unknown>
      const outcome = payload.outcome
      if (outcome !== 'succeeded' && outcome !== 'failed' && outcome !== 'cancelled') throw new AgentProtocolError('PROTOCOL_INVALID', 'Invalid task.finished outcome')
      assertFinishedState(current)
      if (outcome === 'succeeded' && current.input.workspaceStage16 === true && current.workspaceDraft?.contentPackage?.status !== 'ready') throw new AgentHostError('RESULT_NOT_DURABLE', 'The complete content package must be saved before finishing', 409)
      if (outcome === 'succeeded' && current.input.workspaceStage7 === true && current.input.canvasReturnRequired === true && current.canvasItems.length === 0
        && !(current.input.workspaceStage9 === true && current.workspaceCanvasChanges?.length)) throw new AgentHostError('RESULT_NOT_DURABLE', 'This task requires a saved result on the original board or in its private draft', 409)
      if (outcome === 'succeeded' && current.pendingCanvasItems.length > 0) throw new AgentHostError('RESULT_NOT_DURABLE', 'Canvas result has not been confirmed by a saved board', 409)
      const updated = await this.accept(current, message, 'task.finished', payload, (entry) => {
        assertFinishedState(entry)
        if (outcome === 'succeeded' && entry.pendingCanvasItems.length > 0) throw new AgentHostError('RESULT_NOT_DURABLE', 'Canvas result has not been confirmed by a saved board', 409)
        entry.state = outcome==='failed'&&canRecoverWorkspaceLlm(entry,payload.error)?'paused':outcomeState(outcome)
        if (entry.workspaceDraft?.status === 'working' && outcome === 'succeeded') entry.workspaceDraft.status = 'ready'
        if (payload.output && typeof payload.output === 'object' && !Array.isArray(payload.output)) {
          entry.output = clone(payload.output as Record<string, unknown>)
        } else if (payload.output !== undefined) {
          throw new AgentProtocolError('PROTOCOL_INVALID', 'task.finished.output must be an object')
        }
        if (payload.error && typeof payload.error === 'object') entry.error = payload.error as AgentTaskRecord['error']
        entry.revision += 1
      })
      this.context.writeHostAck(managed, message.messageId, updated.eventCursor)
    })
  }

  private async accept(
    task: AgentTaskRecord,
    message: AgentEnvelope,
    eventType: string,
    payload: Record<string, unknown>,
    extra?: (entry: AgentTaskRecord) => void,
  ): Promise<AgentTaskRecord> {
    return this.context.journal.mutate(task.taskId, (entry) => {
      extra?.(entry)
      entry.currentMessageAcks[message.messageId] = entry.eventCursor + 1
    }, { type: eventType, payload })
  }

  private protocolFailure(taskId: string, managed: ManagedProcess, message: string): void {
    managed.closing = true
    this.context.writeEnvelope(managed, { protocolVersion: '1.0', messageId: `host-error-${crypto.randomUUID()}`, taskId, executionId: managed.executionId, type: 'protocol.error', payload: { error: { code: 'PROTOCOL_INVALID', message, retryable: false }, fatal: true } })
    this.context.killProcess?.(taskId)
    managed.child?.kill?.()
    void this.context.failTask(taskId, { code: 'PROTOCOL_INVALID', message, retryable: false })
  }
}
import { canRecoverWorkspaceLlm } from './workspace-paid-recovery.js'
