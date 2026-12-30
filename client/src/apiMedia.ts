import { MAX_MEDIA_UPLOAD_BYTES, MEDIA_UPLOAD_TOO_LARGE } from '../../packages/mediaUploadLimits'
import type { FfmpegStateResponse } from './settings/mediaToolsState'
import { cutVideoInBatches } from './mediaCutBatches'
import type { MediaImportTask, MediaLinkPreview } from './spaces/canvas/mediaImportTypes'
import {
  ApiError,
  MEDIA_TOOL_TIMEOUT_MS,
  compressImageIfNeeded,
  getOptimiseLargeImages,
  post,
  request,
  uploadMimeFromName,
} from './apiTransport'
import { editionAssembleVideoUrl, editionMediaToolUrl, editionRevealFile } from './apiEditionAdapter'

export const mediaApi = {
  previewMediaLink: (url: string) =>
    post<MediaLinkPreview>('/api/media-imports/preview', { url }, 120_000),

  startMediaImport: (url: string, entryIds?: string[]) =>
    post<{ task: MediaImportTask }>('/api/media-imports', { url, entryIds }, 120_000),

  mediaImport: (id: string) =>
    request<{ task: MediaImportTask }>(`/api/media-imports/${encodeURIComponent(id)}`),

  cancelMediaImport: (id: string) =>
    post<{ task: MediaImportTask }>(`/api/media-imports/${encodeURIComponent(id)}/cancel`, {}),

  directVideoPreviewUrl: (url: string) =>
    `/api/media-imports/direct-preview?url=${encodeURIComponent(url)}`,

  // миграция старых base64-ассетов (data-URL из проекта)
  uploadAsset: (dataUrl: string) => post<{ url: string; mime: string }>('/api/assets', { dataUrl }),

  async uploadFile(file: File, signal?: AbortSignal, onProgress?: (loaded: number, total: number) => void): Promise<{ url: string; mime: string }> {
    let payloadFile = getOptimiseLargeImages() ? await compressImageIfNeeded(file) : file
    if (payloadFile.size > MAX_MEDIA_UPLOAD_BYTES) throw new ApiError(MEDIA_UPLOAD_TOO_LARGE, 'FILE_TOO_LARGE', 413)

    // На Windows MIME часто пустой или нестандартный. Для поддерживаемого
    // аудио нормализуем его по расширению, чтобы fal получил MP3/WAV.
    if (payloadFile.name) {
      const mime = uploadMimeFromName(payloadFile.name)

      if (mime && (!payloadFile.type || mime.startsWith('audio/'))) {
        payloadFile = new File([payloadFile], payloadFile.name, { type: mime })
      }
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Upload cancelled', 'AbortError'))
        return
      }
      const xhr = new XMLHttpRequest()
      xhr.open('POST', '/api/assets/upload')
      xhr.setRequestHeader('Content-Type', payloadFile.type || 'application/octet-stream')
      xhr.upload.onprogress = (event) => onProgress?.(event.loaded, event.total || payloadFile.size)
      xhr.onerror = () => reject(new ApiError('The connection was interrupted during upload'))
      xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'))
      xhr.onload = () => {
        type UploadResponse = { url?: string; mime?: string; error?: string }
        let body: UploadResponse | null = null
        try {
          body = JSON.parse(xhr.responseText || 'null') as UploadResponse | null
        } catch {
          reject(new ApiError(
            xhr.status >= 200 && xhr.status < 300
              ? 'The server returned an invalid upload response'
              : `Upload error (HTTP ${xhr.status})`,
          ))
          return
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new ApiError(body?.error ?? `Upload error (HTTP ${xhr.status})`))
        } else if (!body || typeof body.url !== 'string' || typeof body.mime !== 'string') {
          reject(new ApiError('The server returned an invalid upload response'))
        } else {
          resolve({ url: body.url, mime: body.mime })
        }
      }
      signal?.addEventListener('abort', () => xhr.abort(), { once: true })
      xhr.send(payloadFile)
    })
  },

  // Склейка видео и звука — локальная операция нашего ffmpeg, денег не стоит.
  muxAudio: (video: string, audio: string) =>
    post<{ url: string; mime: string }>('/api/media/mux-audio', { video, audio }),
  extractAudio: (src: string) =>
    post<{ url: string; mime: string; duration?: number; peaks?: number[] }>(editionMediaToolUrl(src, 'extract-audio'), { src }, MEDIA_TOOL_TIMEOUT_MS),
  audioPeaks: (src: string) => post<{ peaks?: number[] }>(editionMediaToolUrl(src, 'audio-peaks'), { src }, MEDIA_TOOL_TIMEOUT_MS),
  probeVideo: (src: string) =>
    post<{ duration: number; width?: number; height?: number; fps?: number; hasAudio: boolean }>(
      editionMediaToolUrl(src, 'probe-video'),
      { src },
      MEDIA_TOOL_TIMEOUT_MS,
    ),
  detectShots: (src: string) =>
    post<{ candidates: Array<{ time: number; score: number }> }>(editionMediaToolUrl(src, 'detect-shots'), { src }, MEDIA_TOOL_TIMEOUT_MS),
  cutVideo: (
    src: string,
    segments: Array<{ start: number; end: number }>,
    crop?: { x: number; y: number; w: number; h: number },
  ) =>
    cutVideoInBatches(segments, batch => post<{ pieces: Array<{ url: string; mime: string; duration: number; width?: number; height?: number }> }>(
      editionMediaToolUrl(src, 'cut-video'),
      { src, segments: batch, crop },
      MEDIA_TOOL_TIMEOUT_MS,
    )),

  assembleVideo: (request: {
    clips: Array<{ src: string; start?: number; end?: number; muted?: boolean; volume?: number }>
    audioTracks?: Array<{ src: string; start?: number; end?: number; offset?: number; volume?: number }>
    width?: number
    height?: number
    fps?: number
    fit?: 'contain' | 'cover'
    audioMode?: 'keep' | 'replace' | 'mix'
    transition?: 'cut' | 'crossfade'
    transitionDuration?: number
  }) =>
    post<{ url: string; mime: string; duration: number; width: number; height: number; fps: number }>(
      editionAssembleVideoUrl([
        ...request.clips.map((clip) => clip.src),
        ...(request.audioTracks ?? []).map((track) => track.src),
      ]),
      request,
      MEDIA_TOOL_TIMEOUT_MS,
    ),

  ffmpegState: () => request<FfmpegStateResponse>('/api/media-tools/ffmpeg'),
  prepareFfmpeg: () => post<FfmpegStateResponse>('/api/media-tools/ffmpeg/prepare', {}),

  voiceNoteStatus: () => request<{
    engine: 'gigaam-v3-onnx'
    state: 'ready' | 'missing' | 'downloading' | 'failed'
    percent?: number
    message?: string
    fallbackAvailable: boolean
  }>('/api/voice-notes/status'),

  prepareVoiceNotes: () => post<{
    engine: 'gigaam-v3-onnx'
    state: 'ready' | 'missing' | 'downloading' | 'failed'
    percent?: number
    message?: string
    fallbackAvailable: boolean
  }>('/api/voice-notes/prepare', {}),

  async transcribeVoiceNote(
    blob: Blob,
    options?: { fallback?: boolean },
  ): Promise<{
    text: string
    engine: 'gigaam-v3-onnx' | 'fal-whisper' | 'downloading' | 'silent' | 'unavailable' | 'mock'
    silent?: boolean
    peakDb?: number
    duration: number
    modelState: {
      engine?: string
      state: 'ready' | 'missing' | 'downloading' | 'failed'
      percent?: number
      message?: string
      fallbackAvailable?: boolean
    }
  }> {
    const query = options?.fallback ? '?fallback=1' : ''
    const res = await fetch(`/api/voice-notes/transcribe${query}`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'audio/webm' },
      body: blob,
    })
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok || !body) {
      throw new ApiError(
        typeof body?.error === 'string' ? body.error : `Transcription failed (HTTP ${res.status})`,
        undefined,
        res.status,
      )
    }
    return body as {
      text: string
      engine: 'gigaam-v3-onnx' | 'fal-whisper' | 'downloading' | 'silent' | 'unavailable' | 'mock'
      silent?: boolean
      peakDb?: number
      duration: number
      modelState: {
        engine?: string
        state: 'ready' | 'missing' | 'downloading' | 'failed'
        percent?: number
        message?: string
        fallbackAvailable?: boolean
      }
    }
  },

  revealFile: editionRevealFile,
}
