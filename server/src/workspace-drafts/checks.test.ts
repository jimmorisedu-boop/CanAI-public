import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { draftFixture } from './test-fixture.js'
import { scanDraft } from './snapshot.js'

test('an overlong draft npm path fails before recording or starting a command', { skip: process.platform !== 'win32' }, async t => {
  const f = await draftFixture(t, { checks: true })
  const scoped = await f.engine.scope(await f.task())
  const deep = path.join(f.root, 'long-'.padEnd(Math.max(5, 210 - f.root.length - 1), 'x'))
  await fs.mkdir(deep, { recursive: true })
  await fs.writeFile(path.join(deep, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "console.log(42)"' } }))
  scoped.workspaceDraft!.root = deep
  scoped.workspaceBinding!.root = deep
  const start = t.mock.method(f.execution.runs, 'run', async () => { throw new Error('command must not start') })
  await assert.rejects(f.engine.checks.execute(scoped, 'workspace.run_check', { check: 'test' }, 'too-long'), /draft check-data path is too long/)
  assert.equal(start.mock.callCount(), 0)
  assert.deepEqual(await f.engine.checks.listRuns(scoped), [])
})

test('real draft npm checks are isolated, pin source versions and survive restart without repeating commands', { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
  const f = await draftFixture(t, { checks: true })
  await fs.writeFile(path.join(f.source, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs', build: 'node check.cjs' } }))
  const outside = path.join(f.source, 'a.txt')
  await fs.writeFile(path.join(f.source, 'check.cjs'), `const fs=require('node:fs');let escaped=false;try{fs.readFileSync(${JSON.stringify(outside)});escaped=true}catch{};try{fs.writeFileSync(${JSON.stringify(outside)},'BAD');escaped=true}catch{};if(escaped||process.env.CANAI_DRAFT_CANARY)process.exit(9);fs.mkdirSync('dist',{recursive:true});fs.appendFileSync('dist/count.txt','1');console.log('DRAFT_NATIVE_OK')`)
  process.env.CANAI_DRAFT_CANARY = 'SHOULD_NOT_LEAK'; t.after(() => { delete process.env.CANAI_DRAFT_CANARY })
  const scoped = await f.engine.scope(await f.task())
  const first = await f.engine.checks.execute(scoped, 'workspace.run_check', { check: 'test' }, 'test-once')
  assert.equal(first.status, 'passed', JSON.stringify(first)); assert.match(String(first.stdout), /DRAFT_NATIVE_OK/u)
  const count = path.join(scoped.workspaceDraft!.root, 'dist/count.txt'), before = (await fs.stat(count)).mtimeMs
  f.restart()
  const replay = await f.engine.checks.execute(scoped, 'workspace.run_check', { check: 'test' }, 'test-once')
  assert.equal(replay.runId, first.runId); assert.equal((await fs.stat(count)).mtimeMs, before); assert.equal(await fs.readFile(count, 'utf8'), '1')
  assert.equal(await f.sourceText('a.txt'), 'original A\n')
  await f.engine.checks.execute(scoped, 'workspace.run_check', { check: 'build' }, 'build-once')
  await f.write('a.txt', 'draft A\n'); await f.stageCanvas(); await f.finish()
  assert.equal((await f.engine.review(await f.task())).checksCurrent, false)
  await assert.rejects(f.engine.actions.apply(await f.task(), 'stale', 1), /checks/u)
  const verified = await f.engine.actions.verify(await f.task(), 'verify-1')
  assert.equal(verified.checksCurrent, true); assert.equal(verified.canApply, true)
  const afterVerify = (await fs.stat(count)).mtimeMs
  f.restart(); await f.engine.actions.verify(await f.task(), 'verify-1')
  assert.equal((await fs.stat(count)).mtimeMs, afterVerify)
  await fs.writeFile(path.join(f.source, 'a.txt'), 'manual A\n')
  await f.engine.actions.keep(await f.task(), 'a.txt', 'keep-manual')
  assert.equal((await f.engine.review(await f.task())).checksCurrent, false)
  const current = await f.engine.actions.verify(await f.task(), 'verify-2')
  assert.equal(current.checksCurrent, true); assert.equal((await f.engine.checks.listRuns(await f.task())).length, 6)
  const manualMtime = (await fs.stat(outside)).mtimeMs
  await f.engine.actions.apply(await f.task(), 'apply', 1)
  assert.equal(await f.sourceText('a.txt'), 'manual A\n'); assert.equal((await fs.stat(outside)).mtimeMs, manualMtime)
})

test('a check that changes visible source is not marked current for its own output', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const f = await draftFixture(t, { checks: true })
  await fs.writeFile(path.join(f.source, 'package.json'), JSON.stringify({ scripts: { test: `node -e "require('fs').writeFileSync('a.txt','changed by script')"` } }))
  const scoped = await f.engine.scope(await f.task())
  const result = await f.engine.checks.execute(scoped, 'workspace.run_check', { check: 'test' }, 'mutating-check')
  assert.equal(result.status, 'passed', JSON.stringify(result)); assert.equal(result.sourceChangedDuringCheck, true)
  const scan = await scanDraft(scoped.workspaceDraft!.root)
  assert.equal(await f.engine.checks.current(await f.task(), scan.fingerprint, ['test']), false)
})
