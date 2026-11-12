import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, type ChildProcess } from 'node:child_process'
import { serverRootDir } from '../config.js'
import { ProjectWorkspaceRepository, WorkspaceError } from '../projectWorkspace.js'
import { WorkspaceFolderService } from '../workspaceFolder.js'
import { WorkspaceFileTools } from '../workspaceFileTools.js'
import { WorkspaceProjectChecks } from '../workspaceProjectChecks.js'
import { WorkspaceProjectContext } from '../workspaceProjectContext.js'
import { WorkspaceExecution } from '../workspaceExecution.js'
import { WorkspaceExecRuntime } from '../workspace-exec/runtime.js'
import { WorkspaceDraftEngine } from '../workspace-drafts/engine.js'
import { WorkspaceDraftBindings } from '../workspace-drafts/bindings.js'
import { AgentTaskJournal } from './journal.js'
import { AgentPackageRegistry } from './packages.js'
import { AgentProtocolValidator } from './validation.js'
import { AgentHost } from './host.js'
import { AgentToolBroker } from './tools.js'
import {
  AGENT_LLM_CONNECTION,
  AgentLlmBroker,
  type AgentLlmCatalogSource,
  type AgentLlmProvider,
  type AgentLlmProviderResult,
} from './llm-broker.js'
import type { CatalogModel } from '../../../packages/model-catalog/catalog.js'
import { WorkspaceChatAgent, WORKSPACE_AGENT_MAX_CALLS, WORKSPACE_AGENT_DEFAULT_CALLS, workspaceStepAllowance } from './workspace-chat.js'
import { PromptChatCommands } from '../promptChatCommands.js'
import { PromptChatRepository } from '../promptChatStorage.js'
import { finalizePromptChatJob, prepareWorkspacePromptChatInstruction } from '../promptChatDelivery.js'
import type { Job } from '../jobs.js'
import { PromptChatFileChanges } from '../promptChatFileChanges.js'
import { PromptChatTaskChanges } from '../promptChatTaskChanges.js'
import { PromptChatWorkspaceTasks } from '../promptChatWorkspaceTasks.js'

const TMP_ROOT = path.resolve(serverRootDir, '../artifacts/.tmp')
const bundledRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'bundled')

test('stage5 real project commands expose a failing test, repair source, then verify tests and build', async t => {
  let calls=0
  const provider:AgentLlmProvider={
    submit:async(_model,messages,_tokens,enqueued)=>{
      const turn=calls++;await enqueued(`stage5-provider-${turn}`,'fake-stage5')
      let response:Record<string,unknown>
      if(turn===0)response={toolCalls:[{tool:'workspace.list_checks',arguments:{}},{tool:'workspace.run_check',arguments:{check:'test'}},{tool:'workspace.read_text',arguments:{path:'calc.mjs'}}]}
      else if(turn===1){
        const resultText=messages.at(-1)!.text
        assert.match(resultText,/AssertionError/u,'the model must receive the actual failed assertion')
        const row=resultText.split('\n').find(line=>line.startsWith('workspace.read_text: '))!
        const read=JSON.parse(row.slice('workspace.read_text: '.length)) as {checksum:string}
        response={toolCalls:[{tool:'workspace.patch_text',arguments:{path:'calc.mjs',expectedChecksum:read.checksum,edits:[{oldText:'return a - b',newText:'return a + b'}]}}]}
      }else if(turn===2)response={toolCalls:[{tool:'workspace.run_check',arguments:{check:'test'}},{tool:'workspace.run_check',arguments:{check:'build'}}]}
      else response={answer:'The source is fixed. Tests and build passed.',toolCalls:[]}
      return{text:JSON.stringify(response),usage:{inputTokens:400,outputTokens:120,costMicros:1000}}
    },resume:async()=>{throw new Error('No duplicate paid request is permitted')},cancel:async()=>{},
  }
  const value=await fixture({provider,checksEnabled:true})
  t.after(async()=>{await value.host.close();value.folderService.dispose();await fs.rm(value.root,{recursive:true,force:true,maxRetries:8,retryDelay:25})})
  const packageText=JSON.stringify({name:'stage5-fixture',private:true,type:'module',scripts:{test:'node --test calc.test.mjs',build:'node build.mjs'}})
  const tests="import test from 'node:test';import assert from 'node:assert/strict';import {add} from './calc.mjs';test('adds',()=>assert.equal(add(2,3),5));\n"
  const build="import fs from 'node:fs/promises';import {add} from './calc.mjs';if(add(2,3)!==5)throw new Error('Build failed');await fs.writeFile('result.json',JSON.stringify({value:add(2,3)}));console.log('Build passed');\n"
  await Promise.all([fs.writeFile(path.join(value.folderRoot,'package.json'),packageText),fs.writeFile(path.join(value.folderRoot,'calc.mjs'),'export function add(a,b){ return a - b }\n'),
    fs.writeFile(path.join(value.folderRoot,'calc.test.mjs'),tests),fs.writeFile(path.join(value.folderRoot,'build.mjs'),build)])
  const instruction='Run tests and build. Fix the source without weakening the checks.'
  const quote=await value.workspaceAgent.estimate({projectId:value.projectId,conversationId:'stage5-chat',modelId:model.id,text:instruction,attachments:[]})
  assert.equal(quote.checksEnabled,true);assert.equal(quote.maxCheckRuns,6);assert.equal(quote.maxCalls,8)
  const admitted=await value.workspaceAgent.createTask({requestId:'stage5-request',projectId:value.projectId,conversationId:'stage5-chat',responseMessageId:'stage5-reply',instruction,requestText:instruction,modelId:model.id,quoteId:quote.quoteId,attachments:[]})
  await value.host.start(admitted.task.taskId)
  const task=await waitForTask(value.host,admitted.task.taskId)
  assert.equal(task.state,'succeeded',task.error?.message)
  const runs=await value.checks!.listRuns(task)
  assert.deepEqual(runs.map(run=>[run.check,run.status,run.exitCode]),[['test','failed',1],['test','passed',0],['build','passed',0]])
  assert.equal(await fs.readFile(path.join(value.folderRoot,'calc.test.mjs'),'utf8'),tests)
  assert.equal(await fs.readFile(path.join(value.folderRoot,'build.mjs'),'utf8'),build)
  assert.equal(await fs.readFile(path.join(value.folderRoot,'package.json'),'utf8'),packageText)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(value.folderRoot,'result.json'),'utf8')),{value:5})
  assert.equal(calls,4)
  assert.ok(task.receipts.some(row=>row.tool==='workspace.patch_text'&&typeof row.result?.committedAt==='number'))
})

