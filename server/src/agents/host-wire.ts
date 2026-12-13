import crypto from 'node:crypto'
import path from 'node:path'
import type {
  AgentConnection,
  AgentEnvelope,
  AgentGrant,
  AgentMessageType,
  AgentStartPayload,
} from '../../../packages/agent-protocol/index.js'
import { AGENT_MAX_MESSAGE_BYTES } from '../../../packages/agent-protocol/index.js'
import { logNote } from '../log.js'
import type { AgentTaskRecord } from './types.js'
import { AgentProtocolError, type AgentProtocolValidator } from './validation.js'
import type { ManagedProcess } from './host-process.js'

export interface SafeEnvironmentOptions {
  packageDir?: string
  stateDir?: string
}

export function safeEnvironment(
  taskId: string,
  executionId: string,
  workspace: string,
  options?: SafeEnvironmentOptions,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    CANAI_AGENT_PROTOCOL_VERSION: '1.0',
    CANAI_AGENT_TASK_ID: taskId,
    CANAI_AGENT_EXECUTION_ID: executionId,
    CANAI_AGENT_PACKAGE_DIR: options?.packageDir ?? workspace,
    CANAI_AGENT_WORK_DIR: workspace,
    CANAI_AGENT_STATE_DIR: options?.stateDir ?? path.join(workspace, 'state'),
    CANAI_AGENT_WORKSPACE: workspace,
  }
  const pathValue = process.env.PATH ?? process.env.Path
  if (pathValue) env.PATH = pathValue
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key]
  return env
}

export function writeAgentEnvelope(validator: AgentProtocolValidator, managed: ManagedProcess, message: AgentEnvelope): void {
  try { validator.assertEnvelope(message, 'host-to-agent') } catch (error) {
    const summary = error instanceof Error ? error.message : String(error)
    const issues = error instanceof AgentProtocolError && error.issues.length > 0
      ? ` (${error.issues.slice(0, 3).map(issue => `${issue.instancePath || '/'}: ${issue.message ?? issue.keyword ?? 'invalid'}`).join('; ')})`
      : ''
    logNote('agent-protocol', `${message.type}: ${summary}${issues}`)
    return
  }
  if (!managed.closing && !managed.child.stdin.destroyed) {
    try { managed.child.stdin.write(JSON.stringify(message) + '\n') } catch (error) {
      if (!managed.closing && !/EPIPE/u.test(error instanceof Error ? error.message : String(error))) {
        logNote('agent-stdin', error instanceof Error ? error.message : String(error))
      }
    }
  }
}

export function writeHostAck(
  validator: AgentProtocolValidator,
  managed: ManagedProcess,
  acceptedMessageId: string,
  eventCursor: number,
): void {
  writeAgentEnvelope(validator, managed, {
    protocolVersion: '1.0',
    messageId: 'host-ack-' + crypto.randomUUID(),
    taskId: managed.taskId,
    executionId: managed.executionId,
    type: 'ack',
    replyTo: acceptedMessageId,
    payload: { eventCursor, acceptedMessageId, session: { maxMessageBytes: AGENT_MAX_MESSAGE_BYTES, heartbeatIntervalMs: 5_000 } },
  })
}

function compactContextResult(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const value = result as Record<string, unknown>
  const sources = [...(Array.isArray(value.instructions) ? value.instructions : []), ...(Array.isArray(value.documents) ? value.documents : [])]
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && !Array.isArray(row)))
    .map((row) => ({
      ...(typeof row.path === 'string' ? { path: row.path } : {}),
      ...(typeof row.checksum === 'string' ? { checksum: row.checksum } : {}),
    }))
    .filter((row) => typeof row.path === 'string' && typeof row.checksum === 'string')
    .slice(0, 128)
  return {
    ...(typeof value.path === 'string' ? { path: value.path } : {}),
    ...(typeof value.fingerprint === 'string' ? { fingerprint: value.fingerprint } : {}),
    ...(typeof value.refreshedAt === 'number' ? { refreshedAt: value.refreshedAt } : {}),
    ...(typeof value.changed === 'boolean' ? { changed: value.changed } : {}),
    ...(typeof value.truncated === 'boolean' ? { truncated: value.truncated } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  }
}

