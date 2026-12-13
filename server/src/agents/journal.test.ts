import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import type { AgentCheckpointPayload } from '../../../packages/agent-protocol/index.js'
import { AgentProtocolError } from './validation.js'
import { AgentTaskJournal, type JournalOptions } from './journal.js'
import type { AgentTaskRecord } from './types.js'

async function fixture(options: Pick<JournalOptions, 'renameFile'> = {}) {
  const temporaryRoot = path.resolve(import.meta.dirname, '../../../artifacts/.tmp')
  await fs.mkdir(temporaryRoot, { recursive: true })
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'canai-agent-journal-'))
  const workspaceRoot = path.join(root, 'work')
  const journal = new AgentTaskJournal(path.join(root, 'journal.json'), { ...options, workspaceRoot, checkpointRoot: path.join(root, 'checkpoints') })
  const task: AgentTaskRecord = {
    taskId: 'task-journal', requestId: 'request-journal', requestHash: 'hash', packageId: 'canai.demo', packageVersion: '1.0.0', packageSha: 'sha', protocolVersion: '1.0',
    projectRef: { source: 'local', id: 'board-journal' }, ownerId: 'owner', controllerId: 'owner', taskType: 'demo-plan', instruction: 'test', input: {}, inputs: [], workspaceId: 'workspace-journal', workspacePath: 'task-journal', state: 'queued', revision: 1, eventCursor: 0,
    currentMessageAcks: {}, operationIntents: {}, controlReceipts: {}, decisionReceipts: {}, receipts: [], reviews: [], decisions: [], artifacts: [], canvasItems: [], pendingCanvasItems: [], createdAt: Date.now(), updatedAt: Date.now(),
  }
  await fs.mkdir(path.join(workspaceRoot, task.workspacePath, 'output'), { recursive: true })
  return { root, journal, task }
}

test('checkpoint is atomically immutable and journal events have bounded cursors', async (t) => {
  const { root, journal, task } = await fixture()
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await journal.create(task)
  const body = Buffer.from('checkpoint body')
  const file = path.join(root, 'work', task.workspacePath, 'output', 'plan.txt')
  await fs.writeFile(file, body)
  const checkpoint: AgentCheckpointPayload = {
    checkpointId: 'checkpoint-1', stateVersion: 1, state: { phase: 'planned' },
    files: [{ path: 'output/plan.txt', checksum: crypto.createHash('sha256').update(body).digest('hex') }],
  }
  const verify = async (value: AgentCheckpointPayload) => {
    const bytes = await fs.readFile(path.join(root, 'work', task.workspacePath, value.files[0].path))
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), value.files[0].checksum)
  }
  const first = await journal.writeCheckpoint(task, checkpoint, verify)
  assert.equal(first, journal.checkpointPath(task.taskId, checkpoint.checkpointId))
  assert.equal(await journal.writeCheckpoint(task, checkpoint, verify), first)
  await assert.rejects(journal.writeCheckpoint(task, { ...checkpoint, state: { phase: 'changed' } }, verify), (error: unknown) => {
    assert.ok(error instanceof AgentProtocolError)
    assert.equal(error.code, 'CHECKPOINT_CONFLICT')
    return true
  })
  await journal.mutate(task.taskId, (entry) => { entry.state = 'running' }, { type: 'state.changed', payload: { phase: 'running' } })
  await journal.mutate(task.taskId, (entry) => { entry.state = 'paused' }, { type: 'state.changed', payload: { phase: 'paused' } })
  const events = await journal.events(task.taskId, 0)
  assert.deepEqual(events.map((event) => event.cursor), [1, 2])
})

