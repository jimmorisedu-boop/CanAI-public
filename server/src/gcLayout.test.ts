import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const decomposedName = 'cafe\u0301 unicode 19.png'

// Уборка media после раскладки по папкам: она обязана ЗАХОДИТЬ в папки, иначе
// бесхозные файлы копились бы там вечно, а раньше собирались в корне.
//
// Данные готовим в своей папке и подсовываем её через CANAI_DATA_DIR ДО
// импорта gc: config читает переменную один раз при загрузке модуля.

async function prepare(): Promise<{ dataDir: string; media: string }> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-gc-'))
  const media = path.join(dataDir, 'media')
  await fs.mkdir(path.join(media, 'Свалка', 'картинки'), { recursive: true })
  await fs.mkdir(path.join(media, 'Свалка/видео'), { recursive: true })

  // Имена ссылок сохраняются без ограничений на Unicode, пробелы и суффиксы.
  await fs.writeFile(path.join(media, 'Свалка/картинки', 'keep-me.png'), 'x')
  await fs.writeFile(path.join(media, 'Свалка/картинки', 'drop-me.png'), 'x')
  await fs.writeFile(path.join(media, 'Свалка/видео', 'drop-me.mp4'), 'x')
  const referencedNames = [
    'фото с пробелами.png',
    'видео русский язык 2.webm',
    'архивная версия 1.avif',
    'корзина снимок 5.png',
    'backup корзины 6.webp',
    'job референс 7.png',
    'job paid result 8.mp4',
    'chat active 9.png',
    'chat trash 10.webp',
    'черновик workflow 11.png',
    'макрос результат 12.png',
    'edit session 13.png',
    'импорт задача 14.mp4',
    'encoded пробел 15.png',
    'prose-reference.png',
    'спец; + (v2)@путь!.jpg',
    'результат с фрагментом 18.png',
    decomposedName,
    'jobs backup only 21.png',
  ]
  for (const name of referencedNames) await fs.writeFile(path.join(media, name), 'x')
  await fs.writeFile(path.join(media, 'orphan unicode.png'), 'x')
  await fs.writeFile(path.join(media, 'orphan encoded space.png'), 'x')
  await fs.writeFile(path.join(media, 'outside-path.png'), 'x')
  // файл, оставшийся в корне с времён до раскладки
  await fs.writeFile(path.join(media, 'legacy-keep.png'), 'x')

  const projectId = 'board-1'
  await fs.mkdir(path.join(dataDir, 'projects', projectId), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'projects.json'), JSON.stringify([{
    id: projectId,
    name: 'доска',
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  }]))
  await fs.writeFile(path.join(dataDir, 'projects', projectId, 'project.json'), JSON.stringify({
    version: 1,
    items: [
      { id: 'a', kind: 'image', src: '/media/keep-me.png', x: 0, y: 0, w: 10, h: 10, rotation: 0 },
      { id: 'b', kind: 'image', src: '/media/legacy-keep.png', x: 0, y: 0, w: 10, h: 10, rotation: 0 },
      { id: 'c', kind: 'image', src: '/media/фото с пробелами.png?v=123', x: 0, y: 0, w: 10, h: 10, rotation: 0 },
      { id: 'd', kind: 'video', src: '/media/видео русский язык 2.webm', x: 0, y: 0, w: 10, h: 10, rotation: 0 },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }))

  await fs.writeFile(path.join(dataDir, 'projects', projectId, 'project.json.bak'), JSON.stringify({
    items: [{ src: '/media/архивная версия 1.avif' }],
  }))
  const backupsDir = path.join(dataDir, 'projects', projectId, 'backups')
  await fs.mkdir(backupsDir, { recursive: true })
  await fs.writeFile(path.join(backupsDir, 'project-2026-01-02T03-04-05-000Z.json'), JSON.stringify({
    items: [{ src: '/media/архивная версия 1.avif' }],
  }))

  const trashProjectId = 'trashed-1'
  const trashProjectDir = path.join(dataDir, 'trash', trashProjectId, 'project')
  await fs.mkdir(path.join(trashProjectDir, 'backups'), { recursive: true })
  await fs.writeFile(path.join(trashProjectDir, 'project.json'), JSON.stringify({
    items: [{ src: '/media/корзина снимок 5.png' }],
  }))
  await fs.writeFile(path.join(trashProjectDir, 'backups', 'project-2026-01-02T03-04-05-000Z.json'), JSON.stringify({
    items: [{ src: '/media/backup корзины 6.webp' }],
  }))

  const deepPayload = JSON.stringify({ src: '/media/deep nested valid 20.png' })
  await fs.writeFile(path.join(media, 'deep nested valid 20.png'), 'x')
  const deepJson = '['.repeat(1_000) + deepPayload + ']'.repeat(1_000)
  const largeCollection: unknown[] = Array.from({ length: 160_000 }, () => 'unrelated metadata')
  largeCollection.push({ src: '/media/large collection valid 22.png' })
  await fs.writeFile(path.join(media, 'large collection valid 22.png'), 'x')
  const jobsJson = JSON.stringify({
    jobs: [{
      refs: [
        { kind: 'image', src: '/media/job референс 7.png' },
        { kind: 'image', src: '/media/../outside-path.png' },
      ],
      result: { url: '/media/job paid result 8.mp4' },
    }],
    lookup: { '/media/ключ как имя 17.png?v=5': { used: true } },
    largeCollection,
  })
  await fs.writeFile(path.join(dataDir, 'jobs.json'), `${jobsJson.slice(0, -1)},"deeplyNested":${deepJson}}`)
  await fs.writeFile(path.join(media, 'ключ как имя 17.png'), 'x')
  await fs.writeFile(path.join(dataDir, 'jobs.json.bak'), JSON.stringify({
    jobs: [{ result: { url: '/media/jobs backup only 21.png' } }],
  }))
  await fs.mkdir(path.join(dataDir, 'prompt-chats', 'project-1', 'conversations', 'active', 'messages'), { recursive: true })
  await fs.mkdir(path.join(dataDir, 'prompt-chats', 'project-1', 'conversations', 'deleted', 'messages'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'prompt-chats', 'project-1', 'conversations', 'active', 'messages', '000001.json'), JSON.stringify([
    { src: '/media/chat active 9.png' },
    { text: 'Example /media/prose-reference.png inside prose' },
  ]))
  await fs.writeFile(path.join(dataDir, 'prompt-chats', 'project-1', 'conversations', 'deleted', 'messages', '000001.json'), JSON.stringify([
    { src: '/media/chat trash 10.webp' },
  ]))
  await fs.writeFile(path.join(dataDir, 'macros.json'), JSON.stringify([{ result: { url: '/media/макрос результат 12.png' } }]))
  await fs.writeFile(path.join(dataDir, 'edit-sessions.json'), JSON.stringify({
    version: 2,
    sessions: [],
    legacy: [{ id: 'legacy-session', fileName: 'edit session 13.png', createdAt: Date.now() }],
  }))
  await fs.writeFile(path.join(dataDir, 'media-imports.json'), JSON.stringify([{ result: { url: '/media/импорт задача 14.mp4' } }]))
  await fs.writeFile(path.join(dataDir, 'workflow-draft.json'), JSON.stringify({ nodes: [{
    data: {
      src: '/media/черновик workflow 11.png',
      generated: '/media/спец; + (v2)@путь!.jpg?cache=123',
      imported: '/media/encoded%20%D0%BF%D1%80%D0%BE%D0%B1%D0%B5%D0%BB%2015.png',
      fragments: '/media/результат с фрагментом 18.png?v=123#thumbnail',
      unicode: '/media/caf%C3%A9%20unicode%2019.png',
    },
  }] }))
  return { dataDir, media }
}

