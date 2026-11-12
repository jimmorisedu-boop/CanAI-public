import assert from 'node:assert/strict'
import test from 'node:test'
import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'
import {
  isWorkspaceTaskTerminal,
  retainWorkspaceTaskRequestId,
  shouldPollWorkspaceTask,
  workspaceTaskActions,
  workspaceTaskStateLabelKey,
} from './AssistantWorkspaceTaskModel'

function task(overrides: Partial<WorkspaceChatTaskView> = {}): WorkspaceChatTaskView {
  return {
    taskId: 'task-1',
    state: 'running',
    canPause: true,
    canResume: false,
    canCancel: true,
    completedOperations: 2,
    modelCallsUsed: 1,
    modelCallsLimit: 4,
    recoveryCount: 0,
    ...overrides,
  }
}

test('completed preparation keeps polling while the admitted package cycle can still pause or recover',()=>{
  for(const status of ['running','paused','blocked'] as const)assert.equal(shouldPollWorkspaceTask('succeeded',status),true)
  assert.equal(shouldPollWorkspaceTask('succeeded','ready'),false);assert.equal(shouldPollWorkspaceTask('succeeded','stopped'),false)
})

test('workspace task actions expose Pause and Cancel while running', () => {
  assert.deepEqual(workspaceTaskActions(task()), { pause: true, resume: false, cancel: true })
})

test('workspace task actions expose Continue and Cancel while paused', () => {
  assert.deepEqual(workspaceTaskActions(task({ state: 'paused', canPause: false, canResume: true })), {
    pause: false,
    resume: true,
    cancel: true,
  })
})

test('terminal workspace task state keeps the existing file review path usable', () => {
  assert.equal(isWorkspaceTaskTerminal('succeeded'), true)
  assert.deepEqual(workspaceTaskActions(task({ state: 'succeeded', canPause: true, canResume: true, canCancel: true })), {
    pause: false,
    resume: false,
    cancel: false,
  })
  assert.equal(shouldPollWorkspaceTask('succeeded'), false)
})

test('paused and recovering workspace tasks remain in the reload poll loop', () => {
  assert.equal(shouldPollWorkspaceTask('paused'), true)
  assert.equal(shouldPollWorkspaceTask('recovering'), true)
  assert.equal(workspaceTaskStateLabelKey('recovering'), 'Recovering')
})

test('uncertain network and 5xx controls keep their idempotency key, 4xx gets a fresh retry', () => {
  assert.equal(retainWorkspaceTaskRequestId(new Error('Connection lost')), true)
  assert.equal(retainWorkspaceTaskRequestId({ status: 503 }), true)
  assert.equal(retainWorkspaceTaskRequestId({ status: 409, code: 'REVISION_CONFLICT' }), false)
  assert.equal(retainWorkspaceTaskRequestId({ status: 404 }), false)
})

