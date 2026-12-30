import express, { Router } from 'express'
import { asyncHandler } from './asyncHandler.js'
import type { FfmpegBinary } from './ffmpegBinary.js'
import { defaultVoiceModelDir, VoiceNoteService } from './voiceNotes.js'

const MAX_VOICE_BYTES = 25 * 1024 * 1024

export function createVoiceNoteRouter(
  ffmpeg: FfmpegBinary,
  serviceOverride?: VoiceNoteService,
): Router {
  const router = Router()
  const service = serviceOverride ?? new VoiceNoteService({
    modelDir: defaultVoiceModelDir(),
    ffmpeg,
  })

  router.get('/voice-notes/status', asyncHandler(async (_req, res) => {
    await service.locate()
    res.json(service.getStatus())
  }))

  router.post('/voice-notes/prepare', asyncHandler(async (_req, res) => {
    const ready = await service.locate()
    if (!ready) {
      service.prepare().catch(() => undefined)
    }
    res.json(service.getStatus())
  }))

  router.post(
    '/voice-notes/transcribe',
    express.raw({ type: ['audio/*', 'application/octet-stream'], limit: MAX_VOICE_BYTES }),
    asyncHandler(async (req, res) => {
      const body = req.body
      if (!Buffer.isBuffer(body) || body.byteLength === 0) {
        return res.status(400).json({ error: 'Empty audio recording payload' })
      }
      const mime = typeof req.headers['content-type'] === 'string'
        ? req.headers['content-type'].split(';')[0]!.trim()
        : 'audio/webm'
      const allowFalFallbackWhileDownloading = req.query.fallback === '1'
      const result = await service.transcribe(body, mime, { allowFalFallbackWhileDownloading })
      res.json(result)
    }),
  )

  return router
}
