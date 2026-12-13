import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { WorkspaceFileChangeView } from '../../../../packages/workspace-changes/contract.js'
import type { WorkspaceTaskChangesView } from '../../../../packages/workspace-changes/taskContract.js'
import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'
import {
  AssistantTaskChanges,
  isTaskChangeOperation,
  retainTaskChangeRequestId,
  runSingleFlight,
  uniqueTaskChangeFiles,
  uniqueTaskChangePaths,
} from './AssistantTaskChanges'

function task(overrides: Partial<WorkspaceChatTaskView> = {}): WorkspaceChatTaskView {
  return {
    taskId: 'task-1',
    state: 'succeeded',
    canPause: false,
    canResume: false,
    canCancel: false,
    completedOperations: 2,
    modelCallsUsed: 1,
    modelCallsLimit: 4,
    recoveryCount: 0,
    ...overrides,
  }
}

const operations = [
  { operationId: 'write-1', changeId: 'change-1', tool: 'workspace.write_text', path: 'brief.md', status: 'done' as const },
  { operationId: 'patch-1', changeId: 'change-2', tool: 'workspace.patch_text', path: 'brief.md', status: 'done' as const },
]

test('task change operation gate accepts successful writes and patch edits only', () => {
  assert.equal(isTaskChangeOperation(operations[0]), true)
  assert.equal(isTaskChangeOperation(operations[1]), true)
  assert.equal(isTaskChangeOperation({ ...operations[0], status: 'error' }), false)
  assert.equal(isTaskChangeOperation({ ...operations[0], changeId: undefined }), false)
  assert.equal(isTaskChangeOperation({ ...operations[0], tool: 'workspace.read_text' }), false)
})

test('task paths are counted once even when several receipts touch one file', () => {
  assert.deepEqual(uniqueTaskChangePaths([{ path: 'brief.md' }, { path: 'brief.md' }, { path: 'notes.md' }]), ['brief.md', 'notes.md'])
  const file = (path: string): WorkspaceFileChangeView => ({
    changeId: path, operationId: path, path, kind: 'modified', status: 'applied', beforeChecksum: null,
    afterChecksum: 'after', canUndo: true, canRedo: false, diff: { lines: [], truncated: false }, history: [],
  })
  const first = file('brief.md')
  const second = file('brief.md')
  assert.equal(uniqueTaskChangeFiles([first, second]).length, 1)
})

test('group task review is gated on a durable terminal task and local receipts', () => {
  const html = renderToStaticMarkup(<AssistantTaskChanges
    projectId="local:p1"
    conversationId="conversation-1"
    messageId="message-1"
    task={task()}
    operations={operations}
  />)
  assert.match(html, /Review task changes/)
  assert.match(html, /assistant-task-changes/)

  assert.equal(renderToStaticMarkup(<AssistantTaskChanges
    projectId="local:p1"
    conversationId="conversation-1"
    messageId="message-1"
    task={task({ state: 'running' })}
    operations={operations}
  />), '')
  assert.match(renderToStaticMarkup(<AssistantTaskChanges
    projectId="cloud:team"
    conversationId="conversation-1"
    messageId="message-1"
    task={task()}
    operations={operations}
  />), /Review task changes/)
})

test('uncertain group mutations retain request identity but clear a real conflict', () => {
  assert.equal(retainTaskChangeRequestId(new Error('Connection lost')), true)
  assert.equal(retainTaskChangeRequestId({ status: 500 }), true)
  assert.equal(retainTaskChangeRequestId({ status: 409, code: 'WORKSPACE_TASK_CHANGES_BUSY' }), true)
  assert.equal(retainTaskChangeRequestId({ status: 409, code: 'WORKSPACE_TASK_CHANGE_CONFLICT' }), false)
  assert.equal(retainTaskChangeRequestId({ status: 404 }), false)
})

test('task review loading is single-flight when StrictMode invokes it twice', async () => {
  const slot: { current: Promise<number> | null } = { current: null }
  let calls = 0
  let resolve!: (value: number) => void
  const pending = new Promise<number>(done => { resolve = done })
  const start = () => { calls += 1; return pending }

  const first = runSingleFlight(slot, start)
  const second = runSingleFlight(slot, start)
  assert.equal(first, second)
  assert.equal(calls, 1)

  resolve(7)
  assert.equal(await first, 7)
  await Promise.resolve()
  assert.equal(slot.current, null)

  const recovered = runSingleFlight(slot, () => Promise.resolve(8))
  assert.equal(await recovered, 8)
})

test('the grouped contract can expose file status, checksums, bounded lines and action history', () => {
  const view: WorkspaceTaskChangesView = {
    taskId: 'task-1',
    status: 'mixed',
    files: [{
      changeId: 'change-1', operationId: 'write-1', path: 'brief.md', kind: 'modified', status: 'applied',
      beforeChecksum: 'before', afterChecksum: 'after', canUndo: true, canRedo: false,
      diff: { lines: [{ kind: 'added', text: 'new', newLine: 1 }], truncated: false },
      history: [],
    }],
    canUndo: true,
    canRedo: false,
    history: [{ id: 'h1', action: 'undo', status: 'done', at: 1 }],
  }
  assert.equal(view.files[0].beforeChecksum, 'before')
  assert.equal(view.history[0].action, 'undo')
})

