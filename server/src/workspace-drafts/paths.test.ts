import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { draftFixture } from './test-fixture.js'
import { PromptChatTaskChanges } from '../promptChatTaskChanges.js'
import { WorkspaceCombinedChanges } from '../workspaceCombinedChanges.js'

async function setup(t: Parameters<typeof draftFixture>[0]) {
  const f = await draftFixture(t, { paths: true })
  const put = async (name: string, text: string | Buffer) => { await fs.mkdir(path.dirname(path.join(f.source, name)), { recursive: true }); await fs.writeFile(path.join(f.source, name), text) }
  await put('docs/brief.md', 'Original brief\n'); await put('bundle/one.txt', 'Bundle source\n'); await fs.mkdir(path.join(f.source, 'bundle/empty'))
  await put('obsolete.txt', 'Old text\n'); await put('obsolete-dir/old.txt', 'Old folder text\n')
  let operation = 0
  const inspect = async (name: string) => { await f.engine.scope(await f.task()); return f.engine.pathOperations.execute(await f.task(), 'workspace.inspect_path', { path: name }, 'inspect-' + operation++) }
  const move = async (name: string, target: string, id = 'move-' + operation++) => {
    const version = (await inspect(name)).version
    return f.engine.pathOperations.execute(await f.task(), 'workspace.move_path', { path: name, targetPath: target, expectedVersion: version }, id)
  }
  const remove = async (name: string, recursive = false) => {
    const version = (await inspect(name)).version
    return f.engine.pathOperations.execute(await f.task(), 'workspace.delete_path', { path: name, expectedVersion: version, recursive }, 'remove-' + operation++)
  }
  const location = { projectId: f.projectId, conversationId: 'chat01', messageId: 'reply01' }
  const history = () => new PromptChatTaskChanges({ repository: { findMessage: async () => ({ role: 'assistant', agentTaskId: f.taskId }) as never }, journal: f.journal, files: f.files, drafts: f.engine, combined: new WorkspaceCombinedChanges(f.journal, f.boards) })
  const tree = async (root: string) => {
    const result: Record<string, string> = {}
    const walk = async (name: string) => { for (const item of await fs.readdir(path.join(root, name), { withFileTypes: true })) { const rel = name ? `${name}/${item.name}` : item.name; if (item.isDirectory()) { result[rel + '/'] = 'directory'; await walk(rel) } else result[rel] = f.hash(await fs.readFile(path.join(root, rel))) } }
    await walk(''); return result
  }
  return { f, put, inspect, move, remove, history, location, tree }
}

test('stage10 privately renames, moves folders and deletes files/folders; unified apply/undo/redo restores exact tree', async t => {
  const { f, move, remove, history, location, tree } = await setup(t), original = await tree(f.source)
  await move('docs/brief.md', 'docs/renamed.md'); await move('bundle', 'archive/bundle')
  await remove('obsolete.txt'); await remove('obsolete-dir', true); await f.stageCanvas(); await f.finish()
  assert.deepEqual(await tree(f.source), original); assert.equal(((await f.boards.load()).snapshot as any).items.length, 1)
  const review = await f.engine.review(await f.task())
  assert.equal(review.canApply, true, review.conflict); assert.equal(review.pathOperations?.length, 4); assert.ok(review.files.some(row => row.kind === 'deleted')); assert.ok(review.directories?.length)
  await f.engine.actions.apply(await f.task(), 'apply-paths', 1)
  const applied = await tree(f.source)
  assert.equal(applied['docs/brief.md'], undefined); assert.equal(applied['docs/renamed.md'], original['docs/brief.md'])
  assert.equal(applied['bundle/'], undefined); assert.equal(applied['archive/bundle/empty/'], 'directory'); assert.equal(applied['obsolete.txt'], undefined); assert.equal(applied['obsolete-dir/'], undefined)
  assert.equal(((await f.boards.load()).snapshot as any).items.length, 2)
  const mtime = (await fs.stat(path.join(f.source, 'docs/renamed.md'))).mtimeMs
  f.restart(); await f.engine.actions.apply(await f.task(), 'apply-paths', 0)
  assert.equal((await fs.stat(path.join(f.source, 'docs/renamed.md'))).mtimeMs, mtime)
  const current = await history().review(location); assert.equal(current.canUndo, true, current.conflict); assert.ok(current.directories?.length)
  await history().revert(location, 'undo', 'undo-paths', 2)
  assert.deepEqual(await tree(f.source), original); assert.equal(((await f.boards.load()).snapshot as any).items.length, 1)
  f.restart(); await history().revert(location, 'redo', 'redo-paths', 3)
  assert.deepEqual(await tree(f.source), applied); assert.equal(((await f.boards.load()).snapshot as any).items.length, 2)
})

