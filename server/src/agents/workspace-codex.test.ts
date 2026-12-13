import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { AgentToolBroker, AgentToolError } from './tools.js'
import type { AgentJournalEvent, AgentTaskRecord } from './types.js'
import { workspaceStepAllowance, WorkspaceChatAgent, WORKSPACE_AGENT_DEFAULT_CALLS, WORKSPACE_AGENT_LONG_CALLS } from './workspace-chat.js'
import { PromptChatWorkspaceTasks, workspaceChatTaskView } from '../promptChatWorkspaceTasks.js'
import { mountPromptChatWorkspaceTaskRoutes } from '../promptChatWorkspaceTaskRoutes.js'
import { AgentHost } from './host.js'
import { AgentTaskJournal } from './journal.js'
import { AgentProtocolValidator } from './validation.js'
import { AgentPackageRegistry } from './packages.js'
import { AgentLlmBroker, AGENT_LLM_CONNECTION } from './llm-broker.js'
import { ProjectWorkspaceRepository } from '../projectWorkspace.js'
import { WorkspaceFolderService } from '../workspaceFolder.js'
import { serverRootDir } from '../config.js'
import type { CatalogModel } from '../../../packages/model-catalog/catalog.js'
import { fileURLToPath } from 'node:url'

const TMP_ROOT = path.resolve(serverRootDir, '../artifacts/.tmp')
const bundledRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'bundled')

const testModel: CatalogModel = {
  id: 'gemini',
  name: 'Codex test model',
  kind: 'text',
  endpoint: 'openrouter/router',
  lifecycle: 'active',
  defaults: { model: 'workspace/test' },
  textPricing: { inputPerMillion: 1, outputPerMillion: 1, checkedAt: '2026-11-01T00:00:00.000Z' },
  contextWindowTokens: 20_000,
}

test('AgentToolBroker serves workspace.list_models, workspace.list_board, and blocks mutations in Plan mode', async () => {
  const broker = new AgentToolBroker({ mediaDir: path.join(TMP_ROOT, 'unused-media'), workspaceRoot: path.join(TMP_ROOT, 'unused-work') })
  const planTask = {
    taskId: 'task-plan-1',
    packageId: 'canai.workspace-assistant',
    taskType: 'workspace-chat',
    state: 'running',
    revision: 1,
    projectRef: { source: 'local', id: 'missing-board-for-summary-test' },
    input: { assistantMode: 'plan', effort: 'high' },
    inputs: [{ itemId: 'item-1', kind: 'text', text: 'Brief' }],
    reviews: [],
    receipts: [],
    artifacts: [],
    canvasItems: [],
    pendingCanvasItems: [],
    createdAt: 100,
    updatedAt: 100,
  } as unknown as AgentTaskRecord

  const modelsResult = await broker.execute(planTask, 'workspace.list_models', { kind: 'image', limit: 5 })
  assert.ok(Array.isArray(modelsResult.result.models))
  assert.ok((modelsResult.result.models as unknown[]).length > 0)
  assert.ok(modelsResult.result.defaults && typeof modelsResult.result.defaults === 'object')

  const boardResult = await broker.execute(planTask, 'workspace.list_board', { limit: 10 })
  assert.equal(boardResult.result.totalCount, 0)
  assert.equal(boardResult.result.selectedCount, 1)

  const planResult = await broker.execute(planTask, 'workspace.update_plan', {
    plan: { steps: [{ id: 's1', title: 'Inspect board references', status: 'in_progress' }] },
  })
  assert.ok(planResult.result.plan)

  for (const forbidden of [
    'workspace.write_text',
    'workspace.patch_text',
    'workspace.prepare_content_package',
    'workspace.run_check',
    'canvas.create_results',
    'generation.request',
  ] as const) {
    await assert.rejects(
      broker.execute(planTask, forbidden, {}),
      (err: unknown) => err instanceof AgentToolError && err.code === 'WORKSPACE_PLAN_READ_ONLY',
    )
  }
})

test('workspaceStepAllowance respects effort levels', () => {
  assert.equal(workspaceStepAllowance('Inspect a quick caption', 'low'), WORKSPACE_AGENT_DEFAULT_CALLS)
  assert.equal(workspaceStepAllowance('Inspect a quick caption', 'high'), WORKSPACE_AGENT_LONG_CALLS)
})

