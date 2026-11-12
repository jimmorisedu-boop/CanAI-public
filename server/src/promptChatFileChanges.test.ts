import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { PromptChatFileChanges } from './promptChatFileChanges.js'
import { mountPromptChatFileChangeRoutes } from './promptChatFileChangeRoutes.js'
import { WorkspaceError } from './projectWorkspace.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { WorkspaceFileChangeView } from '../../packages/workspace-changes/contract.js'

const location = { projectId: 'project01', conversationId: 'chat01', messageId: 'reply01', operationId: 'write01' }

function fixture() {
  const task = {
    taskId: 'task01', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat', state: 'succeeded',
    projectRef: { source: 'local', id: location.projectId },
    input: { conversationId: location.conversationId, responseMessageId: location.messageId },
    workspaceBinding: { projectId: location.projectId, root: 'C:/private-root', bindingId: 'binding01' },
    receipts: [{ operationId: location.operationId, tool: 'workspace.write_text', status: 'succeeded', result: { changeId: 'change01' } }],
    operationIntents: { write01: { tool: 'workspace.write_text' } },
  } as unknown as AgentTaskRecord
  const view: WorkspaceFileChangeView = {
    changeId: 'change01', operationId: 'write01', path: 'result.md', kind: 'modified', status: 'applied',
    beforeChecksum: 'a'.repeat(64), afterChecksum: 'b'.repeat(64),
    diff: { lines: [{ kind: 'removed', text: 'before' }, { kind: 'added', text: 'after' }], truncated: false },
    canUndo: true, canRedo: false, history: [],
  }
  const events: Array<{ type: string; payload: Record<string, unknown> }> = []
  let fileCalls = 0
  let conflict = false
  const journal = {
    get: async (id: string) => id === task.taskId ? structuredClone(task) : null,
    mutate: async (_id: string, update: (row: AgentTaskRecord) => unknown, event?: { type: string; payload: Record<string, unknown> }) => {
      update(task)
      if (event) events.push(event)
      return structuredClone(task)
    },
    withTaskLock: async <T>(_id: string, operation: () => Promise<T>) => operation(),
  }
  const files = {
    reviewChange: async () => { fileCalls++; return structuredClone(view) },
    revertChange: async (_project: string, _operation: string, action: 'undo' | 'redo') => {
      fileCalls++
      if (conflict) throw new WorkspaceError('File changed after the assistant wrote it', 409, 'WORKSPACE_CHANGE_CONFLICT')
      view.status = action === 'undo' ? 'undone' : 'applied'
      return structuredClone(view)
    },
  }
  const service = new PromptChatFileChanges({
    repository: { findMessage: async (project, conversation, message) =>
      project === location.projectId && conversation === location.conversationId && message === location.messageId
        ? { id: message, role: 'assistant', agentTaskId: task.taskId, text: '', createdAt: 1 } : null },
    journal: journal as never, files,
  })
  return { service, task, events, calls: () => fileCalls, setConflict: () => { conflict = true } }
}

test('file review is bound to the exact conversation, response, local task and trusted write receipt', async () => {
  const value = fixture()
  assert.equal((await value.service.review(location)).path, 'result.md')
  for (const input of [{ ...location, projectId: 'other' }, { ...location, conversationId: 'other' },
    { ...location, messageId: 'other' }, { ...location, operationId: 'other' }]) {
    await assert.rejects(value.service.review(input), WorkspaceError)
  }
  assert.equal(value.calls(), 1)
  value.task.input.responseMessageId = 'unrelated-response'
  await assert.rejects(value.service.review(location), /not found/u)
  assert.equal(value.calls(), 1)
})

test('legacy, active, Cloud and installed-package tasks cannot grant file rollback access', async () => {
  for (const mutate of [
    (task: AgentTaskRecord) => { task.state = 'running' },
    (task: AgentTaskRecord) => { task.projectRef.source = 'cloud' },
    (task: AgentTaskRecord) => { task.installationId = 'installed-copy' },
    (task: AgentTaskRecord) => { delete task.receipts[0].result!.changeId },
    (task: AgentTaskRecord) => { task.operationIntents.write01.tool = 'workspace.read_text' },
  ]) {
    const value = fixture()
    mutate(value.task)
    await assert.rejects(value.service.revert(location, 'undo', 'request01'), WorkspaceError)
    assert.equal(value.calls(), 0)
  }
})

test('undo/redo are pinned by requestId and logged without snapshots or absolute roots', async () => {
  const value = fixture()
  await value.service.revert(location, 'undo', 'request01')
  await value.service.revert(location, 'undo', 'request01')
  await assert.rejects(value.service.revert(location, 'redo', 'request01'), /another file change/u)
  await value.service.revert(location, 'redo', 'request02')
  assert.deepEqual(value.events.map(row => row.type), [
    'workspace.change.requested', 'workspace.change.undone', 'workspace.change.requested', 'workspace.change.restored',
  ])
  assert.doesNotMatch(JSON.stringify(value.events), /private-root|before|after/u)
})

test('conflicts remain failures in the Host journal and never become successful undo events', async () => {
  const value = fixture()
  value.setConflict()
  await assert.rejects(value.service.revert(location, 'undo', 'conflict01'), /changed/u)
  await assert.rejects(value.service.revert(location, 'undo', 'conflict01'), /changed/u)
  assert.deepEqual(value.events.map(row => row.type), ['workspace.change.requested', 'workspace.change.failed'])
})

test('HTTP review/undo routes reject tablet access and validate actions before mutation', async t => {
  for (const tablet of [true, false]) {
    const app = express()
    app.use(express.json())
    app.use((_req, res, next) => { res.locals.remoteTablet = tablet; next() })
    let calls = 0
    const router = express.Router()
    mountPromptChatFileChangeRoutes(router, {
      changes: {
        review: async () => { calls++; return {} as WorkspaceFileChangeView },
        revert: async () => { calls++; return {} as WorkspaceFileChangeView },
      },
      requireProject: async () => 'project01',
      sendError: (res, error) => res.status(error instanceof WorkspaceError ? error.status : 500).json({ error: String(error) }),
    })
    app.use('/api', router)
    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', resolve))
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/prompt-chats/chat01/messages/reply01/file-changes/write01`
    const read = await fetch(base)
    assert.equal(read.status, tablet ? 403 : 200)
    assert.equal(read.headers.get('cache-control'), 'no-store')
    const invalid = await fetch(`${base}/delete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'request01' }) })
    assert.equal(invalid.status, tablet ? 403 : 400)
    const undo = await fetch(`${base}/undo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'request01' }) })
    assert.equal(undo.status, tablet ? 403 : 200)
    assert.equal(calls, tablet ? 0 : 2)
  }
})
