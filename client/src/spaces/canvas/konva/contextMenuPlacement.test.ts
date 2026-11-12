import assert from 'node:assert/strict'
import test from 'node:test'
import { placeContextMenu } from './contextMenuPlacement'

test('right and bottom anchors stay inside the host inset', () => {
  assert.deepEqual(
    placeContextMenu({
      owner: { left: 0, top: 52, width: 375, height: 760 },
      menu: { left: 280, top: 752, width: 220, height: 226 },
    }),
    { left: 147, top: 526, maxWidth: 359, maxHeight: 744, minWidth: null },
  )
})

test('an offset containing block converts viewport rectangles to local coordinates', () => {
  assert.deepEqual(
    placeContextMenu({
      owner: { left: 24, top: 52, width: 400, height: 300 },
      menu: { left: 24, top: 52, width: 220, height: 80 },
    }),
    { left: 8, top: 8, maxWidth: 384, maxHeight: 284, minWidth: null },
  )
})

test('a menu larger than the host is clamped and allowed to scroll', () => {
  assert.deepEqual(
    placeContextMenu({
      owner: { left: 0, top: 0, width: 180, height: 120 },
      menu: { left: 40, top: 30, width: 260, height: 220 },
    }),
    { left: 8, top: 8, maxWidth: 164, maxHeight: 104, minWidth: 164 },
  )
})

test('scaled hosts still return CSS-local coordinates', () => {
  assert.deepEqual(
    placeContextMenu({
      owner: { left: 100, top: 50, width: 400, height: 300 },
      menu: { left: 300, top: 200, width: 110, height: 80 },
      scaleX: 0.5,
      scaleY: 0.5,
    }),
    { left: 400, top: 300, maxWidth: 784, maxHeight: 584, minWidth: null },
  )
})

test('a constrained minimum remains stable after the first width clamp', () => {
  const input = {
    owner: { left: 0, top: 0, width: 200, height: 300 },
    menu: { left: 80, top: 40, width: 220, height: 80 },
    minMenuWidth: 220,
  }
  const first = placeContextMenu(input)
  assert.deepEqual(first, { left: 8, top: 40, maxWidth: 184, maxHeight: 284, minWidth: 184 })

  // The next measurement sees the menu after max/min-width were applied.
  // Keeping the original CSS minimum prevents a 220px ↔ 184px resize loop.
  assert.deepEqual(
    placeContextMenu({ ...input, menu: { ...input.menu, width: 184 } }),
    first,
  )
})

test('partially clipped hosts respect the visible viewport intersection', () => {
  assert.deepEqual(
    placeContextMenu({
      owner: { left: 0, top: 100, width: 400, height: 500 },
      menu: { left: 280, top: 500, width: 220, height: 100 },
      visible: { left: 0, top: 0, width: 300, height: 300 },
    }),
    { left: 72, top: 92, maxWidth: 284, maxHeight: 184, minWidth: null },
  )
})
