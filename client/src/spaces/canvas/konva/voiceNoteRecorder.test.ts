import assert from 'node:assert/strict'
import test from 'node:test'
import { CanvasStore } from './canvasStore'
import {
  attachedVoiceNoteIds,
  buildVoiceNoteItem,
  computePeaksFromFloat32,
  computeVoiceAttachmentConnector,
  computeVoiceNotePlacement,
  deleteVoiceNote,
  formatVoiceTimer,
  isBoardNoteItem,
  pickRecordingMimeType,
  resolveFiniteDuration,
} from './voiceNoteRecorder'
import type { CanvasItem } from './types'

test('pickRecordingMimeType chooses best supported codec and falls back cleanly', () => {
  assert.equal(
    pickRecordingMimeType((m) => m === 'audio/ogg;codecs=opus'),
    'audio/ogg;codecs=opus',
  )
  assert.equal(pickRecordingMimeType(() => false), 'audio/webm')
  assert.equal(pickRecordingMimeType(undefined), 'audio/webm')
})

test('formatVoiceTimer formats seconds as M:SS', () => {
  assert.equal(formatVoiceTimer(0), '0:00')
  assert.equal(formatVoiceTimer(7), '0:07')
  assert.equal(formatVoiceTimer(65), '1:05')
})

test('computeVoiceNotePlacement anchors next to selected item or centers in viewport', () => {
  const selected: CanvasItem[] = [
    { id: 'img_1', kind: 'image', x: 100, y: 200, w: 400, h: 300, src: '/media/a.png' },
  ]
  const nextTo = computeVoiceNotePlacement(selected, { x: 0, y: 0 }, true)
  assert.deepEqual(nextTo, {
    x: 528,
    y: 200,
    w: 340,
    h: 132,
    targetItemId: 'img_1',
  })

  const centered = computeVoiceNotePlacement([], { x: 1000, y: 500 }, false)
  assert.deepEqual(centered, {
    x: 830,
    y: 454,
    w: 340,
    h: 92,
  })
})

test('buildVoiceNoteItem builds both local and cloud audio items with transcript metadata', () => {
  const item = buildVoiceNoteItem({
    x: 528,
    y: 200,
    w: 340,
    h: 132,
    src: '/v3/assets/ast_123',
    mime: 'audio/webm',
    duration: 5.4,
    transcript: 'Темнее фон за столом',
    targetItemId: 'img_1',
    assetId: 'ast_123',
    assetRevision: 1,
    assetChecksum: 'abc',
  })

  assert.equal(item.kind, 'audio')
  assert.equal(item.isVoiceNote, true)
  assert.equal(item.voiceTranscript, 'Темнее фон за столом')
  assert.equal(item.targetItemId, 'img_1')
  assert.equal(item.assetId, 'ast_123')
  assert.equal(item.duration, 5.4)
})

test('resolveFiniteDuration avoids WebM Infinity and falls back safely', () => {
  assert.equal(resolveFiniteDuration(Infinity, 3.2), 3.2)
  assert.equal(resolveFiniteDuration(NaN, 4.1), 4.1)
  assert.equal(resolveFiniteDuration(2.82, 4.1), 2.82)
  assert.equal(resolveFiniteDuration(Infinity, undefined), 0)
})

test('computePeaksFromFloat32 produces bounded 48-bar waveform array', () => {
  const silent = new Float32Array(4800)
  const silentPeaks = computePeaksFromFloat32(silent, 48)
  assert.equal(silentPeaks.length, 48)
  assert.ok(silentPeaks.every((v) => v === 4))

  const speech = new Float32Array(4800)
  for (let i = 0; i < speech.length; i += 1) {
    speech[i] = Math.sin((2 * Math.PI * 12 * i) / speech.length) * 0.5
  }
  const speechPeaks = computePeaksFromFloat32(speech, 48)
  assert.equal(speechPeaks.length, 48)
  assert.ok(Math.max(...speechPeaks) >= 95)
  assert.ok(speechPeaks.every((v) => v >= 4 && v <= 100))
})

