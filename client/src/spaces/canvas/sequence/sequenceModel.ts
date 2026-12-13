import {
  normalizeFps,
  sanitizeFileName,
  type SequenceAudioMode,
  type SequenceFitMode,
  type SequenceSpec,
  type SequenceTransitionMode,
} from '../../../../../packages/sequence-export/model.js'
import { buildPremiereXml } from '../../../../../packages/sequence-export/premiereXml.js'
import { buildCmx3600Edl } from '../../../../../packages/sequence-export/edl.js'
import type { CanvasItem } from '../konva/types'

export interface DraftVideoClip {
  id: string
  name: string
  fileName: string
  src: string
  sourceDuration: number
  inSec: number
  outSec: number
  width: number
  height: number
  fps: number
  hasAudio: boolean
  muted: boolean
  volume: number
  probed: boolean
}

export interface DraftAudioTrack {
  id: string
  name: string
  fileName: string
  src: string
  sourceDuration: number
  inSec: number
  outSec: number
  offsetSec: number
  volume: number
}

export interface SequenceDraft {
  name: string
  width: number
  height: number
  fps: number
  fit: SequenceFitMode
  audioMode: SequenceAudioMode
  transition: SequenceTransitionMode
  transitionDuration: number
  clips: DraftVideoClip[]
  audioTracks: DraftAudioTrack[]
}

const MIN_TRIM_DURATION_S = 0.05
const ZIP_FETCH_CONCURRENCY = 4
const REVOKE_OBJECT_URL_DELAY_MS = 60_000

function clampEven(value: number, fallback: number): number {
  const base = Number.isFinite(value) && value > 0 ? value : fallback
  return Math.max(2, Math.min(3840, Math.round(base / 2) * 2))
}

function roundSeconds(value: number): number {
  return Math.round(value * 100) / 100
}

function audioExtension(item: CanvasItem): string {
  const mime = (item.mime ?? '').toLowerCase()
  if (mime.includes('wav')) return '.wav'
  if (mime.includes('ogg')) return '.ogg'
  if (mime.includes('flac')) return '.flac'
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return '.m4a'
  const srcMatch = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(item.src ?? '')
  return srcMatch ? `.${srcMatch[1]!.toLowerCase()}` : '.mp3'
}

export function canAssembleSelection(items: readonly CanvasItem[]): boolean {
  const videos = items.filter((item) => item.kind === 'video' && Boolean(item.src))
  if (videos.length >= 2) return true
  if (videos.length >= 1) {
    return items.some((item) => item.kind === 'audio' && Boolean(item.src))
  }
  return false
}

export function buildInitialSequenceDraft(items: readonly CanvasItem[]): SequenceDraft {
  const usedFiles = new Set<string>()
  const videoItems = items.filter((item): item is CanvasItem & { src: string } => item.kind === 'video' && Boolean(item.src))
  const audioItems = items.filter((item): item is CanvasItem & { src: string } => item.kind === 'audio' && Boolean(item.src))

  const clips: DraftVideoClip[] = videoItems.map((item, index) => {
    const knownDuration = typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration > 0
    const sourceDuration = roundSeconds(knownDuration ? Math.max(MIN_TRIM_DURATION_S, item.duration!) : 5)
    const label = item.name?.trim() || `Clip ${index + 1}`
    return {
      id: item.id,
      name: label,
      fileName: sanitizeFileName(label, '.mp4', index, usedFiles),
      src: item.src,
      sourceDuration,
      inSec: 0,
      outSec: sourceDuration,
      width: clampEven(item.naturalWidth ?? item.w, 1280),
      height: clampEven(item.naturalHeight ?? item.h, 720),
      fps: 30,
      hasAudio: !item.muted,
      muted: Boolean(item.muted),
      volume: 1,
      probed: knownDuration && Boolean(item.naturalWidth) && Boolean(item.naturalHeight),
    }
  })

  let nextOffsetSec = 0
  const audioTracks: DraftAudioTrack[] = audioItems.map((item, index) => {
    const knownDuration = typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration > 0
    const sourceDuration = roundSeconds(knownDuration ? Math.max(MIN_TRIM_DURATION_S, item.duration!) : 5)
    const offsetSec = roundSeconds(nextOffsetSec)
    nextOffsetSec += sourceDuration
    const label = item.name?.trim() || `Audio ${index + 1}`
    return {
      id: item.id,
      name: label,
      fileName: sanitizeFileName(label, audioExtension(item), clips.length + index, usedFiles),
      src: item.src,
      sourceDuration,
      inSec: 0,
      outSec: sourceDuration,
      offsetSec,
      volume: 1,
    }
  })

  const first = clips[0]
  return {
    name: clips.length === 1 && first ? `${first.name} — mix` : 'Assembled sequence',
    width: first ? clampEven(first.width, 1280) : 1280,
    height: first ? clampEven(first.height, 720) : 720,
    fps: first ? normalizeFps(first.fps) : 30,
    fit: 'contain',
    audioMode: audioTracks.length > 0 ? 'mix' : 'keep',
    transition: 'cut',
    transitionDuration: 0.4,
    clips,
    audioTracks,
  }
}

