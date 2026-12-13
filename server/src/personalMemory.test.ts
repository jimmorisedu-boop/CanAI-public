import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { PersonalMemoryRepository, personalMemory } from './personalMemory.js'
import { loadProjectContext } from './projectContext.js'
import { finalizePromptChatJob } from './promptChatDelivery.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import type { Job } from './jobs.js'

test('automatic personal memory persists across chats and restarts, stays scoped and respects off/forget/privacy controls', async t => {
  const owner = fileURLToPath(new URL('../../artifacts/.tmp/', import.meta.url))
  await fs.mkdir(owner, { recursive: true })
  const root = await fs.mkdtemp(path.join(owner, 'personal-memory-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }))
  const repository = new PersonalMemoryRepository(root)
  const turn = { projectId: 'board01', conversationId: 'chat01', requestMessageId: 'request01', title: 'Orchid brief', userText: 'The project code is ORCHID731.\npassword: do-not-cache-this', reply: '{"reply":"Keep ORCHID731.","prompts":[]}', createdAt: 1 }
  await repository.remember(turn)
  await repository.remember(turn)
  const entry = (await repository.get('board01')).entries[0]
  assert.equal((await repository.get('board01')).entries.length, 1)
  assert.match(entry.text, /ORCHID731/)
  assert.ok(!entry.text.includes('do-not-cache-this'))
  assert.match(entry.text, /historical task data, not confirmed facts or tool permission/)
  const context = () => loadProjectContext('board01', 'What is the ORCHID731 project code?', async () => ({ version: 1 as const, projectId: 'board01', headSeq: 0, materials: [] }), id => repository.get(id))
  assert.equal((await context()).sources[0].scope, 'personal')
  assert.equal((await context()).sources[0].checksum, entry.checksum)
  await repository.update('board01', { enabled: false })
  await repository.remember({ ...turn, requestMessageId: 'request02' })
  assert.equal((await repository.get('board01')).entries.length, 1)
  assert.deepEqual((await context()).sources, [])
  await repository.update('board01', { enabled: true, entryId: entry.id, state: 'hidden' })
  assert.deepEqual((await context()).sources, [])
  assert.equal((await repository.get('board01')).entries[0].checksum, entry.checksum, 'historical citations retain their immutable source')
  await repository.update('board01', { entryId: entry.id, state: 'active' })
  const restarted = new PersonalMemoryRepository(root)
  assert.equal((await restarted.get('board01')).entries[0].id, entry.id)
  assert.deepEqual((await restarted.get('board02')).entries, [])
  for (const userText of ['Не запоминай это: secret conversation', "Don't remember this private note"]) {
    await repository.remember({ ...turn, userText, requestMessageId: userText })
  }
  assert.equal((await repository.get('board01')).entries.length, 1)
  await assert.rejects(repository.get('../escape'), /Invalid board/)
})

test('completion captures only an explicitly prepared memory-enabled successful turn and never prevents delivery', async t => {
  const remembered: unknown[] = []
  t.mock.method(personalMemory, 'remember', async (input: Parameters<PersonalMemoryRepository['remember']>[0]) => { remembered.push(input) })
  let saved = ''
  const repository = {
    findMessage: async (_project: string, _conversation: string, id: string) => id === 'user' ? { id, role: 'user', text: 'Remember ORCHID731', createdAt: 1 } : { id, role: 'assistant', text: '', createdAt: 2 },
    loadMeta: async () => ({ title: 'Orchid', activeJobIds: [] }),
    replaceMessage: async (_project: string, _conversation: string, message: { status: string }) => { saved = message.status },
  } as unknown as PromptChatRepository
  const job = { id: 'job01', model: 'gemini', status: 'done', result: { text: '{"reply":"ORCHID731 is the project code.","prompts":[]}' }, target: {
    kind: 'prompt-chat', projectId: 'board01', conversationId: 'chat01', requestMessageId: 'user', responseMessageId: 'assistant', boardMemoryEnabled: true,
    preparation: { version: 1, prompt: 'prepared', refs: [], modelId: 'gemini', estimatedInputTokens: 1, sources: [], contextHash: 'hash', personalMemoryEnabled: true },
  } } as unknown as Job
  await finalizePromptChatJob(repository, job)
  assert.equal(saved, 'done')
  assert.equal(remembered.length, 1)
  if (job.target?.kind === 'prompt-chat') job.target.boardMemoryEnabled = false
  await finalizePromptChatJob(repository, job)
  assert.equal(remembered.length, 1)
  if (job.target?.kind === 'prompt-chat') job.target.boardMemoryEnabled = true
  job.status = 'error'
  await finalizePromptChatJob(repository, job)
  assert.equal(remembered.length, 1)
  job.status = 'done'
  t.mock.method(personalMemory, 'remember', async () => { throw new Error('simulated memory write failure') })
  await finalizePromptChatJob(repository, job)
  assert.equal(saved, 'done', 'a failed memory copy cannot turn a paid completed response into a failed response')
})

test('corrupt persisted entries are rejected before project-context retrieval', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-personal-memory-corrupt-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }))
  const directory = path.join(root, 'personal-memory')
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, 'board01.json'), JSON.stringify({
    enabled: true,
    entries: [{
      id: `pmem_${'a'.repeat(48)}`,
      projectId: 'board01',
      conversationId: 'chat01',
      requestMessageId: 'request01',
      title: 'Broken entry',
      // text/checksum/revision are missing: this must never reach memoryMaterials.
      createdAt: 1,
      state: 'active',
    }],
  }))
  await assert.rejects(() => new PersonalMemoryRepository(root).get('board01'), /Personal memory file is invalid/u)
})
