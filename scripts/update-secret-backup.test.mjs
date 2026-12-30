import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PUBLIC_SOURCE_FORMAT, PUBLIC_SOURCE_VERSION } from './public-release-config.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const powershell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
const powershellAvailable = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-Command', 'exit 0'], {
  windowsHide: true,
  stdio: 'ignore',
}).status === 0

function isGeneratedPublicSnapshotWithoutUpdater(sourceRoot) {
  const manifestPath = path.join(sourceRoot, 'PUBLIC-SOURCE-MANIFEST.json')
  if (!existsSync(manifestPath) || existsSync(path.join(sourceRoot, 'update.ps1')) || existsSync(path.join(sourceRoot, 'Update CanAI.bat'))) return false
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const files = manifest?.files
    if (manifest?.format !== PUBLIC_SOURCE_FORMAT || manifest?.version !== PUBLIC_SOURCE_VERSION || !Array.isArray(files) || files.length === 0) return false
    if (!files.every((entry) => entry && typeof entry.path === 'string' && typeof entry.mode === 'string' && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && /^[0-9a-f]{64}$/u.test(String(entry.sha256)))) return false
    const paths = new Set(files.map((entry) => entry.path))
    return !paths.has('update.ps1') && !paths.has('Update CanAI.bat')
  } catch {
    return false
  }
}

const publicSnapshotWithoutUpdater = isGeneratedPublicSnapshotWithoutUpdater(root)

test('developer git updater clears archive build metadata before reporting success', {
  skip: publicSnapshotWithoutUpdater,
}, () => {
  const update = readFileSync(path.join(root, 'update.ps1'), 'utf8')
  const done = update.indexOf("Write-Host '[update] Done - you are on the latest version.'")
  const cleanup = update.indexOf("Join-Path $root 'build-info.json'")
  assert.ok(cleanup > 0 && cleanup < done, 'the old archive build number must be cleared on every git update')
})

function runUpdater(script, cwd, environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', script,
    ], {
      cwd,
      env: environment,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`update.ps1 exited with ${code}\n${stdout}\n${stderr}`))
    })
    child.stdin.end(`y${os.EOL}`)
  })
}