test('stage5 Host cancellation interrupts a running project check without waiting for its timeout', async t => {
  const provider:AgentLlmProvider={submit:async(_model,_messages,_tokens,enqueued)=>{
    await enqueued('stage5-cancel-provider','fake-stage5')
    return{text:JSON.stringify({toolCalls:[{tool:'workspace.run_check',arguments:{check:'test'}}]}),usage:{inputTokens:100,outputTokens:50,costMicros:1000}}
  },resume:async()=>{throw new Error('Not used')},cancel:async()=>{}}
  const value=await fixture({provider,checksEnabled:true})
  t.after(async()=>{await value.host.close();value.folderService.dispose();await fs.rm(value.root,{recursive:true,force:true,maxRetries:8,retryDelay:25})})
  await fs.writeFile(path.join(value.folderRoot,'package.json'),JSON.stringify({name:'stage5-cancel',private:true,scripts:{test:'node wait.cjs'}}))
  await fs.writeFile(path.join(value.folderRoot,'wait.cjs'),"require('node:fs').writeFileSync('started.txt','started');setInterval(()=>{},100);\n")
  const instruction='Run tests in this project.'
  const quote=await value.workspaceAgent.estimate({projectId:value.projectId,conversationId:'stage5-cancel-chat',modelId:model.id,text:instruction,attachments:[]})
  const admitted=await value.workspaceAgent.createTask({requestId:'stage5-cancel',projectId:value.projectId,conversationId:'stage5-cancel-chat',instruction,requestText:instruction,modelId:model.id,quoteId:quote.quoteId,attachments:[]})
  await value.host.start(admitted.task.taskId)
  for(let index=0;index<200;index++){
    if(await fs.stat(path.join(value.folderRoot,'started.txt')).catch(()=>null))break
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.ok(await fs.stat(path.join(value.folderRoot,'started.txt')).catch(()=>null),'real command must be running')
  const task=(await value.host.get(admitted.task.taskId))!
  let timer:ReturnType<typeof setTimeout>|undefined
  try{
    await Promise.race([value.host.control(task.taskId,'cancel',{requestId:'stop-real-check',expectedRevision:task.revision,reason:'User stopped the check'}),
      new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Host cancellation was blocked behind a running command')),3000)})])
  }finally{if(timer)clearTimeout(timer)}
  assert.equal((await waitForTask(value.host,task.taskId)).state,'cancelled')
  const run=(await value.checks!.listRuns(task))[0]
  if(run.status==='interrupted')assert.match(run.error??'',/process termination was not confirmed/u)
  else assert.equal(run.status,'cancelled')
  // Windows can acknowledge a bounded interruption before taskkill closes
  // every inherited pipe. Cancellation must still actually close our child.
  for(let index=0;index<600&&!value.checkChildrenClosed();index++)await new Promise(resolve=>setTimeout(resolve,20))
  assert.ok(value.checkChildrenClosed(),'cancelled check must release its real child and inherited pipes')
})

test('workspace step allowance expands only within the quoted multi-file cap', () => {
  assert.equal(workspaceStepAllowance('Read input.txt'), WORKSPACE_AGENT_DEFAULT_CALLS)
  assert.equal(workspaceStepAllowance('Edit a.md, b.txt and c.json'), WORKSPACE_AGENT_MAX_CALLS)
  assert.equal(workspaceStepAllowance('Обнови три файла проекта'), WORKSPACE_AGENT_MAX_CALLS)
  assert.equal(workspaceStepAllowance('Change 999 files'), WORKSPACE_AGENT_MAX_CALLS)
})

test('stage4 three exact file patches have one task review and survive restart before whole-task undo', async t => {
  let calls = 0
  const paths = ['one.md', 'two.md', 'three.md']
  const provider: AgentLlmProvider = {
    submit: async (_model, messages, _tokens, enqueued) => {
      const turn = calls++
      await enqueued(`stage4-provider-${turn}`, 'fake-stage4')
      let response: Record<string, unknown>
      if (turn === 0) response = { toolCalls: paths.map(path => ({ tool: 'workspace.read_text', arguments: { path } })) }
      else if (turn === 1) {
        const lines = messages.at(-1)!.text.split('\n').filter(line => line.startsWith('workspace.read_text: '))
        const results = lines.map(line => JSON.parse(line.slice('workspace.read_text: '.length)) as { path: string; checksum: string })
        assert.equal(results.length, 3)
        response = { toolCalls: results.map(result => ({ tool: 'workspace.patch_text', arguments: {
          path: result.path, expectedChecksum: result.checksum, edits: [{ oldText: 'Status: draft', newText: 'Status: approved' }],
        } })) }
      } else response = { toolCalls: [], answer: 'Updated only the status in all three files.' }
      return { text: JSON.stringify(response), usage: { inputTokens: 300, outputTokens: 150, costMicros: 1000 } }
    },
    resume: async () => { throw new Error('No paid call should be repeated') }, cancel: async () => {},
  }
  const value = await fixture({ provider })
  t.after(async () => { await value.host.close(); value.folderService.dispose(); await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }) })
  const originals = paths.map((path, index) => Buffer.from(`${index === 0 ? '\uFEFF' : ''}# ${path}\r\nStatus: draft\r\nKeep: immutable-${index}\r\n`))
  for (let index = 0; index < paths.length; index++) await fs.writeFile(path.join(value.folderRoot, paths[index]), originals[index])
  const instruction = 'Make exact status changes in one.md, two.md and three.md.'
  const quote = await value.workspaceAgent.estimate({ projectId:value.projectId, conversationId:'stage4-chat',modelId:model.id,text:instruction,attachments:[] })
  assert.equal(quote.maxCalls,8)
  const admitted = await value.workspaceAgent.createTask({ requestId:'stage4-request',projectId:value.projectId,conversationId:'stage4-chat',responseMessageId:'stage4-reply',instruction,modelId:model.id,budget:quote,quoteId:quote.quoteId,requestText:instruction,attachments:[] })
  await value.host.start(admitted.task.taskId)
  const task = await waitForTask(value.host,admitted.task.taskId)
  assert.equal(task.state,'succeeded',task.error?.message)
  assert.equal(task.receipts.filter(row=>row.tool==='workspace.patch_text'&&row.status==='succeeded').length,3)
  const after = originals.map(buffer => Buffer.from(buffer.toString('utf8').replace('Status: draft','Status: approved')))
  for (let index=0;index<paths.length;index++) assert.deepEqual(await fs.readFile(path.join(value.folderRoot,paths[index])),after[index])
  await value.host.close()
  // Reload the exact durable stores, just as a new application process does.
  const restartedFiles = new WorkspaceFileTools({folderService:value.folderService,receiptRoot:path.join(value.root,'receipts')})
  const restartedJournal = new AgentTaskJournal(path.join(value.root,'agent-tasks.json'),{workspaceRoot:value.work,checkpointRoot:path.join(value.root,'checkpoints')})
  const changes = new PromptChatTaskChanges({journal:restartedJournal,files:restartedFiles,repository:{findMessage:async()=>({id:'stage4-reply',role:'assistant',agentTaskId:task.taskId,text:'',createdAt:1})}})
  const location = {projectId:value.projectId,conversationId:'stage4-chat',messageId:'stage4-reply'}
  const review = await changes.review(location)
  assert.equal(review.files.length,3)
  assert.equal(review.canUndo,true)
  const undone = await changes.revert(location,'undo','stage4-undo')
  assert.equal(undone.status,'undone')
  assert.equal((await changes.review(location)).history.filter(row => row.id === 'stage4-undo').length,1,'one task action must not appear once per file after reload')
  for (let index=0;index<paths.length;index++) assert.deepEqual(await fs.readFile(path.join(value.folderRoot,paths[index])),originals[index])
  await changes.revert(location,'redo','stage4-redo')
  // A lost old undo response must not undo the more recent redo.
  await changes.revert(location,'undo','stage4-undo')
  for (let index=0;index<paths.length;index++) assert.deepEqual(await fs.readFile(path.join(value.folderRoot,paths[index])),after[index])
  await fs.appendFile(path.join(value.folderRoot,paths[2]),'Human edit\r\n')
  await assert.rejects(changes.revert(location,'undo','stage4-conflict'),WorkspaceError)
  assert.deepEqual(await fs.readFile(path.join(value.folderRoot,paths[0])),after[0])
  assert.deepEqual(await fs.readFile(path.join(value.folderRoot,paths[1])),after[1])
  assert.match(await fs.readFile(path.join(value.folderRoot,paths[2]),'utf8'),/Human edit/u)
  assert.equal(calls,3,'review/undo/redo/retry must not ask the model again')
})

const model: CatalogModel = {
  id: 'gemini',
  name: 'Workspace test model',
  kind: 'text',
  endpoint: 'openrouter/router',
  lifecycle: 'active',
  defaults: { model: 'workspace/test' },
  textPricing: { inputPerMillion: 1, outputPerMillion: 1, checkedAt: '2026-11-01T00:00:00.000Z' },
  contextWindowTokens: 20_000,
}

function catalog(state: { model?: CatalogModel; revision?: number } = {}): AgentLlmCatalogSource {
  return {
    models: () => [state.model ?? model],
    defaultModelId: () => (state.model ?? model).id,
    view: () => ({ revision: state.revision ?? 17 }),
  }
}

class FakeWorkspaceProvider implements AgentLlmProvider {
  calls = 0

  async submit(
    _model: CatalogModel,
    _messages: Array<{ role: 'system' | 'user' | 'assistant'; text: string }>,
    _maxTokens: number,
    onEnqueued: (requestId: string, endpoint: string) => Promise<void>,
  ): Promise<AgentLlmProviderResult> {
    const call = this.calls++
    await onEnqueued(`workspace-provider-${call}`, 'fake-workspace-provider')
    const text = call === 0
      ? JSON.stringify({ toolCalls: [
          { tool: 'workspace.list', arguments: { path: '.' } },
          { tool: 'workspace.read_text', arguments: { path: 'input.txt' } },
        ], answer: '' })
      : call === 1
        ? JSON.stringify({ toolCalls: [
            { tool: 'workspace.create_directory', arguments: { path: 'output' } },
            { tool: 'workspace.write_text', arguments: { path: 'output/result.txt', text: 'workspace result' } },
          ], answer: '' })
        : JSON.stringify({ toolCalls: [], answer: 'I created output/result.txt after reading input.txt.' })
    return { text, usage: { inputTokens: 300, outputTokens: 40, costMicros: 1_000 } }
  }

  async resume(): Promise<AgentLlmProviderResult> {
    throw new Error('fake provider does not resume in this test')
  }

  async cancel(): Promise<void> {}
}

class RestartWorkspaceProvider implements AgentLlmProvider {
  submits = 0
  resumes = 0
  failFirstSubmit = true
  constructor(private readonly guidanceRestart = false) {}
  private readonly active = new Set<string>()
  private releaseFirst!: () => void
  private readonly firstGate = new Promise<void>((resolve) => { this.releaseFirst = resolve })
  private enqueuedResolve!: () => void
  readonly enqueued = new Promise<void>((resolve) => { this.enqueuedResolve = resolve })

  release() { this.releaseFirst() }

  async submit(
    _model: CatalogModel,
    _messages: Array<{ role: 'system' | 'user' | 'assistant'; text: string }>,
    _maxTokens: number,
    onEnqueued: (requestId: string, endpoint: string) => Promise<void>,
  ): Promise<AgentLlmProviderResult> {
    const call = this.submits++
    const requestId = `restart-provider-${call}`
    this.active.add(requestId)
    await onEnqueued(requestId, 'fake-restart-provider')
    if (call === 0 && this.failFirstSubmit) {
      this.enqueuedResolve()
      await this.firstGate
      throw new Error('simulated process loss after provider enqueue')
    }
    if (this.guidanceRestart && call === 1) {
      return { text: JSON.stringify({ toolCalls: [
        { tool: 'workspace.create_directory', arguments: { path: 'output' } },
        { tool: 'workspace.write_text', arguments: { path: 'output/fresh.txt', text: 'fresh guidance' } },
      ], answer: '' }), usage: { inputTokens: 20, outputTokens: 10, costMicros: 1_000 } }
    }
    return { text: JSON.stringify({ toolCalls: [], answer: 'restart completed' }), usage: { inputTokens: 20, outputTokens: 10, costMicros: 1_000 } }
  }

  async resume(_model: CatalogModel, requestId: string): Promise<AgentLlmProviderResult> {
    this.resumes += 1
    assert.ok(this.active.has(requestId))
    if (this.guidanceRestart) {
      return {
        text: JSON.stringify({ toolCalls: [
          { tool: 'workspace.create_directory', arguments: { path: 'output' } },
          { tool: 'workspace.write_text', arguments: { path: 'output/stale.txt', text: 'stale guidance' } },
        ], answer: '' }),
        usage: { inputTokens: 20, outputTokens: 10, costMicros: 1_000 },
      }
    }
    return {
      text: JSON.stringify({ toolCalls: [
        { tool: 'workspace.create_directory', arguments: { path: 'output' } },
        { tool: 'workspace.write_text', arguments: { path: 'output/restart.txt', text: 'written once' } },
      ], answer: '' }),
      usage: { inputTokens: 20, outputTokens: 10, costMicros: 1_000 },
    }
  }

  async cancel(_model: CatalogModel, requestId: string): Promise<void> { this.active.delete(requestId) }
}

class NestedGuidanceProvider implements AgentLlmProvider {
  submits = 0

  async submit(
    _model: CatalogModel,
    _messages: Array<{ role: 'system' | 'user' | 'assistant'; text: string }>,
    _maxTokens: number,
    onEnqueued: (requestId: string, endpoint: string) => Promise<void>,
  ): Promise<AgentLlmProviderResult> {
    const turn = this.submits++
    await onEnqueued(`nested-guidance-${turn}`, 'fake-nested-guidance-provider')
    const response = turn === 0
      ? { toolCalls: [{ tool: 'workspace.write_text', arguments: { path: 'output/stale.txt', text: 'stale nested guidance' } }], answer: '' }
      : turn === 1
        ? { toolCalls: [{ tool: 'workspace.write_text', arguments: { path: 'output/fresh.txt', text: 'fresh nested guidance' } }], answer: '' }
        : { toolCalls: [], answer: 'Nested guidance was applied.' }
    return { text: JSON.stringify(response), usage: { inputTokens: 20, outputTokens: 10, costMicros: 1_000 } }
  }

  async resume(): Promise<AgentLlmProviderResult> { throw new Error('nested guidance provider does not resume in this test') }
  async cancel(): Promise<void> {}
}

async function waitForTask(host: AgentHost, taskId: string, terminalStates: readonly string[] = ['succeeded', 'failed', 'cancelled']): Promise<NonNullable<Awaited<ReturnType<AgentHost['get']>>>> {
  let last: Awaited<ReturnType<AgentHost['get']>> = null
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const task = await host.get(taskId)
    last = task
    if (task && terminalStates.includes(task.state)) return task
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`workspace task timed out: ${last?.state ?? 'missing'} ${last?.error?.message ?? ''}`)
}

