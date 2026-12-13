import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentLlmCatalogSource } from './llm-broker.js'
import type { CatalogModel } from '../../../packages/model-catalog/catalog.js'
import { resolveCatalogPreset } from '../../../packages/model-catalog/catalog.js'
import { GenerationGate } from '../generationGate.js'
import type { AgentTaskRecord } from './types.js'
import {
  AGENT_LLM_CONNECTION,
  AgentLlmBroker,
  type AgentLlmProvider,
  type AgentLlmProviderResult,
} from './llm-broker.js'
import { AgentTaskJournal } from './journal.js'
import { buildAgentTextInput, parseFalTextUsage, parseAgentTextResult } from '../fal.js'
import { canRecoverWorkspaceLlm } from './workspace-paid-recovery.js'
import { AgentProtocolValidator } from './validation.js'

const model: CatalogModel = {
  id: 'assistant-test', name: 'Assistant test', kind: 'text' as const, endpoint: 'openrouter/router', lifecycle: 'active' as const,
  defaults: { model: 'test/model' }, textPricing: { inputPerMillion: 1, outputPerMillion: 1, checkedAt: '2026-10-01T00:00:00.000Z' }, contextWindowTokens: 20_000,
}

const visionModel: CatalogModel = {
  ...model,
  inputModalities: ['text', 'image'],
  maxImageRefs: 4,
  maxTotalRefs: 4,
}

const reasoningModel: CatalogModel = {
  ...model,
  defaults: { ...model.defaults, reasoning: true },
}

function catalog(defaultModelId = model.id, initial: CatalogModel = model): AgentLlmCatalogSource & { setModel(next: CatalogModel): void } {
  let current = initial
  return {
    models: () => [current],
    defaultModelId: () => defaultModelId,
    view: () => ({ revision: 7 }),
    setModel: (next) => { current = next },
  }
}

function result(costMicros = 1_500): AgentLlmProviderResult {
  return { text: 'Ответ агента', usage: { inputTokens: 3, outputTokens: 4, costMicros } }
}

class FakeProvider implements AgentLlmProvider {
  submits = 0
  resumes = 0
  cancels = 0
  lastMessages: Array<{ role: 'system' | 'user' | 'assistant'; text: string }> = []
  lastImageUrls: string[] = []
  response = result()
  lostResponse = false
  submitWait: Promise<void> | null = null
  cancelWait: Promise<void> | null = null
  cancelError = false
  private readonly active = new Set<string>()

  async submit(_model: typeof model, messages: Array<{ role: 'system' | 'user' | 'assistant'; text: string }>, _maxTokens: number, onEnqueued: (requestId: string, endpoint: string) => Promise<void>, imageUrls: string[] = []): Promise<AgentLlmProviderResult> {
    this.submits++
    this.lastMessages = messages
    this.lastImageUrls = imageUrls
    const requestId = `fal-request-${this.submits}`
    this.active.add(requestId)
    await onEnqueued(requestId, 'openrouter/router')
    if (this.submitWait) await this.submitWait
    if (this.lostResponse) throw new Error('response lost after queue commit')
    return this.response
  }

  async resume(_model: typeof model, requestId: string): Promise<AgentLlmProviderResult> {
    this.resumes++
    assert.ok(this.active.has(requestId))
    return this.response
  }

  async cancel(_model: typeof model, requestId: string): Promise<void> {
    this.cancels++
    if (this.cancelWait) await this.cancelWait
    if (this.cancelError) throw new Error('cancel unavailable')
    this.active.delete(requestId)
  }
}

function deferred(): { promise: Promise<void>; release(): void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('condition did not become true')
}

function cleanup(root: string): Promise<void> {
  return fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
}

async function fixture(options: { cap?: number; provider?: FakeProvider; catalogSource?: ReturnType<typeof catalog>; gate?: GenerationGate; cancelTimeoutMs?: number; model?: CatalogModel; allowReasoning?: boolean; mediaDir?: string; uploadImage?: (bytes: Buffer, mime: string) => Promise<string> } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-agent-llm-'))
  const journal = new AgentTaskJournal(path.join(root, 'agent-tasks.json'), { workspaceRoot: root, checkpointRoot: path.join(root, 'checkpoints') })
  const provider = options.provider ?? new FakeProvider()
  const selectedModel = options.model ?? model
  const catalogSource = options.catalogSource ?? catalog(selectedModel.id, selectedModel)
  const broker = new AgentLlmBroker({ journal, catalog: catalogSource, provider, generationGate: options.gate, connectionReady: () => true, cancelTimeoutMs: options.cancelTimeoutMs, mediaDir: options.mediaDir, uploadImage: options.uploadImage })
  const taskId = 'agent-task-llm-test'
  const budget = broker.prepareTask(
    taskId,
    'local',
    ['llm.request'],
    { connectionId: AGENT_LLM_CONNECTION, textTransferConsent: true, maxCostMicros: options.cap ?? 100_000, expectedModelId: selectedModel.id, expectedCatalogRevision: 7 },
    options.allowReasoning ? { allowReasoning: true } : undefined,
  )!
  const task: AgentTaskRecord = {
    taskId, requestId: 'request-llm-test', requestHash: 'hash', packageId: 'test', packageVersion: '1', packageSha: 'a'.repeat(64), protocolVersion: '1.0',
    projectRef: { source: 'local', id: 'board-llm-test' }, ownerId: 'owner', controllerId: 'controller', taskType: 'llm', instruction: 'test', input: {}, inputs: [],
    workspaceId: 'workspace-llm-test', workspacePath: taskId, state: 'running', revision: 1, eventCursor: 0, currentMessageAcks: {}, operationIntents: {}, controlReceipts: {}, decisionReceipts: {},
    llmBudget: budget, llmOperations: [], receipts: [], reviews: [], decisions: [], artifacts: [], canvasItems: [], pendingCanvasItems: [], createdAt: 1, updatedAt: 1,
  }
  await journal.create(task)
  return { root, journal, broker, provider, task }
}

