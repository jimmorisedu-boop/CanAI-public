import assert from 'node:assert/strict'
import test from 'node:test'
import { placeNodeAddMenu } from './nodeAddMenuPlacement'

test('clamps a centered Ctrl+Space menu to the viewport bottom', () => {
  const result = placeNodeAddMenu(
    { left: 0, top: 0, width: 1280, height: 720 },
    { left: 640, top: 386, width: 145.46, height: 478.29 },
  )
  assert.equal(result.left, 640)
  assert.ok(Math.abs(result.top - 233.71) < 1e-9)
  assert.deepEqual(
    { maxWidth: result.maxWidth, maxHeight: result.maxHeight },
    { maxWidth: 1264, maxHeight: 704 },
  )
})

test('preserves an already visible menu position', () => {
  assert.deepEqual(
    placeNodeAddMenu(
      { left: 0, top: 0, width: 1280, height: 720 },
      { left: 400, top: 220, width: 320, height: 300 },
    ),
    {
      left: 400,
      top: 220,
      maxWidth: 1264,
      maxHeight: 704,
    },
  )
})

test('bounds an oversized menu in a short viewport for internal scrolling', () => {
  assert.deepEqual(
    placeNodeAddMenu(
      { left: 0, top: 0, width: 320, height: 420 },
      { left: 200, top: 180, width: 360, height: 620 },
    ),
    {
      left: 8,
      top: 8,
      maxWidth: 304,
      maxHeight: 404,
    },
  )
})

test('supports a visual viewport offset', () => {
  assert.deepEqual(
    placeNodeAddMenu(
      { left: 24, top: 52, width: 320, height: 420 },
      { left: 300, top: 400, width: 220, height: 100 },
    ),
    {
      left: 116,
      top: 364,
      maxWidth: 304,
      maxHeight: 404,
    },
  )
})

test('reserves the editor area below the application header', () => {
  assert.deepEqual(
    placeNodeAddMenu(
      { left: 0, top: 52, width: 375, height: 368 },
      { left: 180, top: 120, width: 220, height: 478 },
    ),
    {
      left: 147,
      top: 60,
      maxWidth: 359,
      maxHeight: 352,
    },
  )
})
