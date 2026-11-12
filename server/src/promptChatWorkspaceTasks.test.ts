import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { PromptChatWorkspaceTasks, workspaceChatTaskView } from './promptChatWorkspaceTasks.js'
import { mountPromptChatWorkspaceTaskRoutes } from './promptChatWorkspaceTaskRoutes.js'
import type { AgentTaskRecord } from './agents/types.js'
import { WorkspaceError } from './projectWorkspace.js'
import { assertMessages } from './promptChatValidation.js'

const location = { projectId: 'project01', conversationId: 'chat01', messageId: 'reply01' }
test('chat delivery accepts durable context operation IDs containing task and execution UUIDs', () => {
  const operationId = 'workspace-context-agent-task-e0f63c17-8f64-47d0-a9a6-f289cc26d6df-execution-955b04f8-b9d4-464f-8fa3-f0ecfc4dde5b-23-0'
  const message = { id: 'reply01', role: 'assistant' as const, text: '', status: 'done' as const, reply: 'Verified', createdAt: 1,
    workspaceOperations: [{ operationId, tool: 'workspace.project_context', status: 'done' as const }] }
  assert.ok(operationId.length > 80)
  assert.doesNotThrow(() => assertMessages([message]))
  assert.throws(() => assertMessages([{ ...message, workspaceOperations: [{ ...message.workspaceOperations[0], operationId: '../outside' }] }]), /invalid message/u)
})
function fixture() {
  const task = {
    taskId: 'task01', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat', state: 'paused', revision: 3,
    projectRef: { source: 'local', id: location.projectId },
    input: { conversationId: location.conversationId, responseMessageId: location.messageId },
    workspaceBinding: { projectId: location.projectId, root: 'C:/private-root', bindingId: 'binding01' },
    receipts: [{ operationId: 'read01', tool: 'workspace.read_text', status: 'succeeded', result: { text: 'PRIVATE FILE CONTENT' } }],
    checkpoint: { state: { messages: ['PRIVATE MODEL CONTEXT'] } }, controlReceipts: {},
    llmBudget: { calls: 2, maxCalls: 4 }, recoveryCount: 1, lastRecoveryAt: 123,
  } as unknown as AgentTaskRecord
  let starts = 0
  const service = new PromptChatWorkspaceTasks({
    repository: { findMessage: async (project, chat, message) => project === location.projectId && chat === location.conversationId && message === location.messageId
      ? { id: message, role: 'assistant', agentTaskId: task.taskId, text: '', createdAt: 1 } : null },
    host: {
      get: async () => structuredClone(task),
      control: async (_id, action, request) => {
        const previous = task.controlReceipts[request.requestId]
        if (previous) {
          if (previous.action !== action || previous.expectedRevision !== request.expectedRevision || previous.reason !== request.reason) throw new Error('request conflict')
          return structuredClone(task)
        }
        assert.equal(request.expectedRevision, task.revision)
        if (action === 'resume' && task.state !== 'paused') throw new Error('Only paused tasks can resume')
        if (action === 'resume') starts++
        task.state = action === 'resume' ? 'running' : action === 'pause' ? 'paused' : 'cancelled'
        task.revision++
        task.controlReceipts[request.requestId] = { ...request, action, resultRevision: task.revision }
        return structuredClone(task)
      },
    },
  })
  return { task, service, starts: () => starts }
}

test('main chat task controls require exact local built-in task/message/folder pins', async () => {
  const value = fixture()
  assert.equal((await value.service.view(location)).canResume, true)
  for (const input of [{ ...location, projectId: 'other' }, { ...location, conversationId: 'other' }, { ...location, messageId: 'other' }]) {
    await assert.rejects(value.service.control(input, 'resume', 'request01'), WorkspaceError)
  }
  for (const change of [
    (task: AgentTaskRecord) => { task.projectRef.source = 'cloud' },
    (task: AgentTaskRecord) => { task.installationId = 'installed' },
    (task: AgentTaskRecord) => { task.input.responseMessageId = 'other' },
    (task: AgentTaskRecord) => { task.workspaceBinding!.projectId = 'other' },
  ]) {
    const isolated = fixture(); change(isolated.task)
    await assert.rejects(isolated.service.control(location, 'resume', 'request01'), WorkspaceError)
    assert.equal(isolated.starts(), 0)
  }
})

test('lost response retry reuses original control revision, task and remaining call budget', async () => {
  const value = fixture()
  const first = await value.service.control(location, 'resume', 'resume01')
  assert.equal(first.state, 'running')
  await value.service.control(location, 'pause', 'pause01')
  const duplicate = await value.service.control(location, 'resume', 'resume01')
  assert.equal(duplicate.state, 'paused')
  assert.equal(value.starts(), 1)
  assert.equal(duplicate.modelCallsUsed, 2)
  assert.equal(duplicate.modelCallsLimit, 4)
  await assert.rejects(value.service.control(location, 'cancel', 'resume01'), /conflict/u)
  await value.service.control(location, 'cancel', 'cancel01')
  await assert.rejects(value.service.control(location, 'resume', 'resume02'), /paused/u)
  assert.equal(value.starts(), 1)
})

