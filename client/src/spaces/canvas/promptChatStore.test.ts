import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError } from '../../api'
import { onToast } from './toastBus'
import type { Job } from '../../types'
import type { GenerationSink, GenerationTarget } from './generationRegistry'
import {
  boardMemoryToggleShown,
  createPromptChatStore,
  type PromptChatStoreDeps,
} from './promptChatStore'
import type {
  BeginTurnInput,
  BeginTurnResult,
  ConversationPage,
  ConversationPatch,
  PromptChatDraft,
  PromptChatEstimate,
  PromptChatIndexV2,
  PromptChatMetaV2,
  PromptChatSummary,
} from './promptChatTypes'

const emptyDraft = (): PromptChatDraft => ({
  text: '',
  attachments: [],
  selectionStart: 0,
  selectionEnd: 0,
})

function summary(id: string, updatedAt: number, attention: PromptChatSummary['attention'] = 'idle'): PromptChatSummary {
  return {
    id,
    title: `Диалог ${id}`,
    createdAt: updatedAt,
    updatedAt,
    preview: '',
    attention,
  }
}

function meta(projectId: string, id: string, modelId = 'gemini'): PromptChatMetaV2 {
  return {
    version: 2,
    revision: 0,
    id,
    projectId,
    title: `Диалог ${id}`,
    selectedModelId: modelId,
    createdAt: 1,
    updatedAt: 1,
    draft: emptyDraft(),
    activeJobIds: [],
  }
}

function page(value: PromptChatMetaV2, messages: ConversationPage['messages'] = []): ConversationPage {
  return { meta: structuredClone(value), messages: structuredClone(messages), before: null, contextHealth: 'ready' }
}

type Deferred<T> = {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((next, fail) => {
    resolve = next
    reject = fail
  })
  return { promise, resolve, reject }
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = read()
    if (value !== undefined) return value
    await Promise.resolve()
  }
  throw new Error('Timed out waiting for deferred dependency')
}

function fakeDeps() {
  const projectId = 'p1'
  let idCounter = 0
  const conversations = new Map<string, ConversationPage>()
  conversations.set('c1', page(meta(projectId, 'c1')))
  conversations.set('c2', page(meta(projectId, 'c2', 'claude')))
  let activeId = 'c1'
  let boardMemoryEnabled = true
  let trash: PromptChatSummary[] = []
  let sink: GenerationSink | null = null
  const calls: Array<{ name: string; args: unknown[] }> = []
  const tracked: Array<{ target: GenerationTarget; jobId: string }> = []
  const timers = new Map<number, () => void>()
  let timerId = 0

  function listIndex(): PromptChatIndexV2 {
    return {
      version: 2,
      revision: 1,
      activeConversationId: activeId,
      conversations: [...conversations.values()]
        .map(({ meta: item, messages }) => ({
          ...summary(item.id, item.updatedAt),
          title: item.title,
          preview: messages.at(-1)?.reply || messages.at(-1)?.text || '',
          attention: item.activeJobIds.length ? 'running' : 'idle',
        }))
        .sort((left, right) => right.updatedAt - left.updatedAt),
      hasTrash: trash.length > 0,
      boardMemoryEnabled,
    }
  }

  const deps: PromptChatStoreDeps = {
    listPromptChats: async () => {
      calls.push({ name: 'list', args: [] })
      return { index: listIndex(), boardMemoryControlSupported: true }
    },
    setPromptChatPreferences: async (_projectId, patch) => {
      calls.push({ name: 'preference', args: [structuredClone(patch)] })
      boardMemoryEnabled = patch.boardMemoryEnabled
      return { index: listIndex(), boardMemoryControlSupported: true }
    },
    createPromptChat: async (_projectId, requestId) => {
      calls.push({ name: 'create', args: [requestId] })
      const reusable = [...conversations.values()].find((item) => item.messages.length === 0 && !item.meta.draft.text)
      if (reusable) {
        activeId = reusable.meta.id
        return { conversation: structuredClone(reusable.meta) }
      }
      const id = `c${conversations.size + 1}`
      const created = meta(projectId, id)
      conversations.set(id, page(created))
      activeId = id
      return { conversation: structuredClone(created) }
    },
    loadPromptChatPage: async (_projectId, conversationId, before) => {
      calls.push({ name: 'page', args: [conversationId, before] })
      const current = conversations.get(conversationId)
      assert.ok(current)
      return structuredClone(current)
    },
    patchPromptChat: async (_projectId, conversationId, requestId, patch: ConversationPatch) => {
      calls.push({ name: 'patch', args: [conversationId, requestId, structuredClone(patch)] })
      const current = conversations.get(conversationId)
      assert.ok(current)
      current.meta = {
        ...current.meta,
        ...structuredClone(patch),
        revision: current.meta.revision + 1,
        updatedAt: current.meta.updatedAt + 1,
      }
      return { meta: structuredClone(current.meta) }
    },
    activatePromptChat: async (_projectId, conversationId, requestId) => {
      calls.push({ name: 'activate', args: [conversationId, requestId] })
      activeId = conversationId
      const current = conversations.get(conversationId)
      assert.ok(current)
      const lastDone = [...current.messages].reverse().find((message) => (
        message.role === 'assistant' && message.status === 'done'
      ))
      if (lastDone) current.meta.lastReadAssistantMessageId = lastDone.id
      return { meta: structuredClone(current.meta) }
    },
    estimatePromptChatMessage: async (_projectId, conversationId, text, attachments, boardMemoryEnabled) => {
      calls.push({ name: 'estimate', args: [conversationId, text, structuredClone(attachments), boardMemoryEnabled] })
      return {
        modelId: conversations.get(conversationId)!.meta.selectedModelId,
        inputTokens: 100,
        outputTokens: 200,
        costUsd: 0.02,
        requiresConfirmation: false,
        contextHealth: 'ready',
        boardMemoryEnabled,
      }
    },
    sendPromptChatMessage: async (_projectId, conversationId, input: BeginTurnInput) => {
      calls.push({ name: 'send', args: [conversationId, structuredClone(input)] })
      const current = conversations.get(conversationId)
      assert.ok(current)
      const jobId = `job-${++idCounter}`
      const userMessage = {
        id: `user-${idCounter}`,
        role: 'user' as const,
        text: input.text,
        createdAt: 10 + idCounter,
        attachments: structuredClone(input.attachments),
      }
      const assistantMessage = {
        id: `assistant-${idCounter}`,
        role: 'assistant' as const,
        text: '',
        createdAt: 11 + idCounter,
        status: 'queued' as const,
        jobId,
        requestMessageId: userMessage.id,
        modelId: current.meta.selectedModelId,
      }
      current.messages.push(userMessage, assistantMessage)
      current.meta.activeJobIds = [jobId]
      return {
        revision: ++current.meta.revision,
        jobId,
        userMessage,
        assistantMessage,
        modelId: current.meta.selectedModelId,
      } satisfies BeginTurnResult
    },
    recordPromptChatMessage: async (_projectId, conversationId, input) => {
      calls.push({ name: 'record', args: [conversationId, structuredClone(input)] })
      const current = conversations.get(conversationId)
      assert.ok(current)
      const userMessage = {
        id: `record-${++idCounter}`,
        role: 'user' as const,
        text: input.text,
        createdAt: 10 + idCounter,
        attachments: structuredClone(input.attachments),
      }
      current.messages.push(userMessage)
      current.meta = {
        ...current.meta,
        revision: current.meta.revision + 1,
        updatedAt: userMessage.createdAt,
        draft: emptyDraft(),
      }
      return { userMessage, meta: structuredClone(current.meta) }
    },
    appendPromptChatHistoryMessages: async (_projectId, conversationId, input) => {
      calls.push({ name: 'append-history', args: [conversationId, structuredClone(input)] })
      const current = conversations.get(conversationId)
      assert.ok(current)
      const messages = input.messages.map((message) => ({
        id: `history-${++idCounter}`,
        role: message.role,
        text: message.text,
        createdAt: 10 + idCounter,
        ...(message.role === 'assistant' ? { reply: message.reply } : {}),
      }))
      current.messages.push(...messages)
      current.meta = {
        ...current.meta,
        revision: current.meta.revision + 1,
        updatedAt: messages.at(-1)?.createdAt ?? current.meta.updatedAt,
      }
      return { messages: structuredClone(messages), meta: structuredClone(current.meta) }
    },
    rebuildPromptChatContext: async (_projectId, conversationId) => {
      calls.push({ name: 'rebuild-context', args: [conversationId] })
      const current = conversations.get(conversationId)
      assert.ok(current)
      current.contextHealth = 'ready'
      return { status: 'queued' }
    },
    trashPromptChat: async (_projectId, conversationId, requestId) => {
      calls.push({ name: 'trash', args: [conversationId, requestId] })
      const current = conversations.get(conversationId)
      assert.ok(current)
      trash.unshift(summary(conversationId, current.meta.updatedAt))
      conversations.delete(conversationId)
      activeId = conversations.keys().next().value ?? ''
      return { ok: true }
    },
    listPromptChatTrash: async () => ({ conversations: structuredClone(trash) }),
    restorePromptChat: async (_projectId, conversationId, requestId) => {
      calls.push({ name: 'restore', args: [conversationId, requestId] })
      const restored = meta(projectId, conversationId)
      conversations.set(conversationId, page(restored))
      trash = trash.filter((item) => item.id !== conversationId)
      activeId = conversationId
      return { conversation: structuredClone(restored) }
    },
    deletePromptChatPermanent: async (_projectId, conversationId, requestId) => {
      calls.push({ name: 'permanent', args: [conversationId, requestId] })
      trash = trash.filter((item) => item.id !== conversationId)
      return { ok: true }
    },
    cancelGeneration: async (jobId) => {
      calls.push({ name: 'cancel', args: [jobId] })
    },
    trackGeneration: (target, jobId) => {
      tracked.push({ target, jobId })
    },
    registerSink: (_projectId, nextSink) => {
      sink = nextSink
      return () => {
        if (sink === nextSink) sink = null
      }
    },
    confirmCost: async () => true,
    schedule: (callback) => {
      const id = ++timerId
      timers.set(id, callback)
      return id
    },
    unschedule: (id) => {
      timers.delete(id as number)
    },
    id: () => `request-${++idCounter}`,
  }

  return {
    deps,
    calls,
    tracked,
    conversations,
    listIndex,
    get sink() {
      return sink
    },
    async flushTimers() {
      const pending = [...timers.values()]
      timers.clear()
      for (const callback of pending) {
        callback()
        await Promise.resolve()
      }
      await Promise.resolve()
    },
    async deliver(job: Job, target: GenerationTarget) {
      assert.ok(sink)
      await sink(job, target)
      await Promise.resolve()
    },
  }
}