test('уборка заходит в папки раскладки и щадит то, на что ссылается доска', async () => {
  const { dataDir, media } = await prepare()
  process.env.CANAI_DATA_DIR = dataDir
  const { gcMedia } = await import('./gc.js')

  const result = await gcMedia(0)

  const list = async (folder: string): Promise<string[]> => (
    (await fs.readdir(path.join(media, folder)).catch(() => [])).sort()
  )
  assert.deepEqual(await list('Свалка/картинки'), ['keep-me.png'], 'бесхозная картинка убрана, нужная осталась')
  assert.deepEqual(await list('Свалка/видео'), [], 'бесхозное видео убрано из своей папки')
  // Файл, оставшийся в корне, тоже проверяется по имени: старые ссылки живы.
  assert.ok((await fs.readdir(media)).includes('legacy-keep.png'), 'файл из корня не тронут')
  assert.equal(result.removed, 5)
  assert.equal(result.kept, 24)
  for (const name of [
    'фото с пробелами.png',
    'видео русский язык 2.webm',
    'архивная версия 1.avif',
    'корзина снимок 5.png',
    'backup корзины 6.webp',
    'job референс 7.png',
    'job paid result 8.mp4',
    'chat active 9.png',
    'chat trash 10.webp',
    'черновик workflow 11.png',
    'макрос результат 12.png',
    'edit session 13.png',
    'импорт задача 14.mp4',
    'encoded пробел 15.png',
    'prose-reference.png',
    'спец; + (v2)@путь!.jpg',
    'результат с фрагментом 18.png',
    'ключ как имя 17.png',
    'deep nested valid 20.png',
    'jobs backup only 21.png',
    'large collection valid 22.png',
  ]) {
    assert.ok((await fs.readdir(media)).includes(name), `${name} сохранён независимо от папки раскладки`)
  }
  await fs.access(path.join(media, decomposedName))
  assert.ok((await fs.readdir(media)).some((name) => name.normalize('NFC') === 'café unicode 19.png'))
  assert.ok(!(await fs.readdir(media)).includes('orphan unicode.png'))
  assert.ok(!(await fs.readdir(media)).includes('orphan encoded space.png'))

  await fs.unlink(path.join(dataDir, 'jobs.json'))
  await fs.writeFile(path.join(media, 'orphan-with-jobs-backup.png'), 'x')
  const jobsBackupResult = await gcMedia(0)
  assert.ok((await fs.readdir(media)).includes('jobs backup only 21.png'), 'бэкап очереди защищает результат до восстановления')
  assert.ok(!(await fs.readdir(media)).includes('orphan-with-jobs-backup.png'))
  assert.ok(jobsBackupResult.removed >= 1, 'бесхозные файлы после отсутствия основной очереди удаляются')

  await fs.writeFile(path.join(dataDir, 'jobs.json'), '{broken')
  await fs.writeFile(path.join(media, 'survive-broken-jobs.png'), 'x')
  assert.deepEqual(await gcMedia(0), { removed: 0, kept: 0 }, 'повреждённая очередь останавливает сборку')
  assert.ok((await fs.readdir(media)).includes('survive-broken-jobs.png'))

  await fs.writeFile(path.join(dataDir, 'jobs.json'), JSON.stringify({
    version: 1,
    jobs: [{ status: 'running', paidResult: { url: '/media/lost-paid-result.png' } }],
  }))
  await fs.writeFile(path.join(dataDir, 'jobs.json.recovery-pending'), JSON.stringify({
    format: 'canai-durable-recovery', label: 'jobs.json', phase: 'applied', createdAt: new Date().toISOString(),
  }))
  await fs.writeFile(path.join(media, 'survive-recovery-marker.png'), 'x')
  assert.deepEqual(await gcMedia(0), { removed: 0, kept: 0 }, 'GC ждёт ручной проверки очереди с отметкой восстановления')
  assert.ok((await fs.readdir(media)).includes('survive-recovery-marker.png'))

  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
})

