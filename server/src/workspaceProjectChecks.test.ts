import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { WorkspaceProjectChecks } from './workspaceProjectChecks.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { WorkspaceFolderService } from './workspaceFolder.js'

const REPO = path.resolve(import.meta.dirname, '../..')
const NODE = process.execPath

interface Fixture {
  root: string
  dataRoot: string
  task: AgentTaskRecord
  checks: WorkspaceProjectChecks
  childrenClosed(): boolean
  cleanup(): Promise<void>
}

async function fixture(scripts: Record<string, string>, options: { checksEnabled?: boolean; maxCheckRuns?: number; recordsRootLength?: number; runnerOptions?: ConstructorParameters<typeof WorkspaceProjectChecks>[0] } = {}): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(REPO, 'artifacts/.tmp/workspace-check-test-'))
  const recordsName = options.recordsRootLength
    ? 'r'.repeat(Math.max(1, options.recordsRootLength - root.length - 'agent-checks'.length - 2)) : '.records'
  const dataRoot = path.join(root, recordsName)
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'workspace-check-fixture', scripts }, null, 2))
  const binding = { projectId: 'check-project', root, bindingId: 'binding-1', checksEnabled: options.checksEnabled ?? true, maxCheckRuns: options.maxCheckRuns ?? 6 }
  const folderService: Pick<WorkspaceFolderService, 'assertBinding' | 'withBinding'> = {
    assertBinding: async (_projectId: string, expected: typeof binding) => {
      if (expected.bindingId !== 'binding-1') throw Object.assign(new Error('rebound'), { code: 'WORKSPACE_FOLDER_REBOUND' })
      return root
    },
    withBinding: async <T>(_projectId: string, _expected: typeof binding, operation: () => Promise<T>) => operation(),
  }
  const children = new Set<ChildProcess>()
  const checks = new WorkspaceProjectChecks({
    spawnProcess: ((...args: Parameters<typeof spawn>) => {
      const child = spawn(...args)
      children.add(child)
      child.once('close', () => children.delete(child))
      return child
    }) as typeof spawn,
    ...options.runnerOptions,
    folderService, dataRoot, nodeExecutable: NODE,
  })
  const task = {
    taskId: `check-task-${Math.random().toString(36).slice(2)}`,
    packageId: 'canai.workspace-assistant',
    taskType: 'workspace-chat',
    projectRef: { source: 'local', id: 'check-project' },
    input: { checksEnabled: binding.checksEnabled, maxCheckRuns: binding.maxCheckRuns },
    workspaceBinding: binding,
  } as unknown as AgentTaskRecord
  return { root, dataRoot, task, checks, childrenClosed: () => children.size === 0, cleanup: async () => { await checks.close(); await waitFor(async () => children.size === 0, 12_000); await fs.rm(root, { recursive: true, force: true }) } }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error('timed out waiting for fixture state')
}

test('runs real failing and passing npm scripts and replays the same operation', async () => {
  const fx = await fixture({ test: "node -e \"console.log('FAIL-OUTPUT'); process.exit(3)\"", build: "node -e \"console.log('BUILD-OK')\"" })
  try {
    const failed = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test' }, 'op-fail')
    assert.equal(failed.status, 'failed'); assert.equal(failed.exitCode, 3); assert.match(String(failed.stdout), /FAIL-OUTPUT/u)
    const passed = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'op-build')
    assert.equal(passed.status, 'passed'); assert.equal(passed.exitCode, 0)
    const replay = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test' }, 'op-fail')
    assert.equal(replay.runId, failed.runId)
    await assert.rejects(() => fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'op-fail'), /different check arguments/u)
  } finally { await fx.cleanup() }
})

test('long task identities keep isolated npm paths short and complete without startup hangs', { skip: process.platform !== 'win32', timeout: 15_000 }, async () => {
  const fx = await fixture({ test: "node -e \"console.log('LONG-PATH-OK')\"" }, { recordsRootLength: 160 })
  fx.task.taskId = 'long-task-' + 'a'.repeat(120)
  try {
    const result = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test', timeoutMs: 3_000 }, 'bounded-npm-path')
    assert.equal(result.status, 'passed')
    assert.match(String(result.stdout), /LONG-PATH-OK/)
    const replay = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test', timeoutMs: 3_000 }, 'bounded-npm-path')
    assert.equal(replay.runId, result.runId)
  } finally { await fx.cleanup() }
})