function args(grantId: string, text = 'Составь короткий план') {
  return { connectionId: AGENT_LLM_CONNECTION, grantId, messages: [{ role: 'user' as const, text }], refs: [] }
}

test('completed empty Agent reply retains exact usage while incomplete or unpriced replies fail closed',()=>{
  const data={output:'',partial:false,error:null,usage:{cost:0,prompt_tokens:0,completion_tokens:0}}
  assert.equal(parseAgentTextResult(data).text,'');assert.equal(parseAgentTextResult(data).usage.costUsd,0)
  assert.throws(()=>parseAgentTextResult({...data,partial:true}),/empty/u)
  assert.throws(()=>parseAgentTextResult({...data,error:'provider error'}),/empty/u)
  assert.throws(()=>parseAgentTextResult({...data,usage:{}}),/usage.cost/u)
})

test('confirmed empty LLM receipt reconciles once and replay never resubmits it',async t=>{
  const f=await fixture();t.after(()=>cleanup(f.root));f.provider.response={text:'',completedEmpty:true,usage:{inputTokens:0,outputTokens:0,costMicros:0}}
  const input=args(f.task.llmBudget!.grantId),one=await f.broker.execute(f.task,input,'completed-empty')
  assert.equal(one.result?.text,'');const saved=(await f.journal.get(f.task.taskId))!
  assert.equal(saved.llmOperations![0]!.status,'succeeded');assert.equal(saved.llmBudget!.reservedMicros,0);assert.equal(saved.llmBudget!.chargedMicros,0)
  assert.deepEqual(await f.broker.execute(saved,input,'completed-empty'),one);assert.equal(f.provider.submits,1)
  const validator=new AgentProtocolValidator(path.resolve(import.meta.dirname,'../../../docs/agents'))
  assert.doesNotThrow(()=>validator.assertEnvelope({protocolVersion:'1.0',messageId:'host-empty',taskId:f.task.taskId,executionId:'execution-empty',type:'tool.result',replyTo:'request-empty',payload:{operationId:'completed-empty',tool:'llm.request',receiptId:'empty-receipt',status:'succeeded',result:one.result}},'host-to-agent'))
})

test('workspace LLM recovery requires its exact durable pending checkpoint and saved provider ID',()=>{
  const task={packageId:'canai.workspace-assistant',taskType:'workspace-chat',projectRef:{source:'local'},workspaceBinding:{},error:{code:'WORKSPACE_ASSISTANT_FAILED',message:'Tool llm.request did not reconcile after retries'},checkpointFile:'owned.json',checkpoint:{state:{inFlightLlm:{operationId:'llm-0'}}},llmOperations:[{operationId:'llm-0',providerRequestId:'saved-request',modelSnapshot:{},status:'uncertain'}]} as unknown as AgentTaskRecord
  assert.equal(canRecoverWorkspaceLlm(task),true)
  for(const bad of [{...task,installationId:'foreign'},{...task,checkpointFile:undefined},{...task,checkpoint:undefined},{...task,error:{...task.error!,message:'Different failure'}},{...task,llmOperations:[]}])assert.equal(canRecoverWorkspaceLlm(bad),false)
})

test('LLM duplicate replays one durable submit and pins the assistant model', async (t) => {
  const fixtureValue = await fixture()
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)
  const first = await fixtureValue.broker.execute(fixtureValue.task, input, 'llm-op-1')
  const second = await fixtureValue.broker.execute((await fixtureValue.journal.get(fixtureValue.task.taskId))!, input, 'llm-op-1')
  assert.deepEqual(second, first)
  assert.equal(fixtureValue.provider.submits, 1)
  assert.equal(fixtureValue.provider.resumes, 0)
  assert.equal((await fixtureValue.journal.get(fixtureValue.task.taskId))!.llmBudget!.chargedMicros, 1_500)
})

test('draft requests pin the quoted larger output allowance and replay it without a new submit', async t => {
  const value = await fixture({ cap: 100_000 }); t.after(() => cleanup(value.root))
  let tokens = 0
  const submit = value.provider.submit.bind(value.provider)
  value.provider.submit = async (model, messages, maxTokens, onEnqueued) => { tokens = maxTokens; return submit(model, messages, maxTokens, onEnqueued) }
  const task = await value.journal.mutate(value.task.taskId, row => { row.packageId = 'canai.workspace-assistant'; row.input.workspaceStage9 = true })
  const input = args(task.llmBudget!.grantId)
  await value.broker.execute(task, input, 'draft-output')
  assert.equal(tokens, 4096)
  const saved = (await value.journal.get(task.taskId))!
  assert.equal(saved.llmOperations![0]!.maxOutputTokens, 4096)
  await value.broker.execute(saved, input, 'draft-output'); assert.equal(value.provider.submits, 1)
})