test('file tasks quote a bounded run without preparing the full folder and freeze the mode in send', async () => {
  const fake = fakeDeps()
  const list = fake.deps.listPromptChats
  fake.deps.listPromptChats = async id => ({ ...await list(id), projectContextSupported: true, workspaceAgentSupported: true })
  let confirmations = 0
  fake.deps.estimatePromptChatMessage = async (_p, _c, _text, _refs, _memory, context, _projectMemory, _generation, workspace) => {
    assert.equal(context, false)
    assert.equal(workspace, true)
    return { modelId: 'gemini', inputTokens: 100, outputTokens: 200, costUsd: .08,
      requiresConfirmation: true, contextHealth: 'ready',
      workspaceAgent: { supported: true, maxCalls: 4, estimatedCostUsd: .08, quoteId: 'workspace-quote-1' } }
  }
  fake.deps.confirmCost = async quote => { confirmations++; assert.equal(quote.workspaceAgent?.maxCalls, 4); return true }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  assert.equal(store.getSnapshot('p1').workspaceAgentSupported, true)
  await store.send('p1', 'Read brief.md and save summary.md', [], undefined,
    { kind: 'image', modelId: 'nano-banana-pro', params: {} } as BeginTurnInput['generationTarget'], true)
  const input = fake.calls.find(call => call.name === 'send')?.args[1] as BeginTurnInput
  assert.equal(input.workspaceAgent, true)
  assert.equal(input.confirmedCostUsd, .08)
  assert.equal(input.workspaceAgentQuoteId, 'workspace-quote-1')
  assert.equal(input.projectContextEnabled, undefined)
  assert.equal(input.generationTarget, undefined)
  assert.equal(input.contextHash, undefined)
  assert.equal(confirmations, 1)
})

test('retry quotes and resends a failed Plan turn with its original effort', async () => {
  const fake = fakeDeps()
  fake.conversations.get('c1')!.messages.push(
    { id: 'u', role: 'user', text: 'Generate an image from this scenario', createdAt: 1, workspaceAgent: true, assistantMode: 'plan', effort: 'high' },
    { id: 'a', role: 'assistant', text: '', status: 'error', requestMessageId: 'u', createdAt: 2 },
  )
  fake.deps.estimatePromptChatMessage = async (...args) => {
    assert.deepEqual(args.slice(-2), ['plan', 'high'])
    return { modelId: 'gemini', inputTokens: 10, outputTokens: 20, costUsd: .02, requiresConfirmation: true, contextHealth: 'ready',
      workspaceAgent: { supported: true, maxCalls: 4, estimatedCostUsd: .02, quoteId: 'retry-plan' } }
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.retry('p1', 'a')
  const input = fake.calls.find(call => call.name === 'send')?.args[1] as BeginTurnInput
  assert.equal(input.assistantMode, 'plan')
  assert.equal(input.effort, 'high')
  assert.equal(input.generationTarget, undefined)
})

test('normal media Plan keeps its target metadata for later explicit execution', async () => {
  const fake = fakeDeps()
  const target = { kind: 'video' as const, modelId: 'video-model', params: { duration: 5, sound: false } }
  const attachments = [{ shapeId: 'first', kind: 'image' as const, label: 'first', src: '/media/first.png' }]
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.send('p1', 'Plan a video from these frames', attachments, undefined, target, false, undefined, 'plan', 'high')
  const input = fake.calls.find(call => call.name === 'send')?.args[1] as BeginTurnInput
  assert.equal(input.assistantMode, 'plan')
  assert.deepEqual(input.generationTarget, target)
  assert.deepEqual(input.attachments, attachments)
})

test('same-task follow-up spends the approved residue without asking again and keeps the scenario target', async () => {
  const fake = fakeDeps()
  let estimates = 0, confirmations = 0
  const target = { kind: 'video' as const, modelId: 'scenario-video', params: { duration: 5 } }
  fake.deps.estimatePromptChatMessage = async (_p, _c, text, _refs, _memory, _context, _projectMemory, generationTarget) => {
    estimates++
    if (text === 'генери по сценарию') assert.deepEqual(generationTarget, target)
    return { modelId: 'gemini', inputTokens: 100, outputTokens: 200, costUsd: .08, requiresConfirmation: estimates !== 2, contextHealth: 'ready',
      workspaceAgent: { supported: true, maxCalls: estimates === 2 ? 2 : 4, estimatedCostUsd: .08, quoteId: `quote-${estimates}`,
        ...(estimates === 2 ? { continuation: { approved: true, taskId: 'same-task', lineageId: 'same-task', remainingCalls: 2, remainingCostMicros: 80000 } } : {}),
      } }
  }
  fake.deps.confirmCost = async () => { confirmations++; return true }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.send('p1', 'Read the scenario', [], undefined, undefined, true)
  await store.send('p1', 'генери по сценарию', [], undefined, target, true)
  assert.equal(confirmations, 1, 'the approved continuation must not open another budget dialog')
  const sends = fake.calls.filter(call => call.name === 'send').map(call => call.args[1] as BeginTurnInput)
  assert.equal(sends[1].confirmedCostUsd, undefined)
  assert.equal(sends[1].workspaceAgentQuoteId, 'quote-2')
  assert.deepEqual(sends[1].generationTarget, target)
  await store.send('p1', 'Continue after budget exhaustion', [], undefined, undefined, true)
  assert.equal(confirmations, 2, 'a fresh allowance still requires confirmation')
})

test('declining a file task estimate does not send or lose the draft', async () => {
  const fake = fakeDeps()
  fake.deps.estimatePromptChatMessage = async () => ({
    modelId: 'gemini', inputTokens: 100, outputTokens: 200, costUsd: .08,
    requiresConfirmation: true, contextHealth: 'ready',
    workspaceAgent: { supported: true, maxCalls: 4, estimatedCostUsd: .08, quoteId: 'workspace-quote-cancel' },
  })
  fake.deps.confirmCost = async () => false
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.patchDraft('p1', { ...emptyDraft(), text: 'Save my text' })
  await assert.rejects(store.send('p1', 'Save my text', [], undefined, undefined, true), /cancelled/)
  assert.equal(fake.calls.some(call => call.name === 'send'), false)
  assert.equal(store.getSnapshot('p1').active?.meta.draft.text, 'Save my text')
})

test('agent progress refresh preserves a locally edited draft', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.patchDraft('p1', { ...emptyDraft(), text: 'Next message still being typed' })
  fake.conversations.get('c1')!.messages.push({
    id: 'agent-progress', role: 'assistant', text: '', createdAt: 2,
    status: 'running', workspaceAgent: true, agentTaskId: 'task-1', progressText: 'Reading brief.md',
  })
  await store.refreshConversation('p1', 'c1', true)
  assert.equal(store.getSnapshot('p1').active?.meta.draft.text, 'Next message still being typed')
  assert.equal(store.getSnapshot('p1').active?.messages.at(-1)?.progressText, 'Reading brief.md')
})

test('file task Stop waits for the Host acknowledgement and retains completed operation rows', async () => {
  const fake = fakeDeps()
  fake.conversations.get('c1')!.messages.push({
    id: 'file-running', role: 'assistant', text: '', createdAt: 1, status: 'running',
    jobId: 'file-job', agentTaskId: 'file-task', workspaceAgent: true,
  })
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  store.cancel('p1', 'file-running')
  let message = store.getSnapshot('p1').active?.messages.find(row => row.id === 'file-running')
  assert.equal(message?.status, 'running')
  assert.equal(message?.progressText, 'Stopping…')
  Object.assign(fake.conversations.get('c1')!.messages[0], {
    status: 'cancelled', workspaceOperations: [{ operationId: 'write-1', tool: 'workspace.write_text', path: 'saved.md', status: 'done' }],
  })
  await store.refreshConversation('p1', 'c1', true)
  message = store.getSnapshot('p1').active?.messages.find(row => row.id === 'file-running')
  assert.equal(message?.status, 'cancelled')
  assert.equal(message?.workspaceOperations?.[0]?.path, 'saved.md')
})

test('project context capability prepares sources once and freezes the hash for sending', async () => {
  const fake = fakeDeps()
  const original = fake.deps.listPromptChats
  fake.deps.listPromptChats = async id => ({ ...await original(id), projectContextSupported: true })
  const hash = 'a'.repeat(64)
  let prepared = 0
  fake.deps.estimatePromptChatMessage = async (_p, _c, text, attachments, boardMemoryEnabled, projectContextEnabled) => {
    prepared++
    assert.equal(text, 'Help')
    assert.deepEqual(attachments, [])
    assert.equal(boardMemoryEnabled, true)
    assert.equal(projectContextEnabled, true)
    return { modelId: 'gemini', inputTokens: 100, outputTokens: 4096, costUsd: 0, requiresConfirmation: false, contextHealth: 'ready', contextHash: hash, contextSources: [] }
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.send('p1', ' Help ', [])
  assert.equal(prepared, 1)
  const sent = fake.calls.find(call => call.name === 'send')
  assert.ok(sent)
  const input = sent.args.find(value => value && typeof value === 'object' && 'requestId' in value) as BeginTurnInput
  assert.equal(input.projectContextEnabled, true)
  assert.equal(input.contextHash, hash)
})

test('failed source preparation preserves the draft and never submits an unpriced fallback', async () => {
  const fake = fakeDeps()
  const original = fake.deps.listPromptChats
  fake.deps.listPromptChats = async id => ({ ...await original(id), projectContextSupported: true })
  fake.deps.estimatePromptChatMessage = async () => { throw new Error('source unavailable') }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await assert.rejects(store.send('p1', 'Help', []), /source unavailable/)
  assert.equal(fake.calls.some(call => call.name === 'send'), false)
})

test('переключатель памяти доски сохраняется в индексе и замораживает false для оценки и отправки', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  assert.equal(store.getSnapshot('p1').boardMemoryControlSupported, true)
  await store.setBoardMemoryEnabled('p1', false)
  assert.equal(store.getSnapshot('p1').boardMemoryEnabled, false)
  assert.deepEqual(fake.calls.find((call) => call.name === 'preference')?.args[0], { boardMemoryEnabled: false })
  const reloaded = createPromptChatStore(fake.deps)
  await reloaded.loadProject('p1')
  assert.equal(reloaded.getSnapshot('p1').boardMemoryEnabled, false, 'значение приходит из индекса после reload')

  await store.estimate('p1', 'Проверь', [])
  await store.send('p1', 'Сделай', [])
  const estimate = fake.calls.find((call) => call.name === 'estimate')
  const send = fake.calls.find((call) => call.name === 'send')
  assert.equal(estimate?.args[3], false)
  assert.equal((send?.args[1] as BeginTurnInput).boardMemoryEnabled, false)
})

