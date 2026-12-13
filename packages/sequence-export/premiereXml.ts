import {
  computeSequenceLayout,
  formatSmpteTimecode,
  secondsToFrames,
  type ComputedAudioTrackLayout,
  type ComputedVideoClipLayout,
  type SequenceSpec,
} from './model.js'

const DEFAULT_MEDIA_BASE_URL = 'file://localhost/./media/'

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  const raw = (baseUrl ?? DEFAULT_MEDIA_BASE_URL).trim() || DEFAULT_MEDIA_BASE_URL
  return raw.endsWith('/') ? raw : `${raw}/`
}

function mediaPathUrl(baseUrl: string, fileName: string): string {
  return `${baseUrl}${encodeURIComponent(fileName).replace(/%20/g, '%20')}`
}

function rateXml(fps: number): string {
  return `<rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>`
}

function videoFileElement(
  item: ComputedVideoClipLayout,
  fileId: string,
  fps: number,
  mediaBaseUrl: string,
  definedFiles: Set<string>,
): string {
  if (definedFiles.has(fileId)) {
    return `<file id="${escapeXml(fileId)}"/>`
  }
  definedFiles.add(fileId)
  const sourceDurationFrames = Math.max(item.sourceOutFrame, secondsToFrames(item.clip.sourceDuration, fps), 1)
  const audioBlock = item.clip.hasAudio
    ? `<audio><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics><channelcount>2</channelcount></audio>`
    : ''
  return `<file id="${escapeXml(fileId)}">
            <name>${escapeXml(item.clip.fileName)}</name>
            <pathurl>${escapeXml(mediaPathUrl(mediaBaseUrl, item.clip.fileName))}</pathurl>
            ${rateXml(fps)}
            <duration>${sourceDurationFrames}</duration>
            <media>
              <video>
                <samplecharacteristics>
                  ${rateXml(fps)}
                  <width>${Math.max(2, Math.round(item.clip.width || 1920))}</width>
                  <height>${Math.max(2, Math.round(item.clip.height || 1080))}</height>
                  <pixelaspectratio>square</pixelaspectratio>
                  <fielddominance>none</fielddominance>
                </samplecharacteristics>
              </video>
              ${audioBlock}
            </media>
          </file>`
}

function audioFileElement(
  track: ComputedAudioTrackLayout,
  fileId: string,
  fps: number,
  mediaBaseUrl: string,
  definedFiles: Set<string>,
): string {
  if (definedFiles.has(fileId)) {
    return `<file id="${escapeXml(fileId)}"/>`
  }
  definedFiles.add(fileId)
  const sourceDurationFrames = Math.max(track.sourceOutFrame, secondsToFrames(track.track.sourceDuration, fps), 1)
  return `<file id="${escapeXml(fileId)}">
            <name>${escapeXml(track.track.fileName)}</name>
            <pathurl>${escapeXml(mediaPathUrl(mediaBaseUrl, track.track.fileName))}</pathurl>
            ${rateXml(fps)}
            <duration>${sourceDurationFrames}</duration>
            <media>
              <audio>
                <samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics>
                <channelcount>2</channelcount>
              </audio>
            </media>
          </file>`
}

function linkXml(targets: Array<{ clipitemId: string; mediatype: 'video' | 'audio'; trackindex: number }>): string {
  return targets
    .map((target) => `<link><linkclipref>${escapeXml(target.clipitemId)}</linkclipref><mediatype>${target.mediatype}</mediatype><trackindex>${target.trackindex}</trackindex><clipindex>1</clipindex></link>`)
    .join('\n          ')
}

function audioLevelFilterXml(volume: number | undefined): string {
  if (volume === undefined || !Number.isFinite(volume) || Math.abs(volume - 1) < 0.001) return ''
  const level = Math.max(0, Math.min(2, Math.round(volume * 1000) / 1000))
  return `<filter>
            <effect>
              <name>Audio Levels</name>
              <effectid>audiolevels</effectid>
              <effectcategory>audiolevels</effectcategory>
              <effecttype>audiolevels</effecttype>
              <mediatype>audio</mediatype>
              <parameter authoringApp="PremierePro">
                <parameterid>level</parameterid>
                <name>Level</name>
                <valuemin>0</valuemin>
                <valuemax>3.98109</valuemax>
                <value>${level}</value>
              </parameter>
            </effect>
          </filter>`
}

