import fs from 'node:fs/promises'
import path from 'node:path'
import {
  normalizeFps,
  sanitizeFileName,
  type SequenceAudioClip,
  type SequenceAudioMode,
  type SequenceFitMode,
  type SequenceSpec,
  type SequenceTransitionMode,
  type SequenceVideoClip,
} from '../../../packages/sequence-export/index.js'
import { isValidMediaSrc } from '../canvasSnapshot.js'
import { probeAudioFile, probeVideoFile } from '../mediaOps.js'
import {
  MAX_ASSEMBLE_AUDIO_TRACKS,
  MAX_ASSEMBLE_CLIPS,
  MIN_CLIP_DURATION_S,
} from '../sequenceAssemble.js'
import { mediaFilePathAsync } from '../storage.js'
import { finiteNumber, isRecord } from './boardHelpers.js'
import { McpToolError } from './types.js'

export interface ParsedClipArg {
  item: Record<string, unknown>
  itemId: string
  src: string
  file: string
  start?: number
  end?: number
  muted?: boolean
  volume?: number
}

export interface ParsedAudioArg {
  item: Record<string, unknown>
  itemId: string
  src: string
  file: string
  start?: number
  end?: number
  offset?: number
  volume?: number
}

export interface SequenceMediaFileEntry {
  itemId: string
  kind: 'video' | 'audio'
  name: string
  src: string
  fileName: string
  localPath: string
}

export function assertNonNegative(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  const num = finiteNumber(value)
  if (num === undefined || num < 0) throw new McpToolError(`${label} must be a non-negative number`, 'INVALID_ARGS')
  return num
}

export function assertVolume(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  const num = finiteNumber(value)
  if (num === undefined || num < 0 || num > 2) throw new McpToolError(`${label} must be between 0 and 2`, 'INVALID_ARGS')
  return num
}

export function assertEvenDimension(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  const num = finiteNumber(value)
  if (num === undefined || !Number.isInteger(num) || num < 16 || num > 3840 || num % 2 !== 0) {
    throw new McpToolError(`${label} must be an even integer between 16 and 3840`, 'INVALID_ARGS')
  }
  return num
}

async function resolveItemFile(
  items: ReadonlyArray<Record<string, unknown>>,
  itemId: string,
  allowedKinds: ReadonlySet<string>,
  label: string,
): Promise<{ item: Record<string, unknown>; src: string; file: string }> {
  const item = items.find((entry) => entry.id === itemId)
  if (!item) throw new McpToolError(`${label} item "${itemId}" not found on board`, 'ITEM_NOT_FOUND')
  if (typeof item.kind !== 'string' || !allowedKinds.has(item.kind)) {
    throw new McpToolError(`${label} item "${itemId}" has unsupported kind "${String(item.kind)}"`, 'INVALID_ARGS')
  }
  if (typeof item.src !== 'string' || !isValidMediaSrc(item.src)) {
    throw new McpToolError(`${label} item "${itemId}" does not reference valid local /media/... storage`, 'MEDIA_ERROR')
  }
  const file = await mediaFilePathAsync(item.src)
  const stat = await fs.stat(file).catch(() => null)
  if (!stat?.isFile()) throw new McpToolError(`Media file for ${label} item "${itemId}" is missing on disk`, 'MEDIA_ERROR')
  return { item, src: item.src, file }
}