test('уборка щадит media в macro-runs, session-drafts, agent-checkpoints и transfer-data и прерывается при ENOENT', async (t) => {
  const { config } = await import('./config.js')
  const { gcMedia } = await import('./gc.js')
  const dataDir = path.dirname(config.projectFile)
  const media = config.mediaDir
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {})
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {}))

  await fs.mkdir(media, { recursive: true })
  const keepNames = ['macro.png', 'draft.png', 'checkpoint.png', 'transfer.png']
  for (const name of keepNames) await fs.writeFile(path.join(media, name), 'x')
  await fs.writeFile(path.join(media, 'orphan.png'), 'x')

  await fs.mkdir(path.join(dataDir, 'projects', 'board-gc-2'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'projects.json'), JSON.stringify([{
    id: 'board-gc-2', name: 'board-gc-2', createdAt: 1, updatedAt: 1, revision: 1,
  }]))
  await fs.writeFile(path.join(dataDir, 'projects', 'board-gc-2', 'project.json'), JSON.stringify({
    version: 1, items: [], camera: { x: 0, y: 0, scale: 1 },
  }))
  await fs.writeFile(path.join(dataDir, 'projects', 'board-gc-2', 'transfer-data.json'), JSON.stringify({
    items: [{ src: '/media/transfer.png' }],
  }))
  await fs.writeFile(path.join(dataDir, 'macro-runs.json'), JSON.stringify({
    version: 1, runs: [{ preview: '/media/macro.png' }],
  }))
  await fs.mkdir(path.join(dataDir, 'session-drafts', 'nested'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'session-drafts', 'nested', 'draft.json'), JSON.stringify({
    src: '/media/draft.png',
  }))
  await fs.mkdir(path.join(dataDir, 'agent-checkpoints', 't1'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'agent-checkpoints', 't1', 'cp.json'), JSON.stringify({
    src: '/media/checkpoint.png',
  }))

  const first = await gcMedia(0)
  assert.equal(first.removed, 1)
  const remaining = (await fs.readdir(media)).sort()
  assert.deepEqual(remaining, [...keepNames].sort())

  // Unexpected ENOENT on an indexed live project file must abort GC rather than delete orphan media.
  await fs.writeFile(path.join(media, 'do-not-delete.png'), 'x')
  await fs.unlink(path.join(dataDir, 'projects', 'board-gc-2', 'project.json'))
  const aborted = await gcMedia(0)
  assert.deepEqual(aborted, { removed: 0, kept: 0 })
  assert.ok((await fs.readdir(media)).includes('do-not-delete.png'))
})

