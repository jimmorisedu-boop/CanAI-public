import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import {
  ensureShareImagePreview,
  previewEdgeStep,
  pruneScreenPreviews,
  SCREEN_PREVIEW_DEFAULT_MAX_AGE_MS,
  SCREEN_PREVIEW_TOUCH_INTERVAL_MS,
} from './shareMediaPreview.js'

test('размер превью округляется вверх до одной из ограниченных ступеней', () => {
  assert.equal(previewEdgeStep(1), 256)
  assert.equal(previewEdgeStep(300), 512)
  assert.equal(previewEdgeStep(700), 1024)
  assert.equal(previewEdgeStep(4000), 1920)
  assert.equal(previewEdgeStep(Number.NaN), 1920)
})

test('один оригинал получает разные кэшируемые WebP для разных экранных размеров', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-screen-preview-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  const sourceFile = path.join(root, 'source.png')
  const previewDir = path.join(root, 'previews')
  await sharp({
    create: { width: 1600, height: 1200, channels: 3, background: '#f45b3a' },
  }).png().toFile(sourceFile)

  const small = await ensureShareImagePreview({ sourceFile, previewDir, maxEdge: 300 })
  const large = await ensureShareImagePreview({ sourceFile, previewDir, maxEdge: 700 })
  const smallAgain = await ensureShareImagePreview({ sourceFile, previewDir, maxEdge: 300 })

  assert.notEqual(small, large, 'ступень должна входить в имя кэша')
  assert.equal(smallAgain, small, 'одинаковая ступень должна переиспользовать кэш')
  // Sharp на Windows может ещё держать файл при cleanup сразу после metadata().
  // Читаем готовые превью в буферы, чтобы временные файлы не оставались открытыми.
  const smallMetadata = await sharp(await fs.readFile(small)).metadata()
  const largeMetadata = await sharp(await fs.readFile(large)).metadata()
  assert.deepEqual({ width: smallMetadata.width, height: smallMetadata.height }, { width: 512, height: 384 })
  assert.deepEqual({ width: largeMetadata.width, height: largeMetadata.height }, { width: 1024, height: 768 })
})

test('pruneScreenPreviews удаляет старые tmp, протухшие превью и вытесняет самые давние по LRU-квоте', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-screen-preview-prune-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  const sourceA = path.join(root, 'a.png')
  const sourceB = path.join(root, 'b.png')
  const previewDir = path.join(root, 'screen-previews')
  await sharp({ create: { width: 800, height: 600, channels: 3, background: '#123456' } }).png().toFile(sourceA)
  await sharp({ create: { width: 800, height: 600, channels: 3, background: '#654321' } }).png().toFile(sourceB)

  const cachedA = await ensureShareImagePreview({ sourceFile: sourceA, previewDir, maxEdge: 512 })
  const cachedB = await ensureShareImagePreview({ sourceFile: sourceB, previewDir, maxEdge: 512 })
  const sizeA = (await fs.stat(cachedA)).size
  const sizeB = (await fs.stat(cachedB)).size

  const expiredWebp = path.join(previewDir, 'expired-entry.webp')
  const staleTmp = path.join(previewDir, 'orphan.webp.123.tmp')
  const freshTmp = path.join(previewDir, 'active.webp.456.tmp')
  await Promise.all([
    fs.writeFile(expiredWebp, Buffer.alloc(64)),
    fs.writeFile(staleTmp, Buffer.alloc(64)),
    fs.writeFile(freshTmp, Buffer.alloc(32)),
  ])

  const now = Date.now()
  // Age cachedA & cachedB past the touch interval, then touch ONLY cachedA via a cache hit.
  const twoMinutesAgo = new Date(now - SCREEN_PREVIEW_TOUCH_INTERVAL_MS * 2)
  const fiveMinutesAgo = new Date(now - SCREEN_PREVIEW_TOUCH_INTERVAL_MS * 5)
  const expiredTime = new Date(now - SCREEN_PREVIEW_DEFAULT_MAX_AGE_MS - 60_000)
  const staleTmpTime = new Date(now - 20 * 60_000)
  await fs.utimes(cachedA, fiveMinutesAgo, fiveMinutesAgo)
  await fs.utimes(cachedB, twoMinutesAgo, twoMinutesAgo)
  await fs.utimes(expiredWebp, expiredTime, expiredTime)
  await fs.utimes(staleTmp, staleTmpTime, staleTmpTime)

  // Cache hit refreshes mtime on cachedA so it becomes newer than cachedB.
  const hitA = await ensureShareImagePreview({ sourceFile: sourceA, previewDir, maxEdge: 512 })
  assert.equal(hitA, cachedA)
  const hitAStat = await fs.stat(cachedA)
  assert.ok(hitAStat.mtimeMs > fiveMinutesAgo.getTime())

  const quota = Math.max(sizeA, sizeB)
  const pruned = await pruneScreenPreviews({
    previewDir,
    maxBytes: quota,
    now: Math.max(Date.now(), hitAStat.mtimeMs),
  })
  assert.equal(pruned.removed, 3, 'expired webp, stale tmp, and older LRU cachedB should be removed')
  assert.equal(pruned.kept, 2, 'refreshed cachedA and freshTmp should remain')
  assert.equal(pruned.bytes, sizeA)
  assert.equal(await fs.stat(cachedA).then(() => true, () => false), true)
  assert.equal(await fs.stat(freshTmp).then(() => true, () => false), true)
  assert.equal(await fs.stat(cachedB).then(() => true, () => false), false)
  assert.equal(await fs.stat(expiredWebp).then(() => true, () => false), false)
  assert.equal(await fs.stat(staleTmp).then(() => true, () => false), false)
})
