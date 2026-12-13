import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCmx3600Edl,
  buildPremiereXml,
  computeSequenceLayout,
  effectiveTransitionDuration,
  formatSmpteTimecode,
  normalizeFps,
  sanitizeFileName,
  secondsToFrames,
  type SequenceSpec,
} from './index.js'

test('normalizeFps, secondsToFrames, formatSmpteTimecode, and sanitizeFileName handle standard rates and edge cases', () => {
  assert.equal(normalizeFps(undefined), 30)
  assert.equal(normalizeFps(23.976), 24)
  assert.equal(normalizeFps(29.97), 30)
  assert.equal(normalizeFps(59.94), 60)
  assert.equal(normalizeFps(120), 60)
  assert.equal(normalizeFps(5), 12)

  assert.equal(secondsToFrames(2.5, 24), 60)
  assert.equal(secondsToFrames(-1, 30), 0)

  assert.equal(formatSmpteTimecode(0, 24), '00:00:00:00')
  assert.equal(formatSmpteTimecode(24, 24), '00:00:01:00')
  assert.equal(formatSmpteTimecode(24 * 60 + 23, 24), '00:01:00:23')
  assert.equal(formatSmpteTimecode(30 * 3661 + 15, 30), '01:01:01:15')

  const used = new Set<string>()
  assert.equal(sanitizeFileName('dir/shot:one?.mp4', '.mp4', 0, used), '01-dir shot one.mp4')
  assert.equal(sanitizeFileName('dir/shot:one?.mp4', '.mp4', 0, used), '01-dir shot one-2.mp4')
  assert.equal(sanitizeFileName('   ', '.mp3', 1, used), '02-media.mp3')
})

test('effectiveTransitionDuration and computeSequenceLayout align crossfades without overlapping short clips', () => {
  const clips = [
    {
      id: 'v1', name: 'Intro', fileName: '01-intro.mp4', src: '/media/v1.mp4',
      sourceDuration: 4, inSec: 0, outSec: 4, width: 1920, height: 1080, fps: 30, hasAudio: true,
    },
    {
      id: 'v2', name: 'Bridge', fileName: '02-bridge.mp4', src: '/media/v2.mp4',
      sourceDuration: 1, inSec: 0, outSec: 1, width: 1920, height: 1080, fps: 30, hasAudio: false,
    },
  ]
  assert.equal(effectiveTransitionDuration(clips, 'cut', 0.5), 0)
  assert.equal(effectiveTransitionDuration(clips.slice(0, 1), 'crossfade', 0.5), 0)
  assert.equal(effectiveTransitionDuration(clips, 'crossfade', 1.2), 0.4)

  const layout = computeSequenceLayout({
    name: 'Cut Sequence',
    width: 1920,
    height: 1080,
    fps: 30,
    fit: 'contain',
    audioMode: 'mix',
    transition: 'crossfade',
    transitionDuration: 0.4,
    clips,
    audioTracks: [
      {
        id: 'a1', name: 'Score', fileName: '03-score.mp3', src: '/media/a1.mp3',
        sourceDuration: 10, inSec: 1, outSec: 6, offsetSec: 0.5, volume: 0.65,
      },
    ],
  })

  assert.equal(layout.transitionFrames, 12)
  assert.equal(layout.videoClips[0]!.recordStartFrame, 0)
  assert.equal(layout.videoClips[0]!.recordEndFrame, 120)
  assert.equal(layout.videoClips[1]!.recordStartFrame, 108)
  assert.equal(layout.videoClips[1]!.recordEndFrame, 138)
  assert.equal(layout.totalFrames, 138)
  assert.equal(layout.audioTracks[0]!.recordStartFrame, 15)
  assert.equal(layout.audioTracks[0]!.sourceInFrame, 30)
  assert.equal(layout.audioTracks[0]!.sourceOutFrame, 180)
})