async function fixture(options: { provider?: AgentLlmProvider; checksEnabled?: boolean; commandsEnabled?: boolean; paths?: boolean } = {}) {
  await fs.mkdir(TMP_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(TMP_ROOT, 'workspace-chat-agent-'))
  const dataRoot = path.join(root, 'portable-data')
  const folderRoot = path.join(root, 'connected-folder')
  const work = path.join(root, 'agent-workspace')
  let pickedFolder = folderRoot
  await Promise.all([fs.mkdir(dataRoot), fs.mkdir(folderRoot), fs.mkdir(work)])
  await fs.writeFile(path.join(folderRoot, 'input.txt'), 'input from the connected folder', 'utf8')
  const projectId = 'workspacechat01'
  const repository = new ProjectWorkspaceRepository({ dataRoot, actorId: 'workspace-chat-test', id: () => 'material_workspace_chat' })
  await repository.create(projectId, { requestId: 'seed', title: 'Seed', kind: 'brief', format: 'markdown', text: '# Seed' })
  const folderService = new WorkspaceFolderService({
    dataRoot,
    repository,
    platform: 'win32',
    picker: async () => pickedFolder,
    id: () => 'selection_workspace_chat',
  })
  const selection = await folderService.browse(projectId)
  assert.equal(selection.cancelled, undefined)
  if (selection.cancelled) throw new Error('workspace folder selection unexpectedly cancelled')
  await folderService.bind(projectId, selection.selectionId)

  const catalogState: { model?: CatalogModel; revision?: number } = { model, revision: 17 }
  const packageRegistry = new AgentPackageRegistry(new AgentProtocolValidator(path.resolve(serverRootDir, '..', 'docs', 'agents')), bundledRoot)
  await packageRegistry.loadBundled()
  const journal = new AgentTaskJournal(path.join(root, 'agent-tasks.json'), { workspaceRoot: work, checkpointRoot: path.join(root, 'checkpoints') })
  const provider = options.provider ?? new FakeWorkspaceProvider()
  const llm = new AgentLlmBroker({ journal, catalog: catalog(catalogState), provider, connectionReady: () => true, mockMode: false })
  const bindings = options.paths ? new WorkspaceDraftBindings(folderService, journal, work) : folderService
  const files = new WorkspaceFileTools({ folderService: bindings, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const projectContext = new WorkspaceProjectContext({ folderService: bindings })
  const checkChildren=new Set<ChildProcess>()
  const checks = options.checksEnabled ? new WorkspaceProjectChecks({ folderService, dataRoot: path.join(root, 'check-runs'),spawnProcess:((...args:Parameters<typeof spawn>)=>{const child=spawn(...args);checkChildren.add(child);child.once('close',()=>checkChildren.delete(child));return child}) as typeof spawn }) : undefined
  const execution = options.commandsEnabled || options.paths ? new WorkspaceExecution({ folders: bindings, files, stateRoot: path.join(root, 'commands'), runtime: new WorkspaceExecRuntime(path.join(root, 'runtime')) }) : undefined
  const drafts = options.paths ? new WorkspaceDraftEngine({ journal, folders: folderService, files, execution: execution!, workspaceRoot: work }) : undefined
  const broker = new AgentToolBroker({ mediaDir: path.join(root, 'media'), workspaceRoot: work, llm, workspaceFiles: files, workspaceChecks: checks, workspaceProjectContext: projectContext, workspaceExecution: execution, workspaceDrafts: drafts })
  const host = new AgentHost({ journal, packages: packageRegistry, broker, workspaceRoot: work, mediaDir: path.join(root, 'media') })
  const workspaceAgent = new WorkspaceChatAgent(host, folderService, Date.now, execution, drafts)
  return { root, folderRoot, projectId, repository, folderService, host, workspaceAgent, provider, broker, files, checks, execution, journal, packages: packageRegistry, catalogState, work, projectContext,checkChildrenClosed:()=>checkChildren.size===0, setPickedFolder: (folder: string) => { pickedFolder = folder } }
}

test('stage7 main-chat package reads real isolated failure, patches script and publishes passing output', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  let calls = 0
  const provider: AgentLlmProvider = { submit: async (_model, messages, _tokens, enqueued) => {
    assert.equal(_tokens, 2048, 'canvas tool JSON needs room for two exact artifact references and plan metadata')
    const turn = calls++; await enqueued(`stage7-provider-${turn}`, 'stage7-fixture')
    const text = messages.at(-1)!.text
    let toolCalls: unknown[] = []
    if (turn === 0) toolCalls = [{ tool: 'workspace.read_text', arguments: { path: 'process.cjs' } }]
    else if (turn === 1) toolCalls = [{ tool: 'workspace.stage_files', arguments: { paths: ['process.cjs'] } }, { tool: 'workspace.run_command', arguments: { program: 'node', args: ['process.cjs'] } }]
    else if (turn === 2) { assert.match(text, /STAGE7_REPAIR_ME/u); toolCalls = [{ tool: 'workspace.read_text', arguments: { path: 'process.cjs' } }] }
    else if (turn === 3) {
      const read = JSON.parse(text.split('\n').find(row => row.startsWith('workspace.read_text: '))!.slice('workspace.read_text: '.length))
      toolCalls = [{ tool: 'workspace.patch_text', arguments: { path: 'process.cjs', expectedChecksum: read.checksum, edits: [{ oldText: "throw new Error('STAGE7_REPAIR_ME');", newText: '' }] } }]
    } else if (turn === 4) toolCalls = [{ tool: 'workspace.stage_files', arguments: { paths: ['process.cjs'] } }, { tool: 'workspace.run_command', arguments: { program: 'node', args: ['process.cjs'] } }]
    else if (turn === 5) { assert.match(text, /"status":"passed"/u); toolCalls = [{ tool: 'workspace.publish_output', arguments: { path: 'answer.txt', targetPath: 'answer.txt' } }] }
    return { text: JSON.stringify({ toolCalls, answer: turn === 6 ? 'The isolated failure is fixed and answer.txt is saved.' : '' }), usage: { inputTokens: 100, outputTokens: 100, costMicros: 1000 } }
  }, resume: async () => { throw new Error('A completed provider request cannot be sent again') }, cancel: async () => {} }
  const value = await fixture({ provider, commandsEnabled: true })
  t.after(async () => { await value.host.close(); value.folderService.dispose(); await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) })
  await fs.writeFile(path.join(value.folderRoot, 'process.cjs'), "const fs=require('node:fs');throw new Error('STAGE7_REPAIR_ME');fs.writeFileSync('answer.txt','CANAI_STAGE7_REPAIRED');")
  const instruction = 'Use a Node.js command to process the project and save the answer.'
  const quote = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'stage7-chat', modelId: model.id, text: instruction, attachments: [] })
  assert.equal(quote.execEnabled, true); assert.ok(quote.programs?.includes('node'))
  const admitted = await value.workspaceAgent.createTask({ requestId: 'stage7-main-chat', projectId: value.projectId, conversationId: 'stage7-chat', responseMessageId: 'stage7-reply', instruction, requestText: instruction, modelId: model.id, quoteId: quote.quoteId, attachments: [] })
  await value.host.start(admitted.task.taskId)
  const task = await waitForTask(value.host, admitted.task.taskId)
  assert.equal(task.state, 'succeeded', `${task.error?.message}: ${JSON.stringify(task.receipts.filter(row => row.tool !== 'llm.request' && row.tool !== 'workspace.project_context'))}`)
  assert.equal(calls, 7)
  assert.deepEqual((await value.execution!.runs.list(task.taskId)).map(row => [row.status, row.exitCode]), [['failed', 1], ['passed', 0]])
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'answer.txt'), 'utf8'), 'CANAI_STAGE7_REPAIRED')
  assert.ok(task.receipts.some(row => row.tool === 'workspace.publish_output' && row.result?.changeId))
})

