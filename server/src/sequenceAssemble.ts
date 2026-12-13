import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  effectiveTransitionDuration,
  normalizeFps,
  type SequenceAudioMode,
  type SequenceFitMode,
  type SequenceTransitionMode,
} from '../../packages/sequence-export/model.js'
import { runTool } from './ffmpegRun.js'
import { requireFfmpeg } from './ffmpegTools.js'
import { mediaWritePath } from './mediaLayout.js'
import {
  assertSafeMediaFile,
  FFMPEG_INPUT_GUARDS,
  probeAudioFile,
  probeVideoFile,
  selectEncoder,
} from './mediaOps.js'
import { mediaFilePath } from './storage.js'
import { encoderArgs, withVideoEncoderFallback, type VideoEncoder } from './videoEncoder.js'

export class AssembleValidationError extends Error {}

export const MAX_ASSEMBLE_CLIPS = 32
export const MAX_ASSEMBLE_AUDIO_TRACKS = 8
export const MAX_ASSEMBLE_DURATION_S = 1800
export const MIN_CLIP_DURATION_S = 0.05

export interface AssembleClipInput {
  src: string
  start?: number
  end?: number
  muted?: boolean
  volume?: number
}

export interface AssembleAudioTrackInput {
  src: string
  start?: number
  end?: number
  offset?: number
  volume?: number
}

export interface AssembleVideoRequest {
  clips: AssembleClipInput[]
  audioTracks?: AssembleAudioTrackInput[]
  width?: number
  height?: number
  fps?: number
  fit?: SequenceFitMode
  audioMode?: SequenceAudioMode
  transition?: SequenceTransitionMode
  transitionDuration?: number
}

export interface AssembledVideoResult {
  url: string
  mime: string
  duration: number
  width: number
  height: number
  fps: number
}

export interface PlannedAssembleClip {
  file: string
  start: number
  duration: number
  hasAudio: boolean
  muted: boolean
  volume: number
}

export interface PlannedAssembleAudioTrack {
  file: string
  start: number
  duration: number
  offset: number
  volume: number
}

export interface AssemblePlan {
  clips: PlannedAssembleClip[]
  audioTracks: PlannedAssembleAudioTrack[]
  width: number
  height: number
  fps: number
  fit: SequenceFitMode
  audioMode: SequenceAudioMode
  transition: SequenceTransitionMode
  transitionDuration: number
  totalDuration: number
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isValidEvenDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 16 && value <= 3840 && value % 2 === 0
}

export function parseAssembleRequest(
  raw: unknown,
  validateSrc: (src: string) => boolean,
): AssembleVideoRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  if (!Array.isArray(body.clips) || body.clips.length === 0 || body.clips.length > MAX_ASSEMBLE_CLIPS) {
    return null
  }

  const clips: AssembleClipInput[] = []
  for (const item of body.clips) {
    if (!item || typeof item !== 'object') return null
    const row = item as Record<string, unknown>
    if (typeof row.src !== 'string' || !validateSrc(row.src)) return null
    if (row.start !== undefined && !isNonNegativeFinite(row.start)) return null
    if (row.end !== undefined && !isNonNegativeFinite(row.end)) return null
    if (row.start !== undefined && row.end !== undefined && (row.end as number) - (row.start as number) < MIN_CLIP_DURATION_S) {
      return null
    }
    if (row.muted !== undefined && typeof row.muted !== 'boolean') return null
    if (row.volume !== undefined && (typeof row.volume !== 'number' || !Number.isFinite(row.volume) || row.volume < 0 || row.volume > 2)) {
      return null
    }
    clips.push({
      src: row.src,
      ...(row.start !== undefined ? { start: row.start } : {}),
      ...(row.end !== undefined ? { end: row.end } : {}),
      ...(row.muted !== undefined ? { muted: row.muted } : {}),
      ...(row.volume !== undefined ? { volume: row.volume } : {}),
    })
  }

  const audioTracks: AssembleAudioTrackInput[] = []
  if (body.audioTracks !== undefined) {
    if (!Array.isArray(body.audioTracks) || body.audioTracks.length > MAX_ASSEMBLE_AUDIO_TRACKS) return null
    for (const item of body.audioTracks) {
      if (!item || typeof item !== 'object') return null
      const row = item as Record<string, unknown>
      if (typeof row.src !== 'string' || !validateSrc(row.src)) return null
      if (row.start !== undefined && !isNonNegativeFinite(row.start)) return null
      if (row.end !== undefined && !isNonNegativeFinite(row.end)) return null
      if (row.offset !== undefined && !isNonNegativeFinite(row.offset)) return null
      if (row.start !== undefined && row.end !== undefined && (row.end as number) - (row.start as number) < MIN_CLIP_DURATION_S) {
        return null
      }
      if (row.volume !== undefined && (typeof row.volume !== 'number' || !Number.isFinite(row.volume) || row.volume < 0 || row.volume > 2)) {
        return null
      }
      audioTracks.push({
        src: row.src,
        ...(row.start !== undefined ? { start: row.start } : {}),
        ...(row.end !== undefined ? { end: row.end } : {}),
        ...(row.offset !== undefined ? { offset: row.offset } : {}),
        ...(row.volume !== undefined ? { volume: row.volume } : {}),
      })
    }
  }

  if (body.width !== undefined && !isValidEvenDimension(body.width)) return null
  if (body.height !== undefined && !isValidEvenDimension(body.height)) return null
  if (body.fps !== undefined && (typeof body.fps !== 'number' || !Number.isFinite(body.fps) || body.fps < 12 || body.fps > 60)) {
    return null
  }
  if (body.fit !== undefined && body.fit !== 'contain' && body.fit !== 'cover') return null
  if (body.audioMode !== undefined && body.audioMode !== 'keep' && body.audioMode !== 'replace' && body.audioMode !== 'mix') {
    return null
  }
  if (body.transition !== undefined && body.transition !== 'cut' && body.transition !== 'crossfade') return null
  if (
    body.transitionDuration !== undefined
    && (typeof body.transitionDuration !== 'number' || !Number.isFinite(body.transitionDuration) || body.transitionDuration < 0 || body.transitionDuration > 1.5)
  ) {
    return null
  }

  return {
    clips,
    ...(body.audioTracks !== undefined ? { audioTracks } : {}),
    ...(body.width !== undefined ? { width: body.width } : {}),
    ...(body.height !== undefined ? { height: body.height } : {}),
    ...(body.fps !== undefined ? { fps: body.fps } : {}),
    ...(body.fit !== undefined ? { fit: body.fit } : {}),
    ...(body.audioMode !== undefined ? { audioMode: body.audioMode } : {}),
    ...(body.transition !== undefined ? { transition: body.transition } : {}),
    ...(body.transitionDuration !== undefined ? { transitionDuration: body.transitionDuration } : {}),
  }
}

