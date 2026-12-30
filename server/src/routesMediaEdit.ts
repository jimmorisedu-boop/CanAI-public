import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Router } from 'express'
import { MAX_MEDIA_UPLOAD_BYTES, MEDIA_UPLOAD_TOO_LARGE } from '../../packages/mediaUploadLimits.js'
import { asyncHandler } from './asyncHandler.js'
import { requireObjectBody } from './requestValidation.js'
import {
  acknowledgeEditSession,
  EditSessionError,
  getSessionMtime,
  listEditSessions,
  startEditSession,
  stopEditSession,
} from './editSessions.js'
import { extForMime } from './mediaTypes.js'
import { editBoardSourceOption, isAllowedEditBoardSource } from './routesEditionAdapter.js'
import { dataUrlToBuffer, mediaFilePath, saveBuffer, saveStream, UploadTooLargeError } from './storage.js'

const MAX_ASSET_DATAURL = 45_000_000 // ~33 МБ файла в base64

function isSafeEditIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export function createMediaEditRoutes(): Router {
  const router = Router()

  // ── импорт медиа (перетащенные/вставленные на канвас файлы) ──
  // Кладём в media файлом, чтобы они не жили в проекте как base64 и были
  // доступны внешнему редактору. Возвращаем /media/URL взамен data-URL.
  // Бинарная загрузка (основной путь для перетащенных файлов, особенно видео):
  // файл шлётся как есть, без base64, и ПОТОКОМ уходит на диск — в памяти
  // держится только маленький кусок, а не весь файл. Content-Type = mime файла.
  router.post('/assets/upload', asyncHandler(async (req, res) => {
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (!/^(image|video|audio)\//.test(mime)) {
      return res.status(400).json({ error: 'Expected an image, video, or audio file' })
    }
    // ⚠️ Ограничение mp3/wav было ПЕРЕНЕСЕНО не туда. Оно про аудио-РЕФЕРЕНСЫ
    // (Seedance принимает только эти два формата) и живёт в modelRefLimits, где
    // отказ приходит с понятным текстом. А на импорт оно запрещало положить на
    // доску дорожку с телефона (.m4a) или .ogg — при том, что браузер их играет,
    // а ffmpeg под рукой (найдено прогоном 20.08.2026). Здесь остаётся один
    // осмысленный запрет: тип, для которого мы не знаем расширения, иначе файл
    // лёг бы на диск как .bin и потом не открылся бы ничем.
    if (mime.startsWith('audio/') && extForMime(mime) === 'bin') {
      return res.status(400).json({ error: `Audio in format ${mime} not supported — save track in MP3 or WAV` })
    }
    if (mime === 'image/svg+xml') {
      return res.status(400).json({ error: 'SVG cannot be imported directly; save it as PNG or WebP' })
    }
    const declaredLength = Number(req.header('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > MAX_MEDIA_UPLOAD_BYTES) {
      return res.status(413).json({ error: MEDIA_UPLOAD_TOO_LARGE })
    }
    try {
      const saved = await saveStream(req, mime, `import-${randomUUID()}`, MAX_MEDIA_UPLOAD_BYTES)
      res.json({ url: saved.url, mime: saved.mime })
    } catch (err) {
      if (err instanceof UploadTooLargeError) {
        return res.status(413).json({ error: MEDIA_UPLOAD_TOO_LARGE })
      }
      if (err instanceof Error && (err.message === 'empty file' || err.message === 'пустой файл')) {
        return res.status(400).json({ error: 'The file is empty' })
      }
      res.status(500).json({ error: 'Could not save the file' })
    }
  }))

  // data-URL путь оставлен для одноразовой миграции старых base64-ассетов из проекта
  router.post('/assets', requireObjectBody('Invalid asset payload'), asyncHandler(async (req, res) => {
    const { dataUrl } = (req.body ?? {}) as { dataUrl?: unknown }
    if (typeof dataUrl !== 'string' || !/^data:(image|video)\//iu.test(dataUrl) || /^data:image\/svg\+xml/iu.test(dataUrl)) {
      return res.status(400).json({ error: 'Expected an image or video data URL' })
    }
    if (dataUrl.length > MAX_ASSET_DATAURL) {
      return res.status(400).json({ error: 'File too large (maximum ~33 MB)' })
    }
    try {
      const { buffer, mime } = dataUrlToBuffer(dataUrl)
      const saved = await saveBuffer(buffer, mime, `import-${randomUUID()}`)
      res.json({ url: saved.url, mime: saved.mime })
    } catch {
      res.status(500).json({ error: 'Could not save the file' })
    }
  }))

  // ── Открытие файла в Проводнике/Finder ───────────────────────

  router.post('/media/reveal', requireObjectBody('Invalid reveal payload'), asyncHandler(async (req, res) => {
    const { src } = (req.body ?? {}) as { src?: unknown }
    if (typeof src !== 'string' || !src.startsWith('/media/') || src.includes('..')) {
      return res.status(400).json({ error: 'Invalid file path' })
    }
    try {
      // «Показать в папке»: путь ищет раскладка, иначе Проводник открылся бы
      // на корне media, где файла уже нет.
      const absolutePath = path.resolve(mediaFilePath(src))

      // Проверяем доступность файла
      await fs.access(absolutePath)

      const platform = os.platform()
      // Без shell: путь доходит аргументом, а не частью командной строки —
      // имя доски (и media-файла) не может исполнить команду.
      if (platform === 'win32') {
        // explorer принимает /select,"путь" только слитной строкой; вербатим-арг
        // собирает её без cmd.exe. explorer часто отвечает кодом 1 даже при
        // успехе — ошибки запуска игнорируем.
        spawn('explorer.exe', [`/select,"${absolutePath}"`], {
          windowsVerbatimArguments: true,
          detached: true,
          stdio: 'ignore',
        }).on('error', () => {}).unref()
      } else if (platform === 'darwin') {
        execFile('open', ['-R', absolutePath], () => {})
      } else {
        execFile('xdg-open', [path.dirname(absolutePath)], () => {})
      }
      res.json({ ok: true })
    } catch {
      res.status(500).json({ error: 'Could not show the file in Explorer' })
    }
  }))

  // ── «Открыть в …» (внешний редактор) ────────────────────────

  router.post('/edit-sessions', requireObjectBody('Invalid edit session payload'), asyncHandler(async (req, res) => {
    const { src, projectId, sourceItemId, sourceName, boardSource, boardName } =
      (req.body ?? {}) as Record<string, unknown>
    if (typeof src !== 'string' || !src.startsWith('/media/') || src.includes('..')) {
      return res.status(400).json({ error: 'Invalid file path' })
    }
    if (
      !isSafeEditIdentifier(projectId) ||
      !isSafeEditIdentifier(sourceItemId) ||
      typeof sourceName !== 'string' ||
      !sourceName.trim() ||
      sourceName.length > 200 ||
      !isAllowedEditBoardSource(boardSource) ||
      (boardName !== undefined && (typeof boardName !== 'string' || boardName.length > 200))
    ) {
      return res.status(400).json({ error: 'Invalid editor-session data' })
    }
    try {
      res.json(await startEditSession({
        src,
        projectId,
        sourceItemId,
        sourceName: sourceName.trim(),
        ...editBoardSourceOption(boardSource),
        ...(typeof boardName === 'string' && boardName.trim() ? { boardName: boardName.trim() } : {}),
      }))
    } catch (err) {
      if (err instanceof EditSessionError) {
        return res.status(400).json({ error: err.message, code: err.code })
      }
      res.status(500).json({ error: 'Could not open the file in the editor' })
    }
  }))

  router.get('/edit-sessions', asyncHandler(async (_req, res) => {
    try {
      res.json({ sessions: await listEditSessions() })
    } catch {
      res.status(500).json({ error: 'Could not read the editor session' })
    }
  }))

  router.patch('/edit-sessions/:id', requireObjectBody('Invalid edit confirmation payload'), asyncHandler(async (req, res) => {
    if (!isSafeEditIdentifier(req.params.id)) {
      return res.status(400).json({ error: 'Invalid session ID' })
    }
    const { appliedMtime, placedItemId } = (req.body ?? {}) as Record<string, unknown>
    if (!Number.isFinite(appliedMtime) || !isSafeEditIdentifier(placedItemId)) {
      return res.status(400).json({ error: 'Invalid edit confirmation' })
    }
    try {
      const session = await acknowledgeEditSession(req.params.id, {
        appliedMtime: appliedMtime as number,
        placedItemId,
      })
      if (!session) return res.status(404).json({ error: 'Session not found' })
      res.json({ session })
    } catch (err) {
      if (err instanceof Error && /новее|newer|more recent/i.test(err.message)) {
        return res.status(400).json({ error: err.message })
      }
      res.status(500).json({ error: 'Could not confirm the edit' })
    }
  }))

  router.delete('/edit-sessions/:id', asyncHandler(async (req, res) => {
    if (!isSafeEditIdentifier(req.params.id)) {
      return res.status(400).json({ error: 'Invalid session ID' })
    }
    try {
      if (!await stopEditSession(req.params.id)) {
        return res.status(404).json({ error: 'Session not found' })
      }
      res.json({ ok: true })
    } catch {
      res.status(500).json({ error: 'Could not stop tracking' })
    }
  }))

  router.get('/edit-sessions/:id', asyncHandler(async (req, res) => {
    if (!isSafeEditIdentifier(req.params.id)) {
      return res.status(400).json({ error: 'Invalid session ID' })
    }
    try {
      const mtime = await getSessionMtime(req.params.id)
      if (mtime === null) return res.status(404).json({ error: 'Session not found' })
      res.json({ mtime })
    } catch {
      res.status(500).json({ error: 'Could not read the editor session' })
    }
  }))

  return router
}