test('computeVoiceNotePlacement stacks additional notes cleanly below existing attached notes', () => {
  const target: CanvasItem = { id: 'img_1', kind: 'image', x: 100, y: 200, w: 400, h: 300, src: '/media/a.png' }
  const firstNote: CanvasItem = {
    id: 'voice_1',
    kind: 'audio',
    x: 528,
    y: 200,
    w: 340,
    h: 132,
    src: '/media/v1.webm',
    isVoiceNote: true,
    targetItemId: 'img_1',
  }
  const second = computeVoiceNotePlacement([target], { x: 0, y: 0 }, false, [target, firstNote])
  assert.deepEqual(second, {
    x: 528,
    y: 344,
    w: 340,
    h: 92,
    targetItemId: 'img_1',
  })
})

test('computeVoiceAttachmentConnector links facing edges between target and voice note', () => {
  const target: CanvasItem = { id: 'img_1', kind: 'image', x: 100, y: 200, w: 400, h: 300, src: '/media/a.png' }
  const noteRight: CanvasItem = { id: 'v_1', kind: 'audio', x: 528, y: 200, w: 340, h: 100, src: '/media/v.webm' }
  assert.deepEqual(computeVoiceAttachmentConnector(target, noteRight), [500, 350, 528, 250])

  const noteLeft: CanvasItem = { id: 'v_2', kind: 'audio', x: -260, y: 200, w: 340, h: 100, src: '/media/v.webm' }
  assert.deepEqual(computeVoiceAttachmentConnector(target, noteLeft), [100, 350, 80, 250])

  const noteBelow: CanvasItem = { id: 'v_3', kind: 'audio', x: 120, y: 540, w: 340, h: 100, src: '/media/v.webm' }
  assert.deepEqual(computeVoiceAttachmentConnector(target, noteBelow), [300, 500, 290, 540])
})

test('isBoardNoteItem distinguishes ink and voice notes from regular board items', () => {
  assert.equal(isBoardNoteItem({ kind: 'ink' }), true)
  assert.equal(isBoardNoteItem({ kind: 'audio', isVoiceNote: true }), true)
  assert.equal(isBoardNoteItem({ kind: 'audio', isVoiceNote: false }), false)
  assert.equal(isBoardNoteItem({ kind: 'image' }), false)
  assert.equal(isBoardNoteItem(undefined), false)
})

test('attachedVoiceNoteIds finds only non-selected voice notes targeting the given ids', () => {
  const items: CanvasItem[] = [
    { id: 'img_1', kind: 'image', x: 0, y: 0, w: 100, h: 100, src: '/media/a.png' },
    { id: 'v_1', kind: 'audio', x: 120, y: 0, w: 340, h: 100, src: '/media/1.webm', isVoiceNote: true, targetItemId: 'img_1' },
    { id: 'v_2', kind: 'audio', x: 120, y: 120, w: 340, h: 100, src: '/media/2.webm', isVoiceNote: true, targetItemId: 'img_1' },
    { id: 'v_free', kind: 'audio', x: 500, y: 0, w: 340, h: 100, src: '/media/3.webm', isVoiceNote: true },
    { id: 'aud_1', kind: 'audio', x: 0, y: 200, w: 340, h: 100, src: '/media/song.mp3', targetItemId: 'img_1' },
  ]
  assert.deepEqual(attachedVoiceNoteIds(items, ['img_1']), ['v_1', 'v_2'])
  assert.deepEqual(attachedVoiceNoteIds(items, ['img_1', 'v_1']), ['v_2'])
})

test('deleteVoiceNote removes note directly with undo support', () => {
  const store = new CanvasStore()
  store.loadDoc({
    version: 1,
    camera: { x: 0, y: 0, scale: 1 },
    items: [
      { id: 'img_1', kind: 'image', x: 0, y: 0, w: 100, h: 100, src: '/media/a.png' },
      { id: 'v_1', kind: 'audio', x: 120, y: 0, w: 340, h: 100, src: '/media/1.webm', isVoiceNote: true, targetItemId: 'img_1' },
    ],
  })
  deleteVoiceNote(store, 'v_1')
  assert.equal(store.getItem('v_1'), undefined)
  assert.equal(store.getArchivedItems().length, 0)

  store.undo()
  assert.equal(store.getItem('v_1')?.id, 'v_1')
})