test('task view exposes counts and recovery but no checkpoint, contents, root or provider IDs', () => {
  const value = fixture()
  const view = workspaceChatTaskView(value.task)
  assert.equal(view.completedOperations, 1)
  assert.equal(view.recoveryCount, 1)
  assert.equal(view.lastRecoveryAt, 123)
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE|private-root|checkpoint|providerRequestId/u)
  for (const state of ['succeeded', 'failed', 'cancelled'] as const) {
    value.task.state = state
    assert.equal(workspaceChatTaskView(value.task).canResume, false)
    assert.equal(workspaceChatTaskView(value.task).canCancel, false)
  }
})

test('workspace task HTTP routes reject tablet and invalid controls before touching Host', async t => {
  for (const tablet of [true, false]) {
    let calls = 0
    const app = express(); app.use(express.json())
    app.use((_req, res, next) => { res.locals.remoteTablet = tablet; next() })
    const router = express.Router()
    mountPromptChatWorkspaceTaskRoutes(router, {
      tasks: { view: async () => { calls++; return workspaceChatTaskView(fixture().task) },
        control: async () => { calls++; return workspaceChatTaskView(fixture().task) } },
      requireProject: async () => 'project01', sendError: (res, error) => res.status(500).json({ error: String(error) }),
    })
    app.use('/api', router)
    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', resolve))
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/prompt-chats/chat01/messages/reply01/workspace-task`
    const read = await fetch(base)
    assert.equal(read.status, tablet ? 403 : 200)
    assert.equal(read.headers.get('cache-control'), 'no-store')
    const invalid = await fetch(base + '/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'request01' }) })
    assert.equal(invalid.status, tablet ? 403 : 400)
    const pause = await fetch(base + '/pause', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'request01' }) })
    assert.equal(pause.status, tablet ? 403 : 200)
    assert.equal(calls, tablet ? 0 : 2)
  }
})

test('budget extension quotes are pinned, durable and idempotent across resume retry', async () => {
  const task = {
    taskId: 'budget-task', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat', state: 'paused', revision: 3,
    projectRef: { source: 'local', id: location.projectId },
    input: { conversationId: location.conversationId, responseMessageId: location.messageId },
    workspaceBinding: {
      projectId: location.projectId, root: 'C:/private-root', bindingId: 'binding01',
      requestFingerprint: 'a'.repeat(64), conversationId: location.conversationId, modelId: 'gemini', catalogRevision: 7,
    },
    receipts: [], checkpoint: { state: { phase: 'budget-exhausted' } }, controlReceipts: {},
    llmBudget: {
      calls: 4, maxCalls: 4, maxCostMicros: 4_000, reservedMicros: 0, chargedMicros: 4_000, overshootMicros: 0,
      modelId: 'gemini', catalogRevision: 7, pricing: { inputPerMillion: 1, outputPerMillion: 1 }, status: 'exhausted',
    },
  } as unknown as AgentTaskRecord
  let extensionCalls = 0
  const host = {
    get: async () => structuredClone(task),
    assertWorkspaceBinding: async () => undefined,
    llmCatalog: () => ({ revision: 7, connection: { id: 'local-fal', kind: 'llm', status: 'ready' }, models: [{ id: 'gemini', active: true, textPricing: { inputPerMillion: 1, outputPerMillion: 1 } }] }),
    extendWorkspaceBudget: async (input: { additionalCalls: number; additionalCostMicros: number }) => {
      if (extensionCalls > 0) return structuredClone(task)
      extensionCalls++
      task.llmBudget!.maxCalls += input.additionalCalls
      task.llmBudget!.maxCostMicros += input.additionalCostMicros
      task.llmBudget!.status = 'active'
      task.revision++
      return structuredClone(task)
    },
    control: async () => { task.state = 'running'; task.revision++; return structuredClone(task) },
  }
  const service = new PromptChatWorkspaceTasks({
    repository: { findMessage: async () => ({ id: location.messageId, role: 'assistant', agentTaskId: task.taskId, text: '', createdAt: 1 }) },
    host: host as never,
  })
  const quote = await service.estimateBudget({ ...location, requestId: 'budget-estimate', additionalCalls: 2 })
  assert.equal(quote.quote.maxCalls, 6)
  const first = await service.extendBudget({ ...location, requestId: 'budget-extend', quoteId: quote.quote.quoteId, confirmedCostUsd: quote.quote.estimatedCostUsd! })
  assert.equal(first.resumed, true)
  const retry = await service.extendBudget({ ...location, requestId: 'budget-extend', quoteId: quote.quote.quoteId, confirmedCostUsd: quote.quote.estimatedCostUsd! })
  assert.equal(retry.resumed, true)
  assert.equal(extensionCalls, 1)
})
