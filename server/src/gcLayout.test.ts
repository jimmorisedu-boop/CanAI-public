import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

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

  // Имена реальных файлов всегда ASCII (uuid), и это важно: ссылки в JSON
  // ищутся регэкспом по ASCII-именам.
  await fs.writeFile(path.join(media, 'Свалка/картинки', 'keep-me.png'), 'x')
  await fs.writeFile(path.join(media, 'Свалка/картинки', 'drop-me.png'), 'x')
  await fs.writeFile(path.join(media, 'Свалка/видео', 'drop-me.mp4'), 'x')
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
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }))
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
  assert.equal(result.removed, 2)
  assert.equal(result.kept, 2)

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