test('workspace admission allows the catalog-pinned reasoning default, while generic Agent Host stays strict', async (t) => {
  const trusted = await fixture({ model: reasoningModel, allowReasoning: true })
  t.after(() => cleanup(trusted.root))
  const input = args(trusted.task.llmBudget!.grantId)
  const result = await trusted.broker.execute(trusted.task, input, 'workspace-reasoning')
  assert.equal((result.result.charged as { amountMicros: number }).amountMicros, 1_500)
  assert.equal((trusted.task.llmBudget as unknown as { allowReasoning?: boolean }).allowReasoning, true)

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-agent-llm-strict-'))
  t.after(() => cleanup(root))
  const journal = new AgentTaskJournal(path.join(root, 'agent-tasks.json'), { workspaceRoot: root, checkpointRoot: path.join(root, 'checkpoints') })
  const strict = new AgentLlmBroker({ journal, catalog: catalog(reasoningModel.id, reasoningModel), provider: new FakeProvider(), connectionReady: () => true })
  assert.throws(
    () => strict.prepareTask('strict-reasoning', 'local', ['llm.request'], { connectionId: AGENT_LLM_CONNECTION, textTransferConsent: true, maxCostMicros: 10_000, expectedModelId: reasoningModel.id, expectedCatalogRevision: 7 }),
    (error: unknown) => (error as { code?: string }).code === 'LLM_MODEL_UNSUPPORTED',
  )
})

test('reasoning pin changes are rejected before a second paid submit', async (t) => {
  const catalogSource = catalog(reasoningModel.id, reasoningModel)
  const fixtureValue = await fixture({ model: reasoningModel, allowReasoning: true, catalogSource })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)
  await fixtureValue.broker.execute(fixtureValue.task, input, 'reasoning-pin')
  // Flip only the pinned default before the next operation to exercise the
  // catalog guard without another paid submit.
  catalogSource.setModel({ ...reasoningModel, defaults: { model: reasoningModel.defaults?.model, reasoning: false } })
  await assert.rejects(
    fixtureValue.broker.execute((await fixtureValue.journal.get(fixtureValue.task.taskId))!, args(fixtureValue.task.llmBudget!.grantId, 'changed reasoning'), 'reasoning-pin-2'),
    (error: unknown) => (error as { code?: string }).code === 'LLM_MODEL_PIN_MISMATCH',
  )
  assert.equal(fixtureValue.provider.submits, 1)
})

test('successful LLM replay uses the original model pins after active catalog changes', async (t) => {
  const catalogSource = catalog()
  const fixtureValue = await fixture({ catalogSource })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)
  const first = await fixtureValue.broker.execute(fixtureValue.task, input, 'catalog-replay')
  catalogSource.setModel({ ...model, defaults: { model: 'changed/model' }, contextWindowTokens: 1 })
  const restarted = new AgentLlmBroker({
    journal: fixtureValue.journal,
    catalog: catalogSource,
    provider: fixtureValue.provider,
    connectionReady: () => true,
  })
  const replay = await restarted.execute((await fixtureValue.journal.get(fixtureValue.task.taskId))!, input, 'catalog-replay')
  assert.deepEqual(replay, first)
  assert.equal(fixtureValue.provider.submits, 1)
  assert.equal(fixtureValue.provider.resumes, 0)
})

test('reusing an operationId with changed arguments is rejected without a second submit', async (t) => {
  const fixtureValue = await fixture()
  t.after(() => cleanup(fixtureValue.root))
  const grantId = fixtureValue.task.llmBudget!.grantId
  await fixtureValue.broker.execute(fixtureValue.task, args(grantId, 'first'), 'conflicting-op')
  await assert.rejects(
    fixtureValue.broker.execute((await fixtureValue.journal.get(fixtureValue.task.taskId))!, args(grantId, 'changed'), 'conflicting-op'),
    (error: unknown) => (error as { code?: string }).code === 'OPERATION_CONFLICT',
  )
  assert.equal(fixtureValue.provider.submits, 1)
})

test('concurrent reservations cannot exceed the task ceiling', async (t) => {
  const fixtureValue = await fixture({ cap: 1_030 })
  t.after(() => cleanup(fixtureValue.root))
  const inputA = args(fixtureValue.task.llmBudget!.grantId, 'A')
  const inputB = args(fixtureValue.task.llmBudget!.grantId, 'B')
  const outcomes = await Promise.allSettled([
    fixtureValue.broker.execute(fixtureValue.task, inputA, 'llm-op-a'),
    fixtureValue.broker.execute(fixtureValue.task, inputB, 'llm-op-b'),
  ])
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected' && (outcome.reason as { code?: string }).code === 'BUDGET_EXCEEDED').length, 1)
  assert.equal(fixtureValue.provider.submits, 1)
})

test('a first-call estimate above the approved cap is rejected before submit', async (t) => {
  const fixtureValue = await fixture({ cap: 1_026 })
  t.after(() => cleanup(fixtureValue.root))
  await assert.rejects(
    fixtureValue.broker.execute(fixtureValue.task, args(fixtureValue.task.llmBudget!.grantId, 'A'), 'over-cap-first'),
    (error: unknown) => (error as { code?: string }).code === 'BUDGET_EXCEEDED',
  )
  const task = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(fixtureValue.provider.submits, 0)
  assert.deepEqual(task.llmOperations, [])
  assert.equal(task.llmBudget!.reservedMicros, 0)
})

