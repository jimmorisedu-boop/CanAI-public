import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { CanvasStore } from '../konva/canvasStore'
import { SelectionToolbar } from '../konva/SelectionToolbar'
import type { CanvasItem } from '../konva/types'
import { SequenceAssemblyModal } from './SequenceAssemblyModal'

function item(partial: Partial<CanvasItem> & Pick<CanvasItem, 'id' | 'kind'>): CanvasItem {
  return {
    x: 0,
    y: 0,
    w: 320,
    h: 180,
    ...partial,
  }
}

test('SequenceAssemblyModal renders clip controls, audio tracks, NLE buttons, and Assemble MP4', () => {
  const store = new CanvasStore()
  const v1 = item({ id: 'v1', kind: 'video', src: '/media/v1.mp4', name: 'Opening', duration: 3, naturalWidth: 1280, naturalHeight: 720 })
  const v2 = item({ id: 'v2', kind: 'video', src: '/media/v2.mp4', name: 'Ending', duration: 4, naturalWidth: 1280, naturalHeight: 720 })
  const a1 = item({ id: 'a1', kind: 'audio', src: '/media/a1.mp3', name: 'Score', duration: 6, mime: 'audio/mpeg' })

  const html = renderToStaticMarkup(
    <SequenceAssemblyModal
      items={[v1, v2, a1]}
      store={store}
      projectRef={{ source: 'local', id: 'p1' }}
      onClose={() => {}}
    />,
  )

  assert.match(html, /role="dialog" aria-modal="true" aria-label="Assemble video"/)
  assert.ok(html.includes('Opening'))
  assert.ok(html.includes('Ending'))
  assert.ok(html.includes('Score'))
  for (const label of ['Premiere XML', 'EDL', 'NLE Package (ZIP)', 'Assemble MP4']) {
    assert.ok(html.includes(label), label)
  }
  assert.match(html, /class="seq-assemble-thumb"/)
  assert.doesNotMatch(html, /Mixed clip sizes/)

  const vPortrait = item({ id: 'v3', kind: 'video', src: '/media/v3.mp4', name: 'Detail', duration: 2, naturalWidth: 704, naturalHeight: 1280 })
  const mixedHtml = renderToStaticMarkup(
    <SequenceAssemblyModal
      items={[v1, vPortrait]}
      store={store}
      projectRef={{ source: 'local', id: 'p1' }}
      onClose={() => {}}
    />,
  )
  assert.match(mixedHtml, /Mixed clip sizes/)
})

test('SelectionToolbar shows Assemble video button for 2+ videos or video+audio, and hides it for 2 images', () => {
  const store = new CanvasStore()
  const v1 = item({ id: 'v1', kind: 'video', src: '/media/v1.mp4', name: 'A' })
  const v2 = item({ id: 'v2', kind: 'video', src: '/media/v2.mp4', name: 'B' })
  const a1 = item({ id: 'a1', kind: 'audio', src: '/media/a1.mp3', name: 'S' })
  const i1 = item({ id: 'i1', kind: 'image', src: '/media/i1.png', name: 'P1' })
  const i2 = item({ id: 'i2', kind: 'image', src: '/media/i2.png', name: 'P2' })

  const videosHtml = renderToStaticMarkup(
    <SelectionToolbar items={[v1, v2]} store={store} box={{ x: 0, y: 100, right: 600 }} onAssemble={() => {}} />,
  )
  assert.match(videosHtml, /aria-label="Assemble video"/)

  const mixHtml = renderToStaticMarkup(
    <SelectionToolbar items={[v1, a1]} store={store} box={{ x: 0, y: 100, right: 600 }} onAssemble={() => {}} />,
  )
  assert.match(mixHtml, /aria-label="Assemble video"/)

  const imagesHtml = renderToStaticMarkup(
    <SelectionToolbar items={[i1, i2]} store={store} box={{ x: 0, y: 100, right: 600 }} onAssemble={() => {}} />,
  )
  assert.doesNotMatch(imagesHtml, /aria-label="Assemble video"/)
})
