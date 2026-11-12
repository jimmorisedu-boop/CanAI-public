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
  assert.match(html, /aria-label="Download selection as ZIP" disabled=""/)
})