export async function parseSequenceInputs(
  args: Record<string, unknown>,
  items: ReadonlyArray<Record<string, unknown>>,
): Promise<{ clips: ParsedClipArg[]; audioTracks: ParsedAudioArg[] }> {
  const rawClips = Array.isArray(args.clips) ? args.clips : []
  if (rawClips.length === 0) {
    throw new McpToolError(`clips must contain 1 to ${MAX_ASSEMBLE_CLIPS} entries`, 'INVALID_ARGS')
  }
  if (rawClips.length > MAX_ASSEMBLE_CLIPS) {
    throw new McpToolError(`clips must contain 1 to ${MAX_ASSEMBLE_CLIPS} entries`, 'LIMIT_EXCEEDED')
  }

  const clips: ParsedClipArg[] = []
  for (const [idx, raw] of rawClips.entries()) {
    if (!isRecord(raw) || typeof raw.itemId !== 'string' || !raw.itemId.trim()) {
      throw new McpToolError(`clips[${idx}].itemId is required`, 'INVALID_ARGS')
    }
    const itemId = raw.itemId.trim()
    const start = assertNonNegative(raw.start, `clips[${idx}].start`)
    const end = assertNonNegative(raw.end, `clips[${idx}].end`)
    if (start !== undefined && end !== undefined && end - start < MIN_CLIP_DURATION_S) {
      throw new McpToolError(`clips[${idx}] duration (end - start) must be at least ${MIN_CLIP_DURATION_S}s`, 'INVALID_ARGS')
    }
    if (raw.muted !== undefined && typeof raw.muted !== 'boolean') {
      throw new McpToolError(`clips[${idx}].muted must be a boolean`, 'INVALID_ARGS')
    }
    const volume = assertVolume(raw.volume, `clips[${idx}].volume`)
    const resolved = await resolveItemFile(items, itemId, new Set(['video']), 'Video clip')
    clips.push({ ...resolved, itemId, start, end, muted: raw.muted as boolean | undefined, volume })
  }

  const rawAudio = args.audioTracks === undefined ? [] : Array.isArray(args.audioTracks) ? args.audioTracks : null
  if (rawAudio === null) throw new McpToolError('audioTracks must be an array', 'INVALID_ARGS')
  if (rawAudio.length > MAX_ASSEMBLE_AUDIO_TRACKS) {
    throw new McpToolError(`audioTracks supports at most ${MAX_ASSEMBLE_AUDIO_TRACKS} tracks`, 'LIMIT_EXCEEDED')
  }

  const audioTracks: ParsedAudioArg[] = []
  for (const [idx, raw] of rawAudio.entries()) {
    if (!isRecord(raw) || typeof raw.itemId !== 'string' || !raw.itemId.trim()) {
      throw new McpToolError(`audioTracks[${idx}].itemId is required`, 'INVALID_ARGS')
    }
    const itemId = raw.itemId.trim()
    const start = assertNonNegative(raw.start, `audioTracks[${idx}].start`)
    const end = assertNonNegative(raw.end, `audioTracks[${idx}].end`)
    const offset = assertNonNegative(raw.offset, `audioTracks[${idx}].offset`)
    if (start !== undefined && end !== undefined && end - start < MIN_CLIP_DURATION_S) {
      throw new McpToolError(`audioTracks[${idx}] duration (end - start) must be at least ${MIN_CLIP_DURATION_S}s`, 'INVALID_ARGS')
    }
    const volume = assertVolume(raw.volume, `audioTracks[${idx}].volume`)
    const resolved = await resolveItemFile(items, itemId, new Set(['audio', 'video']), 'Audio track')
    audioTracks.push({ ...resolved, itemId, start, end, offset, volume })
  }

  return { clips, audioTracks }
}

function clampEvenDim(value: number): number {
  const clamped = Math.min(3840, Math.max(16, Math.round(value)))
  return Math.max(16, Math.round(clamped / 2) * 2)
}

