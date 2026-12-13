import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantFileActivity } from './AssistantFileActivity'
import { retainFileChangeRequestId } from './AssistantFileChangeReview'

test('an uncertain file mutation keeps its request identity for recovery', () => {
  assert.equal(retainFileChangeRequestId(new Error('Connection lost')), true)
  assert.equal(retainFileChangeRequestId({ status: 500 }), true)
  assert.equal(retainFileChangeRequestId({ status: 409, code: 'WORKSPACE_FILE_CHANGE_BUSY' }), true)
  assert.equal(retainFileChangeRequestId({ status: 409, code: 'WORKSPACE_FILE_CHANGE_CONFLICT' }), false)
  assert.equal(retainFileChangeRequestId({ status: 404 }), false)
})
import { isReviewableFileOperation } from './AssistantFileChangeReview'

test('file journal exposes operation results and keeps paths as text', () => {
  const html = renderToStaticMarkup(<AssistantFileActivity projectId="p1" message={{
    id: 'a1', role: 'assistant', text: '', createdAt: 1, status: 'done', workspaceAgent: true,
    agentTaskId: 'task1', workspaceOperations: [
      { operationId: '1', tool: 'workspace.read_text', path: 'brief.md', status: 'done' },
      { operationId: '2', tool: 'workspace.write_text', path: '<script>.md', status: 'error', error: 'File changed' },
    ],
  }} />)
  assert.match(html, /File activity/)
  assert.match(html, /Read file/)
  assert.match(html, /brief\.md/)
  assert.match(html, /&lt;script&gt;\.md/)
  assert.match(html, /File changed/)
  assert.match(html, /Open project folder/)
  assert.doesNotMatch(html, /<script>/)
})

test('ordinary assistant responses do not show a file journal', () => {
  assert.equal(renderToStaticMarkup(<AssistantFileActivity message={{
    id: 'a1', role: 'assistant', text: '', createdAt: 1, status: 'done',
  }} />), '')
})

test('successful pinned writes expose review changes in the local conversation', () => {
  const message = {
    id: 'a2', role: 'assistant' as const, text: '', createdAt: 1, status: 'done' as const, workspaceAgent: true,
    workspaceOperations: [{ operationId: 'write-1', tool: 'workspace.write_text', path: 'summary.md', status: 'done' as const, changeId: 'change-1' }],
  }
  assert.equal(isReviewableFileOperation(message, message.workspaceOperations[0], 'local:p1', 'conversation-1'), true)
  const html = renderToStaticMarkup(<AssistantFileActivity projectId="local:p1" conversationId="conversation-1" message={message} />)
  assert.match(html, /Review changes/)
  assert.match(html, /assistant-file-change-toggle/)
})

test('legacy and running writes do not offer a change review control', () => {
  const legacy = {
    id: 'a3', role: 'assistant' as const, text: '', createdAt: 1, status: 'done' as const, workspaceAgent: true,
    workspaceOperations: [{ operationId: 'write-2', tool: 'workspace.write_text', path: 'old.md', status: 'done' as const }],
  }
  const running = {
    ...legacy,
    id: 'a4', status: 'running' as const,
    workspaceOperations: [{ ...legacy.workspaceOperations[0], changeId: 'change-running' }],
  }
  assert.equal(isReviewableFileOperation(legacy, legacy.workspaceOperations[0], 'local:p1', 'conversation-1'), false)
  assert.equal(isReviewableFileOperation(running, running.workspaceOperations[0], 'local:p1', 'conversation-1'), false)
  assert.doesNotMatch(renderToStaticMarkup(<AssistantFileActivity projectId="local:p1" conversationId="conversation-1" message={legacy} />), /Review changes/)
  assert.doesNotMatch(renderToStaticMarkup(<AssistantFileActivity projectId="local:p1" conversationId="conversation-1" message={running} />), /Review changes/)
})