test('сохранение памяти доски блокирует отправку до ответа сервера и откатывает после сбоя', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  let release!: () => void
  const waiting = new Promise<void>((resolve) => { release = resolve })
  const originalSet = fake.deps.setPromptChatPreferences!
  fake.deps.setPromptChatPreferences = async (...args) => {
    await waiting
    return originalSet(...args)
  }

  const saving = store.setBoardMemoryEnabled('p1', false)
  await Promise.resolve()
  assert.equal(store.getSnapshot('p1').boardMemorySaving, true)
  const sending = store.send('p1', 'Не отправляй пока сохраняется', [])
  await Promise.resolve()
  assert.equal(fake.calls.filter((call) => call.name === 'send').length, 0)
  release()
  await Promise.all([saving, sending])
  assert.equal((fake.calls.find((call) => call.name === 'send')?.args[1] as BeginTurnInput).boardMemoryEnabled, false)

  fake.deps.setPromptChatPreferences = async (...args) => {
    // The PATCH reached the server, but its response was lost. Reloading the
    // index must win over the optimistic value/error path.
    await originalSet(...args)
    throw new Error('Ответ потерян')
  }
  await assert.rejects(() => store.setBoardMemoryEnabled('p1', true), /Ответ потерян/u)
  assert.equal(store.getSnapshot('p1').boardMemoryEnabled, true, 'после потерянного ответа берём durable index')
  assert.equal(store.getSnapshot('p1').boardMemorySaving, false)
})

test('обычная отправка закрепляет исходный диалог во время ожидания памяти доски', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  let release!: () => void
  const waiting = new Promise<void>((resolve) => { release = resolve })
  const originalSet = fake.deps.setPromptChatPreferences!
  fake.deps.setPromptChatPreferences = async (...args) => {
    await waiting
    return originalSet(...args)
  }

  const saving = store.setBoardMemoryEnabled('p1', false)
  await Promise.resolve()
  const sending = store.send('p1', 'Закреплённый вопрос', [])
  await store.selectConversation('p1', 'c2')
  release()
  await Promise.all([saving, sending])

  const send = fake.calls.find((call) => call.name === 'send')
  assert.equal(send?.args[0], 'c1', 'смена активного диалога не должна перенаправить уже начатый вопрос')
})

test('адресная отправка отказывается, если закреплённый диалог удалили', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.trash('p1', 'c1')

  await assert.rejects(
    () => store.sendToConversation('p1', 'c1', 'Не отправляй', []),
    /selected chat is no longer available/u,
  )
  assert.equal(fake.calls.filter((call) => call.name === 'send').length, 0)
})

test('старый local server без capability leaves the switch unsupported while requests stay enabled', async () => {
  const fake = fakeDeps()
  fake.deps.listPromptChats = async () => ({ index: { ...fake.listIndex(), boardMemoryEnabled: false } })
  const store = createPromptChatStore(fake.deps)
  await assert.rejects(() => store.setBoardMemoryEnabled('p1', false), /does not support board memory switch/u)
  await store.loadProject('p1')
  const snapshot = store.getSnapshot('p1')
  assert.equal(snapshot.boardMemoryControlSupported, false)
  assert.equal(snapshot.boardMemoryEnabled, true, 'unsupported envelope cannot turn memory off')
  await store.send('p1', 'Legacy request', [])
  assert.equal((fake.calls.find((call) => call.name === 'send')?.args[1] as BeginTurnInput).boardMemoryEnabled, true)
})

test('ошибка pending save отменяет ожидающие estimate и send', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  let rejectSave!: (error: Error) => void
  fake.deps.setPromptChatPreferences = () => new Promise((_, reject) => { rejectSave = reject })

  const saving = store.setBoardMemoryEnabled('p1', false)
  for (let attempt = 0; attempt < 4 && !rejectSave; attempt += 1) await Promise.resolve()
  assert.equal(typeof rejectSave, 'function')
  const estimating = store.estimate('p1', 'Проверь', [])
  const sending = store.send('p1', 'Не отправляй', [])
  rejectSave(new Error('Сервер недоступен'))
  await assert.rejects(saving, /Сервер недоступен/u)
  await assert.rejects(estimating, /Сервер недоступен/u)
  await assert.rejects(sending, /Сервер недоступен/u)
  assert.equal(fake.calls.filter((call) => call.name === 'estimate').length, 0)
  assert.equal(fake.calls.filter((call) => call.name === 'send').length, 0)
  assert.equal(store.getSnapshot('p1').boardMemoryEnabled, true)
})

test('переключает диалоги и сохраняет независимые модель и черновик', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  await store.patchDraft('p1', {
    text: 'Первый',
    attachments: [],
    selectionStart: 6,
    selectionEnd: 6,
  })
  await fake.flushTimers()
  await store.selectConversation('p1', 'c2')
  await store.setModel('p1', 'qwen')
  await store.patchDraft('p1', {
    text: 'Второй',
    attachments: [],
    selectionStart: 6,
    selectionEnd: 6,
  })
  await fake.flushTimers()
  await store.selectConversation('p1', 'c1')

  assert.equal(store.getSnapshot('p1').active?.meta.draft.text, 'Первый')
  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'gemini')
  await store.selectConversation('p1', 'c2')
  assert.equal(store.getSnapshot('p1').active?.meta.draft.text, 'Второй')
  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'qwen')
})

test('последний выбор чата побеждает, а activate-запросы идут по порядку', async () => {
  const fake = fakeDeps()
  const originalActivate = fake.deps.activatePromptChat
  const pending = new Map<string, Deferred<{ meta: PromptChatMetaV2 }>>()
  let activationCalls = 0
  fake.deps.activatePromptChat = async (projectId, conversationId, requestId) => {
    // The initial project load activates c1. Subsequent user selections are
    // held to prove that B waits for the older A mutation on the server.
    if (activationCalls++ === 0) return originalActivate(projectId, conversationId, requestId)
    const wait = deferred<{ meta: PromptChatMetaV2 }>()
    pending.set(conversationId, wait)
    return wait.promise
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const first = store.selectConversation('p1', 'c1')
  const firstActivation = await waitFor(() => pending.get('c1'))
  const second = store.selectConversation('p1', 'c2')
  await Promise.resolve()
  assert.equal(pending.has('c2'), false, 'the second server mutation waits for the first')

  firstActivation.resolve({ meta: structuredClone(fake.conversations.get('c1')!.meta) })
  const secondActivation = await waitFor(() => pending.get('c2'))
  secondActivation.resolve({ meta: structuredClone(fake.conversations.get('c2')!.meta) })
  await Promise.all([first, second])

  assert.equal(store.getSnapshot('p1').activeId, 'c2')
  assert.equal(store.getSnapshot('p1').active?.meta.id, 'c2')
})

test('после последовательной активации перезагрузка видит последний выбранный чат на сервере', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const originalActivate = fake.deps.activatePromptChat
  const gate = deferred<void>()
  let holdFirst = true
  const activationIds: string[] = []
  fake.deps.activatePromptChat = async (projectId, conversationId, requestId) => {
    activationIds.push(conversationId)
    if (conversationId === 'c1' && holdFirst) {
      holdFirst = false
      await gate.promise
    }
    return originalActivate(projectId, conversationId, requestId)
  }

  const first = store.selectConversation('p1', 'c1')
  await waitFor(() => activationIds.includes('c1') ? true : undefined)
  const second = store.selectConversation('p1', 'c2')
  await Promise.resolve()
  assert.equal(activationIds.includes('c2'), false, 'new activation waits for the older server mutation')

  gate.resolve()
  await waitFor(() => activationIds.includes('c2') ? true : undefined)
  await Promise.all([first, second])

  const reloaded = createPromptChatStore(fake.deps)
  await reloaded.loadProject('p1')
  assert.equal(reloaded.getSnapshot('p1').activeId, 'c2')
})

