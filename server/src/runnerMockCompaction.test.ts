import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

test('mock compaction runs through the real runner and stores an idle checkpoint', async t => {
  const parent = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
  await fs.mkdir(parent, { recursive: true })
  const root = await fs.mkdtemp(path.join(parent, 'mock-compaction-runner-'))
  process.env.CANAI_DATA_DIR = root
  process.env.CANAI_ENV_FILE = path.join(root, 'missing.env')
  process.env.CANAI_MOCK = '1'

  const [{ jobs }, runner, { promptChatRepository: repo }] = await Promise.all([
    import('./jobs.js'),
    import('./runner.js'),
    import('./promptChatDelivery.js'),
  ])

  t.after(async () => {
    for (const job of jobs.all()) jobs.remove(job.id)
    await jobs.persistNow()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const projectId = 'mock-compaction-project'
  const conversation = await repo.createOrReuseEmpty(projectId, 'qwen')
  await repo.appendMessages(projectId, conversation.id, [
    { id: 'u1', role: 'user', text: 'Keep the board brief.', createdAt: 1 },
    {
      id: 'a1',
      role: 'assistant',
      text: '',
      reply: 'The brief is ready.',
      status: 'done',
      createdAt: 2,
    },
  ])
  const job = jobs.create(
    'text',
    'Updating chat memory',
    [],
    'qwen',
    {},
    {
      kind: 'prompt-chat-compaction',
      projectId,
      conversationId: conversation.id,
      fromMessageId: null,
      throughMessageId: 'a1',
      contextRevision: 0,
    },
    true,
  )
  job.generationRoute = 'mock'

  await runner.runJob(job)

  assert.equal(job.status, 'done', job.error)
  const context = await repo.loadContext(projectId, conversation.id)
  assert.equal(context.compaction.status, 'idle')
  assert.equal(context.revision, 1)
  assert.deepEqual(context.summary, {
    goal: 'Mock chat memory',
    facts: [],
    decisions: [],
    constraints: [],
    preferences: [],
    referenceNotes: [],
    openQuestions: [],
    chronology: 'Mock compaction checkpoint.',
  })
})