test('stage6 Host pauses at the quoted cap, extends durably, and resumes the same task past eight turns', async (t) => {
  let calls = 0
  const provider: AgentLlmProvider = {
    submit: async (_model, _messages, _tokens, enqueued) => {
      const turn = calls++
      await enqueued(`stage6-budget-provider-${turn}`, 'fake-stage6-budget-provider')
      const response = turn < 24
        ? { toolCalls: [{ tool: 'workspace.list', arguments: { path: '.' } }] }
        : { toolCalls: [], answer: 'Resumed after the approved workspace budget extension.' }
      return { text: JSON.stringify(response), usage: { inputTokens: 200, outputTokens: 80, costMicros: 1_000 } }
    },
    resume: async () => { throw new Error('No duplicate paid provider request is permitted') },
    cancel: async () => {},
  }
  const value = await fixture({ provider })
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const instruction = 'Plan the workspace task, inspect the project context, and continue until the work is complete.'
  const quote = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'stage6-budget-chat', modelId: model.id, text: instruction, attachments: [] })
  assert.equal(quote.maxCalls, 24)
  const responseMessageId = 'stage6-budget-reply'
  const admitted = await value.workspaceAgent.createTask({
    requestId: 'stage6-budget-request', projectId: value.projectId, conversationId: 'stage6-budget-chat',
    instruction, modelId: model.id, budget: quote, quoteId: quote.quoteId, requestText: instruction,
    attachments: [], responseMessageId,
  })
  await value.host.start(admitted.task.taskId)
  const paused = await waitForTask(value.host, admitted.task.taskId, ['paused'])
  assert.equal(paused.state, 'paused')
  assert.equal(paused.llmBudget?.calls, 24)
  assert.equal(calls, 24, 'the initial quoted allowance must be consumed exactly once')

  const workspaceTasks = new PromptChatWorkspaceTasks({
    repository: { findMessage: async () => ({ id: responseMessageId, role: 'assistant', agentTaskId: admitted.task.taskId, text: '', createdAt: Date.now() }) } as never,
    host: value.host,
  })
  const location = { projectId: value.projectId, conversationId: 'stage6-budget-chat', messageId: responseMessageId }
  const budgetQuote = await workspaceTasks.estimateBudget({ ...location, requestId: 'stage6-budget-extension', additionalCalls: 8 })
  assert.equal(budgetQuote.quote.maxCalls, 32)
  const binding = paused.workspaceBinding!
  // Commit the Host extension, then deliberately lose the response and
  // restart the Host before the chat service retries the same request. The
  // durable workspace.extend_budget receipt must reconcile without charging
  // or applying the allowance a second time.
  const committed = await value.host.extendWorkspaceBudget({
    taskId: paused.taskId, requestId: 'stage6-budget-extension', quoteId: budgetQuote.quote.quoteId,
    expectedRevision: paused.revision, expectedCatalogRevision: paused.llmBudget!.catalogRevision,
    expectedModelId: paused.llmBudget!.modelId, expectedBindingId: binding.bindingId,
    expectedConversationId: binding.conversationId!, expectedRequestFingerprint: binding.requestFingerprint!,
    additionalCalls: budgetQuote.quote.additionalCalls,
    additionalCostMicros: budgetQuote.quote.maxCostMicros - paused.llmBudget!.maxCostMicros,
    quoteIssuedAt: budgetQuote.quote.issuedAt, quoteExpiresAt: budgetQuote.quote.expiresAt,
  })
  assert.equal(committed.llmBudget?.maxCalls, 32)
  await value.host.close()
  const restartedHost = new AgentHost({ journal: value.journal, packages: value.packages, broker: value.broker, workspaceRoot: value.work, mediaDir: path.join(value.root, 'media') })
  t.after(() => restartedHost.close())
  await restartedHost.restore()
  const restartedTasks = new PromptChatWorkspaceTasks({
    repository: { findMessage: async () => ({ id: responseMessageId, role: 'assistant', agentTaskId: admitted.task.taskId, text: '', createdAt: Date.now() }) } as never,
    host: restartedHost,
  })
  const extended = await restartedTasks.extendBudget({ ...location, requestId: 'stage6-budget-extension', quoteId: budgetQuote.quote.quoteId })
  assert.equal(extended.resumed, true)
  assert.equal(extended.quote.maxCalls, 32)

  const completed = await waitForTask(restartedHost, admitted.task.taskId)
  assert.equal(completed.state, 'succeeded', completed.error?.message)
  assert.equal(completed.llmBudget?.maxCalls, 32)
  assert.equal(calls, 25, 'resume must issue only the next model turn, not replay the 24 completed requests')
  assert.equal(completed.receipts.filter((receipt) => receipt.tool === 'workspace.extend_budget' && receipt.status === 'succeeded').length, 1)
  assert.equal(completed.receipts.filter((receipt) => receipt.tool === 'llm.request' && receipt.status === 'succeeded').length, 25)
})