test('устаревшая ошибка выбора не затирает новый чат и не выставляет ошибку', async () => {
  const fake = fakeDeps()
  const originalActivate = fake.deps.activatePromptChat
  const pending = new Map<string, Deferred<{ meta: PromptChatMetaV2 }>>()
  let activationCalls = 0
  fake.deps.activatePromptChat = async (projectId, conversationId, requestId) => {
    if (activationCalls++ === 0) return originalActivate(projectId, conversationId, requestId)
    const wait = deferred<{ meta: PromptChatMetaV2 }>()
    pending.set(conversationId, wait)
    return wait.promise
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const stale = store.selectConversation('p1', 'c1')
  const staleActivation = await waitFor(() => pending.get('c1'))
  const current = store.selectConversation('p1', 'c2')
  staleActivation.reject(new Error('old selection failed'))
  const currentActivation = await waitFor(() => pending.get('c2'))
  currentActivation.resolve({ meta: structuredClone(fake.conversations.get('c2')!.meta) })
  await Promise.all([stale, current])

  const snapshot = store.getSnapshot('p1')
  assert.equal(snapshot.activeId, 'c2')
  assert.equal(snapshot.localError, undefined)
})

test('устаревшие ответы загрузки страниц не перетирают последний выбор', async () => {
  const fake = fakeDeps()
  // Keep c1/c2 in the list but make the initial active chat a third page, so
  // both user selections have to await their own deferred page response.
  fake.conversations.set('c3', page(meta('p1', 'c3')))
  const originalList = fake.deps.listPromptChats
  fake.deps.listPromptChats = async projectId => ({
    ...await originalList(projectId),
    index: { ...fake.listIndex(), activeConversationId: 'c3' },
  })
  const pageLoads = new Map<string, Deferred<ConversationPage>>()
  const originalLoad = fake.deps.loadPromptChatPage
  fake.deps.loadPromptChatPage = async (projectId, conversationId, before) => {
    if (conversationId === 'c1' || conversationId === 'c2') {
      const wait = deferred<ConversationPage>()
      pageLoads.set(conversationId, wait)
      return wait.promise
    }
    return originalLoad(projectId, conversationId, before)
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const stale = store.selectConversation('p1', 'c1')
  const current = store.selectConversation('p1', 'c2')
  const currentPage = await waitFor(() => pageLoads.get('c2'))
  const stalePage = await waitFor(() => pageLoads.get('c1'))
  currentPage.resolve(structuredClone(fake.conversations.get('c2')!))
  await current
  stalePage.resolve(structuredClone(fake.conversations.get('c1')!))
  await stale

  assert.equal(store.getSnapshot('p1').activeId, 'c2')
  assert.equal(store.getSnapshot('p1').active?.meta.id, 'c2')
})

test('выбор, сделанный во время первой загрузки, ждёт список и становится активным', async () => {
  const fake = fakeDeps()
  const originalList = fake.deps.listPromptChats
  const listResponse = deferred<Awaited<ReturnType<PromptChatStoreDeps['listPromptChats']>>>()
  fake.deps.listPromptChats = async () => listResponse.promise
  const store = createPromptChatStore(fake.deps)
  const loading = store.loadProject('p1')
  const selected = store.selectConversation('p1', 'c2')
  await Promise.resolve()
  listResponse.resolve(await originalList('p1'))
  await Promise.all([loading, selected])

  assert.equal(store.getSnapshot('p1').activeId, 'c2')
})

test('позднее создание чата не возвращает активность поверх более нового выбора', async () => {
  const fake = fakeDeps()
  const pending = deferred<Awaited<ReturnType<PromptChatStoreDeps['createPromptChat']>>>()
  fake.deps.createPromptChat = async () => pending.promise
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const creating = store.createConversation('p1')
  await Promise.resolve()
  const selected = store.selectConversation('p1', 'c2')

  const created = meta('p1', 'c3')
  fake.conversations.set('c3', page(created))
  // Resolve the delayed create only after the newer selection was requested.
  pending.resolve({ conversation: structuredClone(created) })
  await Promise.all([creating, selected])

  assert.equal(store.getSnapshot('p1').activeId, 'c2')
  assert.equal(store.getSnapshot('p1').active?.meta.id, 'c2')
  assert.ok(fake.conversations.has('c3'))
})

test('принудительная загрузка не отменяет создание нового чата', async () => {
  const fake = fakeDeps()
  const originalCreate = fake.deps.createPromptChat
  const createStarted = deferred<void>()
  const createResponse = deferred<void>()
  fake.deps.createPromptChat = async (projectId, requestId) => {
    createStarted.resolve()
    await createResponse.promise
    return originalCreate(projectId, requestId)
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  fake.conversations.get('c1')!.messages.push({ id: 'seed', role: 'user', text: 'seed', createdAt: 2 })
  fake.conversations.get('c2')!.messages.push({ id: 'seed-2', role: 'user', text: 'seed', createdAt: 2 })

  const creating = store.createConversation('p1')
  await createStarted.promise
  const reloading = store.loadProject('p1', true)
  await waitFor(() => fake.calls.filter(call => call.name === 'page').length >= 2 ? true : undefined)

  createResponse.resolve()
  await Promise.all([creating, reloading])

  assert.equal(store.getSnapshot('p1').activeId, 'c3')
  assert.ok(store.getSnapshot('p1').list.some(item => item.id === 'c3'))
  assert.equal(fake.listIndex().activeConversationId, 'c3')
})

test('устаревшая загрузка не возвращает queued после локальной доставки done', async () => {
  const fake = fakeDeps()
  const jobId = 'job-reload'
  const messageId = 'assistant-reload'
  const serverPage = fake.conversations.get('c1')!
  serverPage.meta.activeJobIds = [jobId]
  serverPage.messages = [{
    id: messageId,
    role: 'assistant',
    text: '',
    createdAt: 2,
    status: 'queued',
    jobId,
  }]
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const stalePage = structuredClone(fake.conversations.get('c1')!)
  const staleResponse = deferred<ConversationPage>()
  const originalLoad = fake.deps.loadPromptChatPage
  const reloadStarted = deferred<void>()
  let holdReload = true
  fake.deps.loadPromptChatPage = async (projectId, conversationId, before) => {
    if (holdReload && conversationId === 'c1' && before === undefined) {
      holdReload = false
      reloadStarted.resolve()
      return staleResponse.promise
    }
    return originalLoad(projectId, conversationId, before)
  }

  const reloading = store.loadProject('p1', true)
  await reloadStarted.promise

  const current = fake.conversations.get('c1')!
  current.meta.activeJobIds = []
  current.messages = [{ ...current.messages[0], status: 'done', reply: 'Готово' }]
  const target = fake.tracked.find(item => item.jobId === jobId)?.target
  assert.ok(target)
  await fake.deliver({ id: jobId, kind: 'text', prompt: '', status: 'done' }, target)
  assert.equal(store.getSnapshot('p1').active?.messages[0]?.status, 'done')
  assert.deepEqual(store.getSnapshot('p1').active?.meta.activeJobIds, [])

  staleResponse.resolve(stalePage)
  await reloading
  assert.equal(store.getSnapshot('p1').active?.messages[0]?.status, 'done')
  assert.equal(store.getSnapshot('p1').active?.messages[0]?.reply, 'Готово')
  assert.deepEqual(store.getSnapshot('p1').active?.meta.activeJobIds, [])
})

test('свежие серверные изменения применяются, если локальной правки не было', async () => {
  const fake = fakeDeps()
  const serverPage = fake.conversations.get('c1')!
  const jobId = 'job-fresh'
  serverPage.meta.activeJobIds = [jobId]
  serverPage.messages = [{
    id: 'assistant-fresh',
    role: 'assistant',
    text: '',
    createdAt: 2,
    status: 'queued',
    jobId,
  }]
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const freshResponse = deferred<ConversationPage>()
  const originalLoad = fake.deps.loadPromptChatPage
  const refreshStarted = deferred<void>()
  let holdRefresh = true
  fake.deps.loadPromptChatPage = async (projectId, conversationId, before) => {
    if (holdRefresh && conversationId === 'c1' && before === undefined) {
      holdRefresh = false
      refreshStarted.resolve()
      return freshResponse.promise
    }
    return originalLoad(projectId, conversationId, before)
  }
  const refreshing = store.refreshConversation('p1', 'c1')
  await refreshStarted.promise

  const current = fake.conversations.get('c1')!
  current.meta.activeJobIds = []
  current.messages = [{ ...current.messages[0], status: 'done', reply: 'Свежий ответ' }]
  freshResponse.resolve(structuredClone(current))
  await refreshing

  assert.equal(store.getSnapshot('p1').active?.messages[0]?.status, 'done')
  assert.equal(store.getSnapshot('p1').active?.messages[0]?.reply, 'Свежий ответ')
  assert.deepEqual(store.getSnapshot('p1').active?.meta.activeJobIds, [])
})

test('загрузка не затирает оптимистичную модель, пока PATCH ещё выполняется', async () => {
  const fake = fakeDeps()
  const originalPatch = fake.deps.patchPromptChat
  const patchStarted = deferred<void>()
  const patchResponse = deferred<void>()
  fake.deps.patchPromptChat = async (projectId, conversationId, requestId, patch) => {
    patchStarted.resolve()
    await patchResponse.promise
    return originalPatch(projectId, conversationId, requestId, patch)
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const updating = store.setModel('p1', 'qwen')
  await patchStarted.promise
  const stalePage = structuredClone(fake.conversations.get('c1')!)
  const staleResponse = deferred<ConversationPage>()
  const originalLoad = fake.deps.loadPromptChatPage
  const refreshStarted = deferred<void>()
  let holdRefresh = true
  fake.deps.loadPromptChatPage = async (projectId, conversationId, before) => {
    if (holdRefresh && conversationId === 'c1' && before === undefined) {
      holdRefresh = false
      refreshStarted.resolve()
      return staleResponse.promise
    }
    return originalLoad(projectId, conversationId, before)
  }
  const refreshing = store.refreshConversation('p1', 'c1')
  await refreshStarted.promise
  staleResponse.resolve(stalePage)
  await refreshing
  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'qwen')

  patchResponse.resolve()
  await updating
})

test('не создаёт дубликат пустого диалога', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  const first = store.getSnapshot('p1').activeId

  const created = await store.createConversation('p1')

  assert.equal(created.id, first)
  assert.equal(store.getSnapshot('p1').list.length, 2)
})

test('смена модели относится только к следующей отправке', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const first = await store.send('p1', 'Первый', [])
  await store.setModel('p1', 'claude')

  assert.equal(first.assistantMessage.modelId, 'gemini')
  assert.equal(store.getSnapshot('p1').active?.messages.at(-1)?.modelId, 'gemini')
  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'claude')
})

test('сохраняет вход сценария с референсами без запроса к помощнику', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  const attachments = [{
    shapeId: 'ref-1',
    kind: 'image' as const,
    label: 'Референс',
    src: '/media/reference.png',
  }]

  await store.recordUserMessage('p1', 'Сделай постер в стиле референса', attachments)

  assert.equal(fake.calls.filter((call) => call.name === 'send').length, 0)
  assert.equal(fake.calls.filter((call) => call.name === 'record').length, 1)
  const message = store.getSnapshot('p1').active?.messages.at(-1)
  assert.equal(message?.role, 'user')
  assert.equal(message?.text, 'Сделай постер в стиле референса')
  assert.deepEqual(message?.attachments, attachments)
})

test('recording working context preserves the composer and does not call a model', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.patchDraft('p1', { text: 'Keep my question', attachments: [], selectionStart: 3, selectionEnd: 3 })
  await store.recordUserMessage('p1', '[WORKING CONTEXT]\n{"stage":"Storyboard","scope":"All four sheets"}', [])
  assert.equal(store.getSnapshot('p1').active?.meta.draft.text, 'Keep my question')
  assert.equal(fake.calls.filter(call => call.name === 'send').length, 0)
  const reloaded = createPromptChatStore(fake.deps)
  await store.flush('p1')
  await reloaded.loadProject('p1')
  assert.match(reloaded.getSnapshot('p1').active?.messages.at(-1)?.text ?? '', /All four sheets/)
})

test('сохраняет результаты сценария в истории после перезагрузки страницы', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  await store.appendMessages('p1', 'c1', [
    { role: 'user', text: '▶ Цепочка «Бриф»' },
    { role: 'assistant', text: '', reply: 'Готовый бриф для кампании' },
  ])

  const reloadedStore = createPromptChatStore(fake.deps)
  await reloadedStore.loadProject('p1')

  assert.deepEqual(
    reloadedStore.getSnapshot('p1').active?.messages.map((message) => message.reply || message.text),
    ['▶ Цепочка «Бриф»', 'Готовый бриф для кампании'],
  )
})

