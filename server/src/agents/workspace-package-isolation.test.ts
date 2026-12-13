import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const repositoryRoot = path.resolve(serverRoot, '..')
const artifactsRoot = path.join(repositoryRoot, 'artifacts', '.tmp')
const productionDataRoot = path.join(serverRoot, 'data')
const childFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'workspace-package-isolation.fixture.ts')
const tsxCli = path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')

function inside(parent: string, target: string): boolean {
  const base = path.resolve(parent).toLocaleLowerCase(), candidate = path.resolve(target).toLocaleLowerCase()
  const relative = path.relative(base, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function fileBytes(file: string): Promise<Buffer | null> {
  return fs.readFile(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
}

type IsolationResult = { dataDir?: string; projectFile: string; projectId: string; scratchRoot: string }
type ChildResult = { output: string; status: number | null; result?: IsolationResult }

async function runChild(env: NodeJS.ProcessEnv): Promise<ChildResult> {
  await fs.mkdir(artifactsRoot, { recursive: true })
  const reportFile = path.join(artifactsRoot, `isolation-result-${crypto.randomUUID()}.json`)
  try {
    const childResult = await new Promise<{ output: string; status: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, [tsxCli, '--test', childFile], {
        cwd: serverRoot,
        env: { ...env, CANAI_ISOLATION_RESULT_FILE: reportFile },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let output = ''
      child.stdout.on('data', chunk => { output += String(chunk) })
      child.stderr.on('data', chunk => { output += String(chunk) })
      child.once('error', reject)
      child.once('close', (status) => resolve({ output, status }))
    })
    const result = childResult.status === 0 ? JSON.parse(await fs.readFile(reportFile, 'utf8')) as IsolationResult : undefined
    return { ...childResult, result }
  } finally {
    await fs.rm(reportFile, { force: true })
  }
}

function resultOf(child: ChildResult): IsolationResult {
  assert.ok(child.result, `child did not report its paths:\n${child.output}`)
  return child.result
}

test('package fixture cannot write live server/data when config is preloaded first', { timeout: 30_000 }, async () => {
  const before = await fileBytes(path.join(productionDataRoot, 'projects.json'))
  const env: NodeJS.ProcessEnv = { ...process.env, CANAI_MOCK: '0' }
  delete env.CANAI_DATA_DIR
  delete env.CANAI_ENV_FILE
  delete env.NODE_TEST_CONTEXT
  const child = await runChild(env)
  assert.equal(child.status, 0, child.output)
  const result = resultOf(child)
  assert.ok(result.dataDir && inside(artifactsRoot, result.dataDir), result.dataDir)
  assert.ok(inside(artifactsRoot, result.projectFile), result.projectFile)
  assert.ok(!inside(productionDataRoot, result.projectFile), result.projectFile)
  assert.deepEqual(await fileBytes(path.join(productionDataRoot, 'projects.json')), before)

  // The fixture's own scratch folder is removed by its after hook.  The
  // config-owned per-process root is also removed on process exit.
  await assert.rejects(fs.access(result.scratchRoot))
  await assert.rejects(fs.access(path.dirname(result.dataDir!)))
})

test('fixture cleanup never removes an explicitly supplied test data root', { timeout: 30_000 }, async () => {
  const root = await fs.mkdtemp(path.join(artifactsRoot, `workspace-package-isolation-${crypto.randomUUID()}-`))
  const dataDir = path.join(root, 'data')
  const envFile = path.join(root, 'none.env')
  const sentinel = path.join(root, 'keep.txt')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(sentinel, 'caller-owned')
  const before = await fileBytes(path.join(productionDataRoot, 'projects.json'))
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, CANAI_DATA_DIR: dataDir, CANAI_ENV_FILE: envFile, CANAI_MOCK: '0' }
    delete env.NODE_TEST_CONTEXT
    const child = await runChild(env)
    assert.equal(child.status, 0, child.output)
    const result = resultOf(child)
    assert.equal(path.resolve(result.dataDir ?? ''), path.resolve(dataDir))
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'caller-owned')
    assert.deepEqual(await fileBytes(path.join(productionDataRoot, 'projects.json')), before)
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 })
  }
})

test('node:test refuses an explicit live server/data target', { timeout: 30_000 }, async () => {
  const before = await fileBytes(path.join(productionDataRoot, 'projects.json'))
  const env: NodeJS.ProcessEnv = { ...process.env, CANAI_DATA_DIR: path.join(productionDataRoot, 'nested'), CANAI_MOCK: '0' }
  delete env.CANAI_ENV_FILE
  delete env.NODE_TEST_CONTEXT
  const child = await runChild(env)
  assert.notEqual(child.status, 0, child.output)
  assert.match(child.output, /CANAI_DATA_DIR may not point at server\/data/u)
  assert.deepEqual(await fileBytes(path.join(productionDataRoot, 'projects.json')), before)
})
