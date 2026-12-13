import {
  computeSequenceLayout,
  formatSmpteTimecode,
  type SequenceSpec,
} from './model.js'

function padEvent(num: number): string {
  return String(num).padStart(3, '0')
}

function padField(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width, ' ')
}

export function buildCmx3600Edl(
  spec: SequenceSpec,
  options?: { recordStartHour?: number },
): string {
  const layout = computeSequenceLayout(spec)
  const recordHour = Math.max(0, Math.round(options?.recordStartHour ?? 0))
  const recordOffsetFrames = recordHour * 3600 * layout.fps
  const cleanTitle = (spec.name || 'CANAI_SEQUENCE').replace(/[\r\n]+/g, ' ').trim().slice(0, 72) || 'CANAI_SEQUENCE'
  const lines: string[] = [
    `TITLE: ${cleanTitle}`,
    'FCM: NON-DROP FRAME',
    '',
  ]
  const tc = (frames: number) => formatSmpteTimecode(frames, layout.fps)
  let eventIndex = 1

  for (let i = 0; i < layout.videoClips.length; i += 1) {
    const clip = layout.videoClips[i]!
    const prev = i > 0 ? layout.videoClips[i - 1]! : null
    const channel = clip.clipAudioActive ? 'AA/V' : 'V'
    const reelCol = padField(clip.reelName, 8)
    const chanCol = padField(channel, 4)

    if (prev && layout.transitionFrames > 0) {
      const eventCol = padEvent(eventIndex)
      const prevCutTc = tc(Math.max(0, prev.sourceOutFrame - layout.transitionFrames))
      const recStartTc = tc(recordOffsetFrames + clip.recordStartFrame)
      const prevReelCol = padField(prev.reelName, 8)
      const prevChanCol = padField(prev.clipAudioActive ? 'AA/V' : 'V', 4)
      lines.push(
        `${eventCol}  ${prevReelCol} ${prevChanCol}  C        ${prevCutTc} ${prevCutTc} ${recStartTc} ${recStartTc}`,
      )
      lines.push(
        `${eventCol}  ${reelCol} ${chanCol}  D    ${padEvent(layout.transitionFrames)} ${tc(clip.sourceInFrame)} ${tc(clip.sourceOutFrame)} ${recStartTc} ${tc(recordOffsetFrames + clip.recordEndFrame)}`,
      )
      lines.push(`* FROM CLIP NAME: ${clip.clip.fileName}`)
      lines.push('')
      eventIndex += 1
      continue
    }

    lines.push(
      `${padEvent(eventIndex)}  ${reelCol} ${chanCol}  C        ${tc(clip.sourceInFrame)} ${tc(clip.sourceOutFrame)} ${tc(recordOffsetFrames + clip.recordStartFrame)} ${tc(recordOffsetFrames + clip.recordEndFrame)}`,
    )
    lines.push(`* FROM CLIP NAME: ${clip.clip.fileName}`)
    lines.push('')
    eventIndex += 1
  }

  for (const track of layout.audioTracks) {
    if (layout.totalFrames <= 0) break
    const recStart = Math.min(track.recordStartFrame, layout.totalFrames)
    const recEnd = Math.min(track.recordEndFrame, layout.totalFrames)
    if (recEnd <= recStart) continue
    const clampedLen = recEnd - recStart
    const srcOutClamped = track.sourceInFrame + clampedLen
    lines.push(
      `${padEvent(eventIndex)}  ${padField(track.reelName, 8)} AA    C        ${tc(track.sourceInFrame)} ${tc(srcOutClamped)} ${tc(recordOffsetFrames + recStart)} ${tc(recordOffsetFrames + recEnd)}`,
    )
    lines.push(`* FROM CLIP NAME: ${track.track.fileName}`)
    lines.push('')
    eventIndex += 1
  }

  return lines.join('\n')
}
