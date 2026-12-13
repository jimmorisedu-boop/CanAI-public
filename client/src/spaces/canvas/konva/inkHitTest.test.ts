import assert from 'node:assert/strict'
import test from 'node:test'
import { hitTest } from '../../../tablet/boardGestures'
import { finalizeInkItem, type InkSample } from './inkEngine'
import { hitTestInkItem, segmentHitsInkItem } from './inkHitTest'
import type { CanvasItem } from './types'

function makeHollowCircleInk(id: string, cx: number, cy: number, radius: number, size = 4): CanvasItem {
  const samples: InkSample[] = []
  const steps = 32
  for (let i = 0; i <= steps; i += 1) {
    const a = (i / steps) * Math.PI * 2
    samples.push({ x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius, pressure: 0.6 })
  }
  const built = finalizeInkItem(samples, { tool: 'pen', color: 'auto', size, opacity: 1 })
  assert.ok(built)
  return { id, ...built }
}

test('hitTestInkItem matches drawn stroke perimeter and ignores hollow interior', () => {
  const circle = makeHollowCircleInk('ink_circle', 200, 200, 100, 4)

  // Center of hollow circle must NOT hit the ink stroke
  assert.equal(hitTestInkItem(circle, { x: 200, y: 200 }, 8), false)
  assert.equal(hitTestInkItem(circle, { x: 230, y: 180 }, 8), false)

  // Perimeter points MUST hit
  assert.equal(hitTestInkItem(circle, { x: 300, y: 200 }, 8), true)
  assert.equal(hitTestInkItem(circle, { x: 200, y: 100 }, 8), true)
  assert.equal(hitTestInkItem(circle, { x: 204, y: 300 }, 8), true)
})

test('hitTestInkItem detects single-point dot strokes within threshold', () => {
  const built = finalizeInkItem([{ x: 50, y: 60, pressure: 0.7 }], {
    tool: 'pen',
    color: '#e0554e',
    size: 6,
    opacity: 1,
  })
  assert.ok(built)
  const dot: CanvasItem = { id: 'ink_dot', ...built }
  assert.equal(hitTestInkItem(dot, { x: 52, y: 61 }, 8), true)
  assert.equal(hitTestInkItem(dot, { x: 80, y: 90 }, 8), false)
})

test('segmentHitsInkItem detects eraser swipe crossing stroke and misses swipe inside hollow interior', () => {
  const circle = makeHollowCircleInk('ink_circle', 200, 200, 100, 4)

  // Swipe inside hollow circle without crossing rim
  assert.equal(segmentHitsInkItem(circle, { x: 160, y: 180 }, { x: 240, y: 220 }, 10), false)

  // Swipe crossing right edge (x = 300)
  assert.equal(segmentHitsInkItem(circle, { x: 280, y: 195 }, { x: 325, y: 205 }, 10), true)
})

test('tablet hitTest lets clicks inside hollow ink ring fall through to underlying card', () => {
  const card: CanvasItem = {
    id: 'img_1',
    kind: 'image',
    x: 130,
    y: 130,
    w: 140,
    h: 140,
    src: '/media/card.png',
  }
  const circle = makeHollowCircleInk('ink_ring', 200, 200, 100, 4)
  const items = [card, circle] // circle sits above card in z-order

  // Click in center of hollow ring selects the underlying card
  assert.equal(hitTest(items, { x: 200, y: 200 }, 1), 'img_1')

  // Click on the drawn perimeter selects the ink item on top
  assert.equal(hitTest(items, { x: 300, y: 200 }, 1), 'ink_ring')
})