test('gcMedia чистит протухший кеш screen-previews, не меняя счётчики media', async (t) => {
  const { config } = await import('./config.js')
  const { gcMedia } = await import('./gc.js')
  const { SCREEN_PREVIEW_DEFAULT_MAX_AGE_MS } = await import('./shareMediaPreview.js')
  const dataDir = path.dirname(config.projectFile)
  const previews = path.join(config.mediaDir, '..', 'screen-previews')
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {})
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {}))

  await fs.mkdir(config.mediaDir, { recursive: true })
  await fs.mkdir(previews, { recursive: true })
  await fs.writeFile(path.join(dataDir, 'projects.json'), '[]')
  await fs.writeFile(path.join(config.mediaDir, 'orphan-media.png'), 'x')

  const stalePreview = path.join(previews, 'old-preview.webp')
  const freshPreview = path.join(previews, 'fresh-preview.webp')
  const staleTmp = path.join(previews, 'broken.webp.1.tmp')
  await Promise.all([
    fs.writeFile(stalePreview, 'stale'),
    fs.writeFile(freshPreview, 'fresh'),
    fs.writeFile(staleTmp, 'tmp'),
  ])
  const expired = new Date(Date.now() - SCREEN_PREVIEW_DEFAULT_MAX_AGE_MS - 60_000)
  await fs.utimes(stalePreview, expired, expired)
  await fs.utimes(staleTmp, expired, expired)

  const result = await gcMedia(0)
  assert.deepEqual(result, { removed: 1, kept: 0 })
  assert.equal(await fs.stat(stalePreview).then(() => true, () => false), false)
  assert.equal(await fs.stat(staleTmp).then(() => true, () => false), false)
  assert.equal(await fs.stat(freshPreview).then(() => true, () => false), true)
})
