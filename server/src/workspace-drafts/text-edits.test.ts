import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { draftFixture } from './test-fixture.js'
import { PromptChatTaskChanges } from '../promptChatTaskChanges.js'
import { WorkspaceCombinedChanges } from '../workspaceCombinedChanges.js'

async function setup(t: Parameters<typeof draftFixture>[0], linked = false) {
  const f = await draftFixture(t, { paths: true })
  const before: Record<string, unknown> = { ...f.original, text: 'original A\n', name: 'My brief', fontSize: 23, rotation: 7, mark: 3,
    ...(linked ? { workspaceTextFile: { version: 1, projectId: f.projectId, bindingId: (await f.task()).workspaceBinding!.bindingId, path: 'a.txt' } } : {}) }
  await f.boards.mutate(f.projectId, raw => ({ ...raw as object, items: [before] }))
  await f.journal.mutate(f.taskId, entry => {
    entry.input.workspaceStage12 = true
    entry.inputs = [{ itemId: 'original', artifactId: 'frozen', kind: 'text', text: 'original A\n', caption: 'My brief', checksum: f.hash('original A\n'), revision: 1, canvasTextSource: structuredClone(before) }]
  })
  await f.engine.scope(await f.task())
  const propose = async (args: Record<string, unknown> = { itemId: 'original', text: 'Short revised brief\n', path: 'a.txt' }, id = 'text-edit') => f.engine.textEdits.execute(await f.task(), args, id)
  const location = { projectId: f.projectId, conversationId: 'chat01', messageId: 'reply01' }
  const history = () => new PromptChatTaskChanges({ repository: { findMessage: async () => ({ role: 'assistant', agentTaskId: f.taskId }) as never }, journal: f.journal, files: f.files, drafts: f.engine, combined: new WorkspaceCombinedChanges(f.journal, f.boards) })
  const change = async (action: 'undo' | 'redo', id = action) => history().revert(location, action, id, (await f.boards.load()).revision)
  const card = async () => ((await f.boards.load()).snapshot as {items:Record<string,unknown>[]}).items[0]!
  const apply = async (id = 'apply-text') => f.engine.actions.apply(await f.task(), id, (await f.boards.load()).revision)
  return { f, before, propose, location, history, change, card, apply }
}

test('one linked proposal previews and updates the same card/file; restart, undo and redo keep exact metadata', async t => {
  const { f, before, propose, card, apply, change } = await setup(t)
  await propose(); await f.finish()
  assert.deepEqual(await card(), before); assert.equal(await f.sourceText('a.txt'), 'original A\n')
  const review = await f.engine.review(await f.task())
  assert.equal(review.canApply, true, review.conflict); assert.deepEqual(review.canvas[0]!.before, before)
  assert.equal(review.canvas[0]!.linkedPath, 'a.txt'); assert.equal(review.files[0]!.kind, 'modified')
  f.restart(); await apply()
  const after = await card(); assert.equal(after.id, before.id); assert.equal(after.text, 'Short revised brief\n')
  assert.deepEqual({ ...after, text: before.text, workspaceTextFile: undefined }, { ...before, workspaceTextFile: undefined })
  assert.equal(await f.sourceText('a.txt'), after.text)
  const stat = await fs.stat(path.join(f.source, 'a.txt')), board = await f.boards.load()
  f.restart(); await f.engine.actions.apply(await f.task(), 'apply-text', 0)
  assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, stat.mtimeMs); assert.deepEqual(await f.boards.load(), board)
  await change('undo'); assert.deepEqual(await card(), before); assert.equal(await f.sourceText('a.txt'), before.text)
  f.restart(); await change('redo'); assert.deepEqual(await card(), after); assert.equal(await f.sourceText('a.txt'), after.text)
  const nextStat = await fs.stat(path.join(f.source, 'a.txt')); await change('redo')
  assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, nextStat.mtimeMs)
})

test('existing link finds the same file without path; creating a first file is undone together with the link', async t => {
  const one = await setup(t, true)
  await one.propose({ itemId: 'original', text: 'Revised linked content' }); await one.f.finish(); await one.apply()
  assert.equal((await one.card()).text, 'Revised linked content')
  const two = await setup(t)
  await two.propose({ itemId: 'original', text: 'New file content', path: 'new-brief.md' }); await two.f.finish(); await two.apply()
  assert.equal(await two.f.sourceText('new-brief.md'), 'New file content'); await two.change('undo')
  await assert.rejects(two.f.sourceText('new-brief.md'), { code: 'ENOENT' }); assert.deepEqual(await two.card(), two.before)
})

for (const target of ['card', 'file'] as const) test(`manual ${target} edit before Apply prevents ALL original writes`, async t => {
  const { f, before, propose, apply, card } = await setup(t)
  await propose(); await f.finish()
  if (target === 'file') await fs.writeFile(path.join(f.source, 'a.txt'), 'My later file edit')
  else await f.boards.mutate(f.projectId, raw => ({ ...raw as object, items: [{ ...before, text: 'My later card edit' }] }))
  const prior = await f.boards.load(), file = await f.sourceText('a.txt')
  assert.equal((await f.engine.review(await f.task())).canApply, false)
  await assert.rejects(apply(), /changed|conflict/iu)
  assert.deepEqual(await f.boards.load(), prior); assert.equal(await f.sourceText('a.txt'), file)
  if (target === 'file') assert.deepEqual(await card(), before)
})