test('max call count stays atomic with budget admission under concurrency', async (t) => {
  const fixtureValue = await fixture({ cap: 100_000 })
  t.after(() => cleanup(fixtureValue.root))
  const grantId = fixtureValue.task.llmBudget!.grantId
  const outcomes = await Promise.allSettled(Array.from({ length: 9 }, (_, index) => (
    fixtureValue.broker.execute(fixtureValue.task, args(grantId, `call-${index}`), `call-${index}`)
  )))
  assert.equal(outcomes.filter((entry) => entry.status === 'fulfilled').length, 8)
  assert.equal(outcomes.filter((entry) => entry.status === 'rejected' && (entry.reason as { code?: string }).code === 'BUDGET_EXCEEDED').length, 1)
  const task = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(fixtureValue.provider.submits, 8)
  assert.equal(task.llmBudget!.calls, 8)
  assert.equal(task.llmBudget!.status, 'exhausted')
})

test('final provider charge may overshoot estimate, then future calls are blocked', async (t) => {
  const provider = new FakeProvider()
  provider.response = result(2_000)
  const fixtureValue = await fixture({ cap: 1_100, provider })
  t.after(() => cleanup(fixtureValue.root))
  const first = await fixtureValue.broker.execute(fixtureValue.task, args(fixtureValue.task.llmBudget!.grantId), 'llm-op-overshoot')
  assert.equal((first.result.charged as { amountMicros: number }).amountMicros, 2_000)
  const budget = (await fixtureValue.journal.get(fixtureValue.task.taskId))!.llmBudget!
  assert.equal(budget.status, 'overspent')
  await assert.rejects(fixtureValue.broker.execute((await fixtureValue.journal.get(fixtureValue.task.taskId))!, args(budget.grantId, 'second'), 'llm-op-second'), (error: unknown) => (error as { code?: string }).code === 'BUDGET_EXCEEDED')
  assert.equal(provider.submits, 1)
})

test('lost response resumes the saved fal request without a second submit', async (t) => {
  const provider = new FakeProvider()
  provider.lostResponse = true
  const fixtureValue = await fixture({ provider })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, input, 'llm-op-recover'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  const afterFailure = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(afterFailure.llmOperations![0].status, 'uncertain')
  assert.equal(afterFailure.llmOperations![0].providerRequestId, 'fal-request-1')
  provider.lostResponse = false
  const recovered = await fixtureValue.broker.execute(afterFailure, input, 'llm-op-recover')
  assert.equal((recovered.result.charged as { amountMicros: number }).amountMicros, 1_500)
  assert.equal(provider.submits, 1)
  assert.equal(provider.resumes, 1)
})

test('terminal cancelled LLM task resumes the durable request once without reviving the task', async (t) => {
  const provider = new FakeProvider()
  provider.lostResponse = true
  const catalogSource = catalog()
  const fixtureValue = await fixture({ provider, catalogSource })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)

  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, input, 'cancelled-replay'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  await fixtureValue.journal.mutate(fixtureValue.task.taskId, (entry) => {
    const operation = entry.llmOperations?.[0]
    if (!operation) throw new Error('LLM operation fixture missing')
    operation.status = 'cancelled'
    operation.error = { code: 'LLM_CANCELLED', message: 'cancelled before late provider result', retryable: true }
    entry.state = 'cancelled'
  }, { type: 'test.task-cancelled', payload: {} })
  catalogSource.setModel({ ...model, defaults: { model: 'changed/model' }, contextWindowTokens: 1 })
  provider.lostResponse = false

  const restartedJournal = new AgentTaskJournal(path.join(fixtureValue.root, 'agent-tasks.json'), {
    workspaceRoot: fixtureValue.root,
    checkpointRoot: path.join(fixtureValue.root, 'checkpoints'),
  })
  const restarted = new AgentLlmBroker({
    journal: restartedJournal,
    catalog: catalogSource,
    provider,
    connectionReady: () => true,
  })
  const recovered = await restarted.execute((await restartedJournal.get(fixtureValue.task.taskId))!, input, 'cancelled-replay')
  const replay = await restarted.execute((await restartedJournal.get(fixtureValue.task.taskId))!, input, 'cancelled-replay')
  await assert.rejects(
    restarted.execute((await restartedJournal.get(fixtureValue.task.taskId))!, input, 'cancelled-new-operation'),
    (error: unknown) => (error as { code?: string }).code === 'TASK_NOT_RUNNING',
  )
  const saved = (await restartedJournal.get(fixtureValue.task.taskId))!
  assert.deepEqual(replay, recovered)
  assert.equal(provider.submits, 1)
  assert.equal(provider.resumes, 1)
  assert.equal((recovered.result.charged as { amountMicros: number }).amountMicros, 1_500)
  assert.equal(saved.state, 'cancelled')
  assert.equal(saved.llmOperations![0]!.status, 'succeeded')
  assert.equal(saved.llmBudget!.chargedMicros, 1_500)
  assert.equal(saved.llmBudget!.calls, 1)
})