test('main workspace chat runs the real AgentHost package and returns file operations in the same task', async (t) => {
  const value = await fixture()
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })

  const estimate = await value.workspaceAgent.estimate({
    projectId: value.projectId,
    conversationId: 'conversation-1',
    modelId: model.id,
    text: 'Read input.txt and write a result file.',
    attachments: [],
  })
  assert.equal(estimate.supported, true)
  assert.equal(estimate.maxCalls, WORKSPACE_AGENT_DEFAULT_CALLS)
  assert.ok((estimate.estimatedCostUsd ?? 0) > 0)

  const admitted = await value.workspaceAgent.createTask({
    requestId: 'workspace-chat-request-1',
    projectId: value.projectId,
    conversationId: 'conversation-1',
    instruction: 'Read input.txt and write a result file.',
    modelId: model.id,
    budget: estimate,
    quoteId: estimate.quoteId,
    requestText: 'Read input.txt and write a result file.',
    attachments: [],
  })
  await value.host.start(admitted.task.taskId)
  const task = await waitForTask(value.host, admitted.task.taskId)
  assert.equal(task.state, 'succeeded', task.error?.message)
  assert.equal((value.provider as FakeWorkspaceProvider).calls, 3)
  assert.equal(task.output?.reply, 'I created output/result.txt after reading input.txt.')
  const operations = task.output?.workspaceOperations as Array<Record<string, unknown>>
  assert.deepEqual(operations.map((operation) => operation.tool), [
    'workspace.list', 'workspace.read_text', 'workspace.create_directory', 'workspace.write_text',
  ])
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'output', 'result.txt'), 'utf8'), 'workspace result')
  assert.ok(task.receipts.some((receipt) => receipt.tool === 'workspace.read_text' && receipt.status === 'succeeded'))
  assert.ok(task.receipts.some((receipt) => receipt.tool === 'workspace.write_text' && receipt.status === 'succeeded'))
})

test('stage3 Host restart resumes the enqueued provider request and writes one durable file', async (t) => {
  const provider = new RestartWorkspaceProvider()
  const value = await fixture({ provider })
  let restartedHost: AgentHost | undefined
  t.after(async () => {
    provider.release()
    if (restartedHost) await restartedHost.close().catch(() => undefined)
    await value.host.close().catch(() => undefined)
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const estimate = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'restart-conversation', modelId: model.id, text: 'Write a restart-safe file.', attachments: [] })
  const admitted = await value.workspaceAgent.createTask({
    requestId: 'workspace-restart-request', projectId: value.projectId, conversationId: 'restart-conversation',
    instruction: 'Write a restart-safe file.', modelId: model.id, budget: estimate, quoteId: estimate.quoteId,
    requestText: 'Write a restart-safe file.', attachments: [],
  })
  await value.host.start(admitted.task.taskId)
  await provider.enqueued
  // Close the original Host while submit is blocked after its durable provider
  // request ID. The same journal/provider are then used by a fresh Host.
  const closing = value.host.close()
  provider.release()
  await closing
  restartedHost = new AgentHost({ journal: value.journal, packages: value.packages, broker: value.broker, workspaceRoot: value.work, mediaDir: path.join(value.root, 'media') })
  await restartedHost.restore()
  const task = await waitForTask(restartedHost, admitted.task.taskId)
  assert.equal(task.state, 'succeeded', task.error?.message)
  assert.equal(provider.submits, 2, 'one submit for each model turn; the lost first turn must not resubmit')
  assert.equal(provider.resumes, 1, 'the enqueued first request is reconciled by provider request ID')
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'output', 'restart.txt'), 'utf8'), 'written once')
  assert.equal(task.receipts.filter((receipt) => receipt.tool === 'workspace.write_text' && receipt.status === 'succeeded').length, 1)
  assert.ok((task.recoveryCount ?? 0) >= 1)
})

test('stage6 restart reconciles the old LLM once and replans after AGENTS guidance changes', async (t) => {
  const provider = new RestartWorkspaceProvider(true)
  const value = await fixture({ provider })
  let restartedHost: AgentHost | undefined
  t.after(async () => {
    provider.release()
    if (restartedHost) await restartedHost.close().catch(() => undefined)
    await value.host.close().catch(() => undefined)
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  await fs.writeFile(path.join(value.folderRoot, 'AGENTS.md'), 'Write only files approved by the current guidance.\n', 'utf8')
  const estimate = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'guidance-restart', modelId: model.id, text: 'Plan the workspace change and write the approved result.', attachments: [] })
  const admitted = await value.workspaceAgent.createTask({
    requestId: 'workspace-guidance-restart', projectId: value.projectId, conversationId: 'guidance-restart',
    instruction: 'Plan the workspace change and write the approved result.', modelId: model.id, budget: estimate, quoteId: estimate.quoteId,
    requestText: 'Plan the workspace change and write the approved result.', attachments: [],
  })
  await value.host.start(admitted.task.taskId)
  await provider.enqueued
  await fs.writeFile(path.join(value.folderRoot, 'AGENTS.md'), 'Write only output/fresh.txt and never output/stale.txt.\n', 'utf8')
  const closing = value.host.close()
  provider.release()
  await closing
  restartedHost = new AgentHost({ journal: value.journal, packages: value.packages, broker: value.broker, workspaceRoot: value.work, mediaDir: path.join(value.root, 'media') })
  await restartedHost.restore()
  const task = await waitForTask(restartedHost, admitted.task.taskId)
  assert.equal(task.state, 'succeeded', task.error?.message)
  assert.equal(provider.resumes, 1, 'the paid in-flight response is reconciled exactly once')
  assert.equal(provider.submits, 3, 'one fresh model turn replans against the changed guidance')
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'output', 'fresh.txt'), 'utf8'), 'fresh guidance')
  await assert.rejects(fs.access(path.join(value.folderRoot, 'output', 'stale.txt')))
})

