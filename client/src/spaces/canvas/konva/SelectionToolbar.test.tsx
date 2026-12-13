import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { CanvasStore } from './canvasStore'
import { SelectionToolbar } from './SelectionToolbar'

test('arrange controls are directly available in the original toolbar, including a pending-only selection', () => {
  const store = new CanvasStore()
  const ids = store.addPendingRow(2, { kind: 'image', label: 'Test generation' })
  store.setSelection(ids)
  const html = renderToStaticMarkup(<SelectionToolbar items={[]} entries={store.getRenderableSelectedEntries()} store={store} box={{ x: 0, y: 100, right: 600 }} />)
  assert.match(html, /role="toolbar" aria-label="Arrange selection"/)
  for (const label of ['Align left edges', 'Align bottom edges', 'Columns', 'Gap']) assert.ok(html.includes(`aria-label="${label}"`), label)
  for (const layout of ['Row', 'Column', 'Grid']) assert.ok(html.includes(`aria-label="${layout}"`), layout)
  assert.doesNotMatch(html, /aria-haspopup="dialog"|selection-arrange-panel|role="dialog"/)
  assert.doesNotMatch(html, /aria-label="Ask Assistant"|codex-selection-ask-btn/)
  assert.match(html, /aria-label="Download selection as ZIP" disabled=""/)

  const twoImages = [
    { id: 'img-1', kind: 'image' as const, x: 0, y: 0, w: 320, h: 180, src: '/media/1.png', name: 'One' },
    { id: 'img-2', kind: 'image' as const, x: 360, y: 0, w: 320, h: 180, src: '/media/2.png', name: 'Two' },
  ]
  const regularHtml = renderToStaticMarkup(<SelectionToolbar items={twoImages} store={store} box={{ x: 0, y: 100, right: 600 }} />)
  assert.doesNotMatch(regularHtml, /aria-label="Ask Assistant"|codex-selection-ask-btn/)
})