test('durable running task exposes resumable controls and keeps the review hidden', () => {
  const html = renderToStaticMarkup(<AssistantFileActivity projectId="local:p1" conversationId="conversation-1" message={{
    id: 'a5', role: 'assistant', text: '', createdAt: 1, status: 'done', workspaceAgent: true, progressText: 'Reading files',
    agentTaskId: 'task-running',
    workspaceTask: {
      taskId: 'task-running', state: 'running', canPause: true, canResume: false, canCancel: true,
      completedOperations: 1, modelCallsUsed: 1, modelCallsLimit: 4, recoveryCount: 0,
    },
    workspaceOperations: [{ operationId: 'write-active', tool: 'workspace.write_text', path: 'summary.md', status: 'done', changeId: 'change-active' }],
  }} />)
  const technicalStart = html.indexOf('<details class="assistant-file-activity"')
  assert.ok(technicalStart > 0)
  assert.match(html.slice(0, technicalStart), /Reading files/)
  assert.doesNotMatch(html.slice(0, technicalStart), /summary\.md/)
  assert.match(html, /Pause task/)
  assert.match(html, /Cancel task/)
  assert.doesNotMatch(html, /Review changes/)
  assert.doesNotMatch(html, /class="assistant-file-activity" open/)
})

test('terminal task view unlocks the existing change review without changing the persisted status', () => {
  const html = renderToStaticMarkup(<AssistantFileActivity projectId="local:p1" conversationId="conversation-1" message={{
    id: 'a6', role: 'assistant', text: '', createdAt: 1, status: 'running', workspaceAgent: true,
    agentTaskId: 'task-done',
    workspaceTask: {
      taskId: 'task-done', state: 'succeeded', canPause: false, canResume: false, canCancel: false,
      completedOperations: 2, modelCallsUsed: 2, modelCallsLimit: 4, recoveryCount: 0,
    },
    workspaceOperations: [{ operationId: 'write-done', tool: 'workspace.write_text', path: 'summary.md', status: 'done', changeId: 'change-done' }],
  }} />)
  const technicalStart = html.indexOf('<details class="assistant-file-activity"')
  assert.ok(technicalStart > 0)
  const primary = html.slice(0, technicalStart)
  assert.match(primary, /Review changes/)
  assert.equal((html.match(/Review changes/g) ?? []).length, 1)
  assert.doesNotMatch(html, /class="assistant-file-activity" open/)
  assert.match(html, /Review changes/)
  assert.doesNotMatch(html, /Pause task/)
})

test('terminal canvas results stay actionable before the collapsed technical journal', () => {
  const html = renderToStaticMarkup(<AssistantFileActivity projectId="local:p1" conversationId="conversation-1" onRevealCanvasItems={() => {}} message={{
    id: 'a7', role: 'assistant', text: '', createdAt: 1, status: 'done', workspaceAgent: true,
    agentTaskId: 'task-results',
    workspaceTask: {
      taskId: 'task-results', state: 'succeeded', canPause: false, canResume: false, canCancel: false,
      completedOperations: 2, modelCallsUsed: 2, modelCallsLimit: 4, recoveryCount: 0, canvasItemIds: ['canvas-1'],
    },
    workspaceOperations: [{ operationId: 'place-result', tool: 'canvas.create_results', status: 'done' }],
  }} />)
  const technicalStart = html.indexOf('<details class="assistant-file-activity"')
  assert.ok(technicalStart > 0)
  assert.match(html.slice(0, technicalStart), /Show results on canvas/)
  assert.doesNotMatch(html, /class="assistant-file-activity" open/)
})

test('terminal drafts expose review before technical task metrics', () => {
  const html = renderToStaticMarkup(<AssistantFileActivity projectId="local:p1" conversationId="conversation-1" message={{
    id: 'a8', role: 'assistant', text: '', createdAt: 1, status: 'done', workspaceAgent: true,
    agentTaskId: 'task-draft',
    workspaceTask: {
      taskId: 'task-draft', state: 'succeeded', canPause: false, canResume: false, canCancel: false,
      completedOperations: 3, modelCallsUsed: 2, modelCallsLimit: 4, recoveryCount: 0,
      draft: { status: 'ready', mode: 'copy' },
    },
  }} />)
  const technicalStart = html.indexOf('<details class="assistant-file-activity"')
  assert.ok(technicalStart > 0)
  assert.match(html.slice(0, technicalStart), /Review draft/)
  assert.doesNotMatch(html.slice(0, technicalStart), /Completed operations:/)
  assert.doesNotMatch(html, /class="assistant-file-activity" open/)
})