test('stage6 first visit to a nested AGENTS directory replans before applying a write', async (t) => {
  const provider = new NestedGuidanceProvider()
  const value = await fixture({ provider })
  t.after(async () => {
    await value.host.close().catch(() => undefined)
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  await fs.mkdir(path.join(value.folderRoot, 'output'))
  await fs.writeFile(path.join(value.folderRoot, 'output', 'AGENTS.md'), 'Write only output/fresh.txt.\n', 'utf8')
  const estimate = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'nested-guidance', modelId: model.id, text: 'Plan the workspace change and write the approved result.', attachments: [] })
  const admitted = await value.workspaceAgent.createTask({
    requestId: 'workspace-nested-guidance', projectId: value.projectId, conversationId: 'nested-guidance',
    instruction: 'Plan the workspace change and write the approved result.', modelId: model.id, budget: estimate, quoteId: estimate.quoteId,
    requestText: 'Plan the workspace change and write the approved result.', attachments: [],
  })
  await value.host.start(admitted.task.taskId)
  const task = await waitForTask(value.host, admitted.task.taskId)
  assert.equal(task.state, 'succeeded', task.error?.message)
  assert.equal(provider.submits, 3, 'the first nested guidance visit forces a fresh planning turn')
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'output', 'fresh.txt'), 'utf8'), 'fresh nested guidance')
  await assert.rejects(fs.access(path.join(value.folderRoot, 'output', 'stale.txt')))
})

test('stage3 rebound folder blocks package restore but still reconciles the held provider request', async (t) => {
  const provider = new RestartWorkspaceProvider()
  const value = await fixture({ provider })
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const estimate = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'rebound-recovery', modelId: model.id, text: 'Write after a rebound.', attachments: [] })
  const admitted = await value.workspaceAgent.createTask({
    requestId: 'workspace-rebound-recovery', projectId: value.projectId, conversationId: 'rebound-recovery',
    instruction: 'Write after a rebound.', modelId: model.id, budget: estimate, quoteId: estimate.quoteId,
    requestText: 'Write after a rebound.', attachments: [],
  })
  await value.host.start(admitted.task.taskId)
  await provider.enqueued
  const closing = value.host.close()
  provider.release()
  await closing
  const replacement = path.join(value.root, 'rebound-recovery-folder')
  await fs.mkdir(replacement)
  value.setPickedFolder(replacement)
  const selection = await value.folderService.browse(value.projectId)
  if (selection.cancelled) throw new Error('rebound folder selection unexpectedly cancelled')
  await value.folderService.bind(value.projectId, selection.selectionId)
  const restartedHost = new AgentHost({ journal: value.journal, packages: value.packages, broker: value.broker, workspaceRoot: value.work, mediaDir: path.join(value.root, 'media') })
  t.after(() => restartedHost.close())
  await restartedHost.restore()
  const task = await waitForTask(restartedHost, admitted.task.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error?.code, 'WORKSPACE_FOLDER_REBOUND')
  assert.equal(provider.submits, 1)
  for (let attempt = 0; attempt < 100 && provider.resumes === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(provider.resumes, 1, 'held provider work is reconciled by request ID even when package restore is blocked')
  await assert.rejects(fs.access(path.join(value.folderRoot, 'output', 'restart.txt')))
})

test('main prompt-chat command admits a real workspace task and finalizes the same assistant message', async (t) => {
  const value = await fixture()
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const chatRoot = path.join(value.root, 'prompt-chats')
  const chatRepository = new PromptChatRepository({ rootDir: chatRoot, now: Date.now, id: (() => { let n = 0; return () => `chat-${++n}` })() })
  let createdJobs = 0
  let admittedInstruction = ''
  const commands = new PromptChatCommands({
    repository: chatRepository,
    now: Date.now,
    id: (() => { let n = 100; return () => `chat-id-${++n}` })(),
    estimateTurn: async (_projectId, _conversationId, modelId) => ({
      modelId,
      inputTokens: 64,
      outputTokens: 64,
      costUsd: 0,
      requiresConfirmation: false,
      contextHealth: 'ready',
    }),
    estimateWorkspaceAgent: (_projectId, conversationId, modelId, text, attachments) => value.workspaceAgent.estimate({
      projectId: value.projectId,
      conversationId,
      modelId,
      text,
      attachments,
    }),
    resolveWorkspaceAgentQuote: (_projectId, conversationId, modelId, text, attachments, quoteId) => value.workspaceAgent.resolveQuote({
      projectId: value.projectId,
      conversationId,
      modelId,
      text,
      attachments,
      quoteId,
    }),
    getBoardMemoryEnabled: async () => false,
    getConfirmCostAboveUsd: async () => 1,
    createJob: async (descriptor) => {
      createdJobs += 1
      admittedInstruction = await prepareWorkspacePromptChatInstruction(chatRepository, {
        projectId: descriptor.projectId,
        conversationId: descriptor.conversationId,
        requestMessageId: descriptor.requestMessageId,
        modelId: descriptor.modelId,
      })
      const admitted = await value.workspaceAgent.createTask({
        requestId: descriptor.requestId,
        projectId: descriptor.projectId,
        conversationId: descriptor.conversationId,
        instruction: admittedInstruction,
        modelId: descriptor.modelId,
        budget: descriptor.workspaceAgentBudget!,
        quoteId: descriptor.workspaceAgentQuoteId!,
        requestText: descriptor.workspaceAgentRequestText ?? descriptor.prompt,
        attachments: descriptor.workspaceAgentAttachments ?? [],
        responseMessageId: descriptor.responseMessageId,
      })
      await value.host.start(admitted.task.taskId)
      return { agentTaskId: admitted.task.taskId }
    },
  })
  const created = await commands.create(value.projectId, { requestId: 'chat-create', defaultModelId: model.id })
  await chatRepository.appendMessages(value.projectId, created.conversation.id, [
    { id: 'history-user', role: 'user', text: 'Earlier ask: summarize the input file.', createdAt: Date.now(), attachments: [] },
    { id: 'history-assistant', role: 'assistant', text: '', reply: 'Earlier summary from the assistant.', status: 'done', createdAt: Date.now() + 1 },
  ])
  const quote = await value.workspaceAgent.estimate({
    projectId: value.projectId,
    conversationId: created.conversation.id,
    modelId: model.id,
    text: 'Read input.txt and write a result file.',
    attachments: [],
  })
  const turn = await commands.beginTurn(value.projectId, created.conversation.id, {
    requestId: 'chat-send-1',
    text: 'Read input.txt and write a result file.',
    attachments: [],
    projectContextEnabled: false,
    workspaceAgent: true,
    workspaceAgentQuoteId: quote.quoteId,
    confirmedCostUsd: 1,
  })
  assert.ok(turn.agentTaskId)
  assert.equal(createdJobs, 1)
  assert.match(admittedInstruction, /Earlier ask: summarize the input file/u)
  assert.match(admittedInstruction, /Read input\.txt and write a result file/u)
  assert.equal((await chatRepository.loadAll(value.projectId, created.conversation.id)).find((message) => message.id === turn.assistantMessage.id)?.agentTaskId, turn.agentTaskId)

  const task = await waitForTask(value.host, turn.agentTaskId!)
  assert.equal(task.state, 'succeeded', task.error?.message)
  const job: Job = {
    id: turn.jobId,
    kind: 'text',
    prompt: turn.userMessage.text,
    refs: [],
    model: model.id,
    status: 'done',
    createdAt: Date.now(),
    workspaceAgentTaskId: turn.agentTaskId,
    result: { text: String(task.output?.reply), workspaceOperations: task.output?.workspaceOperations as Array<Record<string, unknown>> },
    target: {
      kind: 'prompt-chat',
      projectId: value.projectId,
      conversationId: created.conversation.id,
      requestMessageId: turn.userMessage.id,
      responseMessageId: turn.assistantMessage.id,
      requestId: 'chat-send-1',
      workspaceAgentTaskId: turn.agentTaskId,
    },
  }
  const pendingMessage = await chatRepository.findMessage(value.projectId, created.conversation.id, turn.assistantMessage.id)
  await chatRepository.replaceMessage(value.projectId, created.conversation.id, {
    ...pendingMessage!, status: 'running', progressText: 'Thinking about the connected folder',
  })
  await finalizePromptChatJob(chatRepository, job)
  const messages = await chatRepository.loadAll(value.projectId, created.conversation.id)
  const assistant = messages.find((message) => message.id === turn.assistantMessage.id)
  assert.equal(assistant?.status, 'done')
  assert.equal(assistant?.progressText, undefined)
  assert.equal(assistant?.agentTaskId, turn.agentTaskId)
  assert.equal(assistant?.reply, 'I created output/result.txt after reading input.txt.')
  assert.equal(assistant?.workspaceOperations?.length, 4)
  const replay = await commands.beginTurn(value.projectId, created.conversation.id, {
    requestId: 'chat-send-1',
    text: 'Read input.txt and write a result file.',
    attachments: [],
    projectContextEnabled: false,
    workspaceAgent: true,
    workspaceAgentQuoteId: 'expired-or-restarted-quote',
    confirmedCostUsd: 1,
  })
  assert.equal(replay.jobId, turn.jobId)
  assert.equal(replay.agentTaskId, turn.agentTaskId)
  assert.equal(createdJobs, 1, 'request replay must not admit a second paid AgentHost task')
  const write = task.receipts.find(receipt => receipt.tool === 'workspace.write_text' && receipt.status === 'succeeded')!
  assert.equal(typeof write.result?.changeId, 'string')
  const changes = new PromptChatFileChanges({ repository: chatRepository, journal: value.journal, files: value.files })
  const location = { projectId: value.projectId, conversationId: created.conversation.id,
    messageId: turn.assistantMessage.id, operationId: write.operationId }
  const review = await changes.review(location)
  assert.equal(review.kind, 'created')
  assert.ok(review.diff.lines.some(line => line.kind === 'added' && line.text.includes('workspace result')))
  await changes.revert(location, 'undo', 'chat-file-undo')
  await assert.rejects(fs.access(path.join(value.folderRoot, 'output/result.txt')))
  await changes.revert(location, 'redo', 'chat-file-redo')
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'output/result.txt'), 'utf8'), 'workspace result')
  assert.equal((value.provider as FakeWorkspaceProvider).calls, 3, 'file review and rollback must not call the model')
  assert.deepEqual((await value.journal.events(task.taskId)).filter(event => event.type.startsWith('workspace.change.')).map(event => event.type), [
    'workspace.change.requested', 'workspace.change.undone', 'workspace.change.requested', 'workspace.change.restored',
  ])
})