test('overlong Windows runtime data paths fail before spawning npm', { skip: process.platform !== 'win32' }, async () => {
  let spawns = 0
  const fx = await fixture({ test: 'node -e "console.log(42)"' }, { recordsRootLength: 220,
    runnerOptions: { spawnProcess: (() => { spawns++; throw new Error('npm must not start') }) as typeof spawn } })
  try {
    await assert.rejects(fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test' }, 'too-long-path'), /check-data path is too long/)
    assert.equal(spawns, 0)
  } finally { await fx.cleanup() }
})

test('requires consent, rejects traversal and symlink projects, and pins manifest changes', async () => {
  const fx = await fixture({ build: "node -e \"console.log('OK')\"" }, { checksEnabled: false })
  try {
    await assert.rejects(() => fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'disabled'), /not enabled/u)
    await assert.rejects(() => fx.checks.execute(fx.task, 'workspace.list_checks', { projectPath: '../' }, 'escape'), /must stay inside/u)
    const enabledTask = { ...fx.task, input: { ...fx.task.input, checksEnabled: true }, workspaceBinding: { ...fx.task.workspaceBinding!, checksEnabled: true } } as AgentTaskRecord
    const inputDisabled = { ...enabledTask, input: { ...enabledTask.input, checksEnabled: false } } as AgentTaskRecord
    await assert.rejects(() => fx.checks.execute(inputDisabled, 'workspace.run_check', { check: 'build' }, 'input-disabled'), /not enabled/u)
    await fx.checks.execute(enabledTask, 'workspace.list_checks', {}, 'discover')
    await fs.writeFile(path.join(fx.root, 'package.json'), JSON.stringify({ scripts: { build: "node -e \"console.log('CHANGED')\"" } }))
    await assert.rejects(() => fx.checks.execute(enabledTask, 'workspace.run_check', { check: 'build' }, 'changed'), /package\.json changed/u)
    const outside = await fs.mkdtemp(path.join(REPO, 'artifacts/.tmp/workspace-check-outside-'))
    try {
      await fs.symlink(outside, path.join(fx.root, 'linked'), 'junction')
      await assert.rejects(() => fx.checks.execute(enabledTask, 'workspace.list_checks', { projectPath: 'linked' }, 'symlink'), /symlinks|junctions/u)
    } finally { await fs.rm(outside, { recursive: true, force: true }) }
  } finally { await fx.cleanup() }
})

test('scrubs secret environment and bounds ANSI output', async () => {
  const fx = await fixture({ test: "node -e \"console.log(process.env.FAL_KEY ? 'LEAK' : 'SAFE'); console.log('x'.repeat(30000))\"", build: "node -e \"process.stdout.write('y'.repeat(8000))\"" })
  const prior = process.env.FAL_KEY
  process.env.FAL_KEY = 'must-not-pass'
  try {
    const result = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test' }, 'env-output')
    assert.equal(result.status, 'passed'); assert.match(String(result.stdout), /\nSAFE\n/u); assert.doesNotMatch(String(result.stdout), /\nLEAK\n/u)
    assert.ok(String(result.stdout).length <= 12_000); assert.equal(result.truncated, true)
    const complete = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'complete-output')
    assert.ok(String(complete.stdout).length > 8_000 && String(complete.stdout).length < 12_000)
    assert.equal(complete.truncated, false, 'Output that fits must not claim to be truncated')
  } finally { if (prior === undefined) delete process.env.FAL_KEY; else process.env.FAL_KEY = prior; await fx.cleanup() }
})