test('WorkspaceChatAgent estimate and createTask preserve Plan mode and omit private write draft', async (t) => {
  await fs.mkdir(TMP_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(TMP_ROOT, 'codex-plan-agent-'))
  const dataRoot = path.join(root, 'data')
  const folderRoot = path.join(root, 'folder')
  const work = path.join(root, 'work')
  const mediaDir = path.join(root, 'media')
  await Promise.all([fs.mkdir(dataRoot), fs.mkdir(folderRoot), fs.mkdir(work), fs.mkdir(mediaDir)])
  await fs.writeFile(path.join(folderRoot, 'brief.txt'), 'Studio hero campaign brief.')

  const projectId = 'codex-plan-proj'
  const repo = new ProjectWorkspaceRepository({ dataRoot, actorId: 'codex-test', id: () => 'mat_codex' })
  await repo.create(projectId, { requestId: 'seed', title: 'Seed', kind: 'brief', format: 'markdown', text: '# Seed' })
  const folderService = new WorkspaceFolderService({
    dataRoot,
    repository: repo,
    platform: 'win32',
    picker: async () => folderRoot,
    id: () => 'sel_codex',
  })
  const sel = await folderService.browse(projectId)
  assert.equal(sel.cancelled, undefined)
  if (!sel.cancelled) await folderService.bind(projectId, sel.selectionId)

  const journal = new AgentTaskJournal(path.join(root, 'journal.json'), {
    workspaceRoot: work,
    checkpointRoot: path.join(root, 'checkpoints'),
  })
  const packages = new AgentPackageRegistry(
    new AgentProtocolValidator(path.resolve(serverRootDir, '..', 'docs', 'agents')),
    bundledRoot,
  )
  await packages.loadBundled()
  const llm = new AgentLlmBroker({
    journal,
    catalog: { models: () => [testModel], defaultModelId: () => testModel.id, view: () => ({ revision: 1 }) },
    provider: {
      submit: async () => ({ text: '{}', usage: { inputTokens: 1, outputTokens: 1, costMicros: 1 } }),
      resume: async () => ({ text: '{}', usage: { inputTokens: 1, outputTokens: 1, costMicros: 1 } }),
      cancel: async () => {},
    },
    mediaDir,
    connectionReady: () => true,
    mockMode: false,
  })
  const broker = new AgentToolBroker({ mediaDir, workspaceRoot: work, llm })
  const host = new AgentHost({
    journal,
    packages,
    broker,
    workspaceRoot: work,
    mediaDir,
  })
  t.after(async () => {
    await host.close()
    folderService.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 })
  })

  const agent = new WorkspaceChatAgent(host, folderService)
  const estimate = await agent.estimate({
    projectId,
    conversationId: 'chat-plan',
    modelId: testModel.id,
    text: 'Check brief.txt and plan the visual campaign tests.',
    attachments: [],
    assistantMode: 'plan',
    effort: 'high',
  })
  assert.equal(estimate.maxCalls, WORKSPACE_AGENT_LONG_CALLS)
  assert.equal(estimate.draftEnabled, undefined)
  assert.equal(estimate.checksEnabled, undefined)
  assert.equal(estimate.execEnabled, undefined)

  const admitted = await agent.createTask({
    requestId: 'req-plan-task-1',
    projectId,
    conversationId: 'chat-plan',
    responseMessageId: 'reply-plan-1',
    instruction: 'Plan campaign',
    requestText: 'Check brief.txt and plan the visual campaign tests.',
    modelId: testModel.id,
    budget: estimate,
    quoteId: estimate.quoteId,
    attachments: [],
    assistantMode: 'plan',
    effort: 'high',
  })
  assert.equal(admitted.task.input.assistantMode, 'plan')
  assert.equal(admitted.task.input.effort, 'high')
  assert.equal(admitted.task.input.workspaceStage9, undefined)
})