test('applied draft records layer anchors so unrelated canvas deletion remains undoable after restart', async t => {
  const { f, move, history, location } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await f.stageCanvas(); await f.finish()
  await f.engine.actions.apply(await f.task(), 'apply-layer-anchors', 1)
  assert.deepEqual((await f.task()).workspaceCanvasOrder, ['original', 'new-result'])
  await f.boards.mutate(f.projectId, raw => ({ ...raw as object, items: (raw as {items:Array<{id:string}>}).items.filter(item=>item.id!=='original') }))
  f.restart()
  assert.equal((await history().review(location)).canUndo, true)
  await history().revert(location, 'undo', 'undo-layer-anchors', (await f.boards.load()).revision)
  assert.equal(await fs.stat(path.join(f.source, 'docs/brief.md')).then(()=>true), true)
  await history().revert(location, 'redo', 'redo-layer-anchors', (await f.boards.load()).revision)
  assert.equal((await history().review(location)).canUndo, true)
})

test('a torn draft canvas receipt retains layer anchors and rejects a manual result reorder on recovery', async t => {
  const { f, move } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await f.stageCanvas(); await f.finish()
  const mutate = f.journal.mutate.bind(f.journal); let fail = true
  t.mock.method(f.journal, 'mutate', async (...args: Parameters<typeof f.journal.mutate>) => {
    if (fail && args[2]?.type==='workspace.draft.applied') { fail=false; throw Error('lost canvas receipt') }
    return mutate(...args)
  })
  await assert.rejects(f.engine.actions.apply(await f.task(), 'torn-canvas', 1), /lost canvas receipt/u)
  const mtime = (await fs.stat(path.join(f.source, 'docs/renamed.md'))).mtimeMs
  await f.boards.mutate(f.projectId, raw => ({ ...raw as object, items: [...(raw as {items:unknown[]}).items].reverse() }))
  f.restart()
  await assert.rejects(f.engine.actions.apply(await f.task(), 'torn-canvas', 0), /layer changed/u)
  assert.equal((await fs.stat(path.join(f.source, 'docs/renamed.md'))).mtimeMs, mtime)
})

test('a new manual file inside a moved folder blocks the entire application before any path changes', async t => {
  const { f, move, tree } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await move('bundle', 'archive/bundle'); await f.finish()
  await fs.writeFile(path.join(f.source, 'bundle/manual-new.txt'), 'My new manual file')
  const manual = await tree(f.source)
  const view = await f.engine.review(await f.task()); assert.equal(view.canApply, false); assert.match(view.conflict!, /manual content/u)
  await assert.rejects(f.engine.actions.apply(await f.task(), 'conflicting-apply', 1), /manual content/u)
  assert.deepEqual(await tree(f.source), manual)
})

test('new manual contents inside a created destination block complete undo before restoring any source', async t => {
  const { f, move, history, location, tree } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await move('bundle', 'archive/bundle'); await f.stageCanvas(); await f.finish(); await f.engine.actions.apply(await f.task(), 'apply', 1)
  await fs.writeFile(path.join(f.source, 'archive/bundle/manual-new.txt'), 'Keep this manual destination file')
  const manual = await tree(f.source)
  await assert.rejects(history().revert(location, 'undo', 'blocked-undo', 2), /manual content/u)
  assert.deepEqual(await tree(f.source), manual); assert.equal(((await f.boards.load()).snapshot as any).items.length, 2)
})

