import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { WorkspaceCheckRunView } from '../../../../packages/workspace-checks/contract.js'
import {
  AssistantProjectCheckRow,
  displayProjectPath,
  formatCheckDuration,
  hasProjectChecks,
  isLocalProjectChecksGate,
  shouldPollProjectChecks,
  sortProjectCheckRuns,
} from './AssistantProjectChecks'
import type { PromptChatMessage } from './promptChatTypes'

const translate = ((message: string, params?: { 0?: string }) => message.replace('{0}', params?.[0] ?? '{0}')) as ReturnType<typeof import('../../i18n/context').useT>

function run(overrides: Partial<WorkspaceCheckRunView> = {}): WorkspaceCheckRunView {
  return {
    runId: 'run-1', operationId: 'op-1', check: 'test', projectPath: 'client', commandLabel: 'npm run test',
    status: 'passed', exitCode: 0, startedAt: 1_000, finishedAt: 2_000, durationMs: 1_000,
    stdout: '', stderr: '', truncated: false, ...overrides,
  }
}

function message(overrides: Partial<PromptChatMessage> = {}): PromptChatMessage {
  return { id: 'message-1', role: 'assistant', text: '', createdAt: 1, ...overrides }
}

test('project checks escape output and show bounded-output state', () => {
  const html = renderToStaticMarkup(<AssistantProjectCheckRow t={translate} run={run({
    stdout: '<script>alert(1)</script>', stderr: 'compiler output', truncated: true,
  })} />)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /Output truncated to keep the check log bounded\./)
  assert.match(html, /stdout/)
  assert.match(html, /stderr/)
})

test('failed test remains before a later passed test and build', () => {
  const failed = run({ runId: 'failed', operationId: 'op-failed', status: 'failed', exitCode: 1, startedAt: 1_000, commandLabel: 'npm run test' })
  const passed = run({ runId: 'passed', operationId: 'op-passed', status: 'passed', exitCode: 0, startedAt: 2_000, commandLabel: 'npm run test' })
  const build = run({ runId: 'build', operationId: 'op-build', check: 'build', status: 'passed', exitCode: 0, startedAt: 3_000, commandLabel: 'npm run build' })
  const ordered = sortProjectCheckRuns([build, passed, failed])
  assert.deepEqual(ordered.map(item => [item.status, item.check]), [['failed', 'test'], ['passed', 'test'], ['passed', 'build']])
  const html = ordered.map(item => renderToStaticMarkup(<AssistantProjectCheckRow t={translate} run={item} />)).join('')
  assert.match(html, /Failed/)
  assert.match(html, /Passed/)
  assert.match(html, /npm run build/)
})

test('transport/local gates are separate from check failures', () => {
  assert.equal(isLocalProjectChecksGate('local:project-1'), true)
  assert.equal(isLocalProjectChecksGate('project-1'), true)
  assert.equal(isLocalProjectChecksGate('cloud:project-1'), false)
  assert.equal(isLocalProjectChecksGate('tablet:project-1'), false)
  assert.equal(isLocalProjectChecksGate(undefined), false)
  assert.equal(hasProjectChecks(message({ workspaceChecksEnabled: true })), true)
  assert.equal(hasProjectChecks(message({ workspaceOperations: [{ operationId: 'o', tool: 'workspace.run_check', status: 'done' }] })), true)
  assert.equal(hasProjectChecks(message({ workspaceOperations: [{ operationId: 'o', tool: 'workspace.read_text', status: 'done' }] })), false)
})

test('durable task and running rows keep the read poll alive; terminal rows stop it', () => {
  assert.equal(shouldPollProjectChecks('paused', []), true)
  assert.equal(shouldPollProjectChecks('running', []), true)
  assert.equal(shouldPollProjectChecks('done', [run({ status: 'passed' })]), false)
  assert.equal(shouldPollProjectChecks(undefined, [run({ status: 'running' })]), true)
  assert.equal(shouldPollProjectChecks(undefined, [run({ status: 'failed' })]), false)
})

test('project paths and durations stay compact', () => {
  assert.equal(displayProjectPath('./packages/workspace-checks'), 'packages/workspace-checks')
  assert.equal(displayProjectPath('packages\\workspace-checks'), 'packages/workspace-checks')
  assert.equal(displayProjectPath('C:\\Projects\\CanAI\\client'), 'CanAI/client')
  assert.equal(formatCheckDuration(420), '420 ms')
  assert.equal(formatCheckDuration(1_500), '1.5 s')
  assert.equal(formatCheckDuration(undefined), '—')
})

