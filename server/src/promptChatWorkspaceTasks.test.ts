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
test('message validation keeps the multi-shot generation budget separate from ancillary actions', () => {
  const generation = (count: number) => Array.from({ length: count }, (_, index) => ({
    kind: 'prepare-generation' as const, title: `Shot ${index + 1}`, mediaKind: 'image' as const,
    prompt: `Independent shot ${index + 1}`, references: [],
  }))
  const replies = (count: number) => Array.from({ length: count }, (_, index) => ({
    kind: 'reply' as const, title: `Choice ${index + 1}`, text: `Review choice ${index + 1}`,
  }))
  const base = { id: 'actions01', role: 'assistant' as const, text: '', status: 'done' as const, createdAt: 1 }
  assert.doesNotThrow(() => assertMessages([{ ...base, actions: [...generation(16), ...replies(6)] }]))
  assert.throws(() => assertMessages([{ ...base, actions: [...generation(17), ...replies(5)] }]), /invalid message/u)
  assert.throws(() => assertMessages([{ ...base, actions: [...generation(16), ...replies(7)] }]), /invalid message/u)
})
function fixture() {
  const task = {
    taskId: 'task01', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat', state: 'paused', revision: 3,
    projectRef: { source: 'local', id: location.projectId },
    input: { conversationId: location.conversationId, responseMessageId: location.messageId },
    workspaceBinding: { projectId: location.projectId, root: 'C:/private-root', bindingId: 'binding01' },
    reviews: [],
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

test('budget extension accepts catalog revision zero while rejecting absent pins', async () => {
  const task = {
    taskId: 'budget-zero-task', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat', state: 'paused', revision: 3,
    projectRef: { source: 'local', id: location.projectId },
    input: { conversationId: location.conversationId, responseMessageId: location.messageId },
    workspaceBinding: {
      projectId: location.projectId, root: 'C:/private-root', bindingId: 'binding-zero',
      requestFingerprint: 'b'.repeat(64), conversationId: location.conversationId, modelId: 'gemini', catalogRevision: 0,
    },
    receipts: [], checkpoint: { state: { phase: 'budget-exhausted' } }, controlReceipts: {},
    llmBudget: {
      calls: 4, maxCalls: 4, maxCostMicros: 4_000, reservedMicros: 0, chargedMicros: 4_000, overshootMicros: 0,
      modelId: 'gemini', catalogRevision: 0, pricing: { inputPerMillion: 1, outputPerMillion: 1 }, status: 'exhausted',
    },
  } as unknown as AgentTaskRecord
  const host = {
    get: async () => structuredClone(task),
    assertWorkspaceBinding: async () => undefined,
    llmCatalog: () => ({ revision: 0, connection: { id: 'local-fal', kind: 'llm', status: 'ready' }, models: [{ id: 'gemini', active: true, textPricing: { inputPerMillion: 1, outputPerMillion: 1 } }] }),
  }
  const service = new PromptChatWorkspaceTasks({
    repository: { findMessage: async () => ({ id: location.messageId, role: 'assistant', agentTaskId: task.taskId, text: '', createdAt: 1 }) },
    host: host as never,
  })
  const quote = await service.estimateBudget({ ...location, requestId: 'budget-zero-estimate', additionalCalls: 1 })
  assert.equal(quote.quote.maxCalls, 5)

  for (const missing of ['undefined', 'null'] as const) {
    if (missing === 'undefined') delete task.workspaceBinding!.catalogRevision
    else task.workspaceBinding!.catalogRevision = null as unknown as number
    await assert.rejects(
      service.estimateBudget({ ...location, requestId: `budget-zero-missing-${missing}`, additionalCalls: 1 }),
      (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_BUDGET_STALE',
    )
    task.workspaceBinding!.catalogRevision = 0
  }
})


test('chat review approval binds the exact conversation and ignores browser actor grants',async()=>{
  const fixtureValue=fixture(),task=fixtureValue.task
  task.state='awaiting_review'
  task.reviews=[{reviewId:'review01',stageId:'workspace-content-package',status:'pending',revision:1}] as AgentTaskRecord['reviews']
  const calls:unknown[]=[]
  const service=new PromptChatWorkspaceTasks({repository:{findMessage:async(p,c,m)=>p===location.projectId&&c===location.conversationId&&m===location.messageId?{id:m,role:'assistant',agentTaskId:task.taskId,text:'',createdAt:1}:null},host:{get:async()=>task,control:async()=>task,decide:async(...args)=>{calls.push(args);return task}}})
  const request={requestId:'decision01',expectedRevision:3,revision:1,decision:'approved' as const,actorId:'FORGED',grants:['FORGED']} as unknown as Parameters<PromptChatWorkspaceTasks['decideReview']>[2]
  for(const input of [{...location,messageId:'other'},{...location,conversationId:'other'},{...location,projectId:'other'}])await assert.rejects(service.decideReview(input,'review01',request),/not found/)
  await assert.rejects(service.decideReview(location,'other',request),/not found/)
  assert.equal(calls.length,0)
  await service.decideReview(location,'review01',request)
  assert.equal(calls.length,1)
  assert.doesNotMatch(JSON.stringify(calls),/FORGED/)
  assert.equal((calls[0] as unknown[])[0],task.taskId)
})


test('chat review HTTP route rejects tablet approval and preserves the scoped request',async t=>{
  let calls=0
  const app=express();app.use(express.json());app.use((req,res,next)=>{res.locals.remoteTablet=req.headers['x-tablet']==='yes';next()})
  const router=express.Router()
  mountPromptChatWorkspaceTaskRoutes(router,{tasks:{view:async()=>workspaceChatTaskView(fixture().task),control:async()=>workspaceChatTaskView(fixture().task),decideReview:async(input,id,body)=>{calls++;assert.deepEqual(input,location);assert.equal(id,'review01');assert.equal(body.requestId,'decision01');return workspaceChatTaskView(fixture().task)}},requireProject:async()=>location.projectId,sendError:(res,error)=>res.status(500).json({error:String(error)})})
  app.use(router)
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));t.after(()=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections()}))
  const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/prompt-chats/chat01/messages/reply01/workspace-task/reviews/review01/decision`
  const headers={'content-type':'application/json','x-tablet':'yes'},body=JSON.stringify({requestId:'decision01'})
  assert.equal((await fetch(url,{method:'POST',headers,body})).status,403);assert.equal(calls,0)
  assert.equal((await fetch(url,{method:'POST',headers:{...headers,'x-tablet':'no'},body})).status,200);assert.equal(calls,1)
})
