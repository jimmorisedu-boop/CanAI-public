import { patchWithInverse, type CanvasMutation } from './canvasMutations'
import {
  alignSelection as computeAlignment,
  arrangeSelection as computeArrangement,
  type SelectionAlignment,
} from './selectionGeometry'
import { sameIdList, type CanvasStoreInternals } from './canvasStoreState'
import type { CanvasItem } from './types'

export function orderedSelectionItems(
  store: CanvasStoreInternals,
  ids: readonly string[],
): CanvasItem[] {
  const order = new Map(ids.map((id, index) => [id, index]))
  return store.getSelectableItems()
    .filter((item) => order.has(item.id))
    .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
}

/** Apply already-computed positions synchronously, then emit one batch. */
export function applySelectionPositionsImpl(
  store: CanvasStoreInternals,
  positions: ReadonlyArray<{ id: string; x: number; y: number }>,
  inversePositions?: ReadonlyMap<string, { x: number; y: number }>,
): boolean {
  const present = positions.filter((position) => {
    const item = store.getItem(position.id) ?? store.pending.find((candidate) => candidate.id === position.id)
    return !!item && (item.x !== position.x || item.y !== position.y)
  })
  if (present.length === 0 || !store.canMutateItems(present.map(({ id }) => id))) return false
  const before = new Map<string, CanvasItem>(store.getSelectableItems().map((item) => [item.id, item]))
  const pending = new Map(store.pending.map((item) => [item.id, item]))
  store.capture(present.filter((position) => pending.has(position.id)).map((position) => position.id))
  const changes = present.map(({ id, x, y }) => ({ id, patch: { x, y } }))
  const changesById = new Map(changes.map((change) => [change.id, change.patch]))
  store.items = store.items.map((item) => {
    const patch = changesById.get(item.id)
    return patch ? { ...item, ...patch } : item
  })
  store.pending = store.pending.map((item) => {
    const patch = changesById.get(item.id)
    return patch ? { ...item, ...patch } : item
  })
  store.notifyContent()
  store.commitMutationBatch(changes.flatMap(({ id, patch }) => {
    const current = before.get(id)!
    const placeholder = pending.get(id)
    if (placeholder?.transient) return []
    // Keep the original height in geometry history so pending → result can
    // rebase its bottom anchor without resizing the completed media.
    const patches = patchWithInverse(current, placeholder ? { ...patch, h: placeholder.h } : patch)
    const inverse = inversePositions?.get(id)
    const inversePatch = inverse
      ? { values: { x: inverse.x, y: inverse.y, ...(placeholder ? { h: placeholder.h } : {}) }, unset: [] }
      : patches.inverse
    const type = placeholder ? 'pending.patch' : 'item.patch'
    return [{
      mutation: { type, objectId: id, payload: patches.forward } as CanvasMutation,
      inverse: { type, objectId: id, payload: inversePatch } as CanvasMutation,
    }]
  }))
  return true
}

/** Align all selected objects by one edge or centre in one undo step. */
export function alignSelectionImpl(
  store: CanvasStoreInternals,
  ids: string[],
  alignment: SelectionAlignment,
): void {
  finalizeArrangePreviewImpl(store)
  const arranged = orderedSelectionItems(store, ids)
  if (arranged.length < 2 || !store.canMutateItems(arranged.map((item) => item.id))) return
  applySelectionPositionsImpl(store, computeAlignment(arranged, alignment))
}

export function arrangeSelectionImpl(
  store: CanvasStoreInternals,
  ids: string[],
  arrangement: 'row' | 'column' | 'grid',
  options: { columns?: number; gap: number },
): void {
  finalizeArrangePreviewImpl(store)
  const arranged = orderedSelectionItems(store, ids)
  // Все виды CanvasItem — прямоугольники. AABB из selectionGeometry также
  // учитывает rotation, поэтому сетка и ряд не «съедают» повёрнутые карточки.
  if (arranged.length < 2 || !store.canMutateItems(arranged.map((item) => item.id))) return
  applySelectionPositionsImpl(store, computeArrangement(arranged, arrangement, options))
}

export function updateArrangePreviewImpl(
  store: CanvasStoreInternals,
  ids: readonly string[],
  compute: (source: CanvasItem[]) => ReadonlyArray<{ id: string; x: number; y: number }>,
  useCurrentPreview = false,
): boolean {
  const orderedIds = [...ids]
  const source = orderedSelectionItems(store, orderedIds)
  if (source.length < 2 || !store.canMutateItems(source.map((item) => item.id))) return false
  let preview = store.arrangePreview
  if (!preview || !sameIdList(preview.ids, orderedIds)) {
    if (preview) finalizeArrangePreviewImpl(store)
    preview = {
      ids: source.map((item) => item.id),
      source: source.map((item) => ({ ...item })),
      pendingHeights: new Map(store.pending.filter((item) => orderedIds.includes(item.id)).map((item) => [item.id, item.h])),
      positions: new Map(),
      conflictedIds: new Set(),
    }
    store.arrangePreview = preview
  }
  const input = useCurrentPreview
    ? preview.source.map((src) => {
      const current = store.getItem(src.id) ?? store.pending.find((item) => item.id === src.id)
      const position = preview.positions.get(src.id)
      if (!current || preview.conflictedIds.has(src.id) || !position) return current ?? src
      return { ...src, x: position.x, y: position.y }
    })
    : preview.source
  const positions = compute(input)
  preview.positions = new Map(positions.map(({ id, x, y }) => [id, { x, y }]))
  store.notifyContent(false)
  return true
}

/** Persist the current draft as one history step and one mutation batch. */
export function finalizeArrangePreviewImpl(store: CanvasStoreInternals): boolean {
  const preview = store.arrangePreview
  if (!preview) return false
  store.arrangePreview = null
  const positions = [...preview.positions.entries()]
    .filter(([id]) => !preview.conflictedIds.has(id))
    .flatMap(([id, position]) => {
      const item = store.getItem(id) ?? store.pending.find((candidate) => candidate.id === id)
      const height = preview.pendingHeights.get(id)
      return item ? [{ id, x: position.x, y: position.y + (height === undefined ? 0 : height - item.h) }] : []
    })
  const inversePositions = new Map(preview.source.map((item) => {
    const current = store.getItem(item.id) ?? store.pending.find((p) => p.id === item.id)
    const height = preview.pendingHeights.get(item.id)
    return [item.id, { x: item.x, y: item.y + (height === undefined || !current ? 0 : height - current.h) }]
  }))
  if (positions.length === 0 || !store.canMutateItems(positions.map(({ id }) => id))) {
    store.notifyContent(false)
    return false
  }
  const applied = applySelectionPositionsImpl(store, positions, inversePositions)
  if (!applied) store.notifyContent(false)
  return applied
}