test('успешная отправка очищает только отправленный черновик', async () => {
  const fake = fakeDeps()
  const originalSend = fake.deps.sendPromptChatMessage
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  fake.deps.sendPromptChatMessage = async (...args) => {
    await waiting
    return originalSend(...args)
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.patchDraft('p1', {
    text: 'Отправляю',
    attachments: [],
    selectionStart: 9,
    selectionEnd: 9,
  })

  const sending = store.send('p1', 'Отправляю', [])
  await store.patchDraft('p1', {
    text: 'Уже следующий вопрос',
    attachments: [],
    selectionStart: 19,
    selectionEnd: 19,
  })
  release()
  await sending

  assert.equal(store.getSnapshot('p1').active?.meta.draft.text, 'Уже следующий вопрос')
})

test('loadOlder добавляет ранние сообщения без дублей', async () => {
  const fake = fakeDeps()
  const active = fake.conversations.get('c1')!
  active.messages = [{
    id: 'm2',
    role: 'user',
    text: 'Позднее',
    createdAt: 2,
  }]
  active.before = '000001.json:1'
  let olderLoaded = false
  fake.deps.loadPromptChatPage = async (_projectId, _conversationId, before) => {
    if (!before) return structuredClone(active)
    olderLoaded = true
    return {
      ...structuredClone(active),
      messages: [
        { id: 'm1', role: 'user', text: 'Ранее', createdAt: 1 },
        { id: 'm2', role: 'user', text: 'Позднее', createdAt: 2 },
      ],
      before: null,
    }
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  await store.loadOlder('p1')

  assert.equal(olderLoaded, true)
  assert.deepEqual(store.getSnapshot('p1').active?.messages.map((item) => item.id), ['m1', 'm2'])
})

test('loadOlder не затирает сообщение, добавленное пока ранняя страница грузится', async () => {
  const fake = fakeDeps()
  const active = fake.conversations.get('c1')!
  active.messages = [{ id: 'm2', role: 'user', text: 'Позднее', createdAt: 2 }]
  active.before = '000001.json:1'
  const stalePage = structuredClone(active)
  const olderStarted = deferred<void>()
  const olderResponse = deferred<ConversationPage>()
  fake.deps.loadPromptChatPage = async (_projectId, _conversationId, before) => {
    if (!before) return structuredClone(active)
    olderStarted.resolve()
    return olderResponse.promise
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const loadingOlder = store.loadOlder('p1')
  await olderStarted.promise
  const sent = await store.send('p1', 'Новее', [])
  olderResponse.resolve({
    ...stalePage,
    messages: [
      { id: 'm1', role: 'user', text: 'Ранее', createdAt: 1 },
      { id: 'm2', role: 'user', text: 'Позднее', createdAt: 2 },
    ],
    before: null,
  })
  await loadingOlder

  const current = store.getSnapshot('p1').active
  assert.ok(current?.messages.some((message) => message.text === 'Новее'))
  assert.ok(current?.messages.some((message) => message.id === sent.assistantMessage.id))
  assert.deepEqual(current?.meta.activeJobIds, [sent.jobId])
})

test('загрузка проекта не вытесняет состояние другой доски, пока она ещё в полёте', async () => {
  const fake = fakeDeps()
  const originalList = fake.deps.listPromptChats
  const firstListStarted = deferred<void>()
  const firstListResponse = deferred<Awaited<ReturnType<PromptChatStoreDeps['listPromptChats']>>>()
  fake.deps.listPromptChats = async (projectId) => {
    if (projectId === 'p1') {
      firstListStarted.resolve()
      return firstListResponse.promise
    }
    return originalList(projectId)
  }
  const store = createPromptChatStore(fake.deps)
  const first = store.loadProject('p1')
  await firstListStarted.promise
  await Promise.all([...Array.from({ length: 8 }, (_, index) => store.loadProject(`p${index + 2}`))])

  firstListResponse.resolve(await originalList('p1'))
  await first

  const snapshot = store.getSnapshot('p1')
  assert.equal(snapshot.loadState, 'ready')
  assert.equal(snapshot.activeId, 'c1')
  assert.equal(snapshot.active?.meta.id, 'c1', 'active page must survive the state-cache pressure')
})

test('готовая фоновая задача обновляет исходный диалог и помечает его непрочитанным', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.send('p1', 'Фоновый вопрос', [])
  const target = fake.tracked.at(-1)!.target
  await store.selectConversation('p1', 'c2')
  const original = fake.conversations.get('c1')!
  original.meta.activeJobIds = []
  original.messages[1] = {
    ...original.messages[1],
    status: 'done',
    reply: 'Фоновый ответ',
  }

  await fake.deliver({
    id: fake.tracked.at(-1)!.jobId,
    kind: 'text',
    prompt: '',
    status: 'done',
    result: { text: 'ignored by client' },
  }, target)

  assert.equal(store.getSnapshot('p1').activeId, 'c2')
  assert.equal(store.getSnapshot('p1').list.find((item) => item.id === 'c1')?.attention, 'unread')
  await store.selectConversation('p1', 'c1')
  assert.equal(store.getSnapshot('p1').active?.messages.at(-1)?.reply, 'Фоновый ответ')
  await store.refreshList('p1')
  assert.equal(store.getSnapshot('p1').list.find((item) => item.id === 'c1')?.attention, 'idle')
})

test('polling supplies the failure reason when a finished chat message omits it', async () => {
  for (const savedReason of [undefined, 'The original provider reason']) {
    const fake = fakeDeps()
    const store = createPromptChatStore(fake.deps)
    await store.loadProject('p1')
    await store.send('p1', 'Study the references', [])
    const { target, jobId } = fake.tracked.at(-1)!
    const original = fake.conversations.get('c1')!
    original.meta.activeJobIds = []
    original.messages[1] = { ...original.messages[1], status: 'error', error: savedReason }
    const reason = 'Gemini blocked the request: PROHIBITED_CONTENT'
    await fake.deliver({ id: jobId, kind: 'text', prompt: '', status: 'error', error: reason }, target)
    assert.equal(store.getSnapshot('p1').active?.messages.at(-1)?.error, savedReason ?? reason)
    assert.equal(fake.calls.filter(call => call.name === 'send').length, 1, 'receiving an error never resends the paid request')
  }
})

test('повторяет чтение готового ответа после обрыва, без новой отправки вопроса', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.send('p1', 'Вопрос с планшета', [])
  const { target, jobId } = fake.tracked.at(-1)!
  const original = fake.conversations.get('c1')!
  original.meta.activeJobIds = []
  original.messages[1] = { ...original.messages[1], status: 'done', reply: 'Сохранённый ответ' }
  const read = fake.deps.loadPromptChatPage
  let fail = true
  fake.deps.loadPromptChatPage = (...args) => {
    if (fail) return Promise.reject(new Error('Сеть оборвалась'))
    return read(...args)
  }
  await fake.deliver({ id: jobId, kind: 'text', prompt: '', status: 'done' }, target)
  assert.notEqual(store.getSnapshot('p1').active?.messages.at(-1)?.status, 'done')
  fail = false
  await fake.flushTimers()
  for (let i = 0; i < 20; i++) await Promise.resolve()
  assert.equal(store.getSnapshot('p1').active?.messages.at(-1)?.reply, 'Сохранённый ответ')
  assert.equal(store.getSnapshot('p1').localError, undefined)
  assert.equal(fake.calls.filter((call) => call.name === 'send').length, 1)
})

test('после перезапуска регистрирует activeJobIds открытого и фонового диалога', async () => {
  const fake = fakeDeps()
  fake.conversations.get('c1')!.meta.activeJobIds = ['job-active']
  fake.conversations.get('c2')!.meta.activeJobIds = ['job-background']
  fake.deps.listPromptChats = async () => ({
    index: {
      version: 2,
      revision: 2,
      activeConversationId: 'c1',
      conversations: [summary('c1', 2, 'running'), summary('c2', 1, 'running')],
      hasTrash: false,
    },
  })
  const store = createPromptChatStore(fake.deps)

  await store.loadProject('p1')

  assert.deepEqual(fake.tracked.map((item) => item.jobId).sort(), ['job-active', 'job-background'])
})

test('удаляет в корзину и восстанавливает без потери списка', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  await store.trash('p1', 'c1')
  assert.equal(store.getSnapshot('p1').list.some((item) => item.id === 'c1'), false)
  assert.equal(store.getSnapshot('p1').trash.some((item) => item.id === 'c1'), true)

  await store.restore('p1', 'c1')
  assert.equal(store.getSnapshot('p1').list.some((item) => item.id === 'c1'), true)
  assert.equal(store.getSnapshot('p1').trash.some((item) => item.id === 'c1'), false)
})

test('позднее восстановление не затирает более новый выбор чата', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.trash('p1', 'c2')

  const originalRestore = fake.deps.restorePromptChat
  const started = deferred<void>()
  const response = deferred<Awaited<ReturnType<PromptChatStoreDeps['restorePromptChat']>>>()
  fake.deps.restorePromptChat = async (...args) => {
    started.resolve()
    return response.promise
  }

  const restoring = store.restore('p1', 'c2')
  await started.promise
  const selecting = store.selectConversation('p1', 'c1')
  // Let the newer selection start before the stale restore response arrives.
  await Promise.resolve()
  response.resolve(await originalRestore('p1', 'c2', 'restore-race'))
  await Promise.all([restoring, selecting])

  assert.equal(store.getSnapshot('p1').activeId, 'c1')
})

test('восстановление не затирает отправленное сообщение свежим чтением страницы', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.trash('p1', 'c2')

  const originalRestore = fake.deps.restorePromptChat
  const originalLoad = fake.deps.loadPromptChatPage
  const restorePageStarted = deferred<void>()
  const restorePageResponse = deferred<ConversationPage>()
  let restored = false
  let restoreReadPending = true
  let stalePage!: ConversationPage
  fake.deps.restorePromptChat = async (...args) => {
    const result = await originalRestore(...args)
    restored = true
    return result
  }
  fake.deps.loadPromptChatPage = async (projectId, conversationId, before) => {
    if (restored && conversationId === 'c2' && !before && restoreReadPending) {
      restoreReadPending = false
      stalePage = structuredClone(fake.conversations.get('c2')!)
      restorePageStarted.resolve()
      return restorePageResponse.promise
    }
    return originalLoad(projectId, conversationId, before)
  }

  const restoring = store.restore('p1', 'c2')
  await restorePageStarted.promise
  // A separate consumer observes the restored chat while its page request is
  // still pending, then sends a new message to that same conversation.
  await store.refreshList('p1')
  await store.selectConversation('p1', 'c2')
  const sent = await store.send('p1', 'message while restore page pending', [])
  restorePageResponse.resolve(stalePage)
  await restoring

  const active = store.getSnapshot('p1').active
  assert.equal(active?.meta.id, 'c2')
  assert.ok(active?.messages.some((message) => message.id === sent.userMessage.id))
  assert.ok(active?.messages.some((message) => message.id === sent.assistantMessage.id))
  assert.deepEqual(active?.meta.activeJobIds, [sent.jobId])
})

test('debounce черновика объединяет частые изменения в одну запись', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  for (let index = 1; index <= 10; index += 1) {
    const text = 'а'.repeat(index)
    await store.patchDraft('p1', {
      text,
      attachments: [],
      selectionStart: index,
      selectionEnd: index,
    })
  }
  assert.equal(fake.calls.filter((call) => call.name === 'patch').length, 0)

  await fake.flushTimers()

  const patches = fake.calls.filter((call) => call.name === 'patch')
  assert.equal(patches.length, 1)
  assert.equal((patches[0].args[2] as ConversationPatch).draft?.text, 'а'.repeat(10))
})

test('повтор памяти обновляет только активный диалог', async () => {
  const fake = fakeDeps()
  fake.conversations.get('c1')!.contextHealth = 'stale'
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  await store.rebuildContext('p1')

  assert.deepEqual(
    fake.calls.filter((call) => call.name === 'rebuild-context').map((call) => call.args[0]),
    ['c1'],
  )
  assert.equal(store.getSnapshot('p1').active?.contextHealth, 'ready')
})

test('chat memory retry confirms the selected model price before enqueue and keeps pending status',async()=>{
  const fake=fakeDeps(), inputs:unknown[]=[]
  fake.deps.rebuildPromptChatContext=async(_project,conversation,input)=>{
    inputs.push(input)
    if(!input)return{status:'confirmation-required',memoryUpdate:{status:'confirmation-required',modelId:'gemini',estimatedCostUsd:.02}}
    fake.conversations.get(conversation)!.memoryUpdate={status:'queued',jobId:'memory-once',modelId:'gemini'}
    return{status:'queued'}
  }
  const store=createPromptChatStore(fake.deps);await store.loadProject('p1');await store.rebuildContext('p1')
  assert.deepEqual(inputs,[undefined,{modelId:'gemini',confirmedCostUsd:.02}]);assert.equal(store.getSnapshot('p1').active?.memoryUpdate?.jobId,'memory-once')
})