test('empty-folder-only tasks support apply, restart and grouped undo/redo from the chat history', async t => {
  const { f, history, location, tree } = await setup(t)
  const original = await tree(f.source)
  await f.engine.scope(await f.task())
  const scoped = await f.engine.scope(await f.task())
  await f.files.execute(f.projectId, 'workspace.create_directory', { path: 'new/empty' }, 'create-empty', scoped.workspaceBinding)
  await f.finish(); const view = await f.engine.review(await f.task()); assert.equal(view.files.length, 0); assert.equal(view.canApply, true, view.conflict)
  await f.engine.actions.apply(await f.task(), 'apply-empty', 1)
  f.restart(); assert.equal((await history().review(location)).canUndo, true)
  await history().revert(location, 'undo', 'undo-empty', 1); assert.deepEqual(await tree(f.source), original)
  await history().revert(location, 'redo', 'redo-empty', 1); assert.equal((await tree(f.source))['new/empty/'], 'directory')
})

test('restart after file commit resumes the same path application without rewriting targets', async t => {
  const { f, move } = await setup(t)
  await move('bundle', 'archive/bundle'); await f.stageCanvas(); await f.finish(); f.interruptNextCommit()
  await assert.rejects(f.engine.actions.apply(await f.task(), 'saved-apply', 1), /Injected crash/u)
  const target = path.join(f.source, 'archive/bundle/one.txt'), mtime = (await fs.stat(target)).mtimeMs
  f.restart(); await f.engine.actions.apply(await f.task(), 'saved-apply')
  assert.equal((await fs.stat(target)).mtimeMs, mtime); assert.equal(((await f.boards.load()).snapshot as any).items.length, 2)
})

test('path tools refuse stale versions, overwrites, parent escapes, nonrecursive folders and protected contents', async t => {
  const { f, inspect, move, remove, put, tree } = await setup(t)
  await put('guarded/visible.txt', 'Visible'); await put('guarded/.env', 'FIXTURE_SECRET_NOT_EXPOSED')
  const original = await tree(f.source), inspected = await inspect('docs/brief.md')
  const root = (await f.task()).workspaceDraft!.root
  await fs.writeFile(path.join(root, 'docs/brief.md'), 'Changed draft')
  await assert.rejects(f.engine.pathOperations.execute(await f.task(), 'workspace.move_path', { path: 'docs/brief.md', targetPath: 'new.md', expectedVersion: inspected.version }, 'stale'), /changed/u)
  await assert.rejects(move('a.txt', 'b.txt'), /already exists/u)
  await assert.rejects(move('a.txt', '../outside.txt'), error => (error as { code?: string }).code === 'WORKSPACE_EXEC_PATH_INVALID')
  await assert.rejects(remove('bundle'), /recursive/u)
  await assert.rejects(move('guarded', 'moved-guarded'), /protected/u)
  assert.deepEqual(await tree(f.source), original)
})

test('binary moves retain exact bytes and a lost private move receipt never repeats the rename', async t => {
  const { f, put, inspect, history, location } = await setup(t), body = Buffer.from([0, 255, 128, 7])
  await put('raw.bin', body); const version = (await inspect('raw.bin')).version
  const args = { path: 'raw.bin', targetPath: 'renamed.bin', expectedVersion: version }
  await f.engine.pathOperations.execute(await f.task(), 'workspace.move_path', args, 'move-binary')
  await f.journal.mutate(f.taskId, value => { value.workspaceDraft!.pathOperations!['move-binary']!.status = 'prepared' })
  f.restart(); await f.engine.pathOperations.execute(await f.task(), 'workspace.move_path', args, 'move-binary')
  await f.finish(); await f.engine.actions.apply(await f.task(), 'apply-binary', 1)
  assert.deepEqual(await fs.readFile(path.join(f.source, 'renamed.bin')), body)
  await history().revert(location, 'undo', 'undo-binary', 1)
  assert.deepEqual(await fs.readFile(path.join(f.source, 'raw.bin')), body)
})

