import assert from 'node:assert/strict'
import test from 'node:test'
import { CanvasStore } from './canvasStore'
import { chooseCanvasViewportSize } from './canvasVisibility'

test('viewport resize preserves the same world point in its center', () => {
  const store = new CanvasStore()
  store.setContainerSize(1_000, 800)
  store.setCamera({ x: 100, y: 80, scale: 2 })
  const before = store.getViewportCenter()

  store.resizeViewportPreservingCenter(600, 800)

  assert.deepEqual(store.getViewportCenter(), before)
  assert.deepEqual(store.getCamera(), {
    x: -100,
    y: 80,
    scale: 2,
  })
})

test('hidden canvas keeps its last non-zero viewport size', () => {
  assert.deepEqual(
    chooseCanvasViewportSize(
      { w: 0, h: 0 },
      { w: 1_280, h: 720 },
      { w: 1_280, h: 668 },
    ),
    { w: 1_280, h: 668 },
  )
})

test('canvas uses the window before its first non-zero measurement', () => {
  assert.deepEqual(
    chooseCanvasViewportSize({ w: 0, h: 0 }, { w: 1_280, h: 720 }, null),
    { w: 1_280, h: 720 },
  )
})

test('measured canvas size takes priority when it is usable', () => {
  assert.deepEqual(
    chooseCanvasViewportSize(
      { w: 1_024, h: 640 },
      { w: 1_280, h: 720 },
      { w: 1_280, h: 668 },
    ),
    { w: 1_024, h: 640 },
  )
})

test('getViewportWorldBounds computes exact world rect and returns null on invalid scale', () => {
  const store = new CanvasStore()
  assert.deepEqual(store.getViewportWorldBounds(), {
    x: 0,
    y: 0,
    w: 1_200,
    h: 800,
  })

  store.setContainerSize(1_000, 800)
  store.setCamera({ x: 100, y: -200, scale: 2 })
  assert.deepEqual(store.getViewportWorldBounds(), {
    x: -50,
    y: 100,
    w: 500,
    h: 400,
  })

  store.setCamera({ x: 0, y: 0, scale: 0 })
  assert.equal(store.getViewportWorldBounds(), null)
})

test('setContainerSize notifies subscribeViewport only when size changes without triggering subscribeCamera', () => {
  const store = new CanvasStore()
  let viewportCalls = 0
  let cameraCalls = 0
  const unsubVp = store.subscribeViewport(() => { viewportCalls += 1 })
  const unsubCam = store.subscribeCamera(() => { cameraCalls += 1 })

  store.setContainerSize(1_024, 768)
  assert.equal(viewportCalls, 1)
  assert.equal(cameraCalls, 0)

  store.setContainerSize(1_024, 768)
  assert.equal(viewportCalls, 1)
  assert.equal(cameraCalls, 0)

  store.setCamera({ x: 50, y: 40, scale: 1.5 })
  assert.equal(viewportCalls, 2)
  assert.equal(cameraCalls, 1)

  unsubVp()
  unsubCam()
})
