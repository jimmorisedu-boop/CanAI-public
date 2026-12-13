import test from 'node:test'
import assert from 'node:assert/strict'
import { CanvasStore } from './canvasStore'

test('focusLinkedItem centers camera and sets highlight without changing selection', () => {
  const store = new CanvasStore()
  store.setContainerSize(1200, 800)
  store.setGenerationSafeViewport({ x: 0, y: 0, w: 1200, h: 800 })
  store.loadDoc({
    version: 1,
    camera: { x: 0, y: 0, scale: 1 },
    items: [
      { id: 'selected_item', kind: 'text', x: 0, y: 0, w: 200, h: 100, text: 'Keep selected' },
      { id: 'target_item', kind: 'text', x: 4000, y: 2500, w: 400, h: 300, text: 'Deep link target' },
    ],
    archive: [
      { id: 'archived_item', kind: 'text', x: 100, y: 100, w: 100, h: 50, text: 'Old', archivedAt: 1 },
    ],
    assets: [],
  })
  store.setSelection(['selected_item'])

  const result = store.focusLinkedItem('target_item', 0)
  assert.equal(result, 'focused')
  // Selection must remain completely untouched
  assert.deepEqual(store.getSelection(), ['selected_item'])
  // Highlight points to target_item
  assert.equal(store.getItemFocus()?.id, 'target_item')
  // Camera centers target_item in viewport
  const cam = store.getCamera()
  const screenCenterX = (4000 + 200) * cam.scale + cam.x
  const screenCenterY = (2500 + 150) * cam.scale + cam.y
  assert.ok(Math.abs(screenCenterX - 600) < 1, `expected screenCenterX ~600, got ${screenCenterX}`)
  assert.ok(Math.abs(screenCenterY - 400) < 1, `expected screenCenterY ~400, got ${screenCenterY}`)
  assert.ok(cam.scale <= 1.25 && cam.scale > 0.2)

  // Archived and missing statuses
  assert.equal(store.focusLinkedItem('archived_item', 0), 'archived')
  assert.equal(store.focusLinkedItem('does_not_exist', 0), 'missing')
  store.clearItemFocus()
  assert.equal(store.getItemFocus(), null)
})
