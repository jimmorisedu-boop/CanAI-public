import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const sourceScript = fileURLToPath(new URL('./catalog-release.mjs', import.meta.url))
const names = ['catalog.ts', 'gpt26Models.ts', 'imageCapacity.ts', 'imageParams.ts', 'gptImagePricing.ts', 'mediaCost.ts', 'canonBridge.ts', 'macroModels.ts', 'parameterRules.ts', 'version.ts', 'package.json']

test('catalog release hashes are stable across CRLF and LF and detect semantic edits', async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-catalog-release-'))
  t.after(() => fs.rm(temporary, { recursive: true, force: true }))

  const scriptDir = path.join(temporary, 'scripts')
  const catalogDir = path.join(temporary, 'packages', 'model-catalog')
  await fs.mkdir(scriptDir, { recursive: true })
  await fs.mkdir(catalogDir, { recursive: true })
  await fs.copyFile(sourceScript, path.join(scriptDir, 'catalog-release.mjs'))
  for (const name of names) {
    const contents = name === 'version.ts'
      ? "export const CATALOG_REVISION = '2026-09-27.1'\n"
      : name.endsWith('.json')
        ? '{\n  "fixture": true\n}\n'
        : `export const fixture = '${name}'\n`
    await fs.writeFile(path.join(catalogDir, name), contents, 'utf8')
  }

  const run = (...args) => execFileSync(process.execPath, [path.join(scriptDir, 'catalog-release.mjs'), ...args], { cwd: temporary, encoding: 'utf8' })
  run()
  assert.equal(JSON.parse(await fs.readFile(path.join(catalogDir, 'release.json'), 'utf8')).revision, '2026-09-27.1')
  assert.match(run('--check'), /files match the pinned release/u)

  for (const name of names) {
    const file = path.join(catalogDir, name)
    const contents = await fs.readFile(file, 'utf8')
    await fs.writeFile(file, contents.replace(/\n/gu, '\r\n'), 'utf8')
  }
  assert.match(run('--check'), /files match the pinned release/u)

  const changed = path.join(catalogDir, 'imageParams.ts')
  await fs.appendFile(changed, 'export const semanticChange = true\r\n', 'utf8')
  assert.throws(() => run('--check'), (error) => {
    assert.equal(error.status, 1)
    assert.match(error.stderr, /Catalog release changed without updating the manifest/u)
    return true
  })

  await fs.writeFile(path.join(catalogDir, 'version.ts'), "export const CATALOG_REVISION = '2026-09-28.1'\r\n", 'utf8')
  run()
  assert.equal(JSON.parse(await fs.readFile(path.join(catalogDir, 'release.json'), 'utf8')).revision, '2026-09-28.1')
  assert.match(run('--check'), /files match the pinned release/u)
})