test('buildPremiereXml emits xmeml v4 with XML escaping, transitions, and linked vs replaced audio', () => {
  const baseSpec: SequenceSpec = {
    name: 'Promo <Cut> & "Draft"',
    width: 1280,
    height: 720,
    fps: 25,
    fit: 'cover',
    audioMode: 'mix',
    transition: 'crossfade',
    transitionDuration: 0.4,
    clips: [
      {
        id: 'c1', name: 'Clip & 1', fileName: '01-clip1.mp4', src: '/media/c1.mp4',
        sourceDuration: 5, inSec: 1, outSec: 3, width: 1280, height: 720, fps: 25, hasAudio: true, volume: 1,
      },
      {
        id: 'c2', name: 'Clip 2', fileName: '02-clip2.mp4', src: '/media/c2.mp4',
        sourceDuration: 5, inSec: 0, outSec: 2, width: 1280, height: 720, fps: 25, hasAudio: true, muted: true,
      },
    ],
    audioTracks: [
      {
        id: 'aud1', name: 'VO <1>', fileName: '03-vo.mp3', src: '/media/vo.mp3',
        sourceDuration: 8, inSec: 0, outSec: 4, offsetSec: 0.4, volume: 0.8,
      },
    ],
  }

  const mixXml = buildPremiereXml(baseSpec)
  assert.match(mixXml, /<xmeml version="4">/)
  assert.match(mixXml, /<name>Promo &lt;Cut&gt; &amp; &quot;Draft&quot;<\/name>/)
  assert.match(mixXml, /<file id="file-src-c1">[\s\S]*file:\/\/localhost\/\.\/media\/01-clip1\.mp4/)
  assert.match(mixXml, /<transitionitem>[\s\S]*<name>Cross Dissolve<\/name>/)
  assert.match(mixXml, /<clipitem id="clipitem-a1-1" premiereChannelType="stereo">/)
  assert.doesNotMatch(mixXml, /clipitem-a1-2/)
  assert.match(mixXml, /<parameterid>level<\/parameterid>[\s\S]*<value>0\.8<\/value>/)

  const replaceXml = buildPremiereXml({ ...baseSpec, audioMode: 'replace' })
  assert.doesNotMatch(replaceXml, /clipitem-a1-1/)
  assert.match(replaceXml, /clipitem-ext-1-a1/)
})

test('buildCmx3600Edl emits ordered events, channels, transitions, and clamped audio', () => {
  const edl = buildCmx3600Edl({
    name: 'Scene Edit',
    width: 1920,
    height: 1080,
    fps: 30,
    fit: 'contain',
    audioMode: 'keep',
    transition: 'crossfade',
    transitionDuration: 0.5,
    clips: [
      {
        id: 'c1', name: 'Shot A', fileName: '01-shotA.mp4', src: '/media/a.mp4',
        sourceDuration: 4, inSec: 0, outSec: 2, width: 1920, height: 1080, fps: 30, hasAudio: true,
      },
      {
        id: 'c2', name: 'Shot B', fileName: '02-shotB.mp4', src: '/media/b.mp4',
        sourceDuration: 4, inSec: 1, outSec: 3, width: 1920, height: 1080, fps: 30, hasAudio: false,
      },
    ],
    audioTracks: [
      {
        id: 'm1', name: 'Music', fileName: '03-music.mp3', src: '/media/m1.mp3',
        sourceDuration: 10, inSec: 0, outSec: 10, offsetSec: 0,
      },
    ],
  })

  assert.match(edl, /^TITLE: Scene Edit\nFCM: NON-DROP FRAME/m)
  assert.match(edl, /001\s+SHOTA\s+AA\/V\s+C\s+00:00:00:00 00:00:02:00 00:00:00:00 00:00:02:00/)
  assert.match(edl, /002\s+SHOTA\s+AA\/V\s+C\s+00:00:01:15 00:00:01:15 00:00:01:15 00:00:01:15/)
  assert.match(edl, /002\s+SHOTB\s+V\s+D\s+015 00:00:01:00 00:00:03:00 00:00:01:15 00:00:03:15/)
  assert.match(edl, /003\s+MUSIC\s+AA\s+C\s+00:00:00:00 00:00:03:15 00:00:00:00 00:00:03:15/)
  assert.match(edl, /\* FROM CLIP NAME: 03-music\.mp3/)
})