test('times out and cancels only active children; enforces durable run limit', async () => {
  const fx = await fixture({ test: "node -e \"const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']); setTimeout(() => {}, 5000)\"", build: "node -e \"console.log('done')\"" }, { maxCheckRuns: 2 })
  try {
    const timed = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test', timeoutMs: 100 }, 'timeout')
    assert.equal(timed.status, 'timed_out')
    // A bounded receipt can precede Windows taskkill's close event under load.
    // New executions must wait for that confirmation, rather than weakening
    // the production guard against overlapping an unresolved process tree.
    await waitFor(async () => fx.childrenClosed(), 12_000)
    const pending = fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test' }, 'cancel')
    void pending.catch(() => undefined)
    await waitFor(async () => (await fx.checks.listRuns(fx.task)).some(item => item.operationId === 'cancel' && item.status === 'running'))
    await fx.checks.cancelTask(fx.task.taskId)
    const cancelled = await pending
    assert.ok(cancelled.status === 'cancelled' || cancelled.status === 'interrupted')
    if (cancelled.status === 'interrupted') assert.match(String(cancelled.error), /termination was not confirmed/u)
    await waitFor(async () => fx.childrenClosed(), 12_000)
    await assert.rejects(() => fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'limit'), /run limit/u)
  } finally { await fx.cleanup() }
})

test('blocks new checks while a bounded interruption has not confirmed process closure', async () => {
  const children: ChildProcess[] = []
  let directKills = 0
  // A real child holds the event loop open. This EventEmitter seam must do
  // the same while the production timeout is deliberately unref'ed.
  const childHandle = setInterval(() => {}, 1000)
  const fx = await fixture({ test: 'node test.mjs', build: 'node build.mjs' }, { runnerOptions: {
    spawnProcess: (() => {
      const child = Object.assign(new EventEmitter(), { kill: () => { directKills++; return true } }) as unknown as ChildProcess
      children.push(child)
      return child
    }) as typeof spawn,
    terminateProcessTree: async child => { await new Promise(resolve => child.once('close', resolve)) },
  } })
  try {
    const timed = await fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test', timeoutMs: 10 }, 'unconfirmed')
    assert.equal(timed.status, 'timed_out')
    assert.equal(directKills, 0, 'keep the parent alive until tree termination has collected its descendants')
    assert.match(String(timed.error), /termination was not confirmed/u)
    await assert.rejects(() => fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'blocked'), { code: 'WORKSPACE_CHECK_PROCESS_UNCERTAIN' })
    children[0]!.emit('close', null, 'SIGTERM')
    const pending = fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'after-close')
    void pending.catch(() => undefined)
    await waitFor(async () => children.length === 2)
    children[1]!.emit('close', 0, null)
    assert.equal((await pending).status, 'passed')
  } finally { clearInterval(childHandle); for (const child of children) child.emit('close', null, 'SIGTERM'); await fx.cleanup() }
})

test('recovers running receipts as interrupted without re-execution', async () => {
  const fx = await fixture({ test: "node -e \"setTimeout(() => {}, 5000)\"" })
  try {
    const running = fx.checks.execute(fx.task, 'workspace.run_check', { check: 'test' }, 'restart-op')
    await waitFor(async () => (await fx.checks.listRuns(fx.task))[0]?.status === 'running')
    const restarted = new WorkspaceProjectChecks({
      folderService: { assertBinding: async () => fx.root, withBinding: async (_p, _b, op) => op() },
      dataRoot: fx.dataRoot, nodeExecutable: NODE,
    })
    try {
      const runs = await restarted.listRuns(fx.task)
      assert.equal(runs[0]?.status, 'interrupted')
      const replay = await restarted.execute(fx.task, 'workspace.run_check', { check: 'test' }, 'restart-op')
      assert.equal(replay.status, 'interrupted')
    } finally { await restarted.close() }
    await fx.checks.cancelTask(fx.task.taskId)
    await running
  } finally { await fx.cleanup() }
})

test('fails closed on a malformed durable receipt instead of erasing pins or rerunning', async () => {
  const fx = await fixture({ build: "node -e \"console.log('SHOULD-NOT-RUN')\"" })
  try {
    const digest = createHash('sha256').update(fx.task.taskId).digest('hex')
    const recordDir = path.join(fx.dataRoot, 'agent-checks')
    await fs.mkdir(recordDir, { recursive: true })
    await fs.writeFile(path.join(recordDir, `task-${digest}.json`), JSON.stringify({ version: 99, taskId: fx.task.taskId, manifests: {}, runs: [] }))
    await assert.rejects(() => fx.checks.listRuns(fx.task), /records are invalid/u)
    await assert.rejects(() => fx.checks.execute(fx.task, 'workspace.run_check', { check: 'build' }, 'malformed'), /records are invalid/u)
  } finally { await fx.cleanup() }
})
