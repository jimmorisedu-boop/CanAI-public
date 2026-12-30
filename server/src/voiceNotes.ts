import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fal } from '@fal-ai/client'
import { config } from './config.js'
import type { FfmpegBinary } from './ffmpegBinary.js'
import { logError, logNote } from './log.js'

const execFileAsync = promisify(execFile)

const GIGAAM_BASE_URL = 'https://huggingface.co/istupakov/gigaam-v3-onnx/resolve/main'
const MODEL_FILE = 'v3_e2e_ctc.int8.onnx'
const VOCAB_FILE = 'v3_e2e_ctc_vocab.txt'

const SAMPLE_RATE = 16_000
const N_FFT = 320
const WIN_LENGTH = 320
const HOP_LENGTH = 160
const N_MELS = 64
const F_MIN = 0
const F_MAX = 8_000

export type VoiceModelState =
  | { state: 'ready'; modelDir: string }
  | { state: 'missing' }
  | { state: 'downloading'; percent: number }
  | { state: 'failed'; message: string }

export interface VoiceNoteStatus {
  engine: 'gigaam-v3-onnx'
  state: VoiceModelState['state']
  percent?: number
  message?: string
  fallbackAvailable: boolean
}

export interface VoiceTranscribeResult {
  text: string
  engine: 'gigaam-v3-onnx' | 'fal-whisper' | 'downloading' | 'silent' | 'unavailable' | 'mock'
  silent?: boolean
  peakDb?: number
  duration: number
  modelState: VoiceNoteStatus
}

export function computePcmPeak(pcm: Float32Array): number {
  let peak = 0
  for (let i = 0; i < pcm.length; i += 1) {
    const abs = Math.abs(pcm[i]!)
    if (abs > peak) peak = abs
  }
  return peak
}

// ── Pure-TS GigaAM v3 Preprocessor & CTC Decoder ─────────────────────────────

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700)
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1)
}

const HANN_WINDOW = (() => {
  const win = new Float32Array(WIN_LENGTH)
  for (let i = 0; i < WIN_LENGTH; i += 1) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / WIN_LENGTH))
  }
  return win
})()

const NUM_FFT_BINS = N_FFT / 2 + 1 // 161

const DFT_COS = (() => {
  const tbl = new Float32Array(NUM_FFT_BINS * WIN_LENGTH)
  for (let k = 0; k < NUM_FFT_BINS; k += 1) {
    for (let n = 0; n < WIN_LENGTH; n += 1) {
      tbl[k * WIN_LENGTH + n] = Math.cos((2 * Math.PI * k * n) / N_FFT)
    }
  }
  return tbl
})()

const DFT_SIN = (() => {
  const tbl = new Float32Array(NUM_FFT_BINS * WIN_LENGTH)
  for (let k = 0; k < NUM_FFT_BINS; k += 1) {
    for (let n = 0; n < WIN_LENGTH; n += 1) {
      tbl[k * WIN_LENGTH + n] = Math.sin((2 * Math.PI * k * n) / N_FFT)
    }
  }
  return tbl
})()

const MEL_FILTERBANK = (() => {
  const melMin = hzToMel(F_MIN)
  const melMax = hzToMel(F_MAX)
  const melPoints = new Float64Array(N_MELS + 2)
  for (let i = 0; i < N_MELS + 2; i += 1) {
    melPoints[i] = melMin + ((melMax - melMin) * i) / (N_MELS + 1)
  }
  const bins = new Float64Array(N_MELS + 2)
  for (let i = 0; i < N_MELS + 2; i += 1) {
    const hz = melToHz(melPoints[i]!)
    bins[i] = ((N_FFT + 1) * hz) / SAMPLE_RATE
  }
  const bank = new Float32Array(N_MELS * NUM_FFT_BINS)
  for (let m = 0; m < N_MELS; m += 1) {
    const left = bins[m]!
    const center = bins[m + 1]!
    const right = bins[m + 2]!
    for (let k = 0; k < NUM_FFT_BINS; k += 1) {
      let w = 0
      if (k >= left && k <= center && center > left) {
        w = (k - left) / (center - left)
      } else if (k > center && k <= right && right > center) {
        w = (right - k) / (right - center)
      }
      bank[m * NUM_FFT_BINS + k] = w
    }
  }
  return bank
})()

