import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { PromptChatDrafts, mountPromptChatDraftRoutes } from './promptChatDrafts.js'
import { draftFixture } from './workspace-drafts/test-fixture.js'

test('draft routes bind exact local chat identity, reject tablet access and replay one apply after restart', async t => {
  const f = await draftFixture(t)
  await f.write('a.txt', 'draft route A\n'); await f.stageCanvas(); await f.finish()
  const location = { projectId: f.projectId, conversationId: 'chat01', messageId: 'reply01' }
  const service = () => new PromptChatDrafts({ journal: f.journal, drafts: f.engine, repository: { findMessage: async (project, chat, message) =>
    project === f.projectId && chat === 'chat01' && message === 'reply01' ? { role: 'assistant', agentTaskId: f.taskId } as never : null } })
  const app = express(); app.use(express.json()); app.use((req, res, next) => { res.locals.remoteTablet = req.headers['x-test-tablet'] === '1'; next() })
  mountPromptChatDraftRoutes(app, { drafts: service(), requireProject: async req => String(req.query.project), sendError: (res, error) => { const row = error as { status?: number; code?: string; message: string }; res.status(row.status ?? 500).json({ error: row.message, code: row.code }) } })
  const server = app.listen(0, '127.0.0.1'); t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  await new Promise<void>(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/prompt-chats/chat01/messages/reply01/draft`
  const request = (suffix = '', body?: unknown, headers?: Record<string, string>) => fetch(`${base}${suffix}?project=${f.projectId}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
  assert.equal((await request('', undefined, { 'x-test-tablet': '1' })).status, 403)
  for (const changed of [{ projectId: 'other' }, { conversationId: 'other' }, { messageId: 'other' }]) await assert.rejects(service().review({ ...location, ...changed }), /not found/u)
  assert.equal((await request('/apply', { requestId: '../bad', expectedRevision: 1 })).status, 400)
  assert.equal((await request('/apply', { requestId: 'apply', expectedRevision: 0 })).status, 409)
  assert.equal(await f.sourceText('a.txt'), 'original A\n')
  const response = await request('/apply', { requestId: 'apply-good', expectedRevision: 1 })
  assert.equal(response.status, 200, await response.clone().text()); assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await response.json() as any).draft.status, 'applied')
  f.restart(); assert.equal((await service().action(location, 'apply', 'apply-good')).status, 'applied')
  assert.equal((await f.boards.load()).revision, 2)
  await assert.rejects(service().action(location, 'discard', 'late-discard'), /applied/u)
})

test('opening the exact chat review recovers a persisted file/canvas application intent', async t => {
  const f = await draftFixture(t); await f.write('a.txt', 'private A\n'); await f.stageCanvas(); await f.finish()
  f.interruptNextCommit(); await assert.rejects(f.engine.actions.apply(await f.task(), 'saved-apply', 1), /Injected crash/u)
  f.restart()
  const service = new PromptChatDrafts({ journal: f.journal, drafts: f.engine, repository: { findMessage: async () => ({ role: 'assistant', agentTaskId: f.taskId }) as never } })
  const result = await service.review({ projectId: f.projectId, conversationId: 'chat01', messageId: 'reply01' })
  assert.equal(result.status, 'applied'); assert.equal(result.board?.revision, 2)
})
