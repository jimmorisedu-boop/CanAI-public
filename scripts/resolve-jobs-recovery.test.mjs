import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./resolve-jobs-recovery.mjs', import.meta.url))

async function fixture(t, phase = 'applied') {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'canai-jobs-review-'))
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  const job = {
    id: 'synthetic-job', status: 'error', error: 'manual review', finishedAt: Date.now(),
    recoveryNeedsReview: true,
  }
  await writeFile(path.join(dataDir, 'jobs.json'), JSON.stringify({ version: 1, jobs: [job] }))
  await writeFile(path.join(dataDir, 'jobs.json.bak'), JSON.stringify({ version: 1, jobs: [job] }))
  await writeFile(path.join(dataDir, 'jobs.json.recovery-pending'), JSON.stringify({
    format: 'canai-durable-recovery', label: 'jobs.json', phase, createdAt: new Date().toISOString(),
  }))
  await writeFile(path.join(dataDir, 'jobs.json.corrupt-synthetic.json'), '{preserved source')
  return dataDir
}

function run(dataDir, args = []) {
  return spawnSync(process.execPath, [script, '--data-dir', dataDir,
    '--confirm-server-stopped', '--confirm-reviewed', ...args], { encoding: 'utf8' })
}

test('confirmation archives all sources and keeps reviewed paid-risk records final', async (t) => {
  const dataDir = await fixture(t)
  const sourceNames = [
    'jobs.json', 'jobs.json.bak', 'jobs.json.recovery-pending', 'jobs.json.corrupt-synthetic.json',
  ]
  const sourceCopies = new Map(await Promise.all(sourceNames.map(async (name) => [
    name, await readFile(path.join(dataDir, name)),
  ])))
  const result = run(dataDir, ['--reviewed-job', 'synthetic-job'])
  assert.equal(result.status, 0, result.stderr)
  const jobs = JSON.parse(await readFile(path.join(dataDir, 'jobs.json'), 'utf8'))
  assert.equal(jobs.jobs[0].status, 'error')
  assert.equal('recoveryNeedsReview' in jobs.jobs[0], false)
  const backup = JSON.parse(await readFile(path.join(dataDir, 'jobs.json.bak'), 'utf8'))
  assert.equal(backup.jobs[0].recoveryNeedsReview, true)
  assert.equal(await readFile(path.join(dataDir, 'jobs.json.corrupt-synthetic.json'), 'utf8'), '{preserved source')
  await assert.rejects(readFile(path.join(dataDir, 'jobs.json.recovery-pending')), { code: 'ENOENT' })
  const reviewRoot = path.join(dataDir, 'recovery-review')
  const [archive] = await readdir(reviewRoot)
  assert.ok(archive)
  const archived = await readdir(path.join(reviewRoot, archive))
  assert.ok(archived.includes('jobs.json'))
  assert.ok(archived.includes('jobs.json.bak'))
  assert.ok(archived.includes('jobs.json.recovery-pending'))
  assert.ok(archived.includes('jobs.json.corrupt-synthetic.json'))
  for (const name of sourceNames) {
    assert.deepEqual(
      await readFile(path.join(reviewRoot, archive, name)),
      sourceCopies.get(name),
      `${name} сохранён в архиве без изменений`,
    )
  }
})

test('pending marker and unmatched review ids refuse to change queue or marker', async (t) => {
  const dataDir = await fixture(t, 'pending')
  const before = await readFile(path.join(dataDir, 'jobs.json'), 'utf8')
  const markerBefore = await readFile(path.join(dataDir, 'jobs.json.recovery-pending'), 'utf8')
  const backupBefore = await readFile(path.join(dataDir, 'jobs.json.bak'), 'utf8')
  const pending = run(dataDir, ['--reviewed-job', 'synthetic-job'])
  assert.notEqual(pending.status, 0)
  assert.equal(await readFile(path.join(dataDir, 'jobs.json'), 'utf8'), before)
  assert.equal(await readFile(path.join(dataDir, 'jobs.json.recovery-pending'), 'utf8'), markerBefore)
  assert.equal(await readFile(path.join(dataDir, 'jobs.json.bak'), 'utf8'), backupBefore)

  const appliedDir = await fixture(t)
  const mismatch = run(appliedDir, ['--reviewed-job', 'wrong-id'])
  assert.notEqual(mismatch.status, 0)
  assert.equal((JSON.parse(await readFile(path.join(appliedDir, 'jobs.json'), 'utf8'))).jobs[0].recoveryNeedsReview, true)
  assert.ok(await readFile(path.join(appliedDir, 'jobs.json.recovery-pending'), 'utf8'))
})

test('live runtime-control pid refuses confirmation', async (t) => {
  const dataDir = await fixture(t)
  await writeFile(path.join(dataDir, 'runtime-control.json'), JSON.stringify({
    version: 1, port: 40000, pid: process.pid, instanceId: 'synthetic-live', shutdownToken: 'synthetic',
  }))
  const result = run(dataDir, ['--reviewed-job', 'synthetic-job'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /ещё работает/u)
  assert.ok(await readFile(path.join(dataDir, 'jobs.json.recovery-pending'), 'utf8'))
})

test('active or duplicate reviewed tasks are refused without modifying sources', async (t) => {
  const activeDir = await fixture(t)
  const activeFile = path.join(activeDir, 'jobs.json')
  const activeDoc = JSON.parse(await readFile(activeFile, 'utf8'))
  activeDoc.jobs[0].status = 'running'
  await writeFile(activeFile, JSON.stringify(activeDoc))
  const activePrimaryBefore = await readFile(activeFile, 'utf8')
  const activeBackupBefore = await readFile(path.join(activeDir, 'jobs.json.bak'), 'utf8')
  const activeResult = run(activeDir, ['--reviewed-job', 'synthetic-job'])
  assert.notEqual(activeResult.status, 0)
  assert.equal(await readFile(activeFile, 'utf8'), activePrimaryBefore)
  assert.equal(await readFile(path.join(activeDir, 'jobs.json.bak'), 'utf8'), activeBackupBefore)
  assert.ok(await readFile(path.join(activeDir, 'jobs.json.recovery-pending'), 'utf8'))

  const duplicateDir = await fixture(t)
  const duplicateFile = path.join(duplicateDir, 'jobs.json')
  const duplicateDoc = JSON.parse(await readFile(duplicateFile, 'utf8'))
  duplicateDoc.jobs.push({ ...duplicateDoc.jobs[0] })
  await writeFile(duplicateFile, JSON.stringify(duplicateDoc))
  const duplicateBefore = await readFile(duplicateFile, 'utf8')
  const duplicateResult = run(duplicateDir, ['--reviewed-job', 'synthetic-job'])
  assert.notEqual(duplicateResult.status, 0)
  assert.equal(await readFile(duplicateFile, 'utf8'), duplicateBefore)
  assert.ok(await readFile(path.join(duplicateDir, 'jobs.json.recovery-pending'), 'utf8'))
})