function compactResumeResult(tool: string, result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const value = result as Record<string, unknown>
  if (tool === 'workspace.project_context') return compactContextResult(result)
  if (tool === 'workspace.read_text') {
    return {
      ...(typeof value.path === 'string' ? { path: value.path } : {}),
      ...(typeof value.checksum === 'string' ? { checksum: value.checksum } : {}),
      ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
      ...(typeof value.truncated === 'boolean' ? { truncated: value.truncated } : {}),
    }
  }
  if (tool === 'workspace.search' || tool === 'workspace.list' || tool === 'workspace.list_checks') {
    return {
      ...(typeof value.path === 'string' ? { path: value.path } : {}),
      ...(typeof value.query === 'string' ? { query: value.query } : {}),
      ...(Array.isArray(value.matches) ? { matchCount: value.matches.length } : {}),
      ...(Array.isArray(value.entries) ? { entryCount: value.entries.length } : {}),
      ...(typeof value.truncated === 'boolean' ? { truncated: value.truncated } : {}),
    }
  }
  if (tool === 'workspace.run_check') {
    return {
      ...(typeof value.projectPath === 'string' ? { projectPath: value.projectPath } : {}),
      ...(typeof value.check === 'string' ? { check: value.check } : {}),
      ...(typeof value.checkStatus === 'string' ? { checkStatus: value.checkStatus } : {}),
      ...(typeof value.exitCode === 'number' ? { exitCode: value.exitCode } : {}),
      ...(typeof value.finishedAt === 'number' ? { finishedAt: value.finishedAt } : {}),
      ...(typeof value.truncated === 'boolean' ? { truncated: value.truncated } : {}),
    }
  }
  if (tool === 'llm.request') {
    return {
      text: '[replayed model response retained in the durable checkpoint]',
      ...(value.usage && typeof value.usage === 'object' ? { usage: value.usage } : {}),
      ...(value.charged && typeof value.charged === 'object' ? { charged: value.charged } : {}),
    }
  }
  return value
}

/** Completed read/context/check/model bodies can be compacted on restart.
 * Operation IDs and write receipts stay intact; preserveResult keeps the full
 * body when the checkpoint still needs to consume an operation result. */
export function wireReceipt(receipt: AgentTaskRecord['receipts'][number], options: { compactContext?: boolean; compactResume?: boolean; preserveResult?: boolean } = {}): Record<string, unknown> {
  const hasErrorStatus = receipt.status === 'failed' || receipt.status === 'uncertain'
  const result = hasErrorStatus
    ? undefined
    : options.preserveResult
      ? receipt.result
      : options.compactResume
        ? compactResumeResult(receipt.tool, receipt.result)
        : options.compactContext && receipt.tool === 'workspace.project_context'
          ? compactContextResult(receipt.result)
          : receipt.result
  return {
    operationId: receipt.operationId,
    tool: receipt.tool,
    receiptId: receipt.receiptId,
    status: receipt.status,
    ...(hasErrorStatus
      ? { error: receipt.error ?? { code: 'HOST_ERROR', message: 'Tool operation failed', retryable: false } }
      : { ...(result ? { result } : {}) }),
  }
}

export function wireReceiptForResume(receipt: AgentTaskRecord['receipts'][number], options: { preserveResult?: boolean } = {}): Record<string, unknown> {
  return wireReceipt(receipt, { compactResume: true, preserveResult: options.preserveResult })
}

export function writeToolResult(
  validator: AgentProtocolValidator,
  managed: ManagedProcess,
  request: AgentEnvelope,
  receipt: AgentTaskRecord['receipts'][number],
): void {
  writeAgentEnvelope(validator, managed, {
    protocolVersion: '1.0',
    messageId: 'host-result-' + crypto.randomUUID(),
    taskId: request.taskId,
    executionId: managed.executionId,
    type: 'tool.result',
    replyTo: request.messageId,
    payload: wireReceipt(receipt),
  })
}

export function makeHostEnvelope(task: AgentTaskRecord, type: AgentMessageType, payload: Record<string, unknown>): AgentEnvelope {
  return {
    protocolVersion: '1.0',
    messageId: 'host-' + crypto.randomUUID(),
    taskId: task.taskId,
    executionId: task.currentExecutionId ?? '',
    type,
    payload,
  }
}

export function startPayload(task: AgentTaskRecord, access: { connections: AgentConnection[]; grants: AgentGrant[] } = { connections: [], grants: [] }): AgentStartPayload {
  const generationPins = task.generationBudget?.pins?.length
    ? task.generationBudget.pins.map((pin) => ({
        kind: pin.kind,
        modelId: pin.modelId,
        catalogRevision: task.generationBudget!.catalogRevision,
        params: structuredClone(pin.params ?? {}),
      }))
    : undefined
  return {
    taskType: task.taskType,
    instruction: structuredClone(task.instruction),
    input: structuredClone(task.input),
    projectRef: structuredClone(task.projectRef),
    inputs: structuredClone(task.inputs),
    workspaceId: task.workspaceId,
    connections: structuredClone(access.connections),
    grants: structuredClone(access.grants),
    ...(task.spendBudget ? { spendBudget: structuredClone(task.spendBudget) } : {}),
    ...(generationPins ? { generationPins } : {}),
  }
}

export function brokerTask(workspaceRoot: string, task: AgentTaskRecord): AgentTaskRecord {
  return { ...task, workspacePath: path.resolve(workspaceRoot, task.workspacePath) }
}
