import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { draftFixture } from './test-fixture.js'
import { scanDraft, captureDraft } from './snapshot.js'
import { workspacePathPolicy, type WorkspaceIgnoreSnapshot } from '../workspaceProjectContextVisibility.js'
import { config } from '../config.js'
import { PromptChatTaskChanges } from '../promptChatTaskChanges.js'
import { WorkspaceCombinedChanges } from '../workspaceCombinedChanges.js'

test('draft writes and proposed canvas results leave the original project untouched until one apply', async t => {
  const f = await draftFixture(t), before = await fs.stat(path.join(f.source, 'a.txt'))
  await f.write('a.txt', 'draft A\n'); await f.write('b.txt', 'draft B\n'); await f.write('results/report.txt', 'draft report\n'); await f.stageCanvas(); await f.finish()
  assert.equal(await f.sourceText('a.txt'), 'original A\n'); assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, before.mtimeMs)
  assert.equal((await f.boards.load()).snapshot && ((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 1)
  const review = await f.engine.review(await f.task()); assert.equal(review.files.length, 3); assert.equal(review.canvas.length, 1); assert.equal(review.canApply, true)
  const result = await f.engine.actions.apply(await f.task(), 'apply01', 1)
  assert.equal(result.status, 'applied'); assert.equal(await f.sourceText('a.txt'), 'draft A\n'); assert.equal(await f.sourceText('results/report.txt'), 'draft report\n')
  assert.equal(((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 2)
  const mtime = (await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs
  f.restart(); await f.engine.actions.apply(await f.task(), 'apply01', 0)
  assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, mtime)
})

for (const paths of [false, true]) test(`a file-only draft applies on an empty board and undoes exactly (path operations: ${paths})`, async t => {
  const f = await draftFixture(t, { paths })
  await f.write('a.txt', 'draft A\n')
  // createProject() intentionally leaves project.json absent until the first
  // canvas save; this is the state a newly opened empty board exposes.
  await fs.writeFile(path.join(f.root, 'board.json'), JSON.stringify({ snapshot: null, revision: 0 }))
  await f.finish()

  const applied = await f.engine.actions.apply(await f.task(), 'empty-board-apply', 0)
  assert.equal(applied.status, 'applied')
  assert.equal(await f.sourceText('a.txt'), 'draft A\n')
  assert.equal((await f.boards.load()).snapshot, null)

  const service = new PromptChatTaskChanges({
    repository: { findMessage: async () => ({ role: 'assistant', id: 'reply01', text: '', createdAt: 1, agentTaskId: f.taskId }) },
    journal: f.journal,
    files: f.files,
    drafts: f.engine,
    combined: new WorkspaceCombinedChanges(f.journal, f.boards),
  })
  const location = { projectId: f.projectId, conversationId: 'chat01', messageId: 'reply01' }
  if (paths) {
    const originalMutate = f.boards.mutate
    ;(f.boards as unknown as { mutate: (...args: Parameters<typeof originalMutate>) => Promise<'saved' | 'skipped' | 'not-found'> }).mutate = async () => 'not-found'
    await assert.rejects(service.revert(location, 'undo', 'empty-board-deleted-undo'), /board was removed/u)
    assert.equal(await f.sourceText('a.txt'), 'draft A\n')
    f.boards.mutate = originalMutate
  }
  const undone = await service.revert(location, 'undo', 'empty-board-undo')
  assert.equal(undone.status, 'undone')
  assert.equal(await f.sourceText('a.txt'), 'original A\n')
  assert.equal((await f.boards.load()).snapshot, null)
  const redone = await service.revert(location, 'redo', 'empty-board-redo')
  assert.equal(redone.status, 'applied')
  assert.equal(await f.sourceText('a.txt'), 'draft A\n')
  assert.equal((await f.boards.load()).snapshot, null)
  await service.revert(location, 'undo', 'empty-board-final-undo')
  assert.equal(await f.sourceText('a.txt'), 'original A\n')
})

for (const paths of [false, true]) test(`deleted and malformed boards reject file drafts before writes (path operations: ${paths})`, async t => {
  const deleted = await draftFixture(t, { paths })
  await deleted.write('a.txt', 'draft A\n')
  await fs.writeFile(path.join(deleted.root, 'board.json'), JSON.stringify({ snapshot: null, revision: 0 }))
  await deleted.finish()
  const originalMutate = deleted.boards.mutate
  ;(deleted.boards as unknown as { mutate: (...args: Parameters<typeof originalMutate>) => Promise<'saved' | 'skipped' | 'not-found'> }).mutate = async () => 'not-found'
  await assert.rejects(deleted.engine.actions.apply(await deleted.task(), 'deleted-board-apply', 0), /original board was removed/u)
  assert.equal(await deleted.sourceText('a.txt'), 'original A\n')
  deleted.boards.mutate = originalMutate

  const malformed = await draftFixture(t, { paths })
  await malformed.write('a.txt', 'draft A\n')
  await fs.writeFile(path.join(malformed.root, 'board.json'), JSON.stringify({ snapshot: {}, revision: 0 }))
  await malformed.finish()
  await assert.rejects(malformed.engine.actions.apply(await malformed.task(), 'malformed-board-apply', 0), /original board is unavailable/u)
  assert.equal(await malformed.sourceText('a.txt'), 'original A\n')
})

for (const paths of [false, true]) test(`canvas proposals never recreate a missing snapshot during apply (path operations: ${paths})`, async t => {
  const f = await draftFixture(t, { paths })
  await f.write('a.txt', 'draft A\n'); await f.stageCanvas(); await f.finish()
  await fs.writeFile(path.join(f.root, 'board.json'), JSON.stringify({ snapshot: null, revision: 1 }))
  await assert.rejects(f.engine.actions.apply(await f.task(), 'missing-canvas-apply', 1), /original board is unavailable/u)
  assert.equal(await f.sourceText('a.txt'), 'original A\n')
  assert.equal((await f.boards.load()).snapshot, null)
})

for (const paths of [false, true]) test(`canvas history never recreates a missing snapshot (path operations: ${paths})`, async t => {
  const f = await draftFixture(t, { paths })
  await f.write('a.txt', 'draft A\n'); await f.stageCanvas(); await f.finish()
  await f.engine.actions.apply(await f.task(), 'canvas-history-apply', 1)
  const service = new PromptChatTaskChanges({
    repository: { findMessage: async () => ({ role: 'assistant', id: 'reply01', text: '', createdAt: 1, agentTaskId: f.taskId }) },
    journal: f.journal, files: f.files, drafts: f.engine,
    combined: new WorkspaceCombinedChanges(f.journal, f.boards),
  })
  const location = { projectId: f.projectId, conversationId: 'chat01', messageId: 'reply01' }
  const boardPath = path.join(f.root, 'board.json')
  const appliedBoard = await fs.readFile(boardPath, 'utf8')
  await fs.writeFile(boardPath, JSON.stringify({ ...JSON.parse(appliedBoard), snapshot: null }))
  await assert.rejects(service.revert(location, 'undo', 'missing-canvas-undo'), /saved board is unavailable|Canvas object changed/u)
  assert.equal(await f.sourceText('a.txt'), 'draft A\n')
  await fs.writeFile(boardPath, appliedBoard)
  await service.revert(location, 'undo', 'canvas-history-undo')
  const undoneBoard = JSON.parse(await fs.readFile(boardPath, 'utf8'))
  await fs.writeFile(boardPath, JSON.stringify({ ...undoneBoard, snapshot: null }))
  await assert.rejects(service.revert(location, 'redo', 'missing-canvas-redo'), /saved board is unavailable/u)
  assert.equal(await f.sourceText('a.txt'), 'original A\n')
  assert.equal((await f.boards.load()).snapshot, null)
})

test('a manual original-file edit blocks all apply writes and canvas changes; keep preserves it', async t => {
  const f = await draftFixture(t)
  await f.write('a.txt', 'draft A\n'); await f.write('b.txt', 'draft B\n'); await f.stageCanvas(); await f.finish()
  await fs.writeFile(path.join(f.source, 'a.txt'), 'my manual A\n')
  await fs.writeFile(path.join(f.source, 'manual.txt'), 'my unrelated manual edit\n')
  await assert.rejects(f.engine.actions.apply(await f.task(), 'apply-conflict', 1), /original file changed/u)
  assert.equal(await f.sourceText('b.txt'), 'original B\n'); assert.equal(((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 1)
  const originalMtime = (await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs
  const kept = await f.engine.actions.keep(await f.task(), 'a.txt', 'keep01')
  assert.deepEqual(kept.keptPaths, ['a.txt']); assert.equal(kept.files.length, 1)
  await f.engine.actions.apply(await f.task(), 'apply-kept', 1)
  assert.equal(await f.sourceText('a.txt'), 'my manual A\n'); assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, originalMtime)
  assert.equal(await f.sourceText('b.txt'), 'draft B\n'); assert.equal(await f.sourceText('manual.txt'), 'my unrelated manual edit\n')
})

test('restart resumes a partial application using the same receipts without repeating completed writes', async t => {
  const f = await draftFixture(t); await f.write('a.txt', 'draft A\n'); await f.stageCanvas(); await f.finish()
  f.interruptNextCommit(); await assert.rejects(f.engine.actions.apply(await f.task(), 'resume01', 1), /Injected crash/u)
  const mtime = (await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs
  assert.equal((await f.task()).workspaceDraft!.application!.phase, 'canvas')
  f.restart(); const result = await f.engine.actions.apply(await f.task(), 'resume01')
  assert.equal(result.status, 'applied'); assert.equal((await fs.stat(path.join(f.source, 'a.txt'))).mtimeMs, mtime)
  assert.equal(((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 2)
})

test('a manual edit after partial apply stops recovery and is never compensated or overwritten', async t => {
  const f = await draftFixture(t); await f.write('a.txt', 'draft A\n'); await f.stageCanvas(); await f.finish()
  f.interruptNextCommit(); await assert.rejects(f.engine.actions.apply(await f.task(), 'resume01', 1))
  await fs.writeFile(path.join(f.source, 'a.txt'), 'manual after interrupted apply\n'); f.restart()
  await assert.rejects(f.engine.actions.apply(await f.task(), 'resume01'), /original file changed/u)
  assert.equal(await f.sourceText('a.txt'), 'manual after interrupted apply\n')
  assert.equal(((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 1)
  assert.equal((await f.engine.review(await f.task())).pendingRequestId, 'resume01')
})

test('discard closes only the private draft and rejects later application', async t => {
  const f = await draftFixture(t); await f.write('a.txt', 'draft A\n'); await f.stageCanvas(); await f.finish()
  f.restart(); const result = await f.engine.actions.discard(await f.task(), 'discard01')
  assert.equal(result.status, 'discarded'); assert.equal(await f.sourceText('a.txt'), 'original A\n')
  assert.equal(((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 1)
  await assert.rejects(f.engine.actions.apply(await f.task(), 'not-allowed', 1), /discarded/u)
})

test('Git projects use a detached worktree containing current visible edits, with no tracked secrets checkout', async t => {
  const f = await draftFixture(t)
  const git = (args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=NUL', '-c', 'user.name=CanAI fixture', '-c', 'user.email=fixture@localhost', '-C', f.source, ...args], { encoding: 'utf8', windowsHide: true })
  git(['init', '-q']); git(['add', 'a.txt', '.env']); git(['commit', '-qm', 'Fixture initial'])
  const head = git(['rev-parse', 'HEAD']).trim(); await fs.writeFile(path.join(f.source, 'a.txt'), 'uncommitted user version\n')
  const task = await f.engine.prepare(await f.task())
  assert.equal(task.workspaceDraft!.mode, 'git-worktree'); assert.equal(task.workspaceDraft!.git?.head, head)
  assert.equal(await fs.readFile(path.join(task.workspaceDraft!.root, 'a.txt'), 'utf8'), 'uncommitted user version\n')
  assert.equal(await fs.stat(path.join(task.workspaceDraft!.root, '.env')).then(() => true).catch(() => false), false)
  assert.equal(git(['rev-parse', 'HEAD']).trim(), head)
})

test('frozen visibility rules cannot hide draft edits; protected files remain unavailable in a private scope', async t => {
  const f = await draftFixture(t); const task = await f.engine.prepare(await f.task()), root = task.workspaceDraft!.root
  await f.write('a.txt', 'draft A\n'); await fs.writeFile(path.join(root, '.gitignore'), '*\n')
  assert.ok((await scanDraft(root)).changes.some(row => row.path === 'a.txt'))
  assert.equal(await fs.stat(path.join(root, 'ignored/file.txt')).then(() => true).catch(() => false), false)
  const privateRoot = path.join(config.agentWorkspaceDir, 'test-only', 'draft', 'project'), target = path.join(privateRoot, 'file.txt')
  const policy: WorkspaceIgnoreSnapshot = { rules: [], files: [] }
  assert.equal(workspacePathPolicy(privateRoot, target, policy), 'protected')
  assert.equal(workspacePathPolicy(privateRoot, target, { ...policy, privateRoot }), 'visible')
  assert.equal(workspacePathPolicy(privateRoot, path.join(privateRoot, '.env'), { ...policy, privateRoot }), 'protected')
  const scoped = await f.engine.scope(await f.task())
  await assert.rejects(f.files.execute(f.projectId, 'workspace.read_text', { path: 'manual.txt' }, 'forged', { ...scoped.workspaceBinding!, draftTaskId: 'another-task' }), /draft/u)
})

test('an applied draft uses the existing combined task undo/redo with original-folder versions', async t => {
  const f = await draftFixture(t); await f.write('a.txt', 'draft A\n'); await f.stageCanvas(); await f.finish()
  await f.engine.actions.apply(await f.task(), 'apply01', 1)
  const service = new PromptChatTaskChanges({ repository: { findMessage: async () => ({ role: 'assistant', id: 'reply01', text: '', createdAt: 1, agentTaskId: f.taskId }) }, journal: f.journal, files: f.files, combined: new WorkspaceCombinedChanges(f.journal, f.boards) })
  const location = { projectId: f.projectId, conversationId: 'chat01', messageId: 'reply01' }
  const undone = await service.revert(location, 'undo', 'undo01')
  assert.equal(undone.status, 'undone'); assert.equal(await f.sourceText('a.txt'), 'original A\n')
  assert.equal(((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 1)
  const restored = await service.revert(location, 'redo', 'redo01')
  assert.equal(restored.status, 'applied'); assert.equal(await f.sourceText('a.txt'), 'draft A\n')
})
test('excluding a created draft file keeps the original absent and retains staged canvas content', async t => {
  const f = await draftFixture(t)
  await f.write('copy.txt', 'Intermediate file\n'); await f.stageCanvas(); await f.finish()
  const kept = await f.engine.actions.keep(await f.task(), 'copy.txt', 'exclude-copy')
  assert.equal(kept.files.length, 0); assert.equal(kept.canvas.length, 1); assert.equal(kept.canApply, true)
  assert.equal(await fs.stat(path.join(f.source, 'copy.txt')).catch(() => null), null)
  f.restart(); await f.engine.actions.keep(await f.task(), 'copy.txt', 'exclude-copy')
  await f.engine.actions.apply(await f.task(), 'canvas-only-apply', 1)
  assert.equal(((await f.boards.load()).snapshot as { items: unknown[] }).items.length, 2)
  assert.equal(await fs.stat(path.join(f.source, 'copy.txt')).catch(() => null), null)
})
test('preparing or resuming a draft rejects linked destination directories before creating outside children', { skip: process.platform !== 'win32' }, async t => {
  const f = await draftFixture(t), project = path.join(f.root, 'isolated-copy'), outside = path.join(f.root, 'outside')
  await fs.mkdir(path.join(f.source, 'nested', 'child'), { recursive: true }); await fs.writeFile(path.join(f.source, 'nested', 'child', 'note.txt'), 'Visible source')
  await fs.mkdir(project); await fs.mkdir(outside); await fs.symlink(outside, path.join(project, 'nested'), 'junction')
  await assert.rejects(captureDraft(f.source, project, false), /link/iu)
  assert.deepEqual(await fs.readdir(outside), [])
})
