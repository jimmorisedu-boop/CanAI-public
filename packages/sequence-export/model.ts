export type SequenceFitMode = 'contain' | 'cover'
export type SequenceAudioMode = 'keep' | 'replace' | 'mix'
export type SequenceTransitionMode = 'cut' | 'crossfade'

export interface SequenceVideoClip {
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
  muted?: boolean
  volume?: number
}

export interface SequenceAudioClip {
  id: string
  name: string
  fileName: string
  src: string
  sourceDuration: number
  inSec: number
  outSec: number
  offsetSec: number
  volume?: number
}

export interface SequenceSpec {
  name: string
  width: number
  height: number
  fps: number
  fit: SequenceFitMode
  audioMode: SequenceAudioMode
  transition: SequenceTransitionMode
  transitionDuration: number
  clips: readonly SequenceVideoClip[]
  audioTracks: readonly SequenceAudioClip[]
}

export interface ComputedVideoClipLayout {
  clip: SequenceVideoClip
  index: number
  reelName: string
  inSec: number
  outSec: number
  durationSec: number
  recordStartSec: number
  recordEndSec: number
  sourceInFrame: number
  sourceOutFrame: number
  recordStartFrame: number
  recordEndFrame: number
  clipAudioActive: boolean
}

export interface ComputedAudioTrackLayout {
  track: SequenceAudioClip
  index: number
  reelName: string
  inSec: number
  outSec: number
  offsetSec: number
  durationSec: number
  recordStartSec: number
  recordEndSec: number
  sourceInFrame: number
  sourceOutFrame: number
  recordStartFrame: number
  recordEndFrame: number
}

export interface SequenceLayout {
  fps: number
  transitionDurationSec: number
  transitionFrames: number
  totalDurationSec: number
  totalFrames: number
  videoClips: ComputedVideoClipLayout[]
  audioTracks: ComputedAudioTrackLayout[]
}

const STANDARD_INTEGER_FPS = [24, 25, 30, 50, 60] as const

export function normalizeFps(fps: number | undefined): number {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) return 30
  for (const standard of STANDARD_INTEGER_FPS) {
    if (Math.abs(fps - standard) <= 0.1) return standard
  }
  return Math.min(60, Math.max(12, Math.round(fps)))
}

export function secondsToFrames(seconds: number, fps: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0
  return Math.max(0, Math.round(seconds * normalizeFps(fps)))
}

