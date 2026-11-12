import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantDirectoryChanges, AssistantPathOperations, pathBelongsToOperation } from './AssistantPathChanges'
import { AssistantTaskChanges } from './AssistantTaskChanges'
import { DraftDetails } from './AssistantTaskDraftDetails'
import type { WorkspaceDraftView } from '../../../../packages/workspace-drafts/contract'

const operation = { operationId: 'move-1', action: 'move' as const, kind: 'directory' as const, source: 'source', target: 'archive/<folder>', entries: 2, kept: false }
test('path review groups a folder move, escapes names and offers one whole-operation Keep action', () => {
  const html = renderToStaticMarkup(<AssistantPathOperations operations={[operation]} onKeep={() => {}} />)
  assert.match(html, /Move folder/u); assert.match(html, /archive\/&lt;folder&gt;/u)
  assert.equal((html.match(/Keep original paths/gu) ?? []).length, 1)
  assert.equal(pathBelongsToOperation('source/file.txt', [operation]), true)
  assert.equal(pathBelongsToOperation('source-other/file.txt', [operation]), false)
  assert.equal(pathBelongsToOperation('source/file.txt', [{ ...operation, kept: true }]), false)
  const kept = renderToStaticMarkup(<AssistantPathOperations operations={[{ ...operation, kept: true }]} onKeep={() => {}} />)
  assert.match(kept, /Original paths kept/u); assert.doesNotMatch(kept, /<button/u)
})
test('empty directories remain visible and do not expose a partial Keep inside a folder move', () => {
  const html = renderToStaticMarkup(<AssistantDirectoryChanges directories={[{ path: 'source/empty', kind: 'deleted' }]} operations={[operation]} onKeep={() => {}} />)
  assert.match(html, /source\/empty\//u); assert.match(html, /Deleted/u)
  assert.doesNotMatch(html, /<button/u)
})
test('directory-only completed tasks expose common change history without file receipts or canvas objects', () => {
  const task = { taskId: 'task-1', state: 'succeeded' as const, canPause: false, canResume: false, canCancel: false, completedOperations: 1, modelCallsUsed: 1, modelCallsLimit: 4, recoveryCount: 0, filesystemChanges: true }
  const html = renderToStaticMarkup(<AssistantTaskChanges projectId="local:p1" conversationId="c1" messageId="m1" task={task} operations={[]} />)
  assert.match(html, /Review task changes/u)
})
test('deleted file review shows the saved original text and whole path cancellation', () => {
  const view: WorkspaceDraftView = { taskId: 'task01', status: 'ready', mode: 'copy', createdAt: 1, files: [{ path: 'old.txt', kind: 'deleted', beforeChecksum: 'a', afterChecksum: null, beforeBytes: 8, afterBytes: 0, diff: { lines: [{ kind: 'removed', text: 'original', oldLine: 1 }], truncated: false } }], pathOperations: [{ ...operation, action: 'delete', kind: 'file', source: 'old.txt', target: undefined }], canvas: [], canApply: true, canDiscard: true, requiredChecks: [], checksCurrent: true, history: [] }
  const html = renderToStaticMarkup(<DraftDetails view={view} busy={false} onKeep={() => {}} />)
  assert.match(html, /Delete file/u); assert.match(html, /original/u)
  assert.match(html, /Keep original paths/u); assert.doesNotMatch(html, /Keep original file/u)
})
