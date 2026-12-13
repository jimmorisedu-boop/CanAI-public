import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { captureDraft } from './snapshot.js'

const temporaryRoot = fileURLToPath(new URL('../../../artifacts/.tmp/', import.meta.url))

async function makeFixture(t: test.TestContext) {
  await fs.mkdir(temporaryRoot, { recursive: true })
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'snapshot-'))
  const source = path.join(root, 'source'), project = path.join(root, 'project')
  await fs.mkdir(source, { recursive: true })
  const cleanupTasks: Array<Promise<void>> = []
  t.after(async () => { await Promise.all(cleanupTasks); await fs.rm(root, { recursive: true, force: true }) })
  return { root, source, project, cleanupTasks }
}

test('captureDraft settles a transient source hardlink before reading the file', async t => {
  const { root, source, project, cleanupTasks } = await makeFixture(t)
  const boardDirectory = path.join(source, 'Board'), board = path.join(boardDirectory, 'board.json'), alias = path.join(root, 'board.json.sync')
  await fs.mkdir(boardDirectory, { recursive: true }); await fs.writeFile(board, '{"version":1}\n'); await fs.link(board, alias)
  let released = false
  const originalLstat = fs.lstat.bind(fs)
  t.mock.method(fs, 'lstat', async (file: string, options?: object) => {
    const info = await originalLstat(file, options as never)
    if (file === board && info.nlink > 1 && !released) {
      released = true
      cleanupTasks.push(new Promise((resolve, reject) => setTimeout(() => { fs.unlink(alias).then(resolve, reject) }, 10)))
    }
    return info
  })

  const manifest = await captureDraft(source, project, false)
  assert.deepEqual(manifest.files.map(file => file.path), ['Board/board.json'])
  assert.equal(await fs.readFile(path.join(project, 'Board', 'board.json'), 'utf8'), '{"version":1}\n')
  assert.equal(await fs.readFile(board, 'utf8'), '{"version":1}\n')
  assert.equal((await fs.lstat(board)).nlink, 1)
  assert.equal((await fs.lstat(path.join(project, 'Board', 'board.json'))).nlink, 1)
})

test('captureDraft retries when a generated file is replaced during the link check', async t => {
  const { root, source, project } = await makeFixture(t)
  const boardDirectory = path.join(source, 'Board'), board = path.join(boardDirectory, 'board.json'), alias = path.join(root, 'board.json.sync')
  await fs.mkdir(boardDirectory, { recursive: true }); await fs.writeFile(board, '{"version":1}\n'); await fs.link(board, alias)
  let released = false
  const originalLstat = fs.lstat.bind(fs)
  t.mock.method(fs, 'lstat', async (file: string, options?: object) => {
    const info = await originalLstat(file, options as never)
    // Simulate a host/exporter replacing the generated board immediately after
    // safePath observed the old hardlink, before the retry classifier runs.
    if (file === board && info.nlink > 1 && !released) {
      released = true
      await fs.unlink(alias)
    }
    return info
  })

  const manifest = await captureDraft(source, project, false)
  assert.deepEqual(manifest.files.map(file => file.path), ['Board/board.json'])
  assert.equal(await fs.readFile(path.join(project, 'Board', 'board.json'), 'utf8'), '{"version":1}\n')
  assert.equal((await fs.lstat(board)).nlink, 1)
})

