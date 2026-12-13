import type { AgentTaskJournal } from './journal.js'
import type { AgentTaskRecord } from './types.js'
import { continuationPinOf, continuationResidue } from './workspace-budget.js'
import { AgentHostError, checkIdentifier } from './host-shared.js'

export interface WorkspaceTaskContinuationInput {
  taskId: string
  requestId: string
  requestFingerprint: string
  turnId: string
  lineageId: string
  instruction: string
  responseMessageId?: string
  maxIterations: number
  maxCostMicros: number
  renewal?: { additionalCalls: number; additionalCostMicros: number }
  workspaceScenarioGeneration?: Record<string, unknown>
  workspaceFolderImages?: Array<{ path: string; name: string; bytes: number; mime: string }>
  workspaceFolderImageConsent?: true
  assistantMode?: 'act' | 'plan'
  effort?: 'low' | 'medium' | 'high'
  expectedModelId: string
  expectedCatalogRevision: number
  expectedBindingId: string
}

export interface WorkspaceContinuationHost {
  journal: AgentTaskJournal
  now(): number
  require(taskId: string): Promise<AgentTaskRecord>
  assertWorkspaceBinding?(task: AgentTaskRecord): Promise<void>
  assertWorkspaceModel?(task: AgentTaskRecord, expectedModelId: string, expectedCatalogRevision: number): Promise<void>
}