export function extractGigaamLogMel(samples: Float32Array): {
  features: Float32Array
  numFrames: number
} {
  if (samples.length < WIN_LENGTH) {
    const padded = new Float32Array(WIN_LENGTH)
    padded.set(samples)
    samples = padded
  }
  const numFrames = Math.floor((samples.length - WIN_LENGTH) / HOP_LENGTH) + 1
  const features = new Float32Array(N_MELS * numFrames)
  const windowed = new Float32Array(WIN_LENGTH)
  const power = new Float32Array(NUM_FFT_BINS)

  for (let t = 0; t < numFrames; t += 1) {
    const offset = t * HOP_LENGTH
    for (let n = 0; n < WIN_LENGTH; n += 1) {
      windowed[n] = samples[offset + n]! * HANN_WINDOW[n]!
    }
    for (let k = 0; k < NUM_FFT_BINS; k += 1) {
      let re = 0
      let im = 0
      const base = k * WIN_LENGTH
      for (let n = 0; n < WIN_LENGTH; n += 1) {
        const x = windowed[n]!
        re += x * DFT_COS[base + n]!
        im -= x * DFT_SIN[base + n]!
      }
      power[k] = re * re + im * im
    }
    for (let m = 0; m < N_MELS; m += 1) {
      const mBase = m * NUM_FFT_BINS
      let energy = 0
      for (let k = 0; k < NUM_FFT_BINS; k += 1) {
        energy += MEL_FILTERBANK[mBase + k]! * power[k]!
      }
      features[m * numFrames + t] = Math.log(Math.max(energy, 1e-9))
    }
  }

  return { features, numFrames }
}

export function parseGigaamVocab(vocabText: string): string[] {
  const entries: Array<{ id: number; token: string }> = []
  let maxId = -1
  for (const rawLine of vocabText.split(/\r?\n/u)) {
    if (!rawLine) continue
    const sep = rawLine.lastIndexOf(' ')
    if (sep <= 0) continue
    const token = rawLine.slice(0, sep)
    const id = Number(rawLine.slice(sep + 1).trim())
    if (!Number.isInteger(id) || id < 0) continue
    entries.push({ id, token })
    if (id > maxId) maxId = id
  }
  const vocab = new Array<string>(Math.max(0, maxId + 1)).fill('')
  for (const entry of entries) {
    vocab[entry.id] = entry.token
  }
  return vocab
}