test('updater backup cannot move a FAL key into another portable copy', {
  skip: publicSnapshotWithoutUpdater || !powershellAvailable,
}, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-update-secret-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))

  const temporary = path.join(directory, 'temp')
  const fakeBin = path.join(directory, 'bin')
  const installA = path.join(directory, 'CanAI-A')
  const installB = path.join(directory, 'CanAI-B')
  const updaterBatName = 'Update CanAI.bat'
  await Promise.all([
    fs.mkdir(temporary, { recursive: true }),
    fs.mkdir(fakeBin, { recursive: true }),
    fs.mkdir(path.join(installA, 'server'), { recursive: true }),
    fs.mkdir(path.join(installB, 'server'), { recursive: true }),
    fs.mkdir(path.join(installA, '.git'), { recursive: true }),
    fs.mkdir(path.join(installB, '.git'), { recursive: true }),
  ])
  if (process.platform === 'win32') {
    await fs.writeFile(path.join(fakeBin, 'git.cmd'), '@echo off\r\nif /I "%1"=="checkout" if "%CANAI_FAKE_GIT_FAIL_CHECKOUT%"=="1" exit /b 7\r\nif /I "%1"=="rev-list" echo 1\r\nif /I "%1"=="-c" if /I "%3"=="ls-files" if "%CANAI_FAKE_GIT_FAIL_LSFILES%"=="1" exit /b 8\r\nif /I "%1"=="-c" if /I "%4"=="ls-files" if "%CANAI_FAKE_GIT_FAIL_LSFILES%"=="1" exit /b 8\r\nexit /b 0\r\n', 'ascii')
  } else {
    const fakeGit = path.join(fakeBin, 'git')
    await fs.writeFile(fakeGit, '#!/bin/sh\nif [ "$1" = checkout ] && [ "$CANAI_FAKE_GIT_FAIL_CHECKOUT" = 1 ]; then exit 7; fi\nif [ "$1" = -c ] && [ "$3" = ls-files ] && [ "$CANAI_FAKE_GIT_FAIL_LSFILES" = 1 ]; then exit 8; fi\nif [ "$1" = rev-list ]; then echo 1; fi\nexit 0\n', 'ascii')
    await fs.chmod(fakeGit, 0o755)
  }
  await Promise.all([
    fs.copyFile(path.join(root, 'update.ps1'), path.join(installA, 'update.ps1')),
    fs.copyFile(path.join(root, 'update.ps1'), path.join(installB, 'update.ps1')),
    fs.writeFile(path.join(installA, updaterBatName), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"\r\npause\r\n', 'ascii'),
    fs.writeFile(path.join(installB, updaterBatName), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"\r\npause\r\necho user command\r\n', 'ascii'),
    fs.writeFile(path.join(installA, 'Keep-My-Tool.bat'), '@echo off\r\necho keep this user script\r\n', 'ascii'),
    fs.writeFile(path.join(installA, 'Other-Update-Tool.bat'), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"\r\npause\r\n', 'ascii'),
  ])

  const keyA = 'FAL_KEY=test-key-from-installation-a\n'
  await fs.writeFile(path.join(installA, 'server', '.env'), keyA, 'utf8')
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'Path'
  const environment = {
    ...process.env,
    TEMP: temporary,
    TMP: temporary,
    [pathKey]: `${fakeBin}${path.delimiter}${process.env[pathKey] ?? ''}`,
  }

  await runUpdater(path.join(installA, 'update.ps1'), installA, environment)
  await runUpdater(path.join(installB, 'update.ps1'), installB, environment)

  await assert.rejects(() => fs.stat(path.join(installA, updaterBatName)), { code: 'ENOENT' })
  assert.equal(await fs.readFile(path.join(installA, 'Keep-My-Tool.bat'), 'utf8'), '@echo off\r\necho keep this user script\r\n')
  assert.match(await fs.readFile(path.join(installA, 'Other-Update-Tool.bat'), 'utf8'), /chcp 65001 >nul/u)
  assert.equal(await fs.readFile(path.join(installA, 'server', '.env'), 'utf8'), keyA)
  assert.deepEqual(
    (await fs.readdir(path.join(installA, 'server', 'data'))).filter((name) => name.startsWith('.env.update-')),
    [],
    'успешное обновление не должно оставлять временную копию ключа',
  )
  await assert.rejects(
    () => fs.stat(path.join(installB, 'server', '.env')),
    { code: 'ENOENT' },
    'копия без собственного ключа не должна получить backup другой установки',
  )

  const refused = path.join(directory, 'CanAI-refused')
  await fs.mkdir(path.join(refused, '.git'), { recursive: true })
  await fs.mkdir(path.join(refused, 'server'), { recursive: true })
  await fs.copyFile(path.join(root, 'update.ps1'), path.join(refused, 'update.ps1'))
  await fs.writeFile(path.join(refused, updaterBatName), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"\r\npause\r\n', 'ascii')
  const foreignBat = path.join(refused, 'My-Update.bat')
  const foreignBatContent = '@echo off\r\necho user tool\r\n'
  await fs.writeFile(foreignBat, foreignBatContent, 'ascii')
  await fs.writeFile(path.join(refused, 'server', '.env'), keyA, 'utf8')
  await assert.rejects(() => runUpdater(path.join(refused, 'update.ps1'), refused, {
    ...environment,
    CANAI_FAKE_GIT_FAIL_CHECKOUT: '1',
  }))
  assert.equal(await fs.readFile(path.join(refused, 'update.ps1'), 'utf8'), await fs.readFile(path.join(root, 'update.ps1'), 'utf8'))
  assert.equal(await fs.readFile(foreignBat, 'utf8'), foreignBatContent)
  assert.equal(await fs.readFile(path.join(refused, 'server', '.env'), 'utf8'), keyA)

  const noGitResult = path.join(directory, 'CanAI-no-git-result')
  await fs.mkdir(path.join(noGitResult, '.git'), { recursive: true })
  await fs.mkdir(path.join(noGitResult, 'server'), { recursive: true })
  await fs.copyFile(path.join(root, 'update.ps1'), path.join(noGitResult, 'update.ps1'))
  await fs.writeFile(path.join(noGitResult, updaterBatName), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"\r\npause\r\n', 'ascii')
  await fs.writeFile(path.join(noGitResult, 'server', '.env'), keyA, 'utf8')
  await assert.rejects(() => runUpdater(path.join(noGitResult, 'update.ps1'), noGitResult, {
    ...environment,
    CANAI_FAKE_GIT_FAIL_LSFILES: '1',
  }))
  assert.equal(await fs.readFile(path.join(noGitResult, updaterBatName), 'utf8'), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1"\r\npause\r\n')
  assert.equal(await fs.readFile(path.join(noGitResult, 'update.ps1'), 'utf8'), await fs.readFile(path.join(root, 'update.ps1'), 'utf8'))
})
