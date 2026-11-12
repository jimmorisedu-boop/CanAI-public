import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { defaultCommandRunner } from './prepare-public-release-steps.mjs'
import { createCandidate, git } from './prepare-public-release-git.mjs'
import { tempRoot } from './prepare-public-release-test-helpers.mjs'

test('candidate initialization supports Git hook paths beyond MAX_PATH', { skip: process.platform !== 'win32' }, async t => {
  const root = await tempRoot(t)
  const candidateRoot = path.join(root, 'nested-release-'.padEnd(240 - root.length - path.sep.length, 'p'))
  assert.equal(candidateRoot.length, 240)
  assert.ok(path.join(candidateRoot, '.git/hooks/fsmonitor-watchman.sample').length > 260)
  await createCandidate({ candidateRoot, publicRoot: path.join(root, 'unused'), publicInfo: { exists: false } })
  assert.equal(git(candidateRoot, ['config', '--get', 'core.longpaths']).trim(), 'true')
  await fs.writeFile(path.join(candidateRoot, 'proof.txt'), 'release candidate\n')
  git(candidateRoot, ['add', 'proof.txt'])
  git(candidateRoot, ['commit', '--quiet', '-m', 'long path regression'])
  assert.equal(git(candidateRoot, ['status', '--porcelain']).trim(), '')
})

test('release child PowerShell discovers its own modules when launched through Node', { skip: process.platform !== 'win32' }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-release-shell-test-'))
  const file = path.join(directory, 'fixture.txt')
  const logPath = path.join(directory, 'child.log')
  t.after(async () => {
    for (const target of [file, logPath]) await fs.unlink(target).catch((error) => { if (error.code !== 'ENOENT') throw error })
    await fs.rmdir(directory)
  })
  const content = 'release verification\n'
  await fs.writeFile(file, content)
  const result = await defaultCommandRunner({
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference = "Stop"; (Get-FileHash -LiteralPath $env:CANAI_RELEASE_HASH_FILE -Algorithm SHA256).Hash'],
    cwd: directory,
    env: { ...process.env, CANAI_RELEASE_HASH_FILE: file },
    logPath,
  })
  assert.equal(result.code, 0, result.output)
  assert.equal(result.output.trim().toLowerCase(), createHash('sha256').update(content).digest('hex'))
})
