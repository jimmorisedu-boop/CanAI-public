import assert from 'node:assert/strict'
import test from 'node:test'
import { listStudioKit, pinStudioAsset, sanitizeStudioAlias, unpinStudioAsset } from './studioKitStore.js'

test('studioKitStore pins, deduplicates aliases per board, and unpins assets', () => {
  assert.equal(sanitizeStudioAlias('Hero Bottle_v2.png'), 'Hero-Bottle_v2')

  const projectId = `proj-kit-${Date.now()}`
  pinStudioAsset(projectId, { itemId: 'i1', kind: 'image', label: 'Hero.png', src: '/media/h1.png' })
  pinStudioAsset(projectId, { itemId: 'i2', kind: 'image', label: 'Hero.png', src: '/media/h2.png' })

  const pinned = listStudioKit(projectId)
  assert.equal(pinned.length, 2)
  assert.equal(pinned[0]?.alias, 'Hero-2')
  assert.equal(pinned[1]?.alias, 'Hero')

  unpinStudioAsset(projectId, 'i1')
  assert.equal(listStudioKit(projectId).length, 1)
  assert.equal(listStudioKit(projectId)[0]?.itemId, 'i2')
})