test('declining chat memory confirmation sends no paid request',async()=>{
  const fake=fakeDeps();let calls=0
  fake.deps.confirmCost=async()=>false
  fake.deps.rebuildPromptChatContext=async()=>{calls++;return{status:'confirmation-required',memoryUpdate:{status:'confirmation-required',modelId:'gemini',estimatedCostUsd:.02}}}
  const store=createPromptChatStore(fake.deps);await store.loadProject('p1');await store.rebuildContext('p1');assert.equal(calls,1)
})

test('подтверждает серверную цену и повторяет тот же requestId', async () => {
  const fake = fakeDeps()
  const sends: BeginTurnInput[] = []
  let attempt = 0
  fake.deps.sendPromptChatMessage = async (_projectId, _conversationId, input) => {
    sends.push(structuredClone(input))
    if (attempt++ === 0) {
      const error = new ApiError('Подтвердите стоимость', 'PROMPT_CHAT_COST_CONFIRM_REQUIRED', 409)
      error.estimate = {
        modelId: 'gemini',
        inputTokens: 100,
        outputTokens: 200,
        costUsd: 0.07,
        requiresConfirmation: true,
        contextHealth: 'ready',
      } satisfies PromptChatEstimate
      throw error
    }
    return {
      revision: 1,
      jobId: 'job-confirmed',
      modelId: 'gemini',
      userMessage: { id: 'u', role: 'user', text: input.text, createdAt: 1 },
      assistantMessage: {
        id: 'a',
        role: 'assistant',
        text: '',
        createdAt: 2,
        status: 'queued',
        jobId: 'job-confirmed',
        requestMessageId: 'u',
        modelId: 'gemini',
      },
    }
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  await store.send('p1', 'Дорогой запрос', [])

  assert.equal(sends.length, 2)
  assert.equal(sends[0].requestId, sends[1].requestId)
  assert.equal(sends[1].confirmedCostUsd, 0.07)
})

// ⚠️ 02.10.2026. Диалоги доски просят сразу двое (окно помощника и полка; в
// разработке — двойной запуск эффектов). Обе загрузки видели пустой список и
// обе заводили первый диалог: на новой доске оказывались два «Новых диалога».
test('две загрузки доски разом заводят один первый диалог', async () => {
  const fake = fakeDeps()
  fake.conversations.clear()
  const store = createPromptChatStore(fake.deps)

  await Promise.all([store.loadProject('p1'), store.loadProject('p1'), store.loadProject('p1')])

  assert.equal(fake.calls.filter((call) => call.name === 'create').length, 1)
  assert.equal(store.getSnapshot('p1').loadState, 'ready')
  assert.equal(store.getSnapshot('p1').list.length, 1)
})

test('принудительная загрузка ждёт идущую и перечитывает список после неё', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)

  await Promise.all([store.loadProject('p1'), store.loadProject('p1', true)])

  // первая загрузка и повтор по требованию — по списку на каждую, не вперемешку
  assert.equal(fake.calls.filter((call) => call.name === 'list').length, 2)
  assert.equal(store.getSnapshot('p1').loadState, 'ready')
})

// ⚠️ Кто ответит, решает сервер: на сетевой доске — включённый помощник со своей
// моделью. В шапке диалога оставалась прежняя модель: стояло «Gemini», а вопрос
// уходил помощнику с Claude, и после ответа надпись не менялась.
test('после отправки в шапке диалога — модель, которой вопрос ушёл на деле', async () => {
  const fake = fakeDeps()
  const send = fake.deps.sendPromptChatMessage
  fake.deps.sendPromptChatMessage = async (projectId, conversationId, input) => ({
    ...(await send(projectId, conversationId, input)),
    modelId: 'claude',
  })
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'gemini')

  await store.send('p1', 'Вопрос', [])

  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'claude')
})

// ⚠️ 09.10.2026. Одна негодная страница активного диалога выбрасывала и уже
// полученный список: в ящике пусто, открыть соседний исправный диалог нельзя, и
// спасал только «+». Список и корзина обязаны остаться.
test('не загрузилась страница активного диалога: список и корзина остаются в снимке', async () => {
  const fake = fakeDeps()
  const original = fake.deps.loadPromptChatPage
  fake.deps.loadPromptChatPage = async (projectId, conversationId, before) => {
    if (conversationId === 'c1') throw new Error('сервер не вернул диалог')
    return original(projectId, conversationId, before)
  }
  const store = createPromptChatStore(fake.deps)

  await store.loadProject('p1')

  const snapshot = store.getSnapshot('p1')
  assert.equal(snapshot.loadState, 'error')
  assert.equal(snapshot.localError, 'сервер не вернул диалог')
  assert.equal(snapshot.active, undefined)
  assert.deepEqual(snapshot.list.map((item) => item.id).sort(), ['c1', 'c2'])
  assert.ok(fake.sink, 'подписка на результаты заведена сразу после получения списка')
})

test('из ошибки загрузки: открыть другой диалог — плашка уходит, помощник оживает', async () => {
  const fake = fakeDeps()
  const original = fake.deps.loadPromptChatPage
  let broken = true
  fake.deps.loadPromptChatPage = async (projectId, conversationId, before) => {
    if (broken && conversationId === 'c1') throw new Error('сервер не вернул диалог')
    return original(projectId, conversationId, before)
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  assert.equal(store.getSnapshot('p1').loadState, 'error')

  await store.selectConversation('p1', 'c2')

  const snapshot = store.getSnapshot('p1')
  assert.equal(snapshot.loadState, 'ready')
  assert.equal(snapshot.localError, undefined)
  assert.equal(snapshot.active?.meta.id, 'c2')
  assert.ok(fake.sink)
  // исправное состояние не перечитывается лишний раз: loadProject без force молчит
  const listsBefore = fake.calls.filter((call) => call.name === 'list').length
  await store.loadProject('p1')
  assert.equal(fake.calls.filter((call) => call.name === 'list').length, listsBefore)
  // и сам повтор по требованию по-прежнему перечитывает всё
  broken = false
  await store.loadProject('p1', true)
  assert.equal(store.getSnapshot('p1').loadState, 'ready')
})

test('из ошибки загрузки: новый диалог тоже снимает плашку и заводит подписку', async () => {
  const fake = fakeDeps()
  const list = fake.deps.listPromptChats
  let failures = 1
  fake.deps.listPromptChats = async (projectId) => {
    if (failures-- > 0) throw new Error('нет связи')
    return list(projectId)
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  const failed = store.getSnapshot('p1')
  assert.equal(failed.loadState, 'error')
  assert.deepEqual(failed.list, [], 'списка нет — показывать нечего')
  assert.equal(fake.sink, null, 'до списка подписку не заводили')

  const created = await store.createConversation('p1')

  const snapshot = store.getSnapshot('p1')
  assert.equal(snapshot.loadState, 'ready')
  assert.equal(snapshot.localError, undefined)
  assert.equal(snapshot.activeId, created.id)
  assert.ok(snapshot.list.length > 0)
  assert.ok(fake.sink, 'без подписки ответы нового диалога некому принять')
})

test('идущая загрузка не перебивается: вне ошибки открытие диалога состояние не трогает', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  const sinkBefore = fake.sink

  await store.selectConversation('p1', 'c2')

  assert.equal(store.getSnapshot('p1').loadState, 'ready')
  assert.equal(fake.sink, sinkBefore, 'подписку второй раз не регистрируем')
})

// Жалоба 19.10.2026: на сетевой доске выключатель памяти был всегда погашен,
// но красился как включённый — выглядел рабочим и не нажимался. Теперь сервер
// команды память доски умеет, и выключатель там появляется по ЕГО подтверждению.
test('выключатель памяти на сетевой доске — только когда сервер команды подтвердил память', async () => {
  assert.equal(boardMemoryToggleShown('local', false), true, 'своя доска — как раньше, кнопка гаснет лишь на загрузку')
  assert.equal(boardMemoryToggleShown('local', true), true)
  assert.equal(boardMemoryToggleShown('cloud', false), false, 'прежний сервер команды — мёртвой кнопки нет')
  assert.equal(boardMemoryToggleShown('cloud', true), true)
  const { readFileSync } = await import('node:fs')
  for (const [file, snapshot] of [['./PromptBar.tsx', 'promptChatSnapshot'], ['../../tablet/TabletPrompt.tsx', 'chat']]) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.ok(source.includes(`boardMemoryToggleShown(projectSource, ${snapshot}.boardMemoryControlSupported) && (`), file)
  }
})

test('automatic shared memory is explicitly requested only after capability acknowledgement and respects the switch', async () => {
  for (const supported of [false, true]) {
    const fake = fakeDeps()
    const list = fake.deps.listPromptChats
    fake.deps.listPromptChats = async id => ({...await list(id), projectContextSupported: true, automaticProjectMemorySupported: supported})
    fake.deps.estimatePromptChatMessage = async (_id, _chat, _text, _attachments, _memory, _context, projectMemoryEnabled) => {
      assert.equal(projectMemoryEnabled, supported ? true : undefined)
      return { modelId:'gemini', inputTokens:1, outputTokens:1, costUsd:0, requiresConfirmation:false,contextHealth:'ready',contextHash:'prepared' }
    }
    const store = createPromptChatStore(fake.deps)
    await store.loadProject('cloud:prj_1')
    await store.send('cloud:prj_1','The campaign video must be 15 seconds.',[])
    const input = fake.calls.find(call => call.name === 'send')?.args[1] as BeginTurnInput
    assert.equal(input.projectMemoryEnabled,supported ? true : undefined)
    assert.equal(input.contextHash,'prepared')
  }
})

test('сетевая доска: подтверждение сервера команды включает выключатель, и он сохраняется', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('cloud:prj_1')

  assert.equal(store.getSnapshot('cloud:prj_1').boardMemoryControlSupported, true,
    'вид доски больше не отменяет то, что подтвердил сервер')
  await store.setBoardMemoryEnabled('cloud:prj_1', false)
  assert.equal(store.getSnapshot('cloud:prj_1').boardMemoryEnabled, false)
  assert.deepEqual(fake.calls.find((call) => call.name === 'preference')?.args[0], { boardMemoryEnabled: false })
  await store.send('cloud:prj_1', 'Без памяти', [])
  assert.equal((fake.calls.find((call) => call.name === 'send')?.args[1] as BeginTurnInput).boardMemoryEnabled, false)
})


test('local and network reply previews have a price without preparing folder sources; send quotes sources once', async () => {
  for (const projectId of ['local-folder', 'cloud:network-folder']) {
    const fake = fakeDeps(), original = fake.deps.listPromptChats
    fake.deps.listPromptChats = async id => ({ ...await original(id), projectContextSupported: true })
    const modes: Array<boolean | undefined> = []
    fake.deps.estimatePromptChatMessage = async (_p, _c, _text, _refs, _memory, contextEnabled) => {
      modes.push(contextEnabled)
      return { modelId: 'gemini', inputTokens: 1, outputTokens: 1, costUsd: .02, requiresConfirmation: false, contextHealth: 'ready', ...(contextEnabled ? { contextHash: 'a'.repeat(64) } : {}) }
    }
    const store = createPromptChatStore(fake.deps)
    await store.loadProject(projectId)
    const hint = await store.estimate(projectId, 'What is next?', [])
    assert.equal(hint.costUsd, .02)
    assert.deepEqual(modes, [false], 'preview must explicitly exclude folder preparation')
    assert.equal(fake.calls.filter(c => c.name === 'send').length, 0)
    await store.send(projectId, 'Read all files', [])
    assert.deepEqual(modes, [false, true])
    assert.equal(fake.calls.filter(c => c.name === 'send').length, 1)
  }
})