test('model pin, cloud, refs and missing consent fail before provider submit', async (t) => {
  const fixtureValue = await fixture()
  t.after(() => cleanup(fixtureValue.root))
  const grantId = fixtureValue.task.llmBudget!.grantId
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, { ...args(grantId), refs: [{ artifactId: 'x', revision: 1, checksum: 'a'.repeat(64) }] }, 'bad-ref'), (error: unknown) => (error as { code?: string }).code === 'INPUT_INVALID')
  const disabled = new AgentLlmBroker({ journal: fixtureValue.journal, catalog: catalog(model.id, { ...model, lifecycle: 'disabled' }), provider: fixtureValue.provider, connectionReady: () => true })
  await assert.rejects(disabled.execute(fixtureValue.task, args(grantId), 'disabled-model'), (error: unknown) => (error as { code?: string }).code === 'LLM_MODEL_UNSUPPORTED')
  assert.equal(fixtureValue.provider.submits, 0)
  assert.throws(() => fixtureValue.broker.prepareTask('agent-task-cloud', 'cloud', ['llm.request'], { connectionId: AGENT_LLM_CONNECTION, textTransferConsent: true, maxCostMicros: 10_000, expectedModelId: model.id, expectedCatalogRevision: 7 }), (error: unknown) => (error as { code?: string }).code === 'LLM_LOCAL_ONLY')
})

test('approved image refs are verified, uploaded, and transmitted to the pinned vision model', async t => {
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-agent-llm-media-'))
  const bytes = Buffer.from('captured folder image')
  const checksum = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')
  await fs.writeFile(path.join(mediaDir, 'captured.jpg'), bytes)
  const provider = new FakeProvider()
  const uploaded: Array<{ bytes: Buffer; mime: string }> = []
  const value = await fixture({
    model: visionModel,
    mediaDir,
    provider,
    uploadImage: async (source, mime) => { uploaded.push({ bytes: Buffer.from(source), mime }); return 'https://fal.example/captured.jpg' },
  })
  t.after(async () => { await cleanup(value.root); await cleanup(mediaDir) })
  const artifact = {
    artifactId: 'agent-folder-ref-test', revision: 1, checksum, kind: 'image', caption: 'captured.jpg',
    mimeType: 'image/jpeg', sizeBytes: bytes.byteLength, mediaSrc: '/media/captured.jpg', provenance: 'reference',
  }
  const ref = { artifactId: artifact.artifactId, revision: artifact.revision, checksum }
  const admitted = await value.journal.mutate(value.task.taskId, entry => {
    entry.llmBudget!.mediaTransferConsent = true
    entry.llmBudget!.artifactRefs = [ref]
    entry.artifacts.push(artifact as never)
  })
  const input = { ...args(admitted.llmBudget!.grantId, 'Describe the selected folder image'), refs: [ref] }
  await value.broker.execute(admitted, input, 'vision-ref')
  assert.deepEqual(uploaded, [{ bytes, mime: 'image/jpeg' }])
  assert.deepEqual(provider.lastImageUrls, ['https://fal.example/captured.jpg'])
  assert.equal(provider.submits, 1)
})

test('negative or missing provider cost never becomes a successful financial receipt', async (t) => {
  const provider = new FakeProvider()
  provider.response = { text: 'Ответ', usage: { inputTokens: 1, outputTokens: 1, costMicros: -1 } }
  const fixtureValue = await fixture({ provider })
  t.after(() => cleanup(fixtureValue.root))
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, args(fixtureValue.task.llmBudget!.grantId), 'bad-cost'), (error: unknown) => (error as { code?: string }).code === 'LLM_COST_INVALID')
  const operation = (await fixtureValue.journal.get(fixtureValue.task.taskId))!.llmOperations![0]
  assert.notEqual(operation.status, 'succeeded')

  const missingProvider = new FakeProvider()
  missingProvider.response = { text: 'Ответ', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as AgentLlmProviderResult
  const missingFixture = await fixture({ provider: missingProvider })
  t.after(() => cleanup(missingFixture.root))
  await assert.rejects(missingFixture.broker.execute(missingFixture.task, args(missingFixture.task.llmBudget!.grantId), 'missing-cost'), (error: unknown) => (error as { code?: string }).code === 'LLM_COST_INVALID')
  const missingTask = (await missingFixture.journal.get(missingFixture.task.taskId))!
  assert.equal(missingTask.llmOperations![0].status, 'uncertain')
  assert.equal(missingTask.llmBudget!.chargedMicros, 0)
  assert.ok(missingTask.llmBudget!.reservedMicros > 0)
})

test('concurrent replay of one operation shares one durable provider submit', async (t) => {
  const provider = new FakeProvider()
  const gate = deferred()
  provider.submitWait = gate.promise
  const fixtureValue = await fixture({ provider })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)
  const first = fixtureValue.broker.execute(fixtureValue.task, input, 'same-op')
  await waitFor(() => provider.submits === 1)
  const second = fixtureValue.broker.execute(fixtureValue.task, input, 'same-op')
  gate.release()
  const [left, right] = await Promise.all([first, second])
  assert.deepEqual(left, right)
  assert.equal(provider.submits, 1)
  assert.equal((await fixtureValue.journal.get(fixtureValue.task.taskId))!.llmOperations![0].status, 'succeeded')
})