test('workspace quote binds request text and attachments before AgentHost admission', async (t) => {
  const value = await fixture()
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const base = {
    projectId: value.projectId,
    conversationId: 'quote-bind-conversation',
    modelId: model.id,
    text: 'Read input.txt',
    attachments: [{ shapeId: 'ref-1', kind: 'text' as const, label: 'note', text: 'alpha' }],
  }
  const quote = await value.workspaceAgent.estimate(base)
  const create = (requestText: string, attachments: unknown[]) => value.workspaceAgent.createTask({
    requestId: `quote-bind-${requestText}`,
    projectId: base.projectId,
    conversationId: base.conversationId,
    instruction: base.text,
    modelId: base.modelId,
    budget: quote,
    quoteId: quote.quoteId,
    requestText,
    attachments,
  })
  await assert.rejects(create('Write input.txt', base.attachments), (error: unknown) => (
    (error as { code?: string }).code === 'WORKSPACE_AGENT_QUOTE_MISMATCH'
  ))
  await assert.rejects(create(base.text, [{ ...base.attachments[0], text: 'changed' }]), (error: unknown) => (
    (error as { code?: string }).code === 'WORKSPACE_AGENT_QUOTE_MISMATCH'
  ))
  assert.equal((await value.host.list()).length, 0, 'mismatched quotes must not create a paid task')
})

test('workspace quote rejects a model or catalog revision switch before admission', async (t) => {
  const value = await fixture()
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const request = {
    projectId: value.projectId,
    conversationId: 'quote-catalog-conversation',
    modelId: model.id,
    text: 'Read input.txt',
    attachments: [],
  }
  const catalogQuote = await value.workspaceAgent.estimate(request)
  value.catalogState.revision = 18
  await assert.rejects(value.workspaceAgent.resolveQuote({ ...request, quoteId: catalogQuote.quoteId }), (error: unknown) => (
    (error as { code?: string }).code === 'WORKSPACE_AGENT_QUOTE_STALE'
  ))
  value.catalogState.revision = 17
  const modelQuote = await value.workspaceAgent.estimate(request)
  value.catalogState.model = { ...model, id: 'other-model', name: 'Other model' }
  await assert.rejects(value.workspaceAgent.resolveQuote({ ...request, quoteId: modelQuote.quoteId }), (error: unknown) => (
    (error as { code?: string }).code === 'WORKSPACE_AGENT_QUOTE_STALE'
  ))
  assert.equal((await value.host.list()).length, 0)
})

test('workspace quote rejects folder rebind and physical replacement', async (t) => {
  const value = await fixture()
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const request = {
    projectId: value.projectId,
    conversationId: 'quote-folder-conversation',
    modelId: model.id,
    text: 'Read input.txt',
    attachments: [],
  }
  const reboundQuote = await value.workspaceAgent.estimate(request)
  const replacementRoot = path.join(value.root, 'rebound-folder')
  await fs.mkdir(replacementRoot)
  value.setPickedFolder(replacementRoot)
  const selection = await value.folderService.browse(value.projectId)
  if (selection.cancelled) throw new Error('folder selection unexpectedly cancelled')
  await value.folderService.bind(value.projectId, selection.selectionId)
  await assert.rejects(value.workspaceAgent.createTask({
    requestId: 'quote-rebind',
    projectId: value.projectId,
    conversationId: request.conversationId,
    instruction: request.text,
    modelId: request.modelId,
    budget: reboundQuote,
    quoteId: reboundQuote.quoteId,
    requestText: request.text,
    attachments: request.attachments,
  }), (error: unknown) => (error as { code?: string }).code === 'WORKSPACE_FOLDER_REBOUND')

  // Bind the original path again, then replace its inode while preserving the
  // sentinel.  The captured rootIdentity must still reject the quote.
  value.setPickedFolder(value.folderRoot)
  const originalSelection = await value.folderService.browse(value.projectId)
  if (originalSelection.cancelled) throw new Error('folder selection unexpectedly cancelled')
  await value.folderService.bind(value.projectId, originalSelection.selectionId)
  const physicalQuote = await value.workspaceAgent.estimate(request)
  const moved = path.join(value.root, 'physical-old')
  await fs.rename(value.folderRoot, moved)
  await fs.mkdir(value.folderRoot)
  await fs.copyFile(path.join(moved, '.canai-project-folder.json'), path.join(value.folderRoot, '.canai-project-folder.json'))
  await assert.rejects(value.workspaceAgent.resolveQuote({ ...request, quoteId: physicalQuote.quoteId }), (error: unknown) => (
    (error as { code?: string }).code === 'WORKSPACE_FOLDER_REBOUND'
  ))
})