for (const action of ['undo', 'redo'] as const) test(`manual edits stop ${action} before file writes, including original version after undo`, async t => {
  const { f, propose, apply, change, card } = await setup(t)
  await propose(); await f.finish(); await apply(); if (action === 'redo') await change('undo')
  const current = await card()
  await f.boards.mutate(f.projectId, raw => ({ ...raw as object, items: [{ ...current, fontSize: 31 }] }))
  const board = await f.boards.load(), file = await f.sourceText('a.txt'), stat = await fs.stat(path.join(f.source, 'a.txt'))
  await assert.rejects(change(action), /changed/iu)
  assert.deepEqual(await f.boards.load(), board); assert.equal(await f.sourceText('a.txt'), file)
  assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, stat.mtimeMs)
})

test('mismatched existing content, wrong item/folder/path and old task authority are rejected', async t => {
  const { f, propose } = await setup(t, true)
  for (const args of [{ itemId: 'other', text: 'Bad', path: 'a.txt' }, { itemId: 'original', text: 'Bad', path: 'b.txt' }, { itemId: 'original', text: 'Bad', path: '../outside.txt' }]) await assert.rejects(propose(args))
  await fs.writeFile(path.join((await f.task()).workspaceDraft!.root, 'a.txt'), 'Different private content')
  await assert.rejects(propose(), /differs/iu)
  await f.journal.mutate(f.taskId, entry => { entry.input.workspaceStage12 = false })
  await assert.rejects(propose(), /requires/iu)
  assert.equal(await f.sourceText('a.txt'), 'original A\n')
})

test('replaying a staged operation after restart does not rewrite its private file; drift blocks Apply', async t => {
  const { f, propose, apply } = await setup(t)
  await propose(); const file = path.join((await f.task()).workspaceDraft!.root, 'a.txt'), stat = await fs.stat(file)
  f.restart(); await propose(); assert.equal((await fs.stat(file)).mtimeMs, stat.mtimeMs)
  await f.write('a.txt', 'A separate tool changed this file'); await f.finish()
  assert.equal((await f.engine.review(await f.task())).canApply, false)
  await assert.rejects(apply(), /differ/iu); assert.equal(await f.sourceText('a.txt'), 'original A\n')
})

test('keeping a linked file excludes its card proposal too', async t => {
  const { f, propose, card, before } = await setup(t)
  await propose(); await f.finish()
  const view = await f.engine.actions.keep(await f.task(), 'a.txt', 'keep-both')
  assert.equal(view.canvas.length, 0); assert.equal(view.files.length, 0); assert.deepEqual(await card(), before)
  assert.ok(f.events.some(row => row.type === 'workspace.text_edit.proposed'))
})

test('torn file/card application resumes without repeating file writes', async t => {
  const { f, propose, apply, card, before } = await setup(t)
  await propose(); await f.finish(); f.interruptNextCommit()
  await assert.rejects(apply(), /Injected crash/u); assert.deepEqual(await card(), before)
  const stat = await fs.stat(path.join(f.source, 'a.txt'))
  f.restart(); await f.engine.actions.apply(await f.task(), 'apply-text', 0)
  assert.equal((await card()).text, 'Short revised brief\n'); assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, stat.mtimeMs)
})

for (const action of ['undo', 'redo'] as const) test(`torn ${action} of an existing card resumes without rewriting the completed file`, async t => {
  const { f, propose, apply, change, card, before } = await setup(t)
  await propose(); await f.finish(); await apply(); if (action === 'redo') await change('undo')
  f.interruptNextCommit(); await assert.rejects(change(action), /Injected crash/u)
  const stat = await fs.stat(path.join(f.source, 'a.txt'))
  f.restart(); await change(action)
  assert.equal((await card()).text, action === 'undo' ? before.text : 'Short revised brief\n')
  assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, stat.mtimeMs)
})

test('link-only proposal leaves original file mtime intact and has common history', async t => {
  const { f, propose, apply, change, card, before } = await setup(t), stat = await fs.stat(path.join(f.source, 'a.txt'))
  await propose({ itemId: 'original', text: before.text, path: 'a.txt' }); await f.finish(); await apply()
  assert.ok((await card()).workspaceTextFile); assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, stat.mtimeMs)
  await change('undo'); assert.deepEqual(await card(), before)
  await change('redo'); assert.ok((await card()).workspaceTextFile)
})

test('manual file edit blocks Undo without changing the card; a missing linked file is not silently recreated', async t => {
  const { f, propose, apply, change, card } = await setup(t, true)
  await propose(); await f.finish(); await apply(); const after = await card()
  await fs.writeFile(path.join(f.source, 'a.txt'), 'My manual file')
  await assert.rejects(change('undo'), /changed|conflict/iu); assert.deepEqual(await card(), after)
  const next = await setup(t, true)
  await fs.unlink(path.join((await next.f.task()).workspaceDraft!.root, 'a.txt'))
  await assert.rejects(next.propose()); assert.equal((await next.f.task()).workspaceCanvasChanges?.length ?? 0, 0)
})
