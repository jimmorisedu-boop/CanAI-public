import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { WorkspaceError } from './projectWorkspace.js'
import { WorkspaceProjectContext } from './workspaceProjectContext.js'

const TMP_ROOT = path.resolve('artifacts/.tmp')

async function fixture() {
  await fs.mkdir(TMP_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(TMP_ROOT, 'workspace-context-'))
  const info = await fs.lstat(root)
  const binding = { projectId: 'context01', root, bindingId: 'binding-1', rootIdentity: { dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs } }
  let rebound = false
  const service = {
    assertBinding: async (_projectId: string, expected: typeof binding) => {
      if (rebound) throw new WorkspaceError('rebound', 409, 'WORKSPACE_FOLDER_REBOUND')
      return expected.root
    },
    withBinding: async <T>(_projectId: string, _expected: typeof binding, operation: () => Promise<T>) => operation(),
  }
  const context = new WorkspaceProjectContext({ folderService: service as never, now: () => 1234 })
  return { root, binding, service, context, task: { workspaceBinding: binding } as never, rebind: () => { rebound = true } }
}

test('project context applies nested instruction precedence and scoped ignore negation', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  await fs.mkdir(path.join(value.root, 'src', 'nested'), { recursive: true })
  await fs.writeFile(path.join(value.root, 'AGENTS.md'), 'root rules')
  await fs.writeFile(path.join(value.root, 'src', 'AGENTS.md'), 'src rules')
  await fs.writeFile(path.join(value.root, 'src', 'AGENTS.override.md'), 'src override')
  await fs.writeFile(path.join(value.root, 'src', 'nested', 'AGENTS.md'), 'nested rules')
  await fs.writeFile(path.join(value.root, '.gitignore'), 'ignored/\n*.tmp\n!ignored/keep.md\n')
  await fs.mkdir(path.join(value.root, 'ignored'))
  await fs.writeFile(path.join(value.root, 'ignored', 'keep.md'), 'visible by negation')
  await fs.writeFile(path.join(value.root, 'ignored', 'drop.md'), 'hidden')
  await fs.writeFile(path.join(value.root, 'skip.tmp'), 'hidden')
  await fs.writeFile(path.join(value.root, '.env'), 'secret')
  await fs.writeFile(path.join(value.root, 'binary.bin'), Buffer.from([0, 1, 2, 3]))
  await fs.writeFile(path.join(value.root, 'hardlink-source.txt'), 'hardlink')
  try { await fs.link(path.join(value.root, 'hardlink-source.txt'), path.join(value.root, 'hardlink-visible.txt')) } catch { /* filesystem may not support hard links */ }
  try {
    const outside = await fs.mkdtemp(path.join(value.root, 'outside-target-'))
    await fs.writeFile(path.join(outside, 'escape.txt'), 'outside')
    await fs.symlink(outside, path.join(value.root, 'linked'), 'junction')
  } catch { /* symlink privileges may be disabled on CI */ }
  await fs.writeFile(path.join(value.root, 'README.md'), '# Readme')
  await fs.writeFile(path.join(value.root, 'src', 'nested', 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))

  const result = await value.context.execute(value.task, { path: 'src/nested' }, 'context-1') as any
  assert.deepEqual(result.instructions.map((row: any) => row.path), ['AGENTS.md', 'src/AGENTS.override.md', 'src/nested/AGENTS.md'])
  assert.ok((result.entries as Array<{ path: string }>).every(row => !/drop|skip|\.env/u.test(row.path)))
  assert.ok((result.entries as Array<{ path: string }>).every(row => !/binary|hardlink-visible|linked/u.test(row.path)))
  assert.ok((result.entries as Array<{ path: string }>).some(row => row.path === 'src/nested/photo.jpg'))
  assert.ok((result.documents as Array<{ path: string }>).every(row => row.path !== 'src/nested/photo.jpg'))
  assert.ok((result.entries as Array<{ path: string }>).some(row => row.path === 'src/nested/AGENTS.md'))
  assert.equal(result.refreshedAt, 1234)
})

test('project context returns nearest instructions for a missing subdirectory without leaving the root', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  await fs.mkdir(path.join(value.root, 'existing'), { recursive: true })
  await fs.writeFile(path.join(value.root, 'AGENTS.md'), 'root')
  await fs.writeFile(path.join(value.root, 'existing', 'AGENTS.md'), 'existing')
  const result = await value.context.execute(value.task, { path: 'existing/not-created/yet' }, 'context-missing') as any
  assert.equal(result.path, 'existing/not-created/yet')
  assert.deepEqual(result.instructions.map((row: any) => row.path), ['AGENTS.md', 'existing/AGENTS.md'])
  assert.deepEqual(result.entries, [])
})

test('project context refreshes manual changes and preserves full checksums for bounded text', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  await fs.writeFile(path.join(value.root, 'AGENTS.md'), 'line one\nline two\nline three')
  const first = await value.context.execute(value.task, { path: '.', startLine: 2, endLine: 2 }, 'context-2') as any
  const instruction = first.instructions[0] as { text: string; checksum: string }
  assert.equal(instruction.text, 'line two')
  assert.match(instruction.checksum, /^[a-f0-9]{64}$/u)
  await fs.writeFile(path.join(value.root, 'AGENTS.md'), 'line one\nchanged\nline three')
  const second = await value.context.execute(value.task, { path: '.' }, 'context-2') as any
  assert.equal(second.changed, true)
  assert.notEqual(second.fingerprint, first.fingerprint)
})

test('project context is bounded and rejects a stale physical binding', async t => {
  const value = await fixture()
  t.after(() => fs.rm(value.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 20 }))
  for (let index = 0; index < 80; index++) await fs.writeFile(path.join(value.root, `file-${index}.txt`), `entry ${index}`)
  const bounded = await new WorkspaceProjectContext({ folderService: value.service as never, maxEntries: 8, maxScannedEntries: 20 }).execute(value.task, { path: '.' }, 'context-3') as any
  assert.equal((bounded.entries as unknown[]).length <= 8, true)
  assert.equal(bounded.truncated, true)
  value.rebind()
  await assert.rejects(() => value.context.execute(value.task, { path: '.' }, 'context-4'), (error: unknown) => error instanceof WorkspaceError && error.code === 'WORKSPACE_FOLDER_REBOUND')
})