test('keeping an original source cancels the whole folder move, preserves new manual files and prunes empty target parents', async t => {
  const { f, move, tree } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await move('bundle', 'archive/bundle'); await f.finish()
  await fs.writeFile(path.join(f.source, 'bundle/one.txt'), 'Manual source version')
  await fs.writeFile(path.join(f.source, 'bundle/new-manual.txt'), 'My new file')
  const manual = await tree(f.source), manualMtime = (await fs.stat(path.join(f.source, 'bundle/one.txt'))).mtimeMs
  const view = await f.engine.actions.keep(await f.task(), 'bundle', 'keep-bundle')
  assert.equal(view.canApply, true, view.conflict); assert.deepEqual(view.files.map(row => row.path).sort(), ['docs/brief.md', 'docs/renamed.md'])
  assert.equal(view.directories?.length, 0); assert.equal(view.pathOperations?.find(row => row.source === 'bundle')?.kept, true)
  assert.deepEqual(await tree(f.source), manual)
  const copy = path.join((await f.task()).workspaceDraft!.root, 'bundle/one.txt'), copyMtime = (await fs.stat(copy)).mtimeMs
  await f.journal.mutate(f.taskId, entry => { entry.workspaceDraft!.pathKeeps!['keep-bundle']!.state = 'prepared' })
  f.restart(); await f.engine.actions.keep(await f.task(), 'bundle', 'keep-bundle')
  assert.equal((await fs.stat(copy)).mtimeMs, copyMtime)
  await f.engine.actions.apply(await f.task(), 'apply-remaining', 1)
  assert.equal(await f.sourceText('bundle/one.txt'), 'Manual source version'); assert.equal((await fs.stat(path.join(f.source, 'bundle/one.txt'))).mtimeMs, manualMtime)
  assert.equal(await f.sourceText('bundle/new-manual.txt'), 'My new file'); assert.equal(await fs.stat(path.join(f.source, 'archive')).catch(() => null), null)
})

test('keeping one endpoint cancels a chain of related moves without leaving a duplicate target', async t => {
  const { f, move } = await setup(t)
  await move('a.txt', 'middle.txt'); await move('middle.txt', 'final.txt'); await f.stageCanvas(); await f.finish()
  await fs.writeFile(path.join(f.source, 'a.txt'), 'Manual A')
  const kept = await f.engine.actions.keep(await f.task(), 'a.txt', 'keep-chain')
  assert.equal(kept.files.length, 0); assert.equal(kept.canApply, true); assert.ok(kept.pathOperations?.every(row => row.kept))
  await f.engine.actions.apply(await f.task(), 'canvas-only', 1)
  assert.equal(await f.sourceText('a.txt'), 'Manual A'); assert.equal(await fs.stat(path.join(f.source, 'final.txt')).catch(() => null), null)
})

test('a torn file receipt resumes its completed creation without a second write', async t => {
  const { f, move } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await f.finish()
  const mutate = f.journal.mutate.bind(f.journal); let injected = false
  f.journal.mutate = async (...args: Parameters<typeof f.journal.mutate>) => {
    if (!injected && args[2]?.type === 'workspace.paths.committed' && args[2].payload.path === 'docs/renamed.md') { injected = true; throw new Error('Injected loss after original file creation') }
    return mutate(...args)
  }
  await assert.rejects(f.engine.actions.apply(await f.task(), 'torn-apply', 1), /Injected loss/u)
  f.journal.mutate = mutate
  const file = path.join(f.source, 'docs/renamed.md'), mtime = (await fs.stat(file)).mtimeMs
  f.restart(); await f.engine.actions.apply(await f.task(), 'torn-apply')
  assert.equal((await fs.stat(file)).mtimeMs, mtime); assert.equal(await fs.stat(path.join(f.source, 'docs/brief.md')).catch(() => null), null)
})

test('a manually removed unconfirmed creation is never recreated during restart recovery', async t => {
  const { f, move } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await f.finish()
  const mutate = f.journal.mutate.bind(f.journal); let injected = false
  f.journal.mutate = async (...args: Parameters<typeof f.journal.mutate>) => {
    if (!injected && args[2]?.type === 'workspace.paths.committed' && args[2].payload.path === 'docs/renamed.md') { injected = true; throw new Error('Injected loss after creation') }
    return mutate(...args)
  }
  await assert.rejects(f.engine.actions.apply(await f.task(), 'torn-creation', 1), /Injected loss/u)
  f.journal.mutate = mutate
  await fs.unlink(path.join(f.source, 'docs/renamed.md')); f.restart()
  await assert.rejects(f.engine.actions.apply(await f.task(), 'torn-creation'), /not be recreated/u)
  assert.equal(await fs.stat(path.join(f.source, 'docs/renamed.md')).catch(() => null), null)
  assert.equal(await f.sourceText('docs/brief.md'), 'Original brief\n')
})