export async function buildTimelineSpec(
  name: string,
  clips: ParsedClipArg[],
  audioTracks: ParsedAudioArg[],
  opts: {
    width?: number
    height?: number
    fps?: number
    fit: SequenceFitMode
    audioMode: SequenceAudioMode
    transition: SequenceTransitionMode
    transitionDuration: number
  },
): Promise<{ spec: SequenceSpec; mediaFiles: SequenceMediaFileEntry[] }> {
  const usedNames = new Set<string>()
  const fileNameByMediaKey = new Map<string, string>()
  const mediaFiles: SequenceMediaFileEntry[] = []
  const videoClips: SequenceVideoClip[] = []

  for (const [index, clip] of clips.entries()) {
    const probed = await probeVideoFile(clip.file).catch(() => null)
    const sourceDuration = probed?.duration ?? finiteNumber(clip.item.duration)
    if (!sourceDuration || sourceDuration < MIN_CLIP_DURATION_S) {
      throw new McpToolError(`Video clip "${clip.itemId}" has unknown or too-short duration`, 'MEDIA_ERROR')
    }
    const inSec = clip.start ?? 0
    const rawOut = clip.end ?? sourceDuration
    if (inSec >= sourceDuration || rawOut > sourceDuration + 0.05 || rawOut - inSec < MIN_CLIP_DURATION_S) {
      throw new McpToolError(`Video clip "${clip.itemId}" trim bounds exceed source duration (${sourceDuration.toFixed(2)}s)`, 'INVALID_ARGS')
    }
    const outSec = Math.min(rawOut, sourceDuration)
    const displayName = typeof clip.item.name === 'string' && clip.item.name.trim()
      ? clip.item.name.trim()
      : `clip-${index + 1}`
    const mediaKey = `video:${clip.itemId}`
    let fileName = fileNameByMediaKey.get(mediaKey)
    if (!fileName) {
      fileName = sanitizeFileName(displayName, path.extname(clip.file) || '.mp4', index, usedNames)
      fileNameByMediaKey.set(mediaKey, fileName)
      mediaFiles.push({ itemId: clip.itemId, kind: 'video', name: displayName, src: clip.src, fileName, localPath: clip.file })
    }
    const width = probed?.width ?? finiteNumber(clip.item.naturalWidth) ?? finiteNumber(clip.item.w) ?? 1920
    const height = probed?.height ?? finiteNumber(clip.item.naturalHeight) ?? finiteNumber(clip.item.h) ?? 1080
    const fps = normalizeFps(probed?.fps ?? 30)
    const hasAudio = probed?.hasAudio ?? true

    videoClips.push({
      id: clip.itemId,
      name: displayName,
      fileName,
      src: clip.src,
      sourceDuration,
      inSec,
      outSec,
      width,
      height,
      fps,
      hasAudio,
      ...(clip.muted !== undefined ? { muted: clip.muted } : {}),
      ...(clip.volume !== undefined ? { volume: clip.volume } : {}),
    })
  }

  const parsedAudio: SequenceAudioClip[] = []
  for (const [index, track] of audioTracks.entries()) {
    const probed = await probeAudioFile(track.file).catch(() => null)
    const sourceDuration = (probed?.hasAudio ? probed.duration : undefined) ?? finiteNumber(track.item.duration)
    if (!sourceDuration || sourceDuration < MIN_CLIP_DURATION_S) {
      throw new McpToolError(`Audio track "${track.itemId}" has unknown or unreadable audio duration`, 'MEDIA_ERROR')
    }
    const inSec = track.start ?? 0
    const rawOut = track.end ?? sourceDuration
    if (inSec >= sourceDuration || rawOut > sourceDuration + 0.05 || rawOut - inSec < MIN_CLIP_DURATION_S) {
      throw new McpToolError(`Audio track "${track.itemId}" trim bounds exceed source duration (${sourceDuration.toFixed(2)}s)`, 'INVALID_ARGS')
    }
    const outSec = Math.min(rawOut, sourceDuration)
    const displayName = typeof track.item.name === 'string' && track.item.name.trim()
      ? track.item.name.trim()
      : `audio-${index + 1}`
    const mediaKey = `audio:${track.itemId}`
    let fileName = fileNameByMediaKey.get(mediaKey)
    if (!fileName) {
      fileName = sanitizeFileName(displayName, path.extname(track.file) || '.mp3', videoClips.length + index, usedNames)
      fileNameByMediaKey.set(mediaKey, fileName)
      mediaFiles.push({ itemId: track.itemId, kind: 'audio', name: displayName, src: track.src, fileName, localPath: track.file })
    }

    parsedAudio.push({
      id: track.itemId,
      name: displayName,
      fileName,
      src: track.src,
      sourceDuration,
      inSec,
      outSec,
      offsetSec: track.offset ?? 0,
      ...(track.volume !== undefined ? { volume: track.volume } : {}),
    })
  }

  const first = videoClips[0]!
  const spec: SequenceSpec = {
    name,
    width: opts.width ?? clampEvenDim(first.width),
    height: opts.height ?? clampEvenDim(first.height),
    fps: normalizeFps(opts.fps ?? first.fps),
    fit: opts.fit,
    audioMode: opts.audioMode,
    transition: opts.transition,
    transitionDuration: opts.transitionDuration,
    clips: videoClips,
    audioTracks: parsedAudio,
  }
  return { spec, mediaFiles }
}
