import type { AgentTaskRecord } from './types.js'

/**
 * Host-only continuation pin.  It is stored inside the durable task journal
 * (under workspaceBinding) and is never sent to the bundled assistant.  The
 * approved ceiling and consumption stay on the same task across follow-ups.
 */
export interface WorkspaceContinuationPin {
  version: 1
  lineageId: string
  rootTaskId: string
  parentTaskId?: string
  projectId: string
  conversationId: string
  modelId: string
  catalogRevision: number
  bindingId: string
  capabilityFingerprint: string
  approvedCalls: number
  approvedCostMicros: number
  turns?: WorkspaceContinuationTurn[]
}

export interface WorkspaceContinuationTurn {
  turnId: string
  requestId: string
  requestFingerprint: string
  responseMessageId?: string
  createdAt: number
}

export interface WorkspaceContinuationView {
  approved: boolean
  taskId: string
  lineageId: string
  remainingCalls: number
  remainingCostMicros: number
  requiresConfirmation?: boolean
}

export interface WorkspaceContinuationConsumption {
  calls: number
  costMicros: number
  /** Unknown provider outcomes stay reserved and therefore count here. */
  uncertain: boolean
}

type WorkspaceBindingWithContinuation = NonNullable<AgentTaskRecord['workspaceBinding']> & {
  continuation?: WorkspaceContinuationPin
}

function finiteInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/** Read and validate the private continuation pin from an old/new task. */
export function continuationPinOf(task: AgentTaskRecord): WorkspaceContinuationPin | undefined {
  const value = (task.workspaceBinding as WorkspaceBindingWithContinuation | undefined)?.continuation
  if (!value || typeof value !== 'object' || value.version !== 1) return undefined
  if (typeof value.lineageId !== 'string' || !value.lineageId
    || typeof value.rootTaskId !== 'string' || !value.rootTaskId
    || typeof value.projectId !== 'string' || !value.projectId
    || typeof value.conversationId !== 'string' || !value.conversationId
    || typeof value.modelId !== 'string' || !value.modelId
    || typeof value.bindingId !== 'string' || !value.bindingId
    || typeof value.capabilityFingerprint !== 'string' || !value.capabilityFingerprint
    || !finiteInt(value.catalogRevision)
    || !finiteInt(value.approvedCalls) || value.approvedCalls < 1
    || !finiteInt(value.approvedCostMicros) || value.approvedCostMicros < 1) return undefined
  if (value.parentTaskId !== undefined && (typeof value.parentTaskId !== 'string' || !value.parentTaskId)) return undefined
  if (value.turns !== undefined && (!Array.isArray(value.turns) || value.turns.some((turn) => (
    !turn || typeof turn !== 'object'
      || typeof turn.turnId !== 'string' || !turn.turnId
      || typeof turn.requestId !== 'string' || !turn.requestId
      || typeof turn.requestFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(turn.requestFingerprint)
      || !finiteInt(turn.createdAt)
      || (turn.responseMessageId !== undefined && (typeof turn.responseMessageId !== 'string' || !turn.responseMessageId))
  )))) return undefined
  return structuredClone(value)
}

/**
 * Return the amount that is actually consumed by a task.  The Host broker
 * increments calls when it durably reserves a request and keeps both charged
 * and reserved micros in its ledger.  Thus a crash/unknown provider result is
 * deliberately not refunded by a continuation estimate.
 */
export function continuationConsumption(task: AgentTaskRecord): WorkspaceContinuationConsumption {
  const ledger = task.spendBudget ?? task.llmBudget
  const calls = finiteInt(ledger?.calls) ? ledger!.calls : 0
  const charged = finiteInt(ledger?.chargedMicros) ? ledger!.chargedMicros : 0
  const reserved = finiteInt(ledger?.reservedMicros) ? ledger!.reservedMicros : 0
  const uncertain = (task.llmOperations ?? []).some((operation) => (
    operation.status === 'uncertain'
      || operation.status === 'submitted'
      || operation.status === 'reserved'
      || (operation.status === 'cancelled' && operation.reservedMicros > 0)
  )) || (task.generationOperations ?? []).some((operation) => (
    operation.status === 'uncertain'
      || operation.status === 'submitted'
      || operation.status === 'reserved'
      || (operation.status === 'cancelled' && operation.reservedMicros > 0)
  ))
  return { calls, costMicros: charged + reserved, uncertain }
}

/** Aggregate durable consumption for one lineage. */
export function lineageConsumption(tasks: readonly AgentTaskRecord[], lineageId: string): WorkspaceContinuationConsumption {
  let calls = 0
  let costMicros = 0
  let uncertain = false
  for (const task of tasks) {
    if (continuationPinOf(task)?.lineageId !== lineageId) continue
    const used = continuationConsumption(task)
    calls += used.calls
    costMicros += used.costMicros
    uncertain ||= used.uncertain
  }
  return { calls, costMicros, uncertain }
}

/**
 * Compute the residue after all durable tasks in a lineage.  Callers must
 * perform scope checks before using the returned values.
 */
export function continuationResidue(
  tasks: readonly AgentTaskRecord[],
  pin: WorkspaceContinuationPin,
): { remainingCalls: number; remainingCostMicros: number; uncertain: boolean } {
  const used = lineageConsumption(tasks, pin.lineageId)
  return {
    remainingCalls: Math.max(0, pin.approvedCalls - used.calls),
    remainingCostMicros: Math.max(0, pin.approvedCostMicros - used.costMicros),
    uncertain: used.uncertain,
  }
}

export function bindingContinuation(task: AgentTaskRecord, continuation: WorkspaceContinuationPin): NonNullable<AgentTaskRecord['workspaceBinding']> & { continuation: WorkspaceContinuationPin } {
  const binding = task.workspaceBinding
  if (!binding) throw new Error('Workspace task has no binding')
  return { ...binding, continuation }
}