export function buildAssembleFfmpegArgs(
  plan: AssemblePlan,
  encoder: VideoEncoder,
  outputPath: string,
): string[] {
  const args: string[] = ['-v', 'error', '-y']

  for (const clip of plan.clips) {
    args.push(
      '-ss', clip.start.toFixed(3),
      '-t', clip.duration.toFixed(3),
      ...FFMPEG_INPUT_GUARDS,
      '-i', clip.file,
    )
  }
  for (const track of plan.audioTracks) {
    args.push(
      '-ss', track.start.toFixed(3),
      '-t', track.duration.toFixed(3),
      ...FFMPEG_INPUT_GUARDS,
      '-i', track.file,
    )
  }

  const filters: string[] = []
  const w = plan.width
  const h = plan.height
  const includeClipAudio = plan.audioMode !== 'replace'
    && plan.clips.some((clip) => clip.hasAudio && !clip.muted && clip.volume > 0)

  const fitFilter = plan.fit === 'cover'
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`

  for (let i = 0; i < plan.clips.length; i += 1) {
    const clip = plan.clips[i]!
    const durStr = clip.duration.toFixed(3)
    filters.push(
      `[${i}:v]${fitFilter},fps=${plan.fps},settb=1/${plan.fps},setsar=1,format=yuv420p,trim=duration=${durStr},setpts=PTS-STARTPTS[v${i}]`,
    )
    if (includeClipAudio) {
      if (clip.hasAudio && !clip.muted && clip.volume > 0) {
        filters.push(
          `[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${clip.volume.toFixed(3)},apad=whole_dur=${durStr},atrim=0:${durStr},asetpts=PTS-STARTPTS[a${i}]`,
        )
      } else {
        filters.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${durStr},asetpts=PTS-STARTPTS[a${i}]`,
        )
      }
    }
  }

  const clipCount = plan.clips.length
  const fadeDur = plan.transition === 'crossfade' && clipCount > 1 ? plan.transitionDuration : 0

  if (clipCount === 1) {
    filters.push('[v0]null[vout]')
    if (includeClipAudio) filters.push('[a0]anull[aclips]')
  } else if (fadeDur <= 0) {
    const vIn = plan.clips.map((_, i) => `[v${i}]`).join('')
    filters.push(`${vIn}concat=n=${clipCount}:v=1:a=0[vout]`)
    if (includeClipAudio) {
      const aIn = plan.clips.map((_, i) => `[a${i}]`).join('')
      filters.push(`${aIn}concat=n=${clipCount}:v=0:a=1[aclips]`)
    }
  } else {
    const fadeStr = fadeDur.toFixed(3)
    let curV = 'v0'
    let accDur = plan.clips[0]!.duration
    for (let i = 1; i < clipCount; i += 1) {
      const offset = Math.max(0, accDur - fadeDur)
      const nextV = i === clipCount - 1 ? 'vout' : `vx${i}`
      filters.push(`[${curV}][v${i}]xfade=transition=fade:duration=${fadeStr}:offset=${offset.toFixed(3)}[${nextV}]`)
      accDur = offset + plan.clips[i]!.duration
      curV = nextV
    }
    if (includeClipAudio) {
      let curA = 'a0'
      for (let i = 1; i < clipCount; i += 1) {
        const nextA = i === clipCount - 1 ? 'aclips' : `ax${i}`
        filters.push(`[${curA}][a${i}]acrossfade=d=${fadeStr}:c1=tri:c2=tri[${nextA}]`)
        curA = nextA
      }
    }
  }

  const trackCount = plan.audioTracks.length
  const totalStr = plan.totalDuration.toFixed(3)
  let hasAudioOutput = false

  if (trackCount > 0) {
    hasAudioOutput = true
    for (let k = 0; k < trackCount; k += 1) {
      const track = plan.audioTracks[k]!
      const inputIndex = clipCount + k
      const delayMs = Math.round(track.offset * 1000)
      const delayPart = delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : ''
      filters.push(
        `[${inputIndex}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${track.volume.toFixed(3)}${delayPart},asetpts=PTS-STARTPTS[ext${k}]`,
      )
    }
    const extInputs = plan.audioTracks.map((_, k) => `[ext${k}]`).join('')
    if (plan.audioMode === 'mix' && includeClipAudio) {
      filters.push(
        `[aclips]${extInputs}amix=inputs=${1 + trackCount}:duration=first:dropout_transition=0:normalize=0,atrim=0:${totalStr},asetpts=PTS-STARTPTS,alimiter=limit=0.95[aout]`,
      )
    } else if (trackCount === 1) {
      filters.push(
        `[ext0]apad=whole_dur=${totalStr},atrim=0:${totalStr},asetpts=PTS-STARTPTS,alimiter=limit=0.95[aout]`,
      )
    } else {
      filters.push(
        `${extInputs}amix=inputs=${trackCount}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${totalStr},atrim=0:${totalStr},asetpts=PTS-STARTPTS,alimiter=limit=0.95[aout]`,
      )
    }
  } else if (includeClipAudio) {
    hasAudioOutput = true
    filters.push('[aclips]anull[aout]')
  }

  args.push('-filter_complex', filters.join(';'))
  args.push('-map', '[vout]')
  if (hasAudioOutput) {
    args.push('-map', '[aout]')
  } else {
    args.push('-an')
  }
  args.push('-c:v', encoder, ...encoderArgs(encoder), '-pix_fmt', 'yuv420p', '-r', String(plan.fps))
  if (hasAudioOutput) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2')
  }
  args.push('-movflags', '+faststart', outputPath)
  return args
}