test('reply preview never grants consent to additional folder analysis on local or network boards', async () => {
  for (const projectId of ['local-folder', 'cloud:network-folder']) {
    const fake = fakeDeps(), original = fake.deps.listPromptChats
    fake.deps.listPromptChats = async id => ({ ...await original(id), projectContextSupported: true })
    fake.deps.estimatePromptChatMessage = async (_p, _c, _text, _refs, _memory, contextEnabled) => ({
      modelId: 'gemini', inputTokens: 100, outputTokens: 4096, costUsd: contextEnabled ? 5 : .02,
      requiresConfirmation: Boolean(contextEnabled), contextHealth: 'ready',
      ...(contextEnabled ? { contextHash: 'a'.repeat(64), mediaReview: { files: 2, images: 2, videos: 0, audio: 0, parts: 1, batches: 1, models: ['gemini'], unprocessedFiles: 0 } } : {}),
    })
    const confirmations: number[] = []
    fake.deps.confirmCost = estimate => { confirmations.push(estimate.costUsd!); return false }
    const store = createPromptChatStore(fake.deps)
    await store.loadProject(projectId)
    assert.equal((await store.estimate(projectId, 'Read all files', [])).costUsd, .02)
    assert.deepEqual(confirmations, [])
    await assert.rejects(store.send(projectId, 'Read all files', []), /cancelled/)
    assert.deepEqual(confirmations, [5])
    assert.equal(fake.calls.filter(c => c.name === 'send').length, 0)
  }
})