function videoTransitionItemXml(start: number, end: number, fps: number): string {
  return `<transitionitem>
          <start>${start}</start>
          <end>${end}</end>
          <alignment>center</alignment>
          ${rateXml(fps)}
          <effect>
            <name>Cross Dissolve</name>
            <effectid>Cross Dissolve</effectid>
            <effectcategory>Dissolve</effectcategory>
            <effecttype>transition</effecttype>
            <mediatype>video</mediatype>
            <wipecode>0</wipecode>
            <wipeaccuracy>100</wipeaccuracy>
            <startratio>0</startratio>
            <endratio>1</endratio>
            <reverse>FALSE</reverse>
          </effect>
        </transitionitem>`
}

function audioTransitionItemXml(start: number, end: number, fps: number): string {
  return `<transitionitem>
          <start>${start}</start>
          <end>${end}</end>
          <alignment>center</alignment>
          ${rateXml(fps)}
          <effect>
            <name>Cross Fade (+3dB)</name>
            <effectid>CrossFade3dB</effectid>
            <effectcategory>Audio Transitions</effectcategory>
            <effecttype>transition</effecttype>
            <mediatype>audio</mediatype>
          </effect>
        </transitionitem>`
}

export function buildPremiereXml(
  spec: SequenceSpec,
  options?: { mediaBaseUrl?: string },
): string {
  const layout = computeSequenceLayout(spec)
  const baseUrl = normalizeBaseUrl(options?.mediaBaseUrl)
  const definedFiles = new Set<string>()
  const fps = layout.fps
  const seqWidth = Math.max(2, Math.round(spec.width || layout.videoClips[0]?.clip.width || 1920))
  const seqHeight = Math.max(2, Math.round(spec.height || layout.videoClips[0]?.clip.height || 1080))
  const sequenceName = spec.name.trim() || 'CanAI Sequence'

  const fileIdForClip = (item: ComputedVideoClipLayout): string => `file-src-${item.clip.id || item.index + 1}`
  const fileIdForAudio = (track: ComputedAudioTrackLayout): string => `file-ext-${track.track.id || track.index + 1}`

  const videoTrackNodes: string[] = []
  for (let i = 0; i < layout.videoClips.length; i += 1) {
    const item = layout.videoClips[i]!
    const prev = i > 0 ? layout.videoClips[i - 1]! : null
    if (prev && layout.transitionFrames > 0) {
      videoTrackNodes.push(videoTransitionItemXml(item.recordStartFrame, item.recordStartFrame + layout.transitionFrames, fps))
    }
    const vId = `clipitem-v-${i + 1}`
    const a1Id = `clipitem-a1-${i + 1}`
    const a2Id = `clipitem-a2-${i + 1}`
    const links = item.clipAudioActive
      ? linkXml([
          { clipitemId: vId, mediatype: 'video', trackindex: 1 },
          { clipitemId: a1Id, mediatype: 'audio', trackindex: 1 },
          { clipitemId: a2Id, mediatype: 'audio', trackindex: 2 },
        ])
      : ''
    const sourceDurationFrames = Math.max(item.sourceOutFrame, secondsToFrames(item.clip.sourceDuration, fps), 1)
    videoTrackNodes.push(`<clipitem id="${vId}">
          <name>${escapeXml(item.clip.fileName)}</name>
          <enabled>TRUE</enabled>
          <duration>${sourceDurationFrames}</duration>
          ${rateXml(fps)}
          <start>${item.recordStartFrame}</start>
          <end>${item.recordEndFrame}</end>
          <in>${item.sourceInFrame}</in>
          <out>${item.sourceOutFrame}</out>
          ${videoFileElement(item, fileIdForClip(item), fps, baseUrl, definedFiles)}
          ${links}
        </clipitem>`)
  }

  const hasClipAudioTrack = layout.videoClips.some((item) => item.clipAudioActive)
  const audioTracksXml: string[] = []

  if (hasClipAudioTrack) {
    for (const channel of [1, 2] as const) {
      const nodes: string[] = []
      let prevActive = false
      for (let i = 0; i < layout.videoClips.length; i += 1) {
        const item = layout.videoClips[i]!
        if (!item.clipAudioActive) {
          prevActive = false
          continue
        }
        if (prevActive && layout.transitionFrames > 0) {
          nodes.push(audioTransitionItemXml(item.recordStartFrame, item.recordStartFrame + layout.transitionFrames, fps))
        }
        prevActive = true
        const vId = `clipitem-v-${i + 1}`
        const a1Id = `clipitem-a1-${i + 1}`
        const a2Id = `clipitem-a2-${i + 1}`
        const selfId = channel === 1 ? a1Id : a2Id
        const sourceDurationFrames = Math.max(item.sourceOutFrame, secondsToFrames(item.clip.sourceDuration, fps), 1)
        const links = linkXml([
          { clipitemId: vId, mediatype: 'video', trackindex: 1 },
          { clipitemId: a1Id, mediatype: 'audio', trackindex: 1 },
          { clipitemId: a2Id, mediatype: 'audio', trackindex: 2 },
        ])
        nodes.push(`<clipitem id="${selfId}" premiereChannelType="stereo">
          <name>${escapeXml(item.clip.fileName)}</name>
          <enabled>TRUE</enabled>
          <duration>${sourceDurationFrames}</duration>
          ${rateXml(fps)}
          <start>${item.recordStartFrame}</start>
          <end>${item.recordEndFrame}</end>
          <in>${item.sourceInFrame}</in>
          <out>${item.sourceOutFrame}</out>
          ${videoFileElement(item, fileIdForClip(item), fps, baseUrl, definedFiles)}
          <sourcetrack><mediatype>audio</mediatype><trackindex>${channel}</trackindex></sourcetrack>
          ${audioLevelFilterXml(item.clip.volume)}
          ${links}
        </clipitem>`)
      }
      audioTracksXml.push(`<track>
        ${nodes.join('\n        ')}
        <enabled>TRUE</enabled>
        <locked>FALSE</locked>
        <outputchannelindex>${channel}</outputchannelindex>
      </track>`)
    }
  }

  for (const track of layout.audioTracks) {
    const baseTrackIndex = audioTracksXml.length + 1
    for (const channel of [1, 2] as const) {
      const selfId = `clipitem-ext-${track.index + 1}-a${channel}`
      const peer1Id = `clipitem-ext-${track.index + 1}-a1`
      const peer2Id = `clipitem-ext-${track.index + 1}-a2`
      const sourceDurationFrames = Math.max(track.sourceOutFrame, secondsToFrames(track.track.sourceDuration, fps), 1)
      const links = linkXml([
        { clipitemId: peer1Id, mediatype: 'audio', trackindex: baseTrackIndex },
        { clipitemId: peer2Id, mediatype: 'audio', trackindex: baseTrackIndex + 1 },
      ])
      audioTracksXml.push(`<track>
        <clipitem id="${selfId}" premiereChannelType="stereo">
          <name>${escapeXml(track.track.fileName)}</name>
          <enabled>TRUE</enabled>
          <duration>${sourceDurationFrames}</duration>
          ${rateXml(fps)}
          <start>${track.recordStartFrame}</start>
          <end>${track.recordEndFrame}</end>
          <in>${track.sourceInFrame}</in>
          <out>${track.sourceOutFrame}</out>
          ${audioFileElement(track, fileIdForAudio(track), fps, baseUrl, definedFiles)}
          <sourcetrack><mediatype>audio</mediatype><trackindex>${channel}</trackindex></sourcetrack>
          ${audioLevelFilterXml(track.track.volume)}
          ${links}
        </clipitem>
        <enabled>TRUE</enabled>
        <locked>FALSE</locked>
        <outputchannelindex>${channel}</outputchannelindex>
      </track>`)
    }
  }

  if (audioTracksXml.length === 0) {
    audioTracksXml.push(`<track><enabled>TRUE</enabled><locked>FALSE</locked><outputchannelindex>1</outputchannelindex></track>`)
    audioTracksXml.push(`<track><enabled>TRUE</enabled><locked>FALSE</locked><outputchannelindex>2</outputchannelindex></track>`)
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4">
  <sequence id="sequence-1">
    <name>${escapeXml(sequenceName)}</name>
    <duration>${layout.totalFrames}</duration>
    ${rateXml(fps)}
    <timecode>
      ${rateXml(fps)}
      <string>${formatSmpteTimecode(0, fps)}</string>
      <frame>0</frame>
      <displayformat>NDF</displayformat>
    </timecode>
    <media>
      <video>
        <format>
          <samplecharacteristics>
            ${rateXml(fps)}
            <width>${seqWidth}</width>
            <height>${seqHeight}</height>
            <pixelaspectratio>square</pixelaspectratio>
            <fielddominance>none</fielddominance>
          </samplecharacteristics>
        </format>
        <track>
          ${videoTrackNodes.join('\n          ')}
          <enabled>TRUE</enabled>
          <locked>FALSE</locked>
        </track>
      </video>
      <audio>
        <numOutputChannels>2</numOutputChannels>
        <format>
          <samplecharacteristics>
            <depth>16</depth>
            <samplerate>48000</samplerate>
          </samplecharacteristics>
        </format>
        ${audioTracksXml.join('\n        ')}
      </audio>
    </media>
  </sequence>
</xmeml>
`
}