function clampEven(value: number): number {
  const clamped = Math.min(3840, Math.max(16, Math.round(value)))
  return Math.max(16, Math.round(clamped / 2) * 2)
}

export interface AssembleFilesInput {
  clips: Array<{ file: string; start?: number; end?: number; muted?: boolean; volume?: number }>
  audioTracks?: Array<{ file: string; start?: number; end?: number; offset?: number; volume?: number }>
  width?: number
  height?: number
  fps?: number
  fit?: SequenceFitMode
  audioMode?: SequenceAudioMode
  transition?: SequenceTransitionMode
  transitionDuration?: number
}

export async function assembleVideoFiles(input: AssembleFilesInput): Promise<AssembledVideoResult> {
  if (!input.clips.length || input.clips.length > MAX_ASSEMBLE_CLIPS) {
    throw new AssembleValidationError('Select 1 to 32 video clips for assembly')
  }

  const probedClips: Array<{
    file: string
    start: number
    duration: number
    width: number
    height: number
    fps: number | undefined
    hasAudio: boolean
    muted: boolean
    volume: number
  }> = []

  for (const clip of input.clips) {
    await assertSafeMediaFile(clip.file)
    const facts = await probeVideoFile(clip.file)
    if (!facts.width || !facts.height || !facts.duration) {
      throw new AssembleValidationError('One of the clips has no readable video stream')
    }
    const start = clip.start ?? 0
    const end = clip.end ?? facts.duration
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= facts.duration || end > facts.duration + 0.05 || end - start < MIN_CLIP_DURATION_S) {
      throw new AssembleValidationError('Clip bounds exceed video duration')
    }
    const clampedEnd = Math.min(end, facts.duration)
    const duration = clampedEnd - start
    if (duration < MIN_CLIP_DURATION_S) {
      throw new AssembleValidationError('Clip bounds exceed video duration')
    }
    probedClips.push({
      file: clip.file,
      start,
      duration,
      width: facts.width,
      height: facts.height,
      fps: facts.fps,
      hasAudio: facts.hasAudio,
      muted: Boolean(clip.muted),
      volume: clip.volume ?? 1,
    })
  }

  const probedAudio: PlannedAssembleAudioTrack[] = []
  for (const track of input.audioTracks ?? []) {
    await assertSafeMediaFile(track.file)
    const audioFacts = await probeAudioFile(track.file)
    if (!audioFacts.hasAudio || !audioFacts.duration) {
      throw new AssembleValidationError('Audio track has no readable audio stream')
    }
    const start = track.start ?? 0
    const end = track.end ?? audioFacts.duration
    const offset = track.offset ?? 0
    if (
      !Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(offset)
      || start < 0 || offset < 0 || start >= audioFacts.duration || end > audioFacts.duration + 0.05
      || end - start < MIN_CLIP_DURATION_S
    ) {
      throw new AssembleValidationError('Audio bounds exceed track duration')
    }
    const clampedEnd = Math.min(end, audioFacts.duration)
    const duration = clampedEnd - start
    if (duration < MIN_CLIP_DURATION_S) {
      throw new AssembleValidationError('Audio bounds exceed track duration')
    }
    probedAudio.push({
      file: track.file,
      start,
      duration,
      offset,
      volume: track.volume ?? 1,
    })
  }

  const targetWidth = clampEven(input.width ?? probedClips[0]!.width)
  const targetHeight = clampEven(input.height ?? probedClips[0]!.height)
  const targetFps = normalizeFps(input.fps ?? probedClips[0]!.fps)
  const fit: SequenceFitMode = input.fit ?? 'contain'
  const audioMode: SequenceAudioMode = input.audioMode ?? 'keep'
  const transition: SequenceTransitionMode = input.transition ?? 'cut'
  const requestedFade = input.transitionDuration ?? 0
  const transitionDuration = effectiveTransitionDuration(
    probedClips.map((c, index) => ({
      id: String(index),
      name: '',
      fileName: '',
      src: '',
      sourceDuration: c.duration,
      inSec: 0,
      outSec: c.duration,
      width: c.width,
      height: c.height,
      fps: targetFps,
      hasAudio: c.hasAudio,
    })),
    transition,
    requestedFade,
  )

  const sumDurations = probedClips.reduce((sum, c) => sum + c.duration, 0)
  const totalDuration = Math.max(0.05, sumDurations - Math.max(0, probedClips.length - 1) * transitionDuration)
  if (totalDuration > MAX_ASSEMBLE_DURATION_S) {
    throw new AssembleValidationError('Assembled sequence exceeds maximum 30 minute duration')
  }

  const plan: AssemblePlan = {
    clips: probedClips.map(({ file, start, duration, hasAudio, muted, volume }) => ({
      file,
      start,
      duration,
      hasAudio,
      muted,
      volume,
    })),
    audioTracks: probedAudio,
    width: targetWidth,
    height: targetHeight,
    fps: targetFps,
    fit,
    audioMode,
    transition: transitionDuration > 0 ? transition : 'cut',
    transitionDuration,
    totalDuration,
  }

  const { ffmpeg } = await requireFfmpeg()
  let encoder = await selectEncoder()
  if (!encoder) throw new Error('No suitable encoder is available — nothing to assemble')

  const fileName = `assemble-${randomUUID()}.mp4`
  const target = await mediaWritePath(fileName)
  const temporary = `${target}.tmp.mp4`

  try {
    await withVideoEncoderFallback(
      encoder,
      (candidate) => runTool(ffmpeg, buildAssembleFfmpegArgs(plan, candidate, temporary), { timeoutMs: 900_000 }),
      () => selectEncoder(true),
    )
    const facts = await probeVideoFile(temporary)
    if (!facts.width || !facts.height || !facts.duration) {
      throw new AssembleValidationError('Assembled video has no readable frames')
    }
    await fs.rename(temporary, target)
    return {
      url: `/media/${fileName}`,
      mime: 'video/mp4',
      duration: facts.duration,
      width: facts.width,
      height: facts.height,
      fps: normalizeFps(facts.fps ?? targetFps),
    }
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function assembleVideo(request: AssembleVideoRequest): Promise<AssembledVideoResult> {
  return assembleVideoFiles({
    ...request,
    clips: request.clips.map((clip) => ({ ...clip, file: mediaFilePath(clip.src) })),
    audioTracks: request.audioTracks?.map((track) => ({ ...track, file: mediaFilePath(track.src) })),
  })
}
