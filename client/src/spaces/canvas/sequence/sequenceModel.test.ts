import assert from 'node:assert/strict'
import test from 'node:test'
import type { CanvasItem } from '../konva/types'
import {
  applyProbedVideoFacts,
  buildInitialSequenceDraft,
  buildPremiereZipBlob,
  canAssembleSelection,
  draftToAssembleRequest,
  draftToSequenceSpec,
  moveDraftItem,
  removeDraftItem,
  updateDraftAudioTrack,
  updateDraftVideoClip,
} from './sequenceModel'

function video(id: string, name: string, overrides: Partial<CanvasItem> = {}): CanvasItem {
  return {
    id,
    kind: 'video',
    x: 0,
    y: 0,
    w: 320,
    h: 180,
    src: `/media/${id}.mp4`,
    name,
    naturalWidth: 1280,
    naturalHeight: 720,
    duration: 4,
    ...overrides,
  }
}

function audio(id: string, name: string, overrides: Partial<CanvasItem> = {}): CanvasItem {
  return {
    id,
    kind: 'audio',
    x: 0,
    y: 0,
    w: 240,
    h: 64,
    src: `/media/${id}.mp3`,
    mime: 'audio/mpeg',
    name,
    duration: 6,
    ...overrides,
  }
}

function image(id: string): CanvasItem {
  return {
    id,
    kind: 'image',
    x: 0,
    y: 0,
    w: 200,
    h: 200,
    src: `/media/${id}.png`,
  }
}

test('canAssembleSelection requires 2+ videos or 1+ video paired with audio', () => {
  assert.equal(canAssembleSelection([]), false)
  assert.equal(canAssembleSelection([image('i1'), image('i2')]), false)
  assert.equal(canAssembleSelection([video('v1', 'One')]), false)
  assert.equal(canAssembleSelection([audio('a1', 'Track')]), false)
  assert.equal(canAssembleSelection([video('v1', 'One'), video('v2', 'Two')]), true)
  assert.equal(canAssembleSelection([video('v1', 'One'), audio('a1', 'Track')]), true)
})

test('sequence draft builders preserve selection order, clamp edits, and produce valid assemble requests', () => {
  const initial = buildInitialSequenceDraft([
    video('v1', 'Intro', { duration: 4 }),
    audio('a1', 'Music', { duration: 3 }),
    audio('a2', 'Voice', { duration: 5, mime: 'audio/wav', src: '/media/a2.wav' }),
    video('v2', 'Outro', { duration: 6, muted: true }),
  ])

  assert.equal(initial.audioMode, 'mix')
  assert.equal(initial.clips.map((c) => c.id).join(','), 'v1,v2')
  assert.equal(initial.audioTracks.map((a) => a.offsetSec).join(','), '0,3')
  assert.equal(initial.clips[0]!.fileName, '01-Intro.mp4')
  assert.equal(initial.clips[1]!.fileName, '02-Outro.mp4')
  assert.equal(initial.audioTracks[0]!.fileName, '03-Music.mp3')
  assert.equal(initial.audioTracks[1]!.fileName, '04-Voice.wav')

  const probed = applyProbedVideoFacts(initial, 'v1', {
    duration: 8,
    width: 1920,
    height: 1080,
    fps: 24,
    hasAudio: true,
  })
  assert.equal(probed.width, 1920)
  assert.equal(probed.height, 1080)
  assert.equal(probed.fps, 24)
  assert.equal(probed.clips[0]!.outSec, 8)

  const trimmed = updateDraftVideoClip(probed, 'v1', { inSec: 1.5, outSec: 12, volume: 0.75 })
  assert.equal(trimmed.clips[0]!.inSec, 1.5)
  assert.equal(trimmed.clips[0]!.outSec, 8)
  assert.equal(trimmed.clips[0]!.volume, 0.75)

  const editedAudio = updateDraftAudioTrack(trimmed, 'a1', { offsetSec: -2, inSec: 0.5, outSec: 2.5, volume: 3 })
  assert.equal(editedAudio.audioTracks[0]!.offsetSec, 0)
  assert.equal(editedAudio.audioTracks[0]!.volume, 2)

  const reordered = {
    ...editedAudio,
    clips: moveDraftItem(editedAudio.clips, 0, 1),
  }
  assert.deepEqual(reordered.clips.map((c) => c.id), ['v2', 'v1'])
  assert.deepEqual(removeDraftItem(reordered.clips, 0).map((c) => c.id), ['v1'])

  const req = draftToAssembleRequest(reordered)
  assert.equal(req.clips[0]!.src, '/media/v2.mp4')
  assert.equal(req.clips[1]!.src, '/media/v1.mp4')
  assert.equal(req.clips[1]!.start, 1.5)
  assert.equal(req.clips[1]!.end, 8)
  assert.equal(req.audioTracks[0]!.src, '/media/a1.mp3')
})

test('buildPremiereZipBlob creates sequence.xml, sequence.edl, and media/* entries', async () => {
  const draft = buildInitialSequenceDraft([
    video('v1', 'Clip A', { duration: 2 }),
    video('v2', 'Clip B', { duration: 2 }),
  ])
  const spec = draftToSequenceSpec({ ...draft, name: 'Promo Cut' })
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('v1.mp4')) return new Response(new Uint8Array([1, 2, 3]))
    return new Response(null, { status: 404 })
  }) as typeof fetch

  const result = await buildPremiereZipBlob(spec, fakeFetch)
  assert.equal(result.ok, 1)
  assert.equal(result.failed, 1)

  const JSZip = (await import('jszip')).default
  const loaded = await JSZip.loadAsync(await result.blob.arrayBuffer())
  const names = Object.keys(loaded.files).sort()
  assert.ok(names.includes('sequence.xml'))
  assert.ok(names.includes('sequence.edl'))
  assert.ok(names.includes('media/01-Clip A.mp4'))
  assert.ok(!names.includes('media/02-Clip B.mp4'))
  const xml = await loaded.file('sequence.xml')!.async('string')
  assert.match(xml, /<xmeml version="4">/)
})
