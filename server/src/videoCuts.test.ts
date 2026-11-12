import assert from 'node:assert/strict'
import test from 'node:test'
import { measureVideoCuts } from './videoCuts.js'
import { MAX_VIDEO_CUTS } from '../../packages/project-context/media.js'

test('only real cuts are kept: camera motion scores stay out, and times come in order', async () => {
  const shots = [{ time: 8.133333, score: 31 }, { time: 5.2, score: 4 }, { time: 1.9, score: 31 }, { time: 18.08, score: 16 }]
  assert.deepEqual(await measureVideoCuts('x', async () => shots), [1.9, 8.13, 18.08])
})
test('a single-shot clip gives an empty list, and that differs from not having measured', async () => {
  assert.deepEqual(await measureVideoCuts('x', async () => [{ time: 3.3, score: 3 }]), [])
  assert.equal(await measureVideoCuts('x', async () => { throw new Error('no ffmpeg') }), undefined)
})
test('a long film keeps its strongest cuts within the limit', async () => {
  const shots = Array.from({ length: MAX_VIDEO_CUTS + 20 }, (_, i) => ({ time: i, score: i < 20 ? 11 : 50 }))
  const cuts = (await measureVideoCuts('x', async () => shots))!
  assert.equal(cuts.length, MAX_VIDEO_CUTS)
  assert.equal(cuts[0], 20)
})