test('generation gate rejection releases a known-unsubmitted reservation', async (t) => {
  const gate = new GenerationGate()
  gate.close()
  const provider = new FakeProvider()
  const fixtureValue = await fixture({ provider, gate })
  t.after(() => cleanup(fixtureValue.root))
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, args(fixtureValue.task.llmBudget!.grantId), 'gate-closed'), (error: unknown) => (error as { code?: string }).code === 'GENERATION_SHUTTING_DOWN')
  const task = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(provider.submits, 0)
  assert.equal(task.llmOperations![0].status, 'failed')
  assert.equal(task.llmOperations![0].reservedMicros, 0)
  assert.equal(task.llmBudget!.reservedMicros, 0)
  assert.equal(task.llmBudget!.calls, 0)
  assert.equal(task.llmBudget!.status, 'active')

  const replacement = new AgentLlmBroker({
    journal: fixtureValue.journal,
    catalog: catalog(),
    provider,
    generationGate: new GenerationGate(),
    connectionReady: () => true,
  })
  const recovered = await replacement.execute(task, args(task.llmBudget!.grantId, 'retry after gate'), 'gate-retry')
  const afterRetry = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal((recovered.result.charged as { amountMicros: number }).amountMicros, 1_500)
  assert.equal(provider.submits, 1)
  assert.equal(afterRetry.llmBudget!.calls, 1)
})

test('journal fault after provider commit holds the intent and forbids a second submit', async (t) => {
  const fixtureValue = await fixture()
  t.after(() => cleanup(fixtureValue.root))
  const originalMutate = fixtureValue.journal.mutate.bind(fixtureValue.journal)
  let failSubmitted = true
  const patchableJournal: { mutate: typeof fixtureValue.journal.mutate } = fixtureValue.journal
  patchableJournal.mutate = async (taskId, updater, event) => {
    if (failSubmitted && event?.type === 'llm.submitted') {
      failSubmitted = false
      throw new Error('simulated journal failure after provider commit')
    }
    return originalMutate(taskId, updater, event)
  }
  const input = args(fixtureValue.task.llmBudget!.grantId)
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, input, 'journal-fault'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  const uncertain = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(uncertain.llmOperations![0].status, 'uncertain')
  assert.equal(uncertain.llmOperations![0].providerRequestId, undefined)
  assert.equal(uncertain.llmBudget!.calls, 1)
  assert.equal(uncertain.llmBudget!.status, 'blocked')
  await assert.rejects(fixtureValue.broker.execute(uncertain, input, 'journal-fault'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  assert.equal(fixtureValue.provider.submits, 1)
  assert.ok((await fixtureValue.journal.get(fixtureValue.task.taskId))!.llmBudget!.reservedMicros > 0)
})

test('cancel without a durable provider ID holds the ambiguous intent', async (t) => {
  const fixtureValue = await fixture()
  t.after(() => cleanup(fixtureValue.root))
  const originalMutate = fixtureValue.journal.mutate.bind(fixtureValue.journal)
  let failSubmitted = true
  const patchableJournal: { mutate: typeof fixtureValue.journal.mutate } = fixtureValue.journal
  patchableJournal.mutate = async (taskId, updater, event) => {
    if (failSubmitted && event?.type === 'llm.submitted') {
      failSubmitted = false
      throw new Error('simulated enqueue journal failure')
    }
    return originalMutate(taskId, updater, event)
  }
  const input = args(fixtureValue.task.llmBudget!.grantId)
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, input, 'cancel-unknown'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  await fixtureValue.broker.cancelTask((await fixtureValue.journal.get(fixtureValue.task.taskId))!)
  const held = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(held.llmOperations![0].status, 'uncertain')
  assert.equal(held.llmOperations![0].providerRequestId, undefined)
  assert.ok(held.llmBudget!.reservedMicros > 0)
  await assert.rejects(fixtureValue.broker.execute(held, input, 'cancel-unknown'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  assert.equal(fixtureValue.provider.submits, 1)
})

test('cancel ACK keeps the reservation until a late result is reconciled', async (t) => {
  const provider = new FakeProvider()
  const submitWait = deferred()
  provider.submitWait = submitWait.promise
  const fixtureValue = await fixture({ cap: 1_100, provider })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)
  const running = fixtureValue.broker.execute(fixtureValue.task, input, 'cancel-race')
  await waitFor(() => provider.submits === 1)
  await fixtureValue.broker.cancelTask((await fixtureValue.journal.get(fixtureValue.task.taskId))!)
  const cancelled = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(cancelled.llmOperations![0].status, 'cancelled')
  assert.ok(cancelled.llmBudget!.reservedMicros > 0)
  submitWait.release()
  const resultValue = await running
  assert.equal((resultValue.result.charged as { amountMicros: number }).amountMicros, 1_500)
  const settled = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(settled.llmOperations![0].status, 'succeeded')
  assert.equal(settled.llmBudget!.chargedMicros, 1_500)
  await assert.rejects(fixtureValue.broker.execute(settled, args(settled.llmBudget!.grantId, 'after-cancel'), 'after-cancel'), (error: unknown) => (error as { code?: string }).code === 'BUDGET_EXCEEDED')
  assert.equal(provider.submits, 1)
})

test('hung provider cancel is bounded and keeps the reservation uncertain', async (t) => {
  const provider = new FakeProvider()
  const submitWait = deferred()
  provider.submitWait = submitWait.promise
  provider.cancelWait = new Promise<void>(() => {})
  const fixtureValue = await fixture({ cap: 1_100, provider, cancelTimeoutMs: 10 })
  t.after(() => cleanup(fixtureValue.root))
  const running = fixtureValue.broker.execute(fixtureValue.task, args(fixtureValue.task.llmBudget!.grantId), 'cancel-timeout')
  await waitFor(() => provider.submits === 1)
  const startedAt = Date.now()
  await fixtureValue.broker.cancelTask((await fixtureValue.journal.get(fixtureValue.task.taskId))!)
  assert.ok(Date.now() - startedAt < 500)
  const held = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(provider.cancels, 1)
  assert.equal(held.llmOperations![0].status, 'uncertain')
  assert.ok(held.llmBudget!.reservedMicros > 0)
  submitWait.release()
  await running
})

test('resume uses the pinned model snapshot after the catalog archives the model', async (t) => {
  const provider = new FakeProvider()
  provider.lostResponse = true
  const catalogSource = catalog()
  const fixtureValue = await fixture({ provider, catalogSource })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, input, 'resume-pinned'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  catalogSource.setModel({ ...model, lifecycle: 'disabled' })
  provider.lostResponse = false
  const resumed = await fixtureValue.broker.execute((await fixtureValue.journal.get(fixtureValue.task.taskId))!, input, 'resume-pinned')
  assert.equal((resumed.result.charged as { amountMicros: number }).amountMicros, 1_500)
  assert.equal(provider.submits, 1)
  assert.equal(provider.resumes, 1)
})

test('stale grants and catalog snapshots fail before a paid submit', async (t) => {
  const fixtureValue = await fixture()
  t.after(() => cleanup(fixtureValue.root))
  const grantId = fixtureValue.task.llmBudget!.grantId
  await fixtureValue.journal.mutate(fixtureValue.task.taskId, (entry) => { entry.llmBudget!.grantId = 'stale-grant' })
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, args(grantId), 'stale-grant'), (error: unknown) => (error as { code?: string }).code === 'GRANT_REQUIRED')
  assert.equal(fixtureValue.provider.submits, 0)
  assert.throws(() => fixtureValue.broker.prepareTask('expected-model', 'local', ['llm.request'], { connectionId: AGENT_LLM_CONNECTION, textTransferConsent: true, maxCostMicros: 10_000, expectedModelId: 'wrong-model', expectedCatalogRevision: 7 }), (error: unknown) => (error as { code?: string }).code === 'LLM_MODEL_PIN_MISMATCH')
  assert.throws(() => fixtureValue.broker.prepareTask('expected-revision', 'local', ['llm.request'], { connectionId: AGENT_LLM_CONNECTION, textTransferConsent: true, maxCostMicros: 10_000, expectedModelId: model.id, expectedCatalogRevision: 8 }), (error: unknown) => (error as { code?: string }).code === 'LLM_CATALOG_STALE')
  assert.throws(() => fixtureValue.broker.prepareTask('missing-snapshot', 'local', ['llm.request'], { connectionId: AGENT_LLM_CONNECTION, textTransferConsent: true, maxCostMicros: 10_000 }), (error: unknown) => (error as { code?: string }).code === 'LLM_AUTH_REQUIRED')
})

test('fal usage accepts cost-only responses and nested token details', () => {
  const usage = parseFalTextUsage({ usage: { cost: 0.25, prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2, reasoning_tokens: 1 } } })
  assert.deepEqual(usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.25, cacheWriteTokens: 2, cacheReadTokens: 3, reasoningTokens: 1 })
})