/** Atomically queue a fresh turn on an existing workspace task/draft. */
export async function continueWorkspaceTask(
  host: WorkspaceContinuationHost,
  input: WorkspaceTaskContinuationInput,
): Promise<AgentTaskRecord> {
  checkIdentifier(input.taskId, 'taskId')
  checkIdentifier(input.requestId, 'requestId')
  checkIdentifier(input.turnId, 'turnId')
  if (!/^[a-f0-9]{64}$/u.test(input.requestFingerprint)
    || !input.lineageId
    || !Number.isSafeInteger(input.maxIterations) || input.maxIterations < 1 || input.maxIterations > 40
    || !Number.isSafeInteger(input.maxCostMicros) || input.maxCostMicros < 1
    || !input.expectedModelId || !Number.isSafeInteger(input.expectedCatalogRevision) || input.expectedCatalogRevision < 0
    || !input.expectedBindingId || typeof input.instruction !== 'string' || !/\S/u.test(input.instruction)) {
    throw new AgentHostError('WORKSPACE_CONTINUATION_INVALID', 'Workspace continuation admission is invalid', 400)
  }
  const result = await host.journal.withTaskLock(input.taskId, async () => {
    const current = await host.require(input.taskId)
    if (current.packageId !== 'canai.workspace-assistant' || current.taskType !== 'workspace-chat'
      || current.projectRef.source !== 'local' || !current.workspaceBinding || !current.llmBudget) {
      throw new AgentHostError('WORKSPACE_TASK_NOT_FOUND', 'Workspace task continuation is unavailable', 404)
    }
    const pin = continuationPinOf(current)
    if (!pin || pin.lineageId !== input.lineageId
      || pin.bindingId !== input.expectedBindingId
      || pin.modelId !== input.expectedModelId
      || pin.catalogRevision !== input.expectedCatalogRevision
      || current.llmBudget.modelId !== input.expectedModelId
      || current.llmBudget.catalogRevision !== input.expectedCatalogRevision) {
      throw new AgentHostError('WORKSPACE_CONTINUATION_STALE', 'Workspace task pins changed; request a fresh estimate', 409)
    }
    const turns = Array.isArray(pin.turns) ? pin.turns : []
    const existingTurn = turns.find((turn) => turn.requestId === input.requestId)
    if (existingTurn) {
      if (existingTurn.requestFingerprint !== input.requestFingerprint || existingTurn.turnId !== input.turnId) {
        throw new AgentHostError('OPERATION_CONFLICT', 'Workspace continuation request was already used with different parameters', 409)
      }
      return current
    }
    if (current.state === 'cancelled') throw new AgentHostError('WORKSPACE_CONTINUATION_CLOSED', 'Cancelled workspace tasks cannot be continued', 409)
    if (!['succeeded', 'failed', 'paused'].includes(current.state)) {
      throw new AgentHostError('WORKSPACE_TASK_ACTIVE', 'Wait for the current workspace task before continuing', 409)
    }
    if (current.pendingCanvasItems.length > 0) throw new AgentHostError('WORKSPACE_CONTINUATION_PENDING', 'Save the pending canvas result before continuing', 409)
    await host.assertWorkspaceBinding?.(current)
    await host.assertWorkspaceModel?.(current, input.expectedModelId, input.expectedCatalogRevision)
    const residue = continuationResidue([current], pin)
    if (residue.uncertain) throw new AgentHostError('WORKSPACE_BUDGET_BLOCKED', 'An earlier provider request has an unknown outcome; reconcile it before continuing', 409)
    const renewalCalls = input.renewal?.additionalCalls ?? 0
    const renewalCostMicros = input.renewal?.additionalCostMicros ?? 0
    if (!Number.isSafeInteger(renewalCalls) || renewalCalls < 0 || renewalCalls > 40
      || !Number.isSafeInteger(renewalCostMicros) || renewalCostMicros < 0) {
      throw new AgentHostError('WORKSPACE_CONTINUATION_INVALID', 'Workspace continuation renewal is invalid', 400)
    }
    if (current.llmBudget.maxCalls + renewalCalls > 40
      || current.llmBudget.maxCostMicros + renewalCostMicros > 1_000_000_000_000) {
      throw new AgentHostError('WORKSPACE_BUDGET_LIMIT', 'Workspace continuation renewal exceeds the Host limit', 409)
    }
    if (input.maxIterations > residue.remainingCalls + renewalCalls || input.maxCostMicros > residue.remainingCostMicros + renewalCostMicros) {
      throw new AgentHostError('WORKSPACE_BUDGET_EXHAUSTED', 'The approved workspace budget has no room for this continuation', 409)
    }
    const nextPin = {
      ...pin,
      approvedCalls: pin.approvedCalls + renewalCalls,
      approvedCostMicros: pin.approvedCostMicros + renewalCostMicros,
      parentTaskId: pin.parentTaskId ?? current.taskId,
      turns: [...turns, {
        turnId: input.turnId,
        requestId: input.requestId,
        requestFingerprint: input.requestFingerprint,
        ...(input.responseMessageId ? { responseMessageId: input.responseMessageId } : {}),
        createdAt: host.now(),
      }].slice(-64),
    }
    const updated = await host.journal.mutate(current.taskId, (entry) => {
      if (renewalCalls > 0 || renewalCostMicros > 0) {
        if (!entry.llmBudget || !entry.workspaceBinding) throw new AgentHostError('WORKSPACE_CONTINUATION_INVALID', 'Workspace LLM budget disappeared', 409)
        entry.llmBudget.maxCalls += renewalCalls
        entry.llmBudget.maxCostMicros += renewalCostMicros
        entry.llmBudget.status = 'active'
        if (entry.spendBudget) {
          entry.spendBudget.maxCalls += renewalCalls
          entry.spendBudget.maxCostMicros += renewalCostMicros
          entry.spendBudget.status = 'active'
        }
      }
      entry.instruction = input.instruction
      entry.input = {
        ...entry.input,
        maxIterations: input.maxIterations,
        workspaceTurnId: input.turnId,
        assistantMode: input.assistantMode ?? 'act',
        effort: input.effort ?? 'medium',
        workspaceScenarioGeneration: input.workspaceScenarioGeneration ? structuredClone(input.workspaceScenarioGeneration) : undefined,
        ...(input.workspaceFolderImages && input.workspaceFolderImageConsent === true
          ? { workspaceFolderImages: structuredClone(input.workspaceFolderImages), workspaceFolderImageConsent: true as const }
          : { workspaceFolderImages: undefined, workspaceFolderImageConsent: undefined }),
        ...(input.responseMessageId ? { responseMessageId: input.responseMessageId } : {}),
      }
      if (input.workspaceFolderImageConsent === true && entry.llmBudget) {
        entry.llmBudget.mediaTransferConsent = true
        // A newly quoted selection starts a fresh ordered ref set for this
        // turn; prior captures remain durable artifacts but are not silently
        // carried into the new generation handoff.
        entry.llmBudget.artifactRefs = []
      } else if (entry.llmBudget) {
        // Folder-image consent is turn-scoped.  A plain follow-up must not
        // inherit the prior turn's private media capability or scenario refs.
        entry.llmBudget.mediaTransferConsent = undefined
        entry.llmBudget.artifactRefs = []
      }
      entry.workspaceBinding = {
        ...entry.workspaceBinding!,
        requestFingerprint: input.requestFingerprint,
        conversationId: pin.conversationId,
        modelId: pin.modelId,
        catalogRevision: pin.catalogRevision,
        continuation: nextPin,
      } as NonNullable<AgentTaskRecord['workspaceBinding']>
      // Keep all durable spend/receipts/draft state. Only execution-local
      // protocol state is reset; the next process receives task.start.
      entry.state = 'queued'
      entry.progress = undefined
      entry.error = undefined
      entry.output = undefined
      entry.checkpoint = undefined
      entry.checkpointFile = undefined
      entry.currentExecutionId = undefined
      entry.currentMessageAcks = {}
      entry.revision += 1
    }, { type: 'workspace.continuation.queued', payload: { requestId: input.requestId, turnId: input.turnId } })
    return updated
  })
  return result
}