test('an admitted workspace task replays by request id after its short-lived quote is gone', async (t) => {
  const value = await fixture()
  t.after(async () => {
    await value.host.close()
    value.folderService.dispose()
    await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const request = {
    projectId: value.projectId,
    conversationId: 'quote-replay-conversation',
    modelId: model.id,
    text: 'Read input.txt',
    attachments: [],
  }
  const quote = await value.workspaceAgent.estimate(request)
  const first = await value.workspaceAgent.createTask({
    requestId: 'quote-replay',
    projectId: request.projectId,
    conversationId: request.conversationId,
    instruction: request.text,
    modelId: request.modelId,
    budget: quote,
    quoteId: quote.quoteId,
    requestText: request.text,
    attachments: request.attachments,
  })
  const replay = await value.workspaceAgent.createTask({
    requestId: 'quote-replay',
    projectId: request.projectId,
    conversationId: request.conversationId,
    instruction: request.text,
    modelId: request.modelId,
    quoteId: 'expired-after-admission',
    requestText: request.text,
    attachments: request.attachments,
  })
  assert.equal(replay.task.taskId, first.task.taskId)
  assert.equal((await value.host.list()).length, 1)
})

test('stage12 main-chat package calls the linked-text broker under the admitted frozen selection', { timeout: 30000 }, async t => {
  let calls = 0
  const provider: AgentLlmProvider = {
    submit: async (_model, messages, _tokens, enqueued) => {
      const turn = calls++; await enqueued('stage12-model-' + turn, 'stage12-fixture')
      const done = messages.some(row => row.text.includes('workspace.edit_canvas_text:') && row.text.includes('"staged":true'))
      return { text: JSON.stringify(done ? { toolCalls: [], answer: 'Linked content draft ready.' } : { toolCalls: [{ tool: 'workspace.edit_canvas_text', arguments: { itemId: 'selected-text', text: 'Edited content', path: 'input.txt' } }] }), usage: { inputTokens: 200, outputTokens: 100, costMicros: 1000 } }
    }, resume: async () => { throw Error('Completed request must not be repeated') }, cancel: async () => {},
  }
  const value = await fixture({ provider, paths: true })
  t.after(async () => { await value.host.close(); value.folderService.dispose(); await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }) })
  const before = { id: 'selected-text', kind: 'text', text: 'input from the connected folder', x: 20, y: 30, w: 300, h: 120, fontSize: 21 }
  t.mock.method(value.execution!.canvas, 'capture', async () => ({ inputs: [{ itemId: before.id, artifactId: 'canvas-text-fixture', revision: 1, checksum: 'a'.repeat(64), kind: 'text', caption: 'My content', text: before.text, canvasTextSource: before }], capturedArtifacts: [], placement: { x: 400, y: 30 } }))
  const text = 'Edit this attached text card and save the same content in input.txt.', attachments = [{ kind: 'text', shapeId: before.id, text: before.text }]
  const quote = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'stage12-chat', modelId: model.id, text, attachments })
  const admitted = await value.workspaceAgent.createTask({ requestId: 'stage12-task', projectId: value.projectId, conversationId: 'stage12-chat', instruction: text, requestText: text, modelId: model.id, quoteId: quote.quoteId, attachments })
  assert.equal(admitted.task.input.workspaceStage12, true)
  await value.host.start(admitted.task.taskId)
  const task = await waitForTask(value.host, admitted.task.taskId)
  assert.equal(task.state, 'succeeded', task.error?.message)
  assert.equal(calls, 2); assert.equal(task.workspaceCanvasChanges?.length, 1)
  assert.deepEqual(task.workspaceCanvasChanges![0]!.before, before)
  assert.equal(task.workspaceCanvasChanges![0]!.after.text, 'Edited content')
  assert.equal(task.receipts.find(row => row.tool === 'workspace.edit_canvas_text')?.status, 'succeeded')
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'input.txt'), 'utf8'), before.text)
  assert.equal(await fs.readFile(path.join(task.workspaceDraft!.root, 'input.txt'), 'utf8'), 'Edited content')
})

test('stage10 main-chat Host admits versioned move/delete tools, checkpoints receipts and leaves originals intact', { timeout: 30000 }, async t => {
  let calls = 0
  const provider: AgentLlmProvider = {
    submit: async (_model, messages, tokens, enqueued) => {
      const turn = calls++; await enqueued('stage10-model-' + turn, 'stage10-fixture'); assert.equal(tokens, 4096)
      const all = messages.map(row => row.text).join('\n')
      const found = [...all.matchAll(/workspace\.inspect_path: (\{[^\n]+\})/gu)].map(row => JSON.parse(row[1]!))
      const version = (name: string) => found.find(row => row.path === name)?.version
      const toolCalls = turn === 0 ? [
        { tool: 'workspace.inspect_path', arguments: { path: 'input.txt' } },
        { tool: 'workspace.inspect_path', arguments: { path: 'delete.txt' } },
      ] : turn === 1 ? [
        { tool: 'workspace.move_path', arguments: { path: 'input.txt', targetPath: 'renamed.txt', expectedVersion: version('input.txt') } },
        { tool: 'workspace.delete_path', arguments: { path: 'delete.txt', expectedVersion: version('delete.txt') } },
      ] : turn === 2 ? [{ tool: 'workspace.delete_path', arguments: { path: 'delete.txt', expectedVersion: version('delete.txt') } }] : []
      return { text: JSON.stringify({ toolCalls, ...(turn >= 3 ? { answer: 'Stage10 private draft ready.' } : {}) }), usage: { inputTokens: 200, outputTokens: 100, costMicros: 1000 } }
    }, resume: async () => { throw new Error('Completed requests must not be repeated') }, cancel: async () => {},
  }
  const value = await fixture({ provider, paths: true })
  t.after(async () => { await value.host.close(); value.folderService.dispose(); assert.ok(value.root.startsWith(TMP_ROOT + path.sep)); await fs.rm(value.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }) })
  await fs.writeFile(path.join(value.folderRoot, 'delete.txt'), 'Remove this file only after applying')
  const instruction = 'Rename input.txt to renamed.txt and delete delete.txt in the draft.'
  const quote = await value.workspaceAgent.estimate({ projectId: value.projectId, conversationId: 'stage10-chat', modelId: model.id, text: instruction, attachments: [] })
  assert.equal(quote.pathOperations, true)
  const admitted = await value.workspaceAgent.createTask({ requestId: 'stage10-chat-task', projectId: value.projectId, conversationId: 'stage10-chat', responseMessageId: 'stage10-reply', instruction, requestText: instruction, modelId: model.id, quoteId: quote.quoteId, attachments: [] })
  assert.equal(admitted.task.input.workspaceStage10, true)
  await value.host.start(admitted.task.taskId)
  const task = await waitForTask(value.host, admitted.task.taskId)
  assert.equal(task.state, 'succeeded', task.error?.message)
  assert.equal(calls, 4); assert.equal(Object.values(task.workspaceDraft!.pathOperations!).filter(row => row.status === 'done').length, 2)
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'input.txt'), 'utf8'), 'input from the connected folder')
  assert.equal(await fs.stat(path.join(value.folderRoot, 'renamed.txt')).catch(() => null), null)
  assert.equal(await fs.readFile(path.join(value.folderRoot, 'delete.txt'), 'utf8'), 'Remove this file only after applying')
  assert.equal(await fs.readFile(path.join(task.workspaceDraft!.root, 'renamed.txt'), 'utf8'), 'input from the connected folder')
})
