import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendInkSample,
  buildPenOutlinePoints,
  centerlineToSvgPath,
  decodeInkPoints,
  finalizeInkItem,
  normalizeSamplePressure,
  outlineToSvgPath,
  scaleInkSizeForTransform,
} from './inkEngine'
import {
  INK_AUTO_DARK,
  INK_AUTO_LIGHT,
  INK_HIGHLIGHTER_OPACITY,
  INK_MAX_SAMPLES,
  INK_MAX_SIZE,
  cloneInkData,
  isValidCanvasInkData,
  resolveInkColor,
  worldStrokeSize,
} from './inkPalette'

test('normalizeSamplePressure uses stylus pressure for pen and velocity fallback for mouse', () => {
  assert.equal(normalizeSamplePressure(0.72, 'pen', undefined, { x: 10, y: 10, t: 10 }), 0.72)
  assert.equal(normalizeSamplePressure(0.01, 'pen', undefined, { x: 10, y: 10, t: 10 }), 0.05)

  const initialMouse = normalizeSamplePressure(0.5, 'mouse', undefined, { x: 0, y: 0, t: 0 })
  assert.equal(initialMouse, 0.55)

  const slowMouse = normalizeSamplePressure(0.5, 'mouse', { x: 0, y: 0, pressure: 0.55, t: 0 }, { x: 2, y: 0, t: 32 })
  const fastMouse = normalizeSamplePressure(0.5, 'mouse', { x: 0, y: 0, pressure: 0.55, t: 0 }, { x: 120, y: 0, t: 16 })
  assert.ok(slowMouse > fastMouse, `expected slow stroke pressure (${slowMouse}) > fast (${fastMouse})`)
  assert.ok(fastMouse >= 0.15 && slowMouse <= 0.95)
})

test('appendInkSample filters min distance, locks straight lines with Shift, and caps at INK_MAX_SAMPLES', () => {
  let samples = appendInkSample([], { x: 10, y: 20, pressure: 0.6 }, 2, false)
  samples = appendInkSample(samples, { x: 10.5, y: 20.5, pressure: 0.6 }, 2, false)
  assert.equal(samples.length, 1)

  samples = appendInkSample(samples, { x: 30, y: 40, pressure: 0.6 }, 2, false)
  assert.equal(samples.length, 2)

  const straight = appendInkSample(samples, { x: 100, y: 120, pressure: 0.9 }, 2, true)
  assert.equal(straight.length, 2)
  assert.deepEqual(straight[0], { x: 10, y: 20, pressure: 0.6 })
  assert.equal(straight[1]?.x, 100)
  assert.equal(straight[1]?.y, 120)

  let full: Array<{ x: number; y: number; pressure: number }> = []
  for (let i = 0; i < INK_MAX_SAMPLES + 25; i += 1) {
    full = appendInkSample(full, { x: i * 10, y: 0, pressure: 0.5 }, 1, false)
  }
  assert.equal(full.length, INK_MAX_SAMPLES)
  assert.equal(full.at(-1)?.x, (INK_MAX_SAMPLES + 24) * 10)
})

test('finalizeInkItem normalizes points, computes padded bbox, handles dots and highlighters, and decodes cleanly', () => {
  const dot = finalizeInkItem([{ x: 50, y: 80, pressure: 0.7 }], {
    tool: 'pen',
    color: 'auto',
    size: 4,
    opacity: 1,
  })
  assert.ok(dot)
  assert.equal(dot.kind, 'ink')
  assert.ok(dot.w >= 8 && dot.h >= 8)
  assert.equal(dot.ink?.points.length, 3)

  const stroke = finalizeInkItem(
    [
      { x: 100, y: 100, pressure: 0.4 },
      { x: 150, y: 120, pressure: 0.7 },
      { x: 200, y: 160, pressure: 0.9 },
    ],
    {
      tool: 'highlighter',
      color: '#f5c842',
      size: 20,
      opacity: INK_HIGHLIGHTER_OPACITY,
    },
  )
  assert.ok(stroke && stroke.ink)
  assert.equal(stroke.ink.tool, 'highlighter')
  assert.equal(stroke.ink.opacity, INK_HIGHLIGHTER_OPACITY)
  assert.ok(isValidCanvasInkData(stroke.ink))

  const decoded = decodeInkPoints(stroke, stroke.x, stroke.y)
  assert.equal(decoded.length, stroke.ink.points.length / 3)
  assert.ok(Math.abs(decoded[0]!.x - 100) < 0.25)
  assert.ok(Math.abs(decoded[0]!.y - 100) < 0.25)
  assert.ok(Math.abs(decoded.at(-1)!.x - 200) < 0.25)
  assert.ok(Math.abs(decoded.at(-1)!.y - 160) < 0.25)
})

test('outline and centerline SVG helpers produce valid closed paths and scaleInkSizeForTransform clamps', () => {
  const poly = buildPenOutlinePoints(
    [
      { x: 0, y: 0, pressure: 0.3 },
      { x: 40, y: 10, pressure: 0.8 },
      { x: 80, y: 0, pressure: 0.5 },
    ],
    6,
  )
  assert.ok(poly.length >= 12 && poly.length % 2 === 0)
  assert.ok(poly.every((v) => Number.isFinite(v)))
  const penPath = outlineToSvgPath(poly)
  assert.ok(penPath.startsWith('M ') && penPath.endsWith(' Z'))

  const hlPath = centerlineToSvgPath([
    { x: 0, y: 0 },
    { x: 50, y: 20 },
    { x: 100, y: 10 },
  ])
  assert.ok(hlPath.includes('Q '))

  assert.equal(scaleInkSizeForTransform(10, 2, 2), 20)
  assert.equal(scaleInkSizeForTransform(400, 3, 3), INK_MAX_SIZE)
  assert.equal(scaleInkSizeForTransform(1, 0.1, 0.1), 0.5)
})

test('inkPalette helpers resolve auto theme colors, adapt width to zoom, validate data, and deep clone', () => {
  assert.equal(resolveInkColor('auto', 'light'), INK_AUTO_LIGHT)
  assert.equal(resolveInkColor('auto', 'dark'), INK_AUTO_DARK)
  assert.equal(resolveInkColor('#e0554e', 'dark'), '#e0554e')

  assert.equal(worldStrokeSize(4, 2), 2)
  assert.equal(worldStrokeSize(4, 0.5), 8)

  const valid = { tool: 'pen' as const, color: 'auto' as const, size: 4.5, opacity: 1, points: [0.1, 0.2, 0.5, 0.9, 0.8, 0.6] }
  assert.equal(isValidCanvasInkData(valid), true)
  const copy = cloneInkData(valid)
  copy.points[0] = 0.99
  assert.equal(valid.points[0], 0.1)

  assert.equal(isValidCanvasInkData({ ...valid, points: [0.1, 0.2] }), false)
  assert.equal(isValidCanvasInkData({ ...valid, points: [1.5, 0.2, 0.5] }), false)
  assert.equal(isValidCanvasInkData({ ...valid, size: 0 }), false)
  assert.equal(isValidCanvasInkData({ ...valid, size: INK_MAX_SIZE + 1 }), false)
  assert.equal(isValidCanvasInkData({ ...valid, color: 'red' }), false)
})