test('after a manual conflict restoring the saved bytes permits an explicitly requested undo', async t => {
  const { f, move, history, location } = await setup(t)
  await move('docs/brief.md', 'docs/renamed.md'); await f.finish(); await f.engine.actions.apply(await f.task(), 'apply', 1)
  await fs.writeFile(path.join(f.source, 'docs/renamed.md'), 'Manual edit')
  await assert.rejects(history().revert(location, 'undo', 'manual-conflict', 1), /changed/u)
  await fs.writeFile(path.join(f.source, 'docs/renamed.md'), 'Original brief\n')
  await history().revert(location, 'undo', 'explicit-undo', 1)
  assert.equal(await f.sourceText('docs/brief.md'), 'Original brief\n')
})

test('temporary Windows replacement locks recover within apply, undo and redo', async t => {
  const { f, history, location } = await setup(t)
  await f.write('a.txt', 'Assistant edit'); await f.finish()
  const rename = fs.rename.bind(fs), target = path.join(f.source, 'a.txt')
  let attempts = 0
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[1]) === target && path.basename(String(args[0])).startsWith('.canai-path-') && ++attempts === 1) {
      throw Object.assign(new Error('Windows reader briefly holds the file'), { code: 'EPERM' })
    }
    return rename(...args)
  })
  await f.engine.actions.apply(await f.task(), 'locked-apply', 1)
  assert.equal(attempts, 2); assert.equal(await f.sourceText('a.txt'), 'Assistant edit')
  attempts = 0
  await history().revert(location, 'undo', 'locked-undo', 1)
  assert.equal(attempts, 2); assert.equal(await f.sourceText('a.txt'), 'original A\n')
  attempts = 0
  await history().revert(location, 'redo', 'locked-redo', 1)
  assert.equal(attempts, 2); assert.equal(await f.sourceText('a.txt'), 'Assistant edit')
})

test('a manual edit during a Windows replacement retry is preserved', async t => {
  const { f } = await setup(t)
  await f.write('a.txt', 'Assistant edit'); await f.finish()
  const rename = fs.rename.bind(fs), target = path.join(f.source, 'a.txt')
  let attempts = 0
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[1]) === target && path.basename(String(args[0])).startsWith('.canai-path-')) {
      attempts++
      await fs.writeFile(target, 'New manual edit while replacement waits')
      throw Object.assign(new Error('File busy'), { code: 'EBUSY' })
    }
    return rename(...args)
  })
  await assert.rejects(f.engine.actions.apply(await f.task(), 'locked-manual', 1), /file changed before replacement/iu)
  assert.equal(attempts, 1)
  assert.equal(await f.sourceText('a.txt'), 'New manual edit while replacement waits')
  assert.equal((await fs.readdir(f.source)).some(name => name.startsWith('.canai-path-')), false)
})

test('persistent replacement locks stop after bounded retries and resume the same transaction', async t => {
  const { f } = await setup(t)
  await f.write('a.txt', 'Assistant edit'); await f.finish()
  const rename = fs.rename.bind(fs), target = path.join(f.source, 'a.txt')
  let locked = true, attempts = 0
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[1]) === target && path.basename(String(args[0])).startsWith('.canai-path-')) {
      attempts++
      if (locked) throw Object.assign(new Error('File remains locked'), { code: 'EPERM' })
    }
    return rename(...args)
  })
  await assert.rejects(f.engine.actions.apply(await f.task(), 'persistent-lock', 1), /remains locked/u)
  assert.equal(attempts, 5); assert.equal(await f.sourceText('a.txt'), 'original A\n')
  assert.equal((await fs.readdir(f.source)).some(name => name.startsWith('.canai-path-')), false)
  locked = false; f.restart()
  await f.engine.actions.apply(await f.task(), 'persistent-lock', 1)
  assert.equal(await f.sourceText('a.txt'), 'Assistant edit')
  assert.equal((await f.task()).workspaceDraft!.filesystem!.requests['persistent-lock']!.status, 'done')
})