test('workspaceChatTaskView builds Codex activities, commentary, and SSE /stream pushes updates', async (t) => {
  const location = { projectId: 'proj-sse', conversationId: 'chat-sse', messageId: 'reply-sse' }
  const listeners = new Set<() => void>()
  const events: AgentJournalEvent[] = [
    {
      cursor: 1,
      taskId: 'task-sse-1',
      type: 'agent.progress',
      at: 1050,
      payload: { stageId: 'workspace-commentary-0', label: 'Reviewing board items and model list' },
    },
  ]
  const task = {
    taskId: 'task-sse-1',
    requestId: 'req-sse',
    packageId: 'canai.workspace-assistant',
    packageVersion: '1.0.0',
    taskType: 'workspace-chat',
    instruction: 'Plan',
    input: { conversationId: location.conversationId, responseMessageId: location.messageId, assistantMode: 'plan', effort: 'high' },
    inputs: [],
    workspaceId: location.projectId,
    state: 'running',
    revision: 2,
    eventCursor: 1,
    projectRef: { source: 'local', id: location.projectId },
    workspaceBinding: { projectId: location.projectId, root: 'C:/private', bindingId: 'bind-1' },
    operationIntents: {
      'op-board': { tool: 'workspace.list_board', argumentsHash: 'a'.repeat(64), createdAt: 1010 },
    },
    receipts: [
      { operationId: 'op-board', tool: 'workspace.list_board', receiptId: 'rcpt-1', status: 'succeeded', result: {}, argumentsHash: 'a'.repeat(64), createdAt: 1020 },
    ],
    reviews: [],
    decisions: [],
    artifacts: [],
    canvasItems: [],
    pendingCanvasItems: [],
    controlReceipts: {},
    llmBudget: { connectionId: 'local-fal', modelId: 'gemini', catalogRevision: 1, grantId: 'g1', currency: 'USD', pricing: { inputPerMillion: 1, outputPerMillion: 1, checkedAt: '2026-11-01T00:00:00.000Z' }, maxCalls: 4, calls: 1, maxCostMicros: 1000, reservedMicros: 0, chargedMicros: 100, overshootMicros: 0, status: 'active' },
    createdAt: 1000,
    updatedAt: 1050,
  } as unknown as AgentTaskRecord

  const initialView = workspaceChatTaskView(task, events)
  assert.equal(initialView.assistantMode, 'plan')
  assert.equal(initialView.effort, 'high')
  assert.equal(initialView.startedAt, 1000)
  assert.equal(initialView.commentary, 'Reviewing board items and model list')
  assert.equal(initialView.activities?.length, 2)
  assert.equal(initialView.activities?.[0]?.kind, 'canvas')
  assert.equal(initialView.activities?.[1]?.kind, 'commentary')

  const service = new PromptChatWorkspaceTasks({
    repository: {
      findMessage: async () => ({ id: location.messageId, role: 'assistant', agentTaskId: task.taskId, text: '', createdAt: 1000 }),
    },
    host: {
      get: async () => structuredClone(task),
      control: async () => structuredClone(task),
    },
    journal: {
      events: async () => structuredClone(events),
      subscribe: (_taskId, listener) => {
        listeners.add(listener as unknown as () => void)
        return () => listeners.delete(listener as unknown as () => void)
      },
    },
  })

  const app = express()
  mountPromptChatWorkspaceTaskRoutes(app, {
    tasks: service,
    requireProject: async () => location.projectId,
    sendError: (res, err) => { res.status(500).json({ error: String(err) }) },
  })
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const port = (server.address() as AddressInfo).port
  const response = await fetch(`http://127.0.0.1:${port}/prompt-chats/${location.conversationId}/messages/${location.messageId}/workspace-task/stream`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/u)

  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const firstChunk = await reader.read()
  const firstText = decoder.decode(firstChunk.value)
  assert.match(firstText, /"commentary":"Reviewing board items and model list"/u)

  task.state = 'succeeded'
  task.updatedAt = 2400
  for (const listener of listeners) listener()

  let combined = ''
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    combined += decoder.decode(chunk.value)
  }
  assert.match(combined, /"state":"succeeded"/u)
  assert.match(combined, /"finishedAt":2400/u)
})

test('AgentToolBroker executes workspace.list_macros in Plan mode and parseAssistantActions validates new studio actions', async () => {
  const { parseAssistantActions } = await import('../../../packages/prompt-chat/actions.js')
  const broker = new AgentToolBroker({ mediaDir: path.join(TMP_ROOT, 'unused-media'), workspaceRoot: path.join(TMP_ROOT, 'unused-work') })
  const planTask = {
    taskId: 'task-plan-macros',
    packageId: 'canai.workspace-assistant',
    taskType: 'workspace-chat',
    state: 'running',
    revision: 1,
    projectRef: { source: 'local', id: 'missing-board-for-summary-test' },
    input: { assistantMode: 'plan', effort: 'medium' },
    inputs: [],
    reviews: [],
    receipts: [],
    artifacts: [],
    canvasItems: [],
    pendingCanvasItems: [],
    createdAt: 100,
    updatedAt: 100,
  } as unknown as AgentTaskRecord

  const macroSummary = await broker.execute(planTask, 'workspace.list_macros', { scope: 'all', limit: 10 })
  assert.ok(Array.isArray(macroSummary.result.macros))
  assert.equal(typeof macroSummary.result.totalCount, 'number')

  const parsed = parseAssistantActions([
    { kind: 'compare-board', title: 'Compare shots', baselineId: 'item_base', candidateIds: ['item_var1', 'item_base', 'item_var2'] },
    { kind: 'arrange-board', title: 'Lay out grid', itemIds: ['item_1', 'item_2', 'item_3'], columns: 3, gap: 28, label: 'Round 1' },
    { kind: 'open-macro-draft', title: 'Build pipeline', name: 'Hero Upscale', scope: 'canvas', steps: [{ kind: 'image', prompt: 'Upscale product cleanly' }] },
    { kind: 'capture-video-frames', title: 'Grab keyframes', itemId: 'vid_1', timestamps: [0, 2.5, 4.9] },
    { kind: 'import-media-link', title: 'Import reference clip', url: 'https://example.com/watch?v=abc' },
    { kind: 'open-external-edit', title: 'Retouch hero', itemId: 'img_9' },
    { kind: 'import-media-link', title: 'Reject insecure link', url: 'http://example.com/nope' },
    { kind: 'capture-video-frames', title: 'Reject bad item id', itemId: '../escape', timestamps: [1] },
  ])

  assert.equal(parsed.length, 6)
  assert.equal(parsed[0]?.kind, 'compare-board')
  if (parsed[0]?.kind === 'compare-board') assert.deepEqual(parsed[0].candidateIds, ['item_var1', 'item_var2'])
  assert.equal(parsed[1]?.kind, 'arrange-board')
  assert.equal(parsed[2]?.kind, 'open-macro-draft')
  assert.equal(parsed[3]?.kind, 'capture-video-frames')
  assert.equal(parsed[4]?.kind, 'import-media-link')
  assert.equal(parsed[5]?.kind, 'open-external-edit')
})