test('Agent Host text params are an explicit safe allowlist', () => {
  const resolved = resolveCatalogPreset({ ...model, defaults: { model: 'pinned/model', reasoning: true, enable_web_search: true, secret: 'must-not-pass' } })
  const request = buildAgentTextInput(resolved, [{ role: 'system', text: 'system rules' }, { role: 'user', text: 'question' }], 32)
  assert.deepEqual(request.input, { prompt: 'User:\nquestion', model: 'pinned/model', max_tokens: 32, reasoning: true, enable_web_search: false, system_prompt: 'system rules' })
  const vision = buildAgentTextInput(resolveCatalogPreset({ ...visionModel, defaults: { model: 'pinned/vision' } }), [{ role: 'user', text: 'describe this' }], 32, ['https://fal.example/captured.jpg'])
  assert.equal(vision.endpoint, 'openrouter/router/vision')
  assert.deepEqual(vision.input.image_urls, ['https://fal.example/captured.jpg'])
})

test('CANAI_MOCK fail-closes Agent LLM even when a readiness callback says ready', async (t) => {
  const fixtureValue = await fixture()
  t.after(() => cleanup(fixtureValue.root))
  const broker = new AgentLlmBroker({ journal: fixtureValue.journal, catalog: catalog(), provider: fixtureValue.provider, connectionReady: () => true, mockMode: true })
  assert.throws(() => broker.prepareTask('mock-task', 'local', ['llm.request'], { connectionId: AGENT_LLM_CONNECTION, textTransferConsent: true, maxCostMicros: 10_000, expectedModelId: model.id, expectedCatalogRevision: 7 }), (error: unknown) => (error as { code?: string }).code === 'LLM_CONNECTION_UNAVAILABLE')
})

