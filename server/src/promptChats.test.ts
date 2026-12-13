import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'
import {
  isLegacyPromptChatDocument,
  readLegacyPromptChat,
  type PromptChatMessage,
} from './promptChats.js'
import { PromptChatRepository } from './promptChatStorage.js'
import type { PromptChatMessageV2 } from './promptChatTypes.js'

function message(index: number): PromptChatMessage {
  return {
    id: `message-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Сообщение ${index}`,
    createdAt: index,
    ...(index % 2 === 0 ? {} : { status: 'done' as const, reply: `Ответ ${index}` }),
  }
}

test('legacy parser читает неограниченную историю только для миграции', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-legacy-chat-'))
  t.after(() => fs.rm(rootDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  const document = {
    version: 1 as const,
    conversationId: 'active',
    messages: Array.from({ length: 120 }, (_, index) => message(index)),
    archives: Array.from({ length: 24 }, (_, archiveIndex) => ({
      id: `archive-${archiveIndex}`,
      title: `Архив ${archiveIndex}`,
      createdAt: archiveIndex,
      messages: [message(archiveIndex + 200)],
    })),
  }
  await fs.writeFile(
    path.join(rootDir, 'p1.json'),
    JSON.stringify({ revision: 9, document }),
  )

  const loaded = await readLegacyPromptChat('p1', rootDir)

  assert.equal(loaded?.revision, 9)
  assert.equal(loaded?.document.messages.length, 120)
  assert.equal(loaded?.document.archives?.length, 24)
  assert.equal(isLegacyPromptChatDocument(document), true)
})

test('legacy parser accepts literal data markers in message text', () => {
  const document = {
    version: 1 as const,
    conversationId: 'active',
    messages: [{ ...message(1), text: 'Explain literal data: and ;base64, tokens.' }],
  }
  assert.equal(isLegacyPromptChatDocument(document), true)
})

test('legacy parser принимает до десяти подсказок, но не одиннадцать', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-legacy-chat-'))
  t.after(() => fs.rm(rootDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  const prompts = (count: number) => Array.from({ length: count }, (_, index) => ({
    title: `Вариант ${index + 1}`,
    prompt: `Промпт ${index + 1}`,
  }))
  const document = {
    version: 1 as const,
    conversationId: 'active',
    messages: [{ ...message(1), prompts: prompts(10) }],
  }
  const file = path.join(rootDir, 'p1.json')
  await fs.writeFile(file, JSON.stringify({ revision: 1, document }))
  assert.equal((await readLegacyPromptChat('p1', rootDir))?.document.messages[0]?.prompts?.length, 10)

  await fs.writeFile(file, JSON.stringify({
    revision: 1,
    document: { ...document, messages: [{ ...message(1), prompts: prompts(11) }] },
  }))
  await assert.rejects(() => readLegacyPromptChat('p1', rootDir), /corrupted legacy-file/)
})

test('legacy parser отклоняет inline-data и не переписывает повреждённый файл', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-legacy-chat-'))
  t.after(() => fs.rm(rootDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  const unsafe = {
    version: 1 as const,
    conversationId: 'active',
    messages: [{
      ...message(1),
      attachments: [{
        shapeId: 'shape-1',
        kind: 'image' as const,
        label: 'Референс',
        src: 'data:image/png;base64,AAAA',
      }],
    }],
  }
  assert.equal(isLegacyPromptChatDocument(unsafe), false)

  const file = path.join(rootDir, 'p1.json')
  await fs.writeFile(file, '{"revision":')
  await assert.rejects(() => readLegacyPromptChat('p1', rootDir), /corrupted legacy-file/)
  assert.equal(await fs.readFile(file, 'utf8'), '{"revision":')
})

test('legacy parser rejects audio attachments without a local media source', () => {
  const document = {
    version: 1 as const,
    conversationId: 'active',
    messages: [{ ...message(1), attachments: [{ shapeId: 'audio-1', kind: 'audio' as const, label: 'Voice' }] }],
  }
  assert.equal(isLegacyPromptChatDocument(document), false)
})

test('V2 append/load сохраняет пакет из десяти промптов помощника', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-prompts-'))
  t.after(() => fs.rm(rootDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')
  const message: PromptChatMessageV2 = {
    id: 'answer-10',
    role: 'assistant',
    text: '',
    createdAt: 100,
    status: 'done',
    prompts: Array.from({ length: 10 }, (_, index) => ({
      title: `Вариант ${index + 1}`,
      prompt: `Промпт ${index + 1}`,
    })),
  }

  await repo.appendMessages('p1', conversation.id, [message])
  const loaded = await repo.loadAll('p1', conversation.id)
  assert.equal(loaded[0]?.prompts?.length, 10)

  const tooMany: PromptChatMessageV2 = {
    ...message,
    id: 'answer-11',
    prompts: Array.from({ length: 11 }, (_, index) => ({
      title: `Вариант ${index + 1}`,
      prompt: `Промпт ${index + 1}`,
    })),
  }
  await assert.rejects(
    () => repo.appendMessages('p1', conversation.id, [tooMany]),
    /invalid message format/,
  )
  assert.equal((await repo.loadAll('p1', conversation.id)).length, 1)
})

test('promptChatRouter reports workspaceAgentSupported=false and rejects workspaceAgent requests with 409', async (t) => {
  const prevMock = process.env.CANAI_MOCK
  process.env.CANAI_MOCK = '1'
  const [{ ensureProjects, createProject }, { promptChatRouter }] = await Promise.all([
    import('./projects.js'),
    import('./promptChatRoutes.js'),
  ])
  await ensureProjects()
  const project = await createProject('Prompt Chat Disabled Workspace Test')
  const app = express()
  app.use(express.json())
  app.use('/api', promptChatRouter)
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    if (prevMock === undefined) delete process.env.CANAI_MOCK
    else process.env.CANAI_MOCK = prevMock
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/api`

  const listRes = await fetch(`${base}/prompt-chats?project=${encodeURIComponent(project.id)}`)
  assert.equal(listRes.status, 200)
  const listJson = await listRes.json() as {
    workspaceAgentSupported?: boolean
    index: { activeConversationId: string }
  }
  assert.equal(listJson.workspaceAgentSupported, false)

  const estRes = await fetch(
    `${base}/prompt-chats/${encodeURIComponent(listJson.index.activeConversationId)}/estimate?project=${encodeURIComponent(project.id)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Read folder', attachments: [], workspaceAgent: true }),
    },
  )
  assert.equal(estRes.status, 409)
  assert.equal((await estRes.json()).code, 'PROMPT_CHAT_WORKSPACE_UNSUPPORTED')

  const msgRes = await fetch(
    `${base}/prompt-chats/${encodeURIComponent(listJson.index.activeConversationId)}/messages?project=${encodeURIComponent(project.id)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'pkg-refinement-rejected',
        text: 'Refine package',
        attachments: [],
        packageRefinement: { action: 'refine' },
      }),
    },
  )
  assert.equal(msgRes.status, 400)
  assert.equal((await msgRes.json()).code, 'PROMPT_CHAT_INVALID')

  for (const badCost of [-1, 'free', null]) {
    const costRes = await fetch(
      `${base}/prompt-chats/${encodeURIComponent(listJson.index.activeConversationId)}/messages?project=${encodeURIComponent(project.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: `bad-cost-${String(badCost)}`,
          text: 'Hello',
          attachments: [],
          confirmedCostUsd: badCost,
        }),
      },
    )
    assert.equal(costRes.status, 400)
    assert.deepEqual(await costRes.json(), { error: 'Invalid confirmedCostUsd' })
  }

  for (const [method, subPath] of [
    ['GET', 'commands'],
    ['POST', 'commands/run1/stop'],
    ['GET', 'file-changes/op1'],
    ['POST', 'file-changes/op1/undo'],
    ['GET', 'task-changes'],
    ['GET', 'draft'],
    ['POST', 'draft/apply'],
    ['GET', 'project-checks'],
    ['GET', 'workspace-task/stream'],
    ['POST', 'workspace-task/cancel'],
  ] as const) {
    const frozenRes = await fetch(
      `${base}/prompt-chats/${encodeURIComponent(listJson.index.activeConversationId)}/messages/msg1/${subPath}?project=${encodeURIComponent(project.id)}`,
      {
        method,
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
      },
    )
    assert.equal(frozenRes.status, 503, `${method} ${subPath} should return 503`)
    assert.equal((await frozenRes.json()).code, 'WORKSPACE_FOLDER_UNAVAILABLE')
  }
})