async function preparationTick(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test('folder progress stays in its local or network chat, updates and clears without a global toast', async () => {
  const toasts: unknown[] = []
  const stop = onToast(event => toasts.push(event))
  try {
    for (const projectId of ['local-folder', 'cloud:network-folder']) {
      const fake = fakeDeps(), original = fake.deps.listPromptChats
      fake.deps.listPromptChats = async id => ({ ...await original(id), projectContextSupported: true })
      let calls = 0
      fake.deps.estimatePromptChatMessage = async () => {
        if (++calls < 3) throw new ApiError(calls === 1 ? 'Preparing project files (1/80)…' : 'Uploading project files (33/80)…', 'PROMPT_CHAT_SOURCES_PREPARING', 409)
        return { modelId: 'gemini', inputTokens: 1, outputTokens: 1, costUsd: 0, requiresConfirmation: false, contextHealth: 'ready', contextHash: 'a'.repeat(64) }
      }
      const store = createPromptChatStore(fake.deps)
      await store.loadProject(projectId)
      const sending = store.send(projectId, 'Review the folder', [])
      await preparationTick()
      assert.equal(store.getSnapshot(projectId).preparations?.c1, 'Preparing project files (1/80)…')
      await store.selectConversation(projectId, 'c2')
      assert.equal(store.getSnapshot(projectId).preparations?.c2, undefined)
      assert.equal(store.getSnapshot('another-board').preparations, undefined)
      await fake.flushTimers()
      await preparationTick()
      assert.equal(store.getSnapshot(projectId).preparations?.c1, 'Uploading project files (33/80)…')
      await store.selectConversation(projectId, 'c1')
      assert.equal(store.getSnapshot(projectId).preparations?.c1, 'Uploading project files (33/80)…')
      await fake.flushTimers()
      await sending
      assert.equal(store.getSnapshot(projectId).preparations?.c1, undefined)
    }
    assert.deepEqual(toasts, [], 'file progress must not escape into canvas notifications')
  } finally { stop() }
})

test('failed folder preparation clears inline progress and keeps the draft', async () => {
  const fake = fakeDeps(), original = fake.deps.listPromptChats
  fake.deps.listPromptChats = async id => ({ ...await original(id), projectContextSupported: true })
  let calls = 0
  fake.deps.estimatePromptChatMessage = async () => {
    if (++calls === 1) throw new ApiError('Uploading project files (33/80)…', 'PROMPT_CHAT_SOURCES_PREPARING', 409)
    throw new Error('upload failed')
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.patchDraft('p1', { ...emptyDraft(), text: 'Keep this draft' })
  const failed = assert.rejects(store.send('p1', 'Keep this draft', []), /upload failed/)
  await preparationTick()
  assert.equal(store.getSnapshot('p1').preparations?.c1, 'Uploading project files (33/80)…')
  await fake.flushTimers()
  await failed
  assert.equal(store.getSnapshot('p1').preparations?.c1, undefined)
  assert.equal(store.getSnapshot('p1').active?.meta.draft.text, 'Keep this draft')
  assert.equal(fake.calls.some(call => call.name === 'send'), false)
})

test('an earlier preparation finishing cannot clear a newer request progress', async () => {
  const fake = fakeDeps(), original = fake.deps.listPromptChats
  fake.deps.listPromptChats = async id => ({ ...await original(id), projectContextSupported: true })
  const quote: PromptChatEstimate = { modelId: 'gemini', inputTokens: 1, outputTokens: 1, costUsd: 0, requiresConfirmation: false, contextHealth: 'ready', contextHash: 'a'.repeat(64) }
  let finishEarlier!: (value: PromptChatEstimate) => void
  let calls = 0
  fake.deps.estimatePromptChatMessage = async () => {
    if (++calls === 1) return new Promise(resolve => { finishEarlier = resolve })
    if (calls === 2) throw new ApiError('Uploading project files (33/80)…', 'PROMPT_CHAT_SOURCES_PREPARING', 409)
    return quote
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  const earlier = store.send('p1', 'First request', [])
  await preparationTick()
  const newer = store.send('p1', 'Newer request', [])
  await preparationTick()
  finishEarlier(quote)
  await earlier
  assert.equal(store.getSnapshot('p1').preparations?.c1, 'Uploading project files (33/80)…')
  await fake.flushTimers()
  await newer
  assert.equal(store.getSnapshot('p1').preparations?.c1, undefined)
})

test('transient server finalization lag on done job retries quietly without surfacing a delivery error', async () => {
  const fake = fakeDeps()
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.send('p1', 'Привет', [])
  const current = fake.conversations.get('c1')!
  const assistant = current.messages.find(message => message.role === 'assistant')!
  const target: GenerationTarget = {
    kind: 'prompt-chat',
    projectId: 'p1',
    conversationId: 'c1',
    requestMessageId: assistant.requestMessageId!,
    responseMessageId: assistant.id,
  }
  const doneJob: Job = {
    id: assistant.jobId!,
    kind: 'text',
    prompt: 'Привет',
    refs: [],
    model: 'gemini',
    params: {},
    status: 'done',
    createdAt: 1,
    target,
  }
  let loads = 0
  const originalLoad = fake.deps.loadPromptChatPage
  fake.deps.loadPromptChatPage = async (projectId, conversationId) => {
    loads++
    if (loads >= 2) {
      const stored = fake.conversations.get(conversationId)!
      const msg = stored.messages.find(item => item.id === assistant.id)!
      msg.status = 'done'
      msg.reply = 'Готово'
    }
    return originalLoad(projectId, conversationId)
  }
  const delivered = fake.sink!(doneJob, target)
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await fake.flushTimers()
  }
  await delivered
  assert.equal(store.getSnapshot('p1').localError, undefined)
  assert.equal(store.getSnapshot('p1').active?.messages.find(item => item.id === assistant.id)?.status, 'done')
  assert.equal(store.getSnapshot('p1').active?.messages.find(item => item.id === assistant.id)?.reply, 'Готово')
})

test('estimate and send forward folderContextEnabled=false and omit it when enabled', async () => {
  const fake = fakeDeps()
  const originalList = fake.deps.listPromptChats
  const seenEstimates: Array<boolean | undefined> = []
  fake.deps.listPromptChats = async id => ({ ...await originalList(id), projectContextSupported: true })
  fake.deps.estimatePromptChatMessage = async (_projectId, conversationId, _text, _attachments, boardMemoryEnabled, _projectContextEnabled, _projectMemoryEnabled, _generationTarget, _workspaceAgent, _packageRefinement, _assistantMode, _effort, folderContextEnabled) => {
    seenEstimates.push(folderContextEnabled)
    return {
      modelId: fake.conversations.get(conversationId)!.meta.selectedModelId,
      inputTokens: 100,
      outputTokens: 200,
      costUsd: 0.02,
      requiresConfirmation: false,
      contextHealth: 'ready',
      contextHash: 'ctx-hash-1',
      boardMemoryEnabled,
    }
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  await store.estimate('p1', 'Изучи всё в папке', [], true, false, undefined, undefined, undefined, false)
  await store.estimate('p1', 'Изучи всё в папке', [], true, false, undefined, undefined, undefined, true)
  await store.send('p1', 'Изучи всё в папке', [], true, undefined, false, undefined, undefined, undefined, false)
  await store.send('p1', 'Обычный вопрос', [], true, undefined, false, undefined, undefined, undefined, true)

  assert.deepEqual(seenEstimates, [false, undefined, false, undefined])
  const sentInputs = fake.calls.filter(c => c.name === 'send').map(c => c.args[1] as BeginTurnInput)
  assert.equal(sentInputs.length, 2)
  assert.equal(sentInputs[0].folderContextEnabled, false)
  assert.equal(sentInputs[1].folderContextEnabled, undefined)
})

test('retry preserves folderContextEnabled=false and LRU eviction releases idle project sinks', async () => {
  const unregistered: string[] = []
  let sinkCounter = 0
  const fake = fakeDeps()
  const originalList = fake.deps.listPromptChats
  const seenEstimates: Array<boolean | undefined> = []
  fake.deps.listPromptChats = async id => ({ ...await originalList(id), projectContextSupported: true })
  fake.deps.estimatePromptChatMessage = async (_projectId, conversationId, _text, _attachments, boardMemoryEnabled, _projectContextEnabled, _projectMemoryEnabled, _generationTarget, _workspaceAgent, _packageRefinement, _assistantMode, _effort, folderContextEnabled) => {
    seenEstimates.push(folderContextEnabled)
    return {
      modelId: 'gemini',
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0.01,
      requiresConfirmation: false,
      contextHealth: 'ready',
      contextHash: 'ctx-retry',
      boardMemoryEnabled,
    }
  }
  fake.deps.registerSink = (projectId) => {
    sinkCounter++
    return () => { unregistered.push(projectId) }
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  const sent = await store.send('p1', 'Без папки', [], true, undefined, false, undefined, undefined, undefined, false)
  await store.retry('p1', sent.assistantMessage.id)
  const sentInputs = fake.calls.filter(c => c.name === 'send').map(c => c.args[1] as BeginTurnInput)
  assert.equal(sentInputs.length, 2)
  assert.equal(sentInputs[0].folderContextEnabled, false)
  assert.equal(sentInputs[1].folderContextEnabled, false)
  assert.deepEqual(seenEstimates, [false, false])

  // Open and subscribe/unsubscribe 9 distinct idle projects (> MAX_PROJECT_STATES=8).
  const lruUnregistered: string[] = []
  let lruSinkCounter = 0
  const lruFake = fakeDeps()
  lruFake.deps.registerSink = (projectId) => {
    lruSinkCounter++
    return () => { lruUnregistered.push(projectId) }
  }
  const lruStore = createPromptChatStore(lruFake.deps)
  for (let i = 1; i <= 9; i++) {
    const pid = `evict-${i}`
    const unsub = lruStore.subscribe(pid, () => {})
    await lruStore.loadProject(pid)
    unsub()
  }
  assert.ok(lruSinkCounter >= 9)
  assert.ok(lruUnregistered.includes('evict-1'), 'oldest idle project sink must unregister on LRU eviction')
})

test('superseded preparedEstimate aborts cleanly without keeping a 45-minute loop alive', async () => {
  const fake = fakeDeps()
  const originalList = fake.deps.listPromptChats
  let estimateCalls = 0
  fake.deps.listPromptChats = async id => ({ ...await originalList(id), projectContextSupported: true })
  fake.deps.estimatePromptChatMessage = async () => {
    estimateCalls++
    if (estimateCalls === 1) {
      const preparing = new ApiError('preparing', 'PROMPT_CHAT_SOURCES_PREPARING', 425)
      throw preparing
    }
    return {
      modelId: 'gemini',
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0.01,
      requiresConfirmation: false,
      contextHealth: 'ready',
      contextHash: 'ctx-2',
    }
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  const first = store.send('p1', 'Первый', [], true)
  await waitFor(() => estimateCalls >= 1 ? true : undefined)
  const second = await store.send('p1', 'Второй', [], true)
  assert.ok(second.jobId)
  await assert.rejects(first, /cancelled/)
  assert.equal(store.getSnapshot('p1').preparations?.['c1'], undefined)
})

test('streams live assistant progress and partial reply without reloading until done, while preserving local Stopping…', async () => {
  const fake = fakeDeps()
  let pageLoadsDuringTest = 0
  const originalLoadPage = fake.deps.loadPromptChatPage
  fake.deps.loadPromptChatPage = async (projectId, conversationId) => {
    pageLoadsDuringTest += 1
    return originalLoadPage(projectId, conversationId)
  }

  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  await store.send('p1', 'Draft a concise shot note')

  const active = store.getSnapshot('p1').active
  assert.ok(active)
  const assistant = active.messages.find(item => item.role === 'assistant')
  assert.ok(assistant?.jobId)
  const target: GenerationTarget = {
    kind: 'prompt-chat',
    projectId: 'p1',
    conversationId: active.meta.id,
    messageId: assistant.id,
  }
  const loadsBeforeStream = pageLoadsDuringTest

  await fake.deliver({
    id: assistant.jobId,
    kind: 'text',
    prompt: 'Draft a concise shot note',
    status: 'running',
    progressText: 'Writing response…',
    progressSteps: [
      { label: 'Preparing board context…', status: 'done', startedAt: 10 },
      { label: 'Writing response…', status: 'active', startedAt: 20 },
    ],
    partialReply: 'Opening wide shot',
  }, target)

  assert.equal(pageLoadsDuringTest, loadsBeforeStream)
  const streamingMsg = store.getSnapshot('p1').active?.messages.find(item => item.id === assistant.id)
  assert.equal(streamingMsg?.status, 'running')
  assert.equal(streamingMsg?.progressText, 'Writing response…')
  assert.equal(streamingMsg?.streamingReply, 'Opening wide shot')
  assert.deepEqual(streamingMsg?.progressSteps, [
    { label: 'Preparing board context…', status: 'done', startedAt: 10 },
    { label: 'Writing response…', status: 'active', startedAt: 20 },
  ])

  const stored = fake.conversations.get(active.meta.id)!
  stored.messages = stored.messages.map(item => (
    item.id === assistant.id
      ? { ...item, status: 'done', reply: 'Opening wide shot in golden hour.', completedAt: 500 }
      : item
  ))
  stored.meta.activeJobIds = []

  await fake.deliver({
    id: assistant.jobId,
    kind: 'text',
    prompt: 'Draft a concise shot note',
    status: 'done',
    result: { text: 'Opening wide shot in golden hour.' },
  }, target)

  assert.equal(pageLoadsDuringTest, loadsBeforeStream + 1)
  const doneMsg = store.getSnapshot('p1').active?.messages.find(item => item.id === assistant.id)
  assert.equal(doneMsg?.status, 'done')
  assert.equal(doneMsg?.reply, 'Opening wide shot in golden hour.')
  assert.equal(doneMsg?.streamingReply, undefined)
  assert.equal(doneMsg?.progressSteps, undefined)
})

test('preserves local Stopping… over late running updates unless server confirms cancelling…', async () => {
  const fake = fakeDeps()
  const conv = fake.conversations.get('c1')!
  conv.messages.push(
    { id: 'u-agent', role: 'user', text: 'Analyze folder', createdAt: 1 },
    {
      id: 'a-agent',
      role: 'assistant',
      text: '',
      status: 'running',
      jobId: 'job-agent',
      requestMessageId: 'u-agent',
      agentTaskId: 'task-agent',
      createdAt: 2,
    },
  )
  conv.meta.activeJobIds = ['job-agent']

  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  store.cancel('p1', 'a-agent')
  assert.equal(store.getSnapshot('p1').active?.messages.find(m => m.id === 'a-agent')?.progressText, 'Stopping…')

  const target: GenerationTarget = {
    kind: 'prompt-chat',
    projectId: 'p1',
    conversationId: 'c1',
    messageId: 'a-agent',
  }

  await fake.deliver({
    id: 'job-agent',
    kind: 'text',
    prompt: 'Analyze folder',
    status: 'running',
    progressText: 'Writing response…',
    partialReply: 'Late buffered token',
  }, target)

  const stillStopping = store.getSnapshot('p1').active?.messages.find(m => m.id === 'a-agent')
  assert.equal(stillStopping?.progressText, 'Stopping…')

  await fake.deliver({
    id: 'job-agent',
    kind: 'text',
    prompt: 'Analyze folder',
    status: 'running',
    progressText: 'cancelling…',
  }, target)

  const confirmedCancelling = store.getSnapshot('p1').active?.messages.find(m => m.id === 'a-agent')
  assert.equal(confirmedCancelling?.progressText, 'cancelling…')
})

test('does not regress a terminal server reply back to running when live progress arrives during page reload', async () => {
  const fake = fakeDeps()
  const conv = fake.conversations.get('c1')!
  conv.messages.push(
    { id: 'u-race', role: 'user', text: 'Race check', createdAt: 1 },
    {
      id: 'a-race',
      role: 'assistant',
      text: '',
      status: 'queued',
      jobId: 'job-race',
      requestMessageId: 'u-race',
      createdAt: 2,
    },
  )
  conv.meta.activeJobIds = ['job-race']

  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')

  const originalLoadPage = fake.deps.loadPromptChatPage
  const releaseReload = deferred<void>()
  fake.deps.loadPromptChatPage = async () => {
    await releaseReload.promise
    return {
      meta: structuredClone(conv.meta),
      messages: [
        { id: 'u-race', role: 'user', text: 'Race check', createdAt: 1 },
        {
          id: 'a-race',
          role: 'assistant',
          text: '',
          status: 'done',
          reply: 'Completed server reply',
          jobId: 'job-race',
          requestMessageId: 'u-race',
          createdAt: 2,
          completedAt: 100,
        },
      ],
      before: null,
      contextHealth: 'ready',
    }
  }

  const reloading = store.refreshConversation('p1', 'c1')
  await Promise.resolve()

  await fake.deliver({
    id: 'job-race',
    kind: 'text',
    prompt: 'Race check',
    status: 'running',
    progressText: 'Writing response…',
    progressSteps: [
      { label: 'Preparing board context…', status: 'done', startedAt: 10 },
      { label: 'Writing response…', status: 'active', startedAt: 20 },
    ],
    partialReply: 'Stale streaming fragment',
  }, {
    kind: 'prompt-chat',
    projectId: 'p1',
    conversationId: 'c1',
    messageId: 'a-race',
  })

  releaseReload.resolve()
  await reloading
  fake.deps.loadPromptChatPage = originalLoadPage

  const merged = store.getSnapshot('p1').active?.messages.find(item => item.id === 'a-race')
  assert.equal(merged?.status, 'done')
  assert.equal(merged?.reply, 'Completed server reply')
  assert.equal(merged?.streamingReply, undefined)
  assert.equal(merged?.progressSteps, undefined)
})

test('setModel rolls back optimistic selectedModelId when patchPromptChat fails', async () => {
  const fake = fakeDeps()
  fake.deps.patchPromptChat = async () => {
    throw new Error('Forbidden on tablet')
  }
  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'gemini')

  await assert.rejects(() => store.setModel('p1', 'claude'), /Forbidden on tablet/u)
  assert.equal(store.getSnapshot('p1').active?.meta.selectedModelId, 'gemini')
})

test('retry coerces historical workspaceAgent and folderContextEnabled to false when workspaceAgentSupported is false', async () => {
  const fake = fakeDeps()
  const conv = fake.conversations.get('c1')!
  conv.messages.push(
    {
      id: 'u-hist',
      role: 'user',
      text: 'Retry historical workspace prompt',
      workspaceAgent: true,
      folderContextEnabled: true,
      createdAt: 1,
    },
    {
      id: 'a-hist',
      role: 'assistant',
      text: '',
      status: 'error',
      error: 'Previous failure',
      workspaceAgent: true,
      folderContextEnabled: true,
      requestMessageId: 'u-hist',
      createdAt: 2,
    },
  )
  const sentBodies: Array<Record<string, unknown>> = []
  const origSend = fake.deps.sendPromptChatMessage
  fake.deps.sendPromptChatMessage = async (projectId, conversationId, body) => {
    sentBodies.push(body as unknown as Record<string, unknown>)
    return origSend(projectId, conversationId, body)
  }
  const origList = fake.deps.listPromptChats
  fake.deps.listPromptChats = async (projectId) => ({
    ...(await origList(projectId)),
    workspaceAgentSupported: false,
  })

  const store = createPromptChatStore(fake.deps)
  await store.loadProject('p1')
  assert.equal(store.getSnapshot('p1').workspaceAgentSupported, false)

  await store.retry('p1', 'a-hist')
  assert.equal(sentBodies.length, 1)
  assert.equal(sentBodies[0]?.workspaceAgent, undefined)
  assert.equal(sentBodies[0]?.folderContextEnabled, false)
})