export function decodeCtcGreedy(
  logits: Float32Array,
  timeSteps: number,
  vocabSize: number,
  vocab: readonly string[],
  timeFirst = true,
): string {
  const explicitBlank = vocab.indexOf('<blk>')
  const blankId = explicitBlank >= 0 ? explicitBlank : vocabSize - 1
  const pieces: string[] = []
  let prevId = -1

  for (let t = 0; t < timeSteps; t += 1) {
    let bestId = 0
    let bestVal = -Infinity
    for (let v = 0; v < vocabSize; v += 1) {
      const val = timeFirst ? logits[t * vocabSize + v]! : logits[v * timeSteps + t]!
      if (val > bestVal) {
        bestVal = val
        bestId = v
      }
    }
    if (bestId !== blankId && bestId !== prevId) {
      const tok = vocab[bestId] ?? ''
      if (tok && tok !== '<unk>' && tok !== '<pad>') {
        pieces.push(tok)
      }
    }
    prevId = bestId
  }

  return pieces
    .join('')
    .replace(/\u2581/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

// ── Model Manager & Inference ─────────────────────────────────────────────────

export interface DownloadResponse {
  ok: boolean
  status: number
  body: ReadableStream<Uint8Array> | null
  size: number | null
}

export interface VoiceNoteServiceDeps {
  modelDir: string
  ffmpeg: FfmpegBinary
  fetchAsset?: (url: string) => Promise<DownloadResponse>
  falTranscribe?: (buffer: Buffer, mime: string) => Promise<string>
}

export class VoiceNoteService {
  private readonly modelDir: string
  private readonly ffmpeg: FfmpegBinary
  private readonly fetchAsset: (url: string) => Promise<DownloadResponse>
  private readonly falTranscribeOverride?: (buffer: Buffer, mime: string) => Promise<string>
  private state: VoiceModelState = { state: 'missing' }
  private downloadPromise: Promise<string> | null = null
  private sessionPromise: Promise<{ session: unknown; vocab: string[] }> | null = null

  constructor(deps: VoiceNoteServiceDeps) {
    this.modelDir = deps.modelDir
    this.ffmpeg = deps.ffmpeg
    this.falTranscribeOverride = deps.falTranscribe
    this.fetchAsset = deps.fetchAsset ?? (async (url) => {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) })
      const len = Number(response.headers.get('content-length'))
      return {
        ok: response.ok,
        status: response.status,
        body: response.body,
        size: Number.isFinite(len) && len > 0 ? len : null,
      }
    })
  }

  private modelPath(): string {
    return path.join(this.modelDir, MODEL_FILE)
  }

  private vocabPath(): string {
    return path.join(this.modelDir, VOCAB_FILE)
  }

  async locate(): Promise<boolean> {
    if (this.state.state === 'downloading') return false
    const [hasModel, hasVocab] = await Promise.all([
      fs.access(this.modelPath()).then(() => true, () => false),
      fs.access(this.vocabPath()).then(() => true, () => false),
    ])
    if (hasModel && hasVocab) {
      this.state = { state: 'ready', modelDir: this.modelDir }
      return true
    }
    if (this.state.state === 'ready') {
      this.state = { state: 'missing' }
    }
    return false
  }

  getStatus(): VoiceNoteStatus {
    const fallbackAvailable = Boolean(config.falKey || this.falTranscribeOverride)
    if (this.state.state === 'downloading') {
      return { engine: 'gigaam-v3-onnx', state: 'downloading', percent: this.state.percent, fallbackAvailable }
    }
    if (this.state.state === 'failed') {
      return { engine: 'gigaam-v3-onnx', state: 'failed', message: this.state.message, fallbackAvailable }
    }
    return { engine: 'gigaam-v3-onnx', state: this.state.state, fallbackAvailable }
  }

  prepare(): Promise<string> {
    if (this.downloadPromise) return this.downloadPromise
    this.downloadPromise = this.runDownload().finally(() => {
      this.downloadPromise = null
    })
    return this.downloadPromise
  }

  private async downloadFile(url: string, dest: string, onProgress?: (loaded: number, total: number | null) => void): Promise<void> {
    const res = await this.fetchAsset(url)
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading ${path.basename(dest)}`)
    }
    const part = `${dest}.${process.pid}.part`
    const fh = await fs.open(part, 'w')
    let loaded = 0
    try {
      const reader = res.body.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          await fh.write(value)
          loaded += value.byteLength
          onProgress?.(loaded, res.size)
        }
      }
      await fh.close()
      await fs.rename(part, dest)
    } catch (error) {
      await fh.close().catch(() => undefined)
      await fs.unlink(part).catch(() => undefined)
      throw error
    }
  }

  private async runDownload(): Promise<string> {
    if (await this.locate()) return this.modelDir
    await fs.mkdir(this.modelDir, { recursive: true })
    this.state = { state: 'downloading', percent: 0 }
    logNote('voice-notes', 'Downloading GigaAM v3 ONNX (~225 MB) for local Russian transcription')
    try {
      await this.downloadFile(`${GIGAAM_BASE_URL}/${VOCAB_FILE}`, this.vocabPath())
      await this.downloadFile(`${GIGAAM_BASE_URL}/${MODEL_FILE}`, this.modelPath(), (loaded, total) => {
        const pct = total ? Math.min(99, Math.round((loaded / total) * 100)) : 50
        this.state = { state: 'downloading', percent: pct }
      })
      this.state = { state: 'ready', modelDir: this.modelDir }
      this.sessionPromise = null
      logNote('voice-notes', 'GigaAM v3 ONNX model ready')
      return this.modelDir
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.state = { state: 'failed', message: msg }
      logError('voice-notes', `GigaAM v3 download failed: ${msg}`)
      throw error
    }
  }

  private async getSession(): Promise<{ session: { inputNames: readonly string[]; outputNames: readonly string[]; run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown; dims: readonly number[] }>> }; vocab: string[] }> {
    if (!this.sessionPromise) {
      this.sessionPromise = (async () => {
        const ort = await import('onnxruntime-node')
        const [session, vocabText] = await Promise.all([
          ort.InferenceSession.create(this.modelPath(), { executionProviders: ['cpu'] }),
          fs.readFile(this.vocabPath(), 'utf8'),
        ])
        return { session, vocab: parseGigaamVocab(vocabText) }
      })().catch((error) => {
        this.sessionPromise = null
        throw error
      })
    }
    return this.sessionPromise as Promise<{
      session: {
        inputNames: readonly string[]
        outputNames: readonly string[]
        run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown; dims: readonly number[] }>>
      }
      vocab: string[]
    }>
  }

  private async runGigaam(pcm: Float32Array): Promise<string> {
    if (pcm.length === 0) return ''
    const ort = await import('onnxruntime-node')
    const { session, vocab } = await this.getSession()
    const { features, numFrames } = extractGigaamLogMel(pcm)

    const featName = session.inputNames.find((n) => n.includes('signal') || n.includes('feature')) ?? session.inputNames[0]!
    const lenName = session.inputNames.find((n) => n.includes('length')) ?? session.inputNames[1]
    const feeds: Record<string, unknown> = {
      [featName]: new ort.Tensor('float32', features, [1, N_MELS, numFrames]),
    }
    if (lenName) {
      feeds[lenName] = new ort.Tensor('int64', BigInt64Array.from([BigInt(numFrames)]), [1])
    }
    const outputs = await session.run(feeds)
    const outName = session.outputNames[0]!
    const outTensor = outputs[outName]!
    const dims = outTensor.dims
    const logits = outTensor.data as Float32Array
    const vocabSize = vocab.length
    let timeSteps: number
    let timeFirst = true
    if (dims.length >= 3) {
      if (dims[2] === vocabSize) {
        timeSteps = Number(dims[1])
        timeFirst = true
      } else {
        timeSteps = Number(dims[2])
        timeFirst = false
      }
    } else {
      timeSteps = Math.floor(logits.length / Math.max(1, vocabSize))
    }
    return decodeCtcGreedy(logits, timeSteps, vocabSize, vocab, timeFirst)
  }

  private async runFalWhisper(buffer: Buffer, mime: string): Promise<string> {
    if (this.falTranscribeOverride) {
      return this.falTranscribeOverride(buffer, mime)
    }
    if (!config.falKey) throw new Error('Fal API key is not configured')
    fal.config({ credentials: config.falKey })
    const uploadedUrl = await fal.storage.upload(new Blob([new Uint8Array(buffer)], { type: mime || 'audio/webm' }))
    const result = await fal.subscribe('fal-ai/whisper', {
      input: {
        audio_url: uploadedUrl,
        language: 'ru',
        task: 'transcribe',
      },
    }) as { data?: { text?: unknown }; text?: unknown }
    const text = typeof result?.data?.text === 'string'
      ? result.data.text
      : typeof result?.text === 'string'
        ? result.text
        : ''
    return text.trim()
  }

  private async decodePcm16k(buffer: Buffer, mime: string): Promise<{ pcm: Float32Array; duration: number }> {
    const tools = await this.ffmpeg.locate()
    if (!tools) {
      return { pcm: new Float32Array(0), duration: 0 }
    }
    const ext = mime.includes('wav') ? '.wav' : mime.includes('ogg') ? '.ogg' : mime.includes('mp4') ? '.m4a' : '.webm'
    const tmpFile = path.join(os.tmpdir(), `canai-voice-${randomUUID()}${ext}`)
    await fs.writeFile(tmpFile, buffer)
    try {
      const { stdout } = await execFileAsync(
        tools.ffmpeg,
        ['-y', '-i', tmpFile, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
      )
      const buf = stdout as unknown as Buffer
      const alignedLen = buf.byteLength - (buf.byteLength % 4)
      const pcm = new Float32Array(buf.buffer, buf.byteOffset, alignedLen / 4)
      const duration = Math.round((pcm.length / SAMPLE_RATE) * 100) / 100
      return { pcm, duration }
    } finally {
      await fs.unlink(tmpFile).catch(() => undefined)
    }
  }

  async transcribe(
    buffer: Buffer,
    mime = 'audio/webm',
    options?: { allowFalFallbackWhileDownloading?: boolean },
  ): Promise<VoiceTranscribeResult> {
    if (config.mockMode && !this.falTranscribeOverride) {
      await this.locate()
      return {
        text: 'Тестовая голосовая заметка',
        engine: 'mock',
        duration: 1.5,
        modelState: this.getStatus(),
      }
    }

    const { pcm, duration } = await this.decodePcm16k(buffer, mime)
    const peak = pcm.length > 0 ? computePcmPeak(pcm) : null
    const peakDb = peak !== null
      ? Math.round((peak > 0 ? 20 * Math.log10(peak) : -120) * 10) / 10
      : undefined
    if (peak !== null && peak < 0.002) {
      await this.locate()
      if (this.state.state === 'missing') {
        this.prepare().catch(() => undefined)
      }
      return {
        text: '',
        engine: 'silent',
        silent: true,
        peakDb,
        duration,
        modelState: this.getStatus(),
      }
    }

    const ready = await this.locate()

    if (ready && pcm.length > 0) {
      try {
        const text = await this.runGigaam(pcm)
        return { text, engine: 'gigaam-v3-onnx', peakDb, duration, modelState: this.getStatus() }
      } catch (error) {
        logError('voice-notes', `GigaAM inference failed, falling back: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else if (this.state.state === 'missing') {
      // Trigger lazy background download so future notes transcribe locally at 0 ₽
      this.prepare().catch(() => undefined)
    }

    const downloading = this.state.state === 'downloading' || this.downloadPromise !== null
    if (downloading && !options?.allowFalFallbackWhileDownloading) {
      return {
        text: '',
        engine: 'downloading',
        peakDb,
        duration,
        modelState: this.state.state === 'downloading'
          ? this.getStatus()
          : { engine: 'gigaam-v3-onnx', state: 'downloading', percent: 0, fallbackAvailable: Boolean(config.falKey || this.falTranscribeOverride) },
      }
    }

    if (config.falKey || this.falTranscribeOverride) {
      try {
        const text = await this.runFalWhisper(buffer, mime)
        return { text, engine: 'fal-whisper', peakDb, duration, modelState: this.getStatus() }
      } catch (error) {
        logError('voice-notes', `Fal whisper fallback failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return {
      text: '',
      engine: this.state.state === 'downloading' ? 'downloading' : 'unavailable',
      peakDb,
      duration,
      modelState: this.getStatus(),
    }
  }
}

export function defaultVoiceModelDir(): string {
  return path.join(path.dirname(config.mediaDir), 'models', 'gigaam-v3-onnx')
}
