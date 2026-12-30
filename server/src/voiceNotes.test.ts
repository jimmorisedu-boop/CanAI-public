import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'
import type { FfmpegBinary } from './ffmpegBinary.js'

const prevMock = process.env.CANAI_MOCK
process.env.CANAI_MOCK = '1'

const [
  { isCanvasSnapshot },
  { extractGigaamLogMel, parseGigaamVocab, decodeCtcGreedy, computePcmPeak, VoiceNoteService },
  { createVoiceNoteRouter },
] = await Promise.all([
  import('./canvasSnapshot.js'),
  import('./voiceNotes.js'),
  import('./voiceNoteRoutes.js'),
])

test('isCanvasSnapshot accepts voice note audio metadata and rejects invalid targetItemId', () => {
  const valid = {
    version: 1,
    camera: { x: 0, y: 0, scale: 1 },
    assets: [],
    archive: [],
    pending: [],
    items: [
      {
        id: 'voice_1',
        kind: 'audio',
        x: 100,
        y: 200,
        w: 340,
        h: 132,
        src: '/media/voice-1.webm',
        mime: 'audio/webm',
        duration: 4.2,
        isVoiceNote: true,
        voiceTranscript: 'Сделать свет холоднее у окна',
        targetItemId: 'item_target_1',
      },
    ],
  }
  assert.equal(isCanvasSnapshot(valid), true)

  const badTarget = structuredClone(valid)
  badTarget.items[0]!.targetItemId = '../bad/id'
  assert.equal(isCanvasSnapshot(badTarget), false)

  const nonAudioVoice = {
    ...valid,
    items: [
      {
        id: 'txt_1',
        kind: 'text',
        x: 0,
        y: 0,
        w: 200,
        h: 100,
        text: 'hi',
        isVoiceNote: true,
      },
    ],
  }
  assert.equal(isCanvasSnapshot(nonAudioVoice), false)

  const withStatus = structuredClone(valid)
  ;(withStatus.items[0] as Record<string, unknown>).voiceTranscriptStatus = 'downloading'
  assert.equal(isCanvasSnapshot(withStatus), true)

  const badStatus = structuredClone(valid)
  ;(badStatus.items[0] as Record<string, unknown>).voiceTranscriptStatus = 'unknown'
  assert.equal(isCanvasSnapshot(badStatus), false)
})

test('extractGigaamLogMel computes finite [64 x T] log-mel features', () => {
  const pcm = new Float32Array(16_000) // 1s at 16 kHz
  for (let i = 0; i < pcm.length; i += 1) {
    pcm[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / 16_000)
  }
  const { features, numFrames } = extractGigaamLogMel(pcm)
  assert.equal(numFrames, Math.floor((16_000 - 320) / 160) + 1)
  assert.equal(features.length, 64 * numFrames)
  for (let i = 0; i < features.length; i += 1) {
    assert.ok(Number.isFinite(features[i]), `Non-finite feature at ${i}`)
  }
})

test('parseGigaamVocab and decodeCtcGreedy reconstruct Cyrillic text with spaces', () => {
  const vocabText = [
    '<unk> 0',
    '\u2581п 1',
    'р 2',
    'и 3',
    'в 4',
    'е 5',
    'т 6',
    ', 7',
    '\u2581м 8',
    '<blk> 9',
  ].join('\n')
  const vocab = parseGigaamVocab(vocabText)
  assert.equal(vocab.length, 10)
  assert.equal(vocab[9], '<blk>')

  // 9 frames: [▁п, ▁п, р, и, <blk>, в, е, т, ,]
  const T = 9
  const V = 10
  const seq = [1, 1, 2, 3, 9, 4, 5, 6, 7]
  const logits = new Float32Array(T * V).fill(-10)
  for (let t = 0; t < T; t += 1) {
    logits[t * V + seq[t]!] = 5
  }
  assert.equal(decodeCtcGreedy(logits, T, V, vocab, true), 'привет,')
})

test('voiceNoteRoutes serves status and mock transcription over HTTP', async (t) => {
  const modelDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-gigaam-test-'))
  t.after(async () => {
    if (prevMock === undefined) delete process.env.CANAI_MOCK
    else process.env.CANAI_MOCK = prevMock
    await fs.rm(modelDir, { recursive: true, force: true }).catch(() => undefined)
  })

  const fakeFfmpeg = {
    locate: async () => null,
  } as unknown as FfmpegBinary

  const service = new VoiceNoteService({ modelDir, ffmpeg: fakeFfmpeg })
  const app = express()
  app.use('/api', createVoiceNoteRouter(fakeFfmpeg, service))

  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  t.after(() => server.close())

  const addr = server.address() as { port: number }
  const base = `http://127.0.0.1:${addr.port}/api`

  const statusRes = await fetch(`${base}/voice-notes/status`)
  assert.equal(statusRes.status, 200)
  const statusJson = await statusRes.json() as { engine: string; state: string }
  assert.equal(statusJson.engine, 'gigaam-v3-onnx')
  assert.equal(statusJson.state, 'missing')

  const trRes = await fetch(`${base}/voice-notes/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm' },
    body: Buffer.from([1, 2, 3, 4]),
  })
  assert.equal(trRes.status, 200)
  const trJson = await trRes.json() as { text: string; engine: string; duration: number }
  assert.equal(trJson.engine, 'mock')
  assert.ok(trJson.text.length > 0)
})

test('VoiceNoteService rejects silent PCM without calling Fal Whisper and reports downloading progress', async (t) => {
  const modelDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-gigaam-test-'))
  t.after(async () => {
    await fs.rm(modelDir, { recursive: true, force: true }).catch(() => undefined)
  })

  let falCalled = false
  const fakeFfmpeg = {
    locate: async () => null,
  } as unknown as FfmpegBinary

  // Simulate silent PCM buffer by patching decodePcm16k via a subclass/override
  const service = new VoiceNoteService({
    modelDir,
    ffmpeg: fakeFfmpeg,
    fetchAsset: async (url) => {
      if (url.endsWith('vocab.txt')) {
        return { ok: true, status: 200, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('<blk> 0\n')); c.close() } }), size: 8 }
      }
      return {
        ok: true,
        status: 200,
        size: 100,
        body: new ReadableStream({
          async start(c) {
            c.enqueue(new Uint8Array(40))
            await new Promise((r) => setTimeout(r, 80))
            c.enqueue(new Uint8Array(60))
            c.close()
          },
        }),
      }
    },
    falTranscribe: async () => {
      falCalled = true
      return 'Продолжение следует...'
    },
  })

  // Test downloading state holds back Fal fallback unless explicitly requested
  const pDownload = service.transcribe(Buffer.from([1, 2, 3]), 'audio/webm')
  const mid = await pDownload
  assert.equal(mid.engine, 'downloading')
  assert.equal(falCalled, false)
  assert.equal(mid.modelState.state, 'downloading')

  // Wait for background download completion before silence check
  await service.prepare()
  assert.equal(service.getStatus().state, 'ready')

  // Test silence peak detection helper
  const silent = new Float32Array([0.0005, -0.0004, 0.0002])
  assert.ok(computePcmPeak(silent) < 0.002)
  ;(service as unknown as { decodePcm16k: () => Promise<{ pcm: Float32Array; duration: number }> }).decodePcm16k = async () => ({
    pcm: silent,
    duration: 2.0,
  })
  const silentRes = await service.transcribe(Buffer.from([1, 2, 3]), 'audio/webm')
  assert.equal(silentRes.engine, 'silent')
  assert.equal(silentRes.silent, true)
  assert.equal(falCalled, false)
})
