import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'

const MAX_PREVIEW_EDGE = 1920
export const SCREEN_PREVIEW_DEFAULT_MAX_BYTES = 256 * 1024 * 1024
export const SCREEN_PREVIEW_DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
export const SCREEN_PREVIEW_TMP_MAX_AGE_MS = 10 * 60 * 1000
export const SCREEN_PREVIEW_TOUCH_INTERVAL_MS = 60 * 1000

/**
 * Ступени размера превью.
 *
 * ⚠️ Превью «до 1920» само по себе память планшета не спасает: декод
 * 1920×1920 — это ~14 МБ ОЗУ на КАЖДУЮ картинку, сколько бы пикселей она ни
 * занимала на экране. При «Показать всё» большой доски в кадре все объекты
 * разом, и вкладка на айпаде умирает по памяти (белый экран — это Safari
 * после jetsam). Поэтому клиент просит превью под ФАКТИЧЕСКИЙ размер на
 * экране, а сервер режет запрос к одной из ступеней: 300-пиксельная карточка
 * декодит ~0,3 МБ вместо 14, а кэш не пух — на каждый источник максимум по
 * файлу на ступень.
 */
export const PREVIEW_EDGE_STEPS = [256, 512, 1024, 1920] as const

/** Ближайшая ступень сверху: 300 → 512, 700 → 1024, 2500 → 1920, мусор → 1920. */
export function previewEdgeStep(requested: number): number {
  if (!Number.isFinite(requested) || requested <= 0) return MAX_PREVIEW_EDGE
  for (const step of PREVIEW_EDGE_STEPS) {
    if (requested <= step) return step
  }
  return MAX_PREVIEW_EDGE
}

const pending = new Map<string, Promise<string>>()

function previewName(sourceFile: string, size: number, modifiedAt: number, maxEdge: number): string {
  const fingerprint = createHash('sha256')
    .update(sourceFile)
    .update('\0')
    .update(String(size))
    .update('\0')
    .update(String(Math.floor(modifiedAt)))
    .update('\0')
    .update(String(maxEdge))
    .digest('base64url')
  return `${fingerprint}.webp`
}
/**
 * Создаёт переносимое экранное превью рядом с data/media. Оригинал не меняется,
 * а повторные публикации и гости используют один и тот же кэшированный файл.
 * `maxEdge` приходит уже ступенью (previewEdgeStep) — иначе кэш разрастался бы
 * произвольными размерами.
 */
export async function ensureShareImagePreview(input: {
  sourceFile: string
  previewDir: string
  maxEdge?: number
}): Promise<string> {
  const maxEdge = input.maxEdge === undefined ? MAX_PREVIEW_EDGE : previewEdgeStep(input.maxEdge)
  const stat = await fs.stat(input.sourceFile)
  if (!stat.isFile()) throw new Error('Source media unavailable')
  const output = path.join(input.previewDir, previewName(input.sourceFile, stat.size, stat.mtimeMs, maxEdge))
  const existing = await fs.stat(output).catch(() => null)
  if (existing?.isFile() && existing.size > 0) {
    if (Date.now() - existing.mtimeMs > SCREEN_PREVIEW_TOUCH_INTERVAL_MS) {
      const now = new Date()
      await fs.utimes(output, now, now).catch(() => undefined)
    }
    return output
  }

  const running = pending.get(output)
  if (running) return running
  const operation = (async () => {
    await fs.mkdir(input.previewDir, { recursive: true })
    const temporary = `${output}.${process.pid}.${Date.now()}.tmp`
    try {
      await sharp(input.sourceFile, { failOn: 'error' })
        .rotate()
        .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78, effort: 4 })
        .toFile(temporary)
      await fs.rename(temporary, output).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      return output
    } finally {
      await fs.rm(temporary, { force: true, maxRetries: 8, retryDelay: 25 }).catch(() => undefined)
    }
  })()
  pending.set(output, operation)
  try {
    return await operation
  } finally {
    pending.delete(output)
  }
}

/**
 * Removes stale temporary preview files, expired WebP previews, and oldest
 * entries exceeding the disk quota in `screen-previews/`.
 */
export async function pruneScreenPreviews(input: {
  previewDir: string
  maxBytes?: number
  maxAgeMs?: number
  tmpMaxAgeMs?: number
  now?: number
}): Promise<{ removed: number; kept: number; bytes: number }> {
  const maxBytes = Math.max(0, input.maxBytes ?? SCREEN_PREVIEW_DEFAULT_MAX_BYTES)
  const maxAgeMs = Math.max(0, input.maxAgeMs ?? SCREEN_PREVIEW_DEFAULT_MAX_AGE_MS)
  const tmpMaxAgeMs = Math.max(0, input.tmpMaxAgeMs ?? SCREEN_PREVIEW_TMP_MAX_AGE_MS)
  const now = input.now ?? Date.now()
  const entries = await fs.readdir(input.previewDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!entries) return { removed: 0, kept: 0, bytes: 0 }

  let removed = 0
  let kept = 0
  const live: Array<{ full: string; size: number; mtimeMs: number }> = []
  for (const entry of entries) {
    if (entry.isDirectory() || entry.isSymbolicLink()) continue
    const full = path.join(input.previewDir, entry.name)
    const stat = await fs.lstat(full).catch(() => null)
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue
    if (entry.name.includes('.tmp')) {
      if (now - stat.mtimeMs >= tmpMaxAgeMs) {
        const unlinked = await fs.unlink(full).then(() => true, () => false)
        if (unlinked) removed += 1
        else kept += 1
      } else {
        kept += 1
      }
      continue
    }
    if (!entry.name.endsWith('.webp')) {
      kept += 1
      continue
    }
    if (maxAgeMs > 0 && now - stat.mtimeMs >= maxAgeMs) {
      const unlinked = await fs.unlink(full).then(() => true, () => false)
      if (unlinked) {
        removed += 1
        continue
      }
    }
    live.push({ full, size: stat.size, mtimeMs: stat.mtimeMs })
  }

  let totalBytes = live.reduce((sum, item) => sum + item.size, 0)
  if (totalBytes > maxBytes) {
    live.sort((a, b) => a.mtimeMs - b.mtimeMs || a.full.localeCompare(b.full))
    for (const item of live) {
      if (totalBytes <= maxBytes) {
        kept += 1
        continue
      }
      const unlinked = await fs.unlink(item.full).then(() => true, () => false)
      if (unlinked) {
        totalBytes -= item.size
        removed += 1
      } else {
        kept += 1
      }
    }
  } else {
    kept += live.length
  }

  return { removed, kept, bytes: totalBytes }
}