test('captureDraft settles a transient hardlink while reading a source .gitignore', async t => {
  const { root, source, project, cleanupTasks } = await makeFixture(t)
  const ignoreFile = path.join(source, '.gitignore'), alias = path.join(root, 'gitignore.sync')
  await fs.writeFile(ignoreFile, 'ignored/\n'); await fs.link(ignoreFile, alias)
  let released = false
  const originalLstat = fs.lstat.bind(fs)
  t.mock.method(fs, 'lstat', async (file: string, options?: object) => {
    const info = await originalLstat(file, options as never)
    if (file === ignoreFile && info.nlink > 1 && !released) {
      released = true
      cleanupTasks.push(new Promise((resolve, reject) => setTimeout(() => { fs.unlink(alias).then(resolve, reject) }, 10)))
    }
    return info
  })

  const manifest = await captureDraft(source, project, false)
  assert.deepEqual(manifest.files, [])
  assert.equal(await fs.readFile(path.join(project, '.gitignore'), 'utf8'), 'ignored/\n')
  assert.equal(await fs.readFile(ignoreFile, 'utf8'), 'ignored/\n')
  assert.equal((await fs.lstat(ignoreFile)).nlink, 1)
})

test('captureDraft includes the relative path when a source hardlink stays linked', async t => {
  const { root, source, project } = await makeFixture(t)
  const boardDirectory = path.join(source, 'Board'), board = path.join(boardDirectory, 'persistent.json'), alias = path.join(root, 'persistent.json.sync')
  await fs.mkdir(boardDirectory, { recursive: true }); await fs.writeFile(board, 'persistent\n'); await fs.link(board, alias)

  await assert.rejects(captureDraft(source, project, false), /Board\/persistent\.json/u)
  assert.equal(await fs.stat(path.join(project, 'Board', 'persistent.json')).catch(() => null), null)
})

test('captureDraft retries ordinary Board/board.json replacement and freezes the settled bytes', async t => {
  const { source, project } = await makeFixture(t)
  const board = path.join(source, 'Board', 'board.json')
  await fs.mkdir(path.dirname(board), { recursive: true })
  await fs.writeFile(board, '{"revision":1}\n')
  const originalOpen = fs.open.bind(fs)
  let replacements = 0
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    if (args[0] === board && replacements++ < 2) {
      // FolderProjectExporter uses a fresh temporary file and atomic rename.
      const temporary = `${board}.sync`
      await fs.writeFile(temporary, '{"revision":200}\n')
      await fs.rename(temporary, board)
    }
    return originalOpen(...args)
  })
  const manifest = await captureDraft(source, project, false)
  assert.equal(manifest.files.length, 1)
  assert.equal(await fs.readFile(path.join(project, 'Board', 'board.json'), 'utf8'), '{"revision":200}\n')
  assert.equal((await fs.lstat(board)).nlink, 1)
  assert.ok(replacements >= 3)
})

test('captureDraft reports persistent regular file changes as changes, never as a link', async t => {
  const { source, project } = await makeFixture(t)
  const board = path.join(source, 'Board', 'board.json')
  await fs.mkdir(path.dirname(board), { recursive: true })
  await fs.writeFile(board, 'x')
  const originalOpen = fs.open.bind(fs)
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    if (args[0] === board) await fs.appendFile(board, 'x')
    return originalOpen(...args)
  })
  await assert.rejects(captureDraft(source, project, false), error => {
    assert.match((error as Error).message, /The project changed.*Board\/board\.json/u)
    assert.doesNotMatch((error as Error).message, /is a link/u)
    return true
  })
  assert.equal((await fs.lstat(board)).nlink, 1)
  assert.equal(await fs.stat(path.join(project, 'Board', 'board.json')).catch(() => null), null)
})

test('captureDraft lets a sync hardlink settle beyond the former half-second window', async t => {
  const { root, source, project, cleanupTasks } = await makeFixture(t)
  const board = path.join(source, 'board.json'), alias = path.join(root, 'sync.json')
  await fs.writeFile(board, 'stable')
  await fs.link(board, alias)
  cleanupTasks.push(new Promise((resolve, reject) => setTimeout(() => { fs.unlink(alias).then(resolve, reject) }, 600)))
  const manifest = await captureDraft(source, project, false)
  assert.equal(manifest.files.length, 1)
  assert.equal(await fs.readFile(path.join(project, 'board.json'), 'utf8'), 'stable')
  assert.equal((await fs.lstat(board)).nlink, 1)
})