export function applyProbedVideoFacts(
  draft: SequenceDraft,
  clipId: string,
  facts: { duration: number; width?: number; height?: number; fps?: number; hasAudio: boolean },
): SequenceDraft {
  let updatedFirst = false
  let firstWidth = draft.width
  let firstHeight = draft.height
  let firstFps = draft.fps

  const clips = draft.clips.map((clip, index) => {
    if (clip.id !== clipId) return clip
    const nextSourceDur = roundSeconds(Math.max(MIN_TRIM_DURATION_S, facts.duration || clip.sourceDuration))
    const nextIn = Math.min(clip.inSec, Math.max(0, nextSourceDur - MIN_TRIM_DURATION_S))
    const untrimmedAtEnd = Math.abs(clip.outSec - clip.sourceDuration) < 0.05
    const nextOut = roundSeconds(
      untrimmedAtEnd
        ? nextSourceDur
        : Math.max(nextIn + MIN_TRIM_DURATION_S, Math.min(nextSourceDur, clip.outSec)),
    )
    const nextWidth = facts.width ? clampEven(facts.width, clip.width) : clip.width
    const nextHeight = facts.height ? clampEven(facts.height, clip.height) : clip.height
    const nextFps = normalizeFps(facts.fps ?? clip.fps)
    if (index === 0) {
      updatedFirst = true
      firstWidth = nextWidth
      firstHeight = nextHeight
      firstFps = nextFps
    }
    return {
      ...clip,
      sourceDuration: nextSourceDur,
      inSec: nextIn,
      outSec: nextOut,
      width: nextWidth,
      height: nextHeight,
      fps: nextFps,
      hasAudio: facts.hasAudio,
      probed: true,
    }
  })

  return {
    ...draft,
    ...(updatedFirst ? { width: firstWidth, height: firstHeight, fps: firstFps } : {}),
    clips,
  }
}

export function moveDraftItem<T>(items: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return [...items]
  const next = [...items]
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved!)
  return next
}

export function removeDraftItem<T>(items: readonly T[], index: number): T[] {
  if (index < 0 || index >= items.length) return [...items]
  return items.filter((_, i) => i !== index)
}

export function updateDraftVideoClip(
  draft: SequenceDraft,
  clipId: string,
  patch: Partial<Pick<DraftVideoClip, 'inSec' | 'outSec' | 'muted' | 'volume'>>,
): SequenceDraft {
  return {
    ...draft,
    clips: draft.clips.map((clip) => {
      if (clip.id !== clipId) return clip
      const rawIn = patch.inSec ?? clip.inSec
      const inSec = roundSeconds(Math.max(0, Math.min(clip.sourceDuration - MIN_TRIM_DURATION_S, Number.isFinite(rawIn) ? rawIn : clip.inSec)))
      const rawOut = patch.outSec ?? clip.outSec
      const outSec = roundSeconds(Math.max(inSec + MIN_TRIM_DURATION_S, Math.min(clip.sourceDuration, Number.isFinite(rawOut) ? rawOut : clip.outSec)))
      const rawVol = patch.volume ?? clip.volume
      const volume = Math.round(Math.max(0, Math.min(2, Number.isFinite(rawVol) ? rawVol : clip.volume)) * 100) / 100
      return {
        ...clip,
        inSec,
        outSec,
        muted: patch.muted ?? clip.muted,
        volume,
      }
    }),
  }
}

export function updateDraftAudioTrack(
  draft: SequenceDraft,
  trackId: string,
  patch: Partial<Pick<DraftAudioTrack, 'inSec' | 'outSec' | 'offsetSec' | 'volume'>>,
): SequenceDraft {
  return {
    ...draft,
    audioTracks: draft.audioTracks.map((track) => {
      if (track.id !== trackId) return track
      const rawIn = patch.inSec ?? track.inSec
      const inSec = roundSeconds(Math.max(0, Math.min(track.sourceDuration - MIN_TRIM_DURATION_S, Number.isFinite(rawIn) ? rawIn : track.inSec)))
      const rawOut = patch.outSec ?? track.outSec
      const outSec = roundSeconds(Math.max(inSec + MIN_TRIM_DURATION_S, Math.min(track.sourceDuration, Number.isFinite(rawOut) ? rawOut : track.outSec)))
      const rawOffset = patch.offsetSec ?? track.offsetSec
      const offsetSec = roundSeconds(Math.max(0, Number.isFinite(rawOffset) ? rawOffset : track.offsetSec))
      const rawVol = patch.volume ?? track.volume
      const volume = Math.round(Math.max(0, Math.min(2, Number.isFinite(rawVol) ? rawVol : track.volume)) * 100) / 100
      return {
        ...track,
        inSec,
        outSec,
        offsetSec,
        volume,
      }
    }),
  }
}

