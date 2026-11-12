import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'
import { AssistantWorkspaceTaskControls } from './AssistantWorkspaceTask'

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

test('running workspace task renders state, bounded metrics, Pause and terminal Cancel', () => {
  const html = renderToStaticMarkup(<AssistantWorkspaceTaskControls task={task({ progressText: 'Reading the brief' })} onAction={() => undefined} />)
  assert.match(html, /Running/)
  assert.match(html, /Completed operations: 2/)
  assert.match(html, /Model calls: 1 \/ 4/)
  assert.match(html, /Pause task/)
  assert.match(html, /Cancel task/)
  assert.match(html, /Pause keeps progress; Stop ends this task/)
})

test('paused workspace task renders Continue without creating a second-message affordance', () => {
  const html = renderToStaticMarkup(<AssistantWorkspaceTaskControls task={task({ state: 'paused', canPause: false, canResume: true })} onAction={() => undefined} />)
  assert.match(html, /Paused/)
  assert.match(html, /Continue task/)
  assert.match(html, /Cancel task/)
  assert.doesNotMatch(html, />Pause task</)
})

test('recovered terminal task keeps its error and log metrics while hiding lifecycle controls', () => {
  const html = renderToStaticMarkup(<AssistantWorkspaceTaskControls task={task({ state: 'failed', canPause: true, canResume: true, canCancel: true, recoveryCount: 2, error: 'Folder is stale' })} onAction={() => undefined} />)
  assert.match(html, /Failed/)
  assert.match(html, /Recovered · 2/)
  assert.match(html, /Folder is stale/)
  assert.doesNotMatch(html, /Pause task/)
  assert.doesNotMatch(html, /Continue task/)
  assert.doesNotMatch(html, /Cancel task/)
})

test('status and control errors remain visible alongside the file log', () => {
  const html = renderToStaticMarkup(<AssistantWorkspaceTaskControls
    task={task({ state: 'recovering' })}
    statusError="The connected folder is unavailable"
    controlError="The selected model is no longer available"
    onAction={() => undefined}
  />)
  assert.match(html, /Recovering/)
  assert.match(html, /The connected folder is unavailable/)
  assert.match(html, /The selected model is no longer available/)
})

test('durable plan marks the current step and preserves incomplete work after a restart', () => {
  const html = renderToStaticMarkup(<AssistantWorkspaceTaskControls task={task({
    state: 'paused', canPause: false, canResume: true, recoveryCount: 1,
    plan: { updatedAt: 100, steps: [
      { id: 'inspect', title: 'Inspect project rules', status: 'completed' },
      { id: 'edit', title: 'Repair the selected sources', status: 'in_progress' },
      { id: 'verify', title: 'Run tests and build', status: 'pending' },
    ] },
  })} onAction={() => undefined} />)
  assert.match(html, /Task plan/)
  assert.match(html, /Steps completed: 1 \/ 3/)
  assert.match(html, /aria-current="step"/)
  assert.match(html, /Repair the selected sources/)
  assert.match(html, /Run tests and build/)
  assert.match(html, /Continue task/)
})

test('context lists relative rule sources as escaped text without exposing file contents', () => {
  const html = renderToStaticMarkup(<AssistantWorkspaceTaskControls task={task({
    context: { refreshedAt: 100, changed: true, truncated: true, sources: [
      { path: 'AGENTS.md', checksum: 'abc' },
      { path: 'src/<img onerror=alert(1)>/AGENTS.md', checksum: 'def' },
    ] },
    plan: { updatedAt: 100, explanation: '<script>unsafe()</script>', steps: [
      { id: 'rule', title: '<b>Follow instructions</b>', status: 'pending' },
    ] },
  })} onAction={() => undefined} />)
  assert.match(html, /Context sources: 2/)
  assert.match(html, /AGENTS.md/)
  assert.match(html, /context refreshed/)
  assert.match(html, /context is partial/)
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>|<img|<b>Follow/)
})

test('an exhausted task requires a continuation estimate and cannot use ordinary resume', () => {
  const html = renderToStaticMarkup(<AssistantWorkspaceTaskControls task={task({
    state: 'paused', canPause: false, canResume: true, budgetExhausted: true, canExtendBudget: true,
    modelCallsUsed: 24, modelCallsLimit: 24,
  })} onAction={() => undefined} onExtendBudget={() => undefined} />)
  assert.match(html, /Progress is saved/)
  assert.match(html, /Review continuation estimate/)
  assert.doesNotMatch(html, />Continue task</)
  assert.match(html, /Cancel task/)
  const unavailable = renderToStaticMarkup(<AssistantWorkspaceTaskControls task={task({
    state: 'paused', canResume: true, budgetExhausted: true, canExtendBudget: true,
  })} enabled={false} onAction={() => undefined} onExtendBudget={() => undefined} />)
  assert.doesNotMatch(unavailable, /<button/)
})