test('CANAI_MOCK fail-closes persisted LLM recovery without provider resume', async (t) => {
  const provider = new FakeProvider()
  provider.lostResponse = true
  const fixtureValue = await fixture({ provider })
  t.after(() => cleanup(fixtureValue.root))
  await assert.rejects(fixtureValue.broker.execute(fixtureValue.task, args(fixtureValue.task.llmBudget!.grantId), 'mock-recovery'), (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN')
  const mockBroker = new AgentLlmBroker({ journal: fixtureValue.journal, catalog: catalog(), provider, connectionReady: () => true, mockMode: true })
  await mockBroker.recoverPersisted((await fixtureValue.journal.get(fixtureValue.task.taskId))!)
  assert.equal(provider.submits, 1)
  assert.equal(provider.resumes, 0)
  assert.equal((await fixtureValue.journal.get(fixtureValue.task.taskId))!.llmOperations![0]!.status, 'uncertain')
})

test('definitive HTTP 422 provider rejection fails immediately with real message instead of uncertain retry loop', async (t) => {
  const provider = new FakeProvider()
  const falValidationError = Object.assign(new Error('Unprocessable Entity'), {
    status: 422,
    body: { detail: [{ loc: ['body'], msg: 'Reasoning is mandatory for this endpoint and cannot be disabled.', type: 'input_value_error' }] },
  })
  provider.submit = async (_model, _messages, _maxTokens, onEnqueued) => {
    provider.submits++
    await onEnqueued('fal-request-422', 'openrouter/router')
    throw falValidationError
  }
  provider.resume = async () => {
    provider.resumes++
    throw falValidationError
  }
  const fixtureValue = await fixture({ provider })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)

  await assert.rejects(
    fixtureValue.broker.execute(fixtureValue.task, input, 'op-422-after-enqueue'),
    (error: unknown) => {
      const err = error as { code?: string; message?: string; retryable?: boolean }
      return err.code === 'LLM_PROVIDER_REJECTED'
        && err.retryable === false
        && /Reasoning is mandatory/u.test(err.message ?? '')
    },
  )
  const saved = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(saved.llmOperations![0]!.status, 'failed')
  assert.equal(saved.llmBudget!.reservedMicros, 0)
  assert.equal(saved.llmBudget!.calls, 1)
  assert.equal(saved.llmBudget!.status, 'active')
  assert.equal(provider.submits, 1)
  assert.equal(provider.resumes, 0)

  // Replaying the same operationId must return the saved terminal rejection without resubmitting or resuming.
  await assert.rejects(
    fixtureValue.broker.execute(saved, input, 'op-422-after-enqueue'),
    (error: unknown) => (error as { code?: string }).code === 'LLM_PROVIDER_REJECTED',
  )
  assert.equal(provider.submits, 1)
  assert.equal(provider.resumes, 0)
})

test('pre-enqueue HTTP 400 rejection refunds unsubmitted call and reports provider message', async (t) => {
  const provider = new FakeProvider()
  const badRequest = Object.assign(new Error('Bad Request'), {
    status: 400,
    body: { detail: 'Unsupported model parameter' },
  })
  provider.submit = async () => {
    provider.submits++
    throw badRequest
  }
  const fixtureValue = await fixture({ provider })
  t.after(() => cleanup(fixtureValue.root))

  await assert.rejects(
    fixtureValue.broker.execute(fixtureValue.task, args(fixtureValue.task.llmBudget!.grantId), 'op-400-before-enqueue'),
    (error: unknown) => {
      const err = error as { code?: string; message?: string; retryable?: boolean }
      return err.code === 'LLM_PROVIDER_REJECTED'
        && err.retryable === false
        && /Unsupported model parameter/u.test(err.message ?? '')
    },
  )
  const saved = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(saved.llmOperations![0]!.status, 'failed')
  assert.equal(saved.llmBudget!.reservedMicros, 0)
  assert.equal(saved.llmBudget!.calls, 0)
  assert.equal(saved.llmBudget!.status, 'active')
})

test('saved uncertain operation resolves cleanly to failed when provider resume confirms HTTP 422', async (t) => {
  const provider = new FakeProvider()
  provider.lostResponse = true
  const fixtureValue = await fixture({ provider })
  t.after(() => cleanup(fixtureValue.root))
  const input = args(fixtureValue.task.llmBudget!.grantId)

  await assert.rejects(
    fixtureValue.broker.execute(fixtureValue.task, input, 'op-recover-422'),
    (error: unknown) => (error as { code?: string }).code === 'LLM_OUTCOME_UNCERTAIN',
  )
  assert.equal((await fixtureValue.journal.get(fixtureValue.task.taskId))!.llmOperations![0]!.status, 'uncertain')

  provider.resume = async () => {
    provider.resumes++
    throw Object.assign(new Error('Unprocessable Entity'), {
      status: 422,
      body: { detail: [{ msg: 'Reasoning is mandatory for this endpoint and cannot be disabled.', type: 'input_value_error' }] },
    })
  }
  await assert.rejects(
    fixtureValue.broker.execute((await fixtureValue.journal.get(fixtureValue.task.taskId))!, input, 'op-recover-422'),
    (error: unknown) => (error as { code?: string; retryable?: boolean }).code === 'LLM_PROVIDER_REJECTED' && (error as { retryable?: boolean }).retryable === false,
  )
  const saved = (await fixtureValue.journal.get(fixtureValue.task.taskId))!
  assert.equal(saved.llmOperations![0]!.status, 'failed')
  assert.equal(saved.llmBudget!.reservedMicros, 0)
  assert.equal(saved.llmBudget!.status, 'active')
})
