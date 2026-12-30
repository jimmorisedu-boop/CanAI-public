#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

function parseArgs(argv) {
  const options = { dataDir: null, reviewedIds: [], confirmed: false, serverStopped: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--data-dir' && argv[index + 1]) options.dataDir = path.resolve(argv[++index])
    else if (arg === '--reviewed-job' && argv[index + 1]) options.reviewedIds.push(argv[++index])
    else if (arg === '--confirm-reviewed') options.confirmed = true
    else if (arg === '--confirm-server-stopped') options.serverStopped = true
    else if (arg === '--help') options.help = true
    else throw new Error(`Неизвестный или неполный аргумент ${arg}`)
  }
  return options
}

function printHelp() {
  process.stdout.write([
    'Ручное подтверждение проверки восстановленной очереди.',
    'Запускать только после остановки CanAI и сверки всех задач, которые имеют recoveryNeedsReview=true.',
    'node scripts/resolve-jobs-recovery.mjs --data-dir "путь-к-server/data" --reviewed-job "ID" --confirm-server-stopped --confirm-reviewed',
    'Добавьте --confirm-server-stopped и отдельный --reviewed-job <id> для каждой проверенной задачи.',
    'Все копии будут сохранены в recovery-review/.',
  ].join('\n') + '\n')
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function ensureServerStopped(dataDir) {
  const controlFile = path.join(dataDir, 'runtime-control.json')
  let control
  try {
    control = await readJson(controlFile)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw new Error('Файл runtime-control.json не читается. Ничего не менял.')
  }
  if (!Number.isInteger(control?.pid) || control.pid <= 0) {
    throw new Error('runtime-control.json имеет неверный формат. Ничего не менял.')
  }
  try {
    process.kill(control.pid, 0)
    throw new Error('CanAI ещё работает по данным runtime-control.json. Сначала штатно остановите приложение.')
  } catch (error) {
    if (error?.code === 'EPERM') throw new Error('Не удалось подтвердить остановку CanAI. Ничего не менял.')
    if (error?.code !== 'ESRCH') throw error
  }
}

async function listCorruptCopies(dataDir) {
  const names = await fs.readdir(dataDir)
  return names.filter((name) => /^jobs\.json\.corrupt-.+\.json$/u.test(name)).sort()
}

export async function resolveJobsRecovery(options) {
  if (!options.dataDir) throw new Error('Укажите --data-dir для папки server/data.')
  if (!options.confirmed) throw new Error('Нужно явное подтверждение --confirm-reviewed.')
  if (!options.serverStopped) throw new Error('Укажите --confirm-server-stopped после остановки CanAI.')
  const dataDir = options.dataDir
  await ensureServerStopped(dataDir)

  const jobsFile = path.join(dataDir, 'jobs.json')
  const backupFile = `${jobsFile}.bak`
  const markerFile = `${jobsFile}.recovery-pending`
  let marker
  try {
    marker = await readJson(markerFile)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Отметка восстановления не найдена. Ничего не менял.')
    throw new Error('Отметка восстановления повреждена. Ничего не менял.')
  }
  if (marker?.format !== 'canai-durable-recovery' || marker.phase !== 'applied') {
    throw new Error('Восстановление ещё не завершено. Разрешена только отметка applied.')
  }

  let primary
  let backup
  try {
    primary = await readJson(jobsFile)
    backup = await readJson(backupFile)
  } catch {
    throw new Error('jobs.json и jobs.json.bak должны быть читаемыми. Ничего не менял.')
  }
  if (primary?.version !== 1 || !Array.isArray(primary.jobs)
    || backup?.version !== 1 || !Array.isArray(backup.jobs)) {
    throw new Error('Основная очередь или резервная копия имеют неверную схему. Ничего не менял.')
  }
  const allowedStatuses = new Set(['queued', 'running', 'done', 'error'])
  for (const [label, document] of [['jobs.json', primary], ['jobs.json.bak', backup]]) {
    const ids = new Set()
    for (const job of document.jobs) {
      if (!job || typeof job !== 'object' || Array.isArray(job)
        || typeof job.id !== 'string' || job.id.length === 0) {
        throw new Error(`${label} содержит запись без надёжного id. Ничего не менял.`)
      }
      if (ids.has(job.id)) throw new Error(`${label} содержит повторяющийся id ${job.id}. Ничего не менял.`)
      ids.add(job.id)
      if (!allowedStatuses.has(job.status)) throw new Error(`${label} содержит неверный статус задачи ${job.id}. Ничего не менял.`)
      if (job.recoveryNeedsReview === true && job.status !== 'error') {
        throw new Error(`${label} содержит отмеченную проверкой задачу ${job.id} не в финальном status error. Ничего не менял.`)
      }
    }
  }
  const primaryIds = new Set(primary.jobs.map((job) => job.id))
  const unresolvedBackupJobs = backup.jobs.filter((job) => !primaryIds.has(job.id)
    && (job.status === 'queued' || job.status === 'running' || job.recoveryNeedsReview === true
      || Boolean(job.paidResult) || Boolean(job.falEndpoint && job.falRequestId) || Boolean(job.cloudJobId)))
  if (unresolvedBackupJobs.length > 0) {
    throw new Error(`В резервной копии есть ${unresolvedBackupJobs.length} задач, которых нет в основной очереди. Нужна ручная сверка до подтверждения.`)
  }
  const outstanding = primary.jobs
    .filter((job) => job && job.recoveryNeedsReview === true)
    .map((job) => job.id)
  if (outstanding.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new Error('Есть задача проверки без надёжного идентификатора. Ничего не менял.')
  }
  const reviewed = [...new Set(options.reviewedIds)].sort()
  const expected = [...outstanding].sort()
  if (reviewed.length !== expected.length || reviewed.some((id, index) => id !== expected[index])) {
    throw new Error(`Нужно отдельно подтвердить все задачи проверки. Проверено ${reviewed.length}, ожидается ${expected.length}. Ничего не менял.`)
  }

  const timestamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const archiveDir = path.join(dataDir, 'recovery-review', `${timestamp}-${randomUUID().slice(0, 8)}`)
  await fs.mkdir(archiveDir, { recursive: true })
  const sourceFiles = [jobsFile, backupFile, markerFile,
    ...(await listCorruptCopies(dataDir)).map((name) => path.join(dataDir, name))]
  try {
    for (const source of sourceFiles) {
      await fs.copyFile(source, path.join(archiveDir, path.basename(source)))
    }
    const reviewedIds = new Set(reviewed)
    const next = {
      ...primary,
      jobs: primary.jobs.map((job) => {
        if (!job || !reviewedIds.has(job.id) || job.recoveryNeedsReview !== true) return job
        const { recoveryNeedsReview: _reviewed, ...safeJob } = job
        return safeJob
      }),
    }
    const temporary = `${jobsFile}.${process.pid}.${randomUUID()}.review.tmp`
    try {
      await fs.writeFile(temporary, `${JSON.stringify(next)}\n`, { flag: 'wx' })
      await fs.rename(temporary, jobsFile)
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {})
    }
    await fs.rename(markerFile, path.join(archiveDir, path.basename(markerFile)))
  } catch (error) {
    throw new Error(`Не удалось завершить подтверждение. Архив копий оставлен в ${archiveDir}. Причина: ${error instanceof Error ? error.message : String(error)}`)
  }

  return { archiveDir, reviewedCount: reviewed.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) printHelp()
    else {
      const result = await resolveJobsRecovery(options)
      process.stdout.write(`Проверка подтверждена. Сохранено задач ${result.reviewedCount}. Архив копий ${result.archiveDir}\n`)
    }
  } catch (error) {
    process.stderr.write(`Отказ без изменения или с сохранением копий. ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