export function formatSmpteTimecode(frames: number, fps: number): string {
  const safeFps = normalizeFps(fps)
  const total = Number.isFinite(frames) && frames > 0 ? Math.round(frames) : 0
  const ff = total % safeFps
  const totalSeconds = Math.floor(total / safeFps)
  const ss = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  const mm = totalMinutes % 60
  const hh = Math.floor(totalMinutes / 60)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`
}

export function sanitizeFileName(
  name: string,
  fallbackExt: string,
  index: number,
  used: Set<string>,
): string {
  const cleanExt = fallbackExt.trim()
  const normalizedFallback = cleanExt ? (cleanExt.startsWith('.') ? cleanExt.toLowerCase() : `.${cleanExt.toLowerCase()}`) : ''
  const collapsed = name.replace(/[\x00-\x1f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim()
  const extMatch = /\.([a-z0-9]{1,8})$/iu.exec(collapsed)
  const ext = extMatch ? `.${extMatch[1]!.toLowerCase()}` : normalizedFallback
  const rawStem = extMatch ? collapsed.slice(0, extMatch.index) : collapsed
  const safeStem = (rawStem.replace(/^\.+|\.+$/g, '').trim() || 'media').slice(0, 64).trim() || 'media'
  const prefix = String(Math.max(0, Math.floor(index)) + 1).padStart(2, '0')

  let attempt = 1
  for (;;) {
    const suffix = attempt === 1 ? '' : `-${attempt}`
    const candidate = `${prefix}-${safeStem}${suffix}${ext}`
    const key = candidate.toLowerCase()
    if (!used.has(key)) {
      used.add(key)
      return candidate
    }
    attempt += 1
  }
}

export function sanitizeReelName(name: string, index: number): string {
  const cleaned = name.toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 8)
  return cleaned || `CLIP${String(Math.max(0, Math.floor(index)) + 1).padStart(3, '0')}`
}

export function effectiveTransitionDuration(
  clips: readonly SequenceVideoClip[],
  transition: SequenceTransitionMode,
  requestedSec: number,
): number {
  if (transition !== 'crossfade' || clips.length < 2) return 0
  if (typeof requestedSec !== 'number' || !Number.isFinite(requestedSec) || requestedSec <= 0) return 0
  const clamped = Math.min(1.5, Math.max(0, requestedSec))
  const minClipDuration = Math.min(...clips.map((clip) => Math.max(0.05, clip.outSec - clip.inSec)))
  const maxAllowed = Math.max(0, Math.floor(minClipDuration * 0.4 * 1000) / 1000)
  return Math.min(clamped, maxAllowed)
}

export function computeSequenceLayout(spec: SequenceSpec): SequenceLayout {
  const fps = normalizeFps(spec.fps)
  const transitionDurationSec = effectiveTransitionDuration(spec.clips, spec.transition, spec.transitionDuration)
  const transitionFrames = secondsToFrames(transitionDurationSec, fps)
  const frameAlignedTransitionSec = transitionFrames > 0 ? transitionFrames / fps : 0

  const videoClips: ComputedVideoClipLayout[] = []
  let cursorSec = 0
  let cursorFrames = 0

  for (let index = 0; index < spec.clips.length; index += 1) {
    const clip = spec.clips[index]!
    const inSec = Math.max(0, Number.isFinite(clip.inSec) ? clip.inSec : 0)
    const outSec = Math.max(inSec + 0.05, Number.isFinite(clip.outSec) ? clip.outSec : inSec + 0.05)
    const durationSec = outSec - inSec
    const sourceInFrame = secondsToFrames(inSec, fps)
    const sourceOutFrame = Math.max(sourceInFrame + 1, secondsToFrames(outSec, fps))
    const clipFrameCount = sourceOutFrame - sourceInFrame

    const recordStartSec = index === 0 ? 0 : Math.max(0, cursorSec - frameAlignedTransitionSec)
    const recordEndSec = recordStartSec + durationSec
    const recordStartFrame = index === 0 ? 0 : Math.max(0, cursorFrames - transitionFrames)
    const recordEndFrame = recordStartFrame + clipFrameCount

    const volume = clip.volume ?? 1
    const clipAudioActive = spec.audioMode !== 'replace' && clip.hasAudio && !clip.muted && volume > 0

    videoClips.push({
      clip,
      index,
      reelName: sanitizeReelName(clip.name || clip.fileName, index),
      inSec,
      outSec,
      durationSec,
      recordStartSec,
      recordEndSec,
      sourceInFrame,
      sourceOutFrame,
      recordStartFrame,
      recordEndFrame,
      clipAudioActive,
    })

    cursorSec = recordEndSec
    cursorFrames = recordEndFrame
  }

  const totalDurationSec = cursorSec
  const totalFrames = cursorFrames

  const audioTracks: ComputedAudioTrackLayout[] = spec.audioTracks.map((track, index) => {
    const inSec = Math.max(0, Number.isFinite(track.inSec) ? track.inSec : 0)
    const outSec = Math.max(inSec + 0.05, Number.isFinite(track.outSec) ? track.outSec : inSec + 0.05)
    const offsetSec = Math.max(0, Number.isFinite(track.offsetSec) ? track.offsetSec : 0)
    const durationSec = outSec - inSec
    const sourceInFrame = secondsToFrames(inSec, fps)
    const sourceOutFrame = Math.max(sourceInFrame + 1, secondsToFrames(outSec, fps))
    const recordStartFrame = secondsToFrames(offsetSec, fps)
    const recordEndFrame = recordStartFrame + (sourceOutFrame - sourceInFrame)
    return {
      track,
      index,
      reelName: sanitizeReelName(track.name || track.fileName, spec.clips.length + index),
      inSec,
      outSec,
      offsetSec,
      durationSec,
      recordStartSec: offsetSec,
      recordEndSec: offsetSec + durationSec,
      sourceInFrame,
      sourceOutFrame,
      recordStartFrame,
      recordEndFrame,
    }
  })

  return {
    fps,
    transitionDurationSec: frameAlignedTransitionSec,
    transitionFrames,
    totalDurationSec,
    totalFrames,
    videoClips,
    audioTracks,
  }
}
