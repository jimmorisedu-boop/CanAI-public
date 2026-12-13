import assert from 'node:assert/strict'
import test from 'node:test'
import { groupsFromLegacyItems } from '../exportGroups'
import { archiveTargets } from './archiveSelection'
import { CanvasStore } from './canvasStore'
import { canvasClipboardFromSystem } from './clipboard'
import { finalizeInkItem } from './inkEngine'
import { canPinCanvasItem } from './pinnableItem'
import { OWN_CLIPBOARD_TYPE } from './pasteDecision'
import type { CanvasDoc, CanvasItem } from './types'

function sampleInkDraft(color: 'auto' | '#e0554e' = 'auto', x0 = 20): Omit<CanvasItem, 'id'> {
  const built = finalizeInkItem(
    [
      { x: x0, y: 20, pressure: 0.5 },
      { x: x0 + 60, y: 80, pressure: 0.8 },
    ],
    { tool: 'pen', color, size: 4.5, opacity: 1 },
  )
  assert.ok(built)
  return built
}

test('CanvasStore addInkItem, updateInkStyle, duplicateSelected, and single-step eraser undo', () => {
  const store = new CanvasStore()
  const id1 = store.addInkItem(sampleInkDraft('auto', 20))
  const id2 = store.addInkItem(sampleInkDraft('auto', 140))

  assert.equal(store.getItems().length, 2)
  assert.equal(store.getItem(id1)?.ink?.color, 'auto')

  store.updateInkStyle([id1], { color: '#e0554e', size: 12 })
  assert.equal(store.getItem(id1)?.ink?.color, '#e0554e')
  assert.equal(store.getItem(id1)?.ink?.size, 12)

  store.undo()
  assert.equal(store.getItem(id1)?.ink?.color, 'auto')
  assert.equal(store.getItem(id1)?.ink?.size, 4.5)

  store.redo()
  assert.equal(store.getItem(id1)?.ink?.color, '#e0554e')

  // Duplicate deep-clones ink data
  store.setSelection([id1])
  store.duplicateSelected()
  assert.equal(store.getItems().length, 3)
  const dup = store.getItems().find((item) => item.id !== id1 && item.id !== id2)
  assert.ok(dup?.ink)
  assert.notEqual(dup.ink, store.getItem(id1)?.ink)
  assert.notEqual(dup.ink.points, store.getItem(id1)?.ink?.points)

  // Multi-stroke erase in one removeItems call restores all removed strokes with one undo
  store.removeItems([id1, id2])
  assert.equal(store.getItems().length, 1)
  store.undo()
  assert.equal(store.getItems().length, 3)
})

test('CanvasStore round-trips ink in doc and deep-clones on applyExternalSnapshot', () => {
  const store = new CanvasStore()
  const id = store.addInkItem(sampleInkDraft('#e0554e', 30))
  const doc = store.toDoc()
  assert.equal(doc.items.length, 1)

  const reloaded = new CanvasStore()
  reloaded.loadDoc(doc)
  const loadedItem = reloaded.getItem(id)
  assert.ok(loadedItem?.ink)
  assert.deepEqual(loadedItem.ink, store.getItem(id)?.ink)

  const externalDoc: CanvasDoc = {
    ...doc,
    items: [{ ...loadedItem, x: 300 }],
  }
  reloaded.applyExternalSnapshot(externalDoc)
  assert.equal(reloaded.getItem(id)?.x, 300)
  externalDoc.items[0]!.ink!.points[0] = 0.999
  assert.notEqual(reloaded.getItem(id)?.ink?.points[0], 0.999)
})

test('ink items are excluded from Archive, Pinning, Export marks, and malformed clipboard import', () => {
  const store = new CanvasStore()
  const imgId = store.addItem({ kind: 'image', x: 0, y: 0, w: 120, h: 120, src: '/media/a.png' })
  const inkId = store.addInkItem(sampleInkDraft('auto', 20))
  const ink = store.getItem(inkId)!
  const img = store.getItem(imgId)!

  assert.equal(canPinCanvasItem(ink), false)
  assert.equal(canPinCanvasItem(img), true)

  store.setSelection([imgId, inkId])
  assert.deepEqual(archiveTargets(store), [imgId])

  // setMarks and archiveItems silently skip ink
  store.setMarks([imgId, inkId], 3)
  assert.equal(store.getItem(imgId)?.mark, 3)
  assert.equal(store.getItem(inkId)?.mark, undefined)

  const groups = groupsFromLegacyItems([{ ...ink, mark: 4 }, { ...img, mark: 2 }])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0]?.itemIds, [imgId])

  const moved = store.archiveItems([imgId, inkId])
  assert.equal(moved, 1)
  assert.equal(store.getArchive().length, 1)
  assert.equal(store.getItems().map((item) => item.id).join(','), inkId)

  // Clipboard accepts valid ink and rejects corrupted ink payloads
  const validClipboard = JSON.stringify({ type: OWN_CLIPBOARD_TYPE, items: [ink] })
  assert.equal(canvasClipboardFromSystem(validClipboard).items.length, 1)

  const badInkClipboard = JSON.stringify({
    type: OWN_CLIPBOARD_TYPE,
    items: [{ ...ink, ink: { ...ink.ink!, points: [0.5, 0.5] } }],
  })
  assert.equal(canvasClipboardFromSystem(badInkClipboard).items.length, 0)
})
