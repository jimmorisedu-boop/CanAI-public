import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ContextMenu, dismissContextMenuOnEscape } from './ContextMenu.js'
import { ItemToolbar, itemDownloadLabel, isItemToolbarEligible } from './ItemToolbar.js'
import { archiveTargets } from './archiveSelection.js'
import type { CanvasItem } from './types.js'
import type { CanvasStore } from './canvasStore.js'

function item(kind: CanvasItem['kind'], src = '/media/file.bin'): CanvasItem {
  return { id: kind, kind, x: 0, y: 0, w: 320, h: 180, src, mime: kind === 'audio' ? 'audio/mpeg' : `${kind}/test` }
}

test('single audio is eligible for the item toolbar and has an audio download label', () => {
  assert.equal(isItemToolbarEligible(item('audio')), true)
  assert.equal(itemDownloadLabel(item('audio')), 'Download audio')
})

test('text and link items do not get media toolbar download actions', () => {
  assert.equal(isItemToolbarEligible(item('text')), false)
  assert.equal(isItemToolbarEligible({ ...item('link'), src: undefined, link: undefined }), false)
})

test('audio context menu exposes a direct audio download action', () => {
  const audio = item('audio', '/media/voice.mp3')
  const store = {
    getItem: () => audio,
    getPending: () => [],
    getSelectedItems: () => [audio],
    getSelectedIds: () => [audio.id],
    looksEditable: () => true,
  } as unknown as CanvasStore
  const output = renderToStaticMarkup(
    React.createElement(ContextMenu, {
      store,
      menu: { x: 0, y: 0, itemId: audio.id, world: { x: 0, y: 0 } },
      viewport: { w: 800, h: 600 },
      onAdd: () => {},
      onClose: () => {},
    }),
  )
  assert.match(output, /Download audio/u)
})

test('voice note item toolbar exposes delete instead of archive or duplicate voice trigger', () => {
  const voice: CanvasItem = {
    id: 'voice_1',
    kind: 'audio',
    x: 0,
    y: 0,
    w: 340,
    h: 132,
    src: '/media/voice.webm',
    mime: 'audio/webm',
    isVoiceNote: true,
    targetItemId: 'img_1',
  }
  const store = {
    getItem: (id: string) => (id === voice.id ? voice : undefined),
    getSelectedIds: () => new Set([voice.id]),
    subscribeCamera: () => () => {},
    getCamera: () => ({ x: 0, y: 0, scale: 1 }),
  } as unknown as CanvasStore

  const voiceToolbar = renderToStaticMarkup(
    React.createElement(ItemToolbar, {
      item: voice,
      store,
      onEdit: () => {},
      onSketch: () => {},
      onCrop: () => {},
      onVoiceNote: () => {},
    }),
  )
  assert.match(voiceToolbar, /Delete voice note/u)
  assert.doesNotMatch(voiceToolbar, /To Archive/u)
  assert.doesNotMatch(voiceToolbar, /Record voice note for this item/u)
  assert.deepEqual(archiveTargets(store, voice.id), [])

  const regularAudio = item('audio', '/media/track.mp3')
  const audioToolbar = renderToStaticMarkup(
    React.createElement(ItemToolbar, {
      item: regularAudio,
      store,
      onEdit: () => {},
      onSketch: () => {},
      onCrop: () => {},
      onVoiceNote: () => {},
    }),
  )
  assert.match(audioToolbar, /To Archive/u)
  assert.match(audioToolbar, /Record voice note for this item/u)
})


test('Escape closes the context menu and restores focus to its opener', () => {
  let closed = false
  let focused = false
  let prevented = false
  let stopped = false
  assert.equal(dismissContextMenuOnEscape({
    key: 'Escape',
    preventDefault: () => { prevented = true },
    stopPropagation: () => { stopped = true },
  }, () => { closed = true }, { focus: () => { focused = true } }), true)
  assert.equal(closed, true)
  assert.equal(focused, true)
  assert.equal(prevented, true)
  assert.equal(stopped, true)
})