test('failed journal write does not leak an unpersisted receipt into memory or a retry', async (t) => {
  const { root, journal, task } = await fixture()
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  await journal.create(task)
  const internals = journal as unknown as { write: (document: unknown) => Promise<void> }
  const originalWrite = internals.write.bind(journal)
  let fail = true
  internals.write = async (document: unknown) => {
    if (fail) {
      fail = false
      throw new Error('forced journal write failure')
    }
    return originalWrite(document)
  }
  const receipt = {
    operationId: 'durable-op', tool: 'artifact.publish' as const, receiptId: 'receipt-durable', status: 'succeeded' as const,
    result: {}, argumentsHash: 'args', createdAt: 1,
  }
  await assert.rejects(journal.mutate(task.taskId, (entry) => { entry.receipts.push(receipt) }, { type: 'tool.result', payload: receipt as unknown as Record<string, unknown> }), /forced journal write failure/u)
  assert.equal((await journal.get(task.taskId))!.receipts.length, 0)
  const reopened = new AgentTaskJournal(path.join(root, 'journal.json'), { workspaceRoot: path.join(root, 'work'), checkpointRoot: path.join(root, 'checkpoints') })
  assert.equal((await reopened.get(task.taskId))!.receipts.length, 0)
  await journal.mutate(task.taskId, (entry) => { entry.receipts.push(receipt) }, { type: 'tool.result', payload: receipt as unknown as Record<string, unknown> })
  const reopenedAfterRetry = new AgentTaskJournal(path.join(root, 'journal.json'), { workspaceRoot: path.join(root, 'work'), checkpointRoot: path.join(root, 'checkpoints') })
  assert.equal((await reopenedAfterRetry.get(task.taskId))!.receipts.length, 1)
})

test('transient rename denial retries persistence without repeating a mutation or event', async t => {
  let failures = 0, attempts = 0
  const value = await fixture({ renameFile: async (from, to) => {
    attempts++
    if (failures-- > 0) throw Object.assign(new Error('file temporarily locked'), { code: 'EPERM' })
    await fs.rename(from, to)
  } })
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  await value.journal.create(value.task)
  attempts = 0; failures = 2
  let updates = 0
  await value.journal.mutate(value.task.taskId, entry => { updates++; entry.state = 'paused' }, { type: 'task.paused', payload: {} })
  assert.equal(attempts, 3); assert.equal(updates, 1)
  const disk = JSON.parse(await fs.readFile(path.join(value.root, 'journal.json'), 'utf8'))
  assert.equal(disk.tasks[0].state, 'paused')
  assert.equal(disk.events[value.task.taskId].length, 1)
  assert.equal((await value.journal.events(value.task.taskId, 0)).length, 1)
})

test('permanent rename denial preserves the durable document and publishes no event', async t => {
  let deny = false
  const value = await fixture({ renameFile: async (from, to) => {
    if (deny) throw Object.assign(new Error('locked permanently'), { code: 'EPERM' })
    await fs.rename(from, to)
  } })
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  await value.journal.create(value.task)
  deny = true
  await assert.rejects(value.journal.mutate(value.task.taskId, entry => { entry.state = 'paused' }, { type: 'task.paused', payload: {} }), /locked permanently/u)
  assert.equal((await value.journal.get(value.task.taskId))?.state, 'queued')
  const disk = JSON.parse(await fs.readFile(path.join(value.root, 'journal.json'), 'utf8'))
  assert.equal(disk.tasks[0].state, 'queued'); assert.equal(disk.events[value.task.taskId].length, 0)
})

test('corrupt primary journal recovers from .bak without overwriting .bak and renames corrupt file', async (t) => {
  const { root, journal, task } = await fixture()
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  await journal.create(task)
  await journal.mutate(task.taskId, (entry) => { entry.state = 'running' }, { type: 'task.started', payload: {} })
  const journalFile = path.join(root, 'journal.json')
  const backupBefore = await fs.readFile(`${journalFile}.bak`, 'utf8')
  const corruptPayload = '{"tasks": ['
  await fs.writeFile(journalFile, corruptPayload, 'utf8')

  const reopened = new AgentTaskJournal(journalFile, {
    workspaceRoot: path.join(root, 'work'),
    checkpointRoot: path.join(root, 'checkpoints'),
  })
  const restored = await reopened.get(task.taskId)
  assert.equal(restored?.taskId, task.taskId)
  const files = await fs.readdir(root)
  const corruptCopy = files.find((name) => name.startsWith('journal.json.corrupt-'))
  assert.ok(corruptCopy, 'corrupt primary should be preserved under .corrupt-*')
  assert.equal(await fs.readFile(path.join(root, corruptCopy!), 'utf8'), corruptPayload)
  assert.equal(await fs.readFile(`${journalFile}.bak`, 'utf8'), backupBefore)
})