export function draftToSequenceSpec(draft: SequenceDraft): SequenceSpec {
  return {
    name: draft.name.trim() || 'Assembled sequence',
    width: clampEven(draft.width, 1280),
    height: clampEven(draft.height, 720),
    fps: normalizeFps(draft.fps),
    fit: draft.fit,
    audioMode: draft.audioMode,
    transition: draft.clips.length > 1 ? draft.transition : 'cut',
    transitionDuration: draft.transition === 'crossfade' && draft.clips.length > 1
      ? Math.max(0, Math.min(1.5, draft.transitionDuration))
      : 0,
    clips: draft.clips.map((clip) => ({
      id: clip.id,
      name: clip.name,
      fileName: clip.fileName,
      src: clip.src,
      sourceDuration: clip.sourceDuration,
      inSec: clip.inSec,
      outSec: clip.outSec,
      width: clip.width,
      height: clip.height,
      fps: clip.fps,
      hasAudio: clip.hasAudio,
      muted: clip.muted,
      volume: clip.volume,
    })),
    audioTracks: draft.audioTracks.map((track) => ({
      id: track.id,
      name: track.name,
      fileName: track.fileName,
      src: track.src,
      sourceDuration: track.sourceDuration,
      inSec: track.inSec,
      outSec: track.outSec,
      offsetSec: track.offsetSec,
      volume: track.volume,
    })),
  }
}

export function draftToAssembleRequest(draft: SequenceDraft) {
  const spec = draftToSequenceSpec(draft)
  return {
    clips: spec.clips.map((clip) => ({
      src: clip.src,
      start: clip.inSec,
      end: clip.outSec,
      muted: Boolean(clip.muted),
      volume: clip.volume ?? 1,
    })),
    audioTracks: spec.audioTracks.map((track) => ({
      src: track.src,
      start: track.inSec,
      end: track.outSec,
      offset: track.offsetSec,
      volume: track.volume ?? 1,
    })),
    width: spec.width,
    height: spec.height,
    fps: spec.fps,
    fit: spec.fit,
    audioMode: spec.audioMode,
    transition: spec.transition,
    transitionDuration: spec.transitionDuration,
  }
}

export function safeExportSlug(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9а-яё_-]+/giu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'sequence'
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  const timer = setTimeout(() => URL.revokeObjectURL(url), REVOKE_OBJECT_URL_DELAY_MS)
  ;(timer as { unref?: () => void }).unref?.()
}

export function downloadTextFile(content: string, filename: string, mime: string): void {
  triggerBlobDownload(new Blob([content], { type: mime }), filename)
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      out[index] = await worker(items[index]!)
    }
  })
  await Promise.all(runners)
  return out
}

export async function buildPremiereZipBlob(
  spec: SequenceSpec,
  fetchImpl: typeof fetch = fetch,
): Promise<{ blob: Blob; ok: number; failed: number }> {
  const mod = await import('jszip')
  const JSZip = (mod.default ?? mod) as typeof import('jszip')
  const zip = new JSZip()

  zip.file('sequence.xml', buildPremiereXml(spec, { mediaBaseUrl: 'file://localhost/./media/' }))
  zip.file('sequence.edl', buildCmx3600Edl(spec))

  const mediaFolder = zip.folder('media')
  const entries = new Map<string, string>()
  for (const clip of spec.clips) {
    if (!entries.has(clip.fileName)) entries.set(clip.fileName, clip.src)
  }
  for (const track of spec.audioTracks) {
    if (!entries.has(track.fileName)) entries.set(track.fileName, track.src)
  }

  let ok = 0
  let failed = 0
  const results = await mapBounded([...entries.entries()], ZIP_FETCH_CONCURRENCY, async ([fileName, src]) => {
    try {
      const response = await fetchImpl(src)
      if (!response.ok) return { fileName, data: null }
      return { fileName, data: await response.arrayBuffer() }
    } catch {
      return { fileName, data: null }
    }
  })

  for (const entry of results) {
    if (entry.data && mediaFolder) {
      mediaFolder.file(entry.fileName, entry.data)
      ok += 1
    } else {
      failed += 1
    }
  }

  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' })
  return { blob, ok, failed }
}

export async function downloadPremiereZipPackage(
  spec: SequenceSpec,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: number; failed: number }> {
  const { blob, ok, failed } = await buildPremiereZipBlob(spec, fetchImpl)
  triggerBlobDownload(blob, `${safeExportSlug(spec.name)}-premiere.zip`)
  return { ok, failed }
}
