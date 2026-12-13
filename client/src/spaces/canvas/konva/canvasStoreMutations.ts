import {
  applyBoardPatch,
  applyPatch,
  orderMovedIds,
  patchWithInverse,
  type CanvasMutation,
} from './canvasMutations'
import type { CanvasMutationState, CanvasStoreInternals } from './canvasStoreState'

export function changedPatch<T extends object>(before: T, after: T): Partial<T> {
  const patch: Partial<T> = {}
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof T>
  for (const key of keys) {
    if (!Object.is(before[key], after[key])) patch[key] = after[key]
  }
  return patch
}

export function emitMutationStateDiffImpl(
  store: CanvasStoreInternals,
  before: CanvasMutationState,
): void {
  const beforeItems = new Map(before.items.map((item) => [item.id, item]))
  const afterItems = new Map(store.items.map((item) => [item.id, item]))
  const beforeArchive = new Map(before.archive.map((item) => [item.id, item]))
  const afterArchive = new Map(store.archive.map((item) => [item.id, item]))
  const contentIds = new Set([
    ...beforeItems.keys(), ...afterItems.keys(), ...beforeArchive.keys(), ...afterArchive.keys(),
  ])
  for (const id of contentIds) {
    const oldItem = beforeItems.get(id)
    const newItem = afterItems.get(id)
    const oldArchive = beforeArchive.get(id)
    const newArchive = afterArchive.get(id)
    if (oldItem && newArchive && !newItem) {
      store.commitMutation(
        { type: 'archive.add', objectId: id, payload: newArchive },
        { type: 'archive.restore', objectId: id, payload: oldItem },
      )
    } else if (oldArchive && newItem && !newArchive) {
      store.commitMutation(
        { type: 'archive.restore', objectId: id, payload: newItem },
        { type: 'archive.add', objectId: id, payload: oldArchive },
      )
    } else if (oldItem && !newItem && !newArchive) {
      store.commitMutation(
        { type: 'item.delete', objectId: id, payload: {} },
        { type: 'item.add', objectId: id, payload: oldItem },
      )
    } else if (!oldItem && !oldArchive && newItem) {
      store.commitMutation(
        { type: 'item.add', objectId: id, payload: newItem },
        { type: 'item.delete', objectId: id, payload: {} },
      )
    } else if (!oldItem && !oldArchive && newArchive) {
      store.commitMutation(
        { type: 'archive.add', objectId: id, payload: newArchive },
        { type: 'archive.delete', objectId: id, payload: {} },
      )
    } else if (oldArchive && !newArchive && !newItem) {
      store.commitMutation(
        { type: 'archive.delete', objectId: id, payload: {} },
        { type: 'archive.add', objectId: id, payload: oldArchive },
      )
    } else if (oldItem && newItem && oldItem !== newItem) {
      const patches = patchWithInverse(oldItem, changedPatch(oldItem, newItem))
      store.commitMutation(
        { type: 'item.patch', objectId: id, payload: patches.forward },
        { type: 'item.patch', objectId: id, payload: patches.inverse },
      )
    }
  }

  const oldOrder = before.items.map((item) => item.id)
  const newOrder = store.items.map((item) => item.id)
  if (oldOrder.length === newOrder.length && oldOrder.some((id, index) => id !== newOrder[index])) {
    const forwardMoved = orderMovedIds(oldOrder, newOrder)
    const inverseMoved = orderMovedIds(newOrder, oldOrder)
    store.commitMutation(
      { type: 'item.order', objectId: 'board-order', payload: { ids: newOrder, movedIds: forwardMoved } },
      { type: 'item.order', objectId: 'board-order', payload: { ids: oldOrder, movedIds: inverseMoved } },
    )
  }

  const beforeAssets = new Map(before.assets.map((asset) => [asset.slot, asset]))
  const afterAssets = new Map(store.assets.map((asset) => [asset.slot, asset]))
  for (const slot of new Set([...beforeAssets.keys(), ...afterAssets.keys()])) {
    const oldAsset = beforeAssets.get(slot)
    const newAsset = afterAssets.get(slot)
    const objectId = `asset-slot-${slot}`
    if (newAsset && newAsset !== oldAsset) {
      store.commitMutation(
        { type: 'asset.pin', objectId, payload: newAsset },
        oldAsset
          ? { type: 'asset.pin', objectId, payload: oldAsset }
          : { type: 'asset.unpin', objectId, payload: { slot } },
      )
    } else if (oldAsset && !newAsset) {
      store.commitMutation(
        { type: 'asset.unpin', objectId, payload: { slot } },
        { type: 'asset.pin', objectId, payload: oldAsset },
      )
    }
  }

  const beforePending = new Map(before.pending.map((item) => [item.id, item]))
  const afterPending = new Map(store.pending.filter((item) => !item.transient).map((item) => [item.id, item]))
  for (const id of new Set([...beforePending.keys(), ...afterPending.keys()])) {
    const oldPending = beforePending.get(id)
    const newPending = afterPending.get(id)
    if (!oldPending && newPending) {
      store.commitMutation(
        { type: 'pending.add', objectId: id, payload: newPending },
        { type: 'pending.delete', objectId: id, payload: {} },
      )
    } else if (oldPending && !newPending) {
      store.commitMutation(
        { type: 'pending.delete', objectId: id, payload: {} },
        { type: 'pending.add', objectId: id, payload: oldPending },
      )
    } else if (oldPending && newPending && oldPending !== newPending) {
      const patches = patchWithInverse(oldPending, changedPatch(oldPending, newPending))
      store.commitMutation(
        { type: 'pending.patch', objectId: id, payload: patches.forward },
        { type: 'pending.patch', objectId: id, payload: patches.inverse },
      )
    }
  }

  if (before.handledGenerationLaunchIds.join('\u0000') !== store.handledGenerationLaunchIds.join('\u0000')) {
    store.commitMutation(
      {
        type: 'board.patch', objectId: 'board',
        payload: { values: { handledGenerationLaunchIds: [...store.handledGenerationLaunchIds] }, unset: [] },
      },
      {
        type: 'board.patch', objectId: 'board',
        payload: { values: { handledGenerationLaunchIds: before.handledGenerationLaunchIds }, unset: [] },
      },
    )
  }
}

export function applyRemoteMutationImpl(
  store: CanvasStoreInternals,
  mutation: CanvasMutation,
): void {
  store.noteArrangeRemoteConflict(mutation)
  if (mutation.type === 'item.add') {
    store.items = [
      ...store.items.filter((item) => item.id !== mutation.objectId),
      { ...mutation.payload, id: mutation.objectId },
    ]
  } else if (mutation.type === 'item.patch') {
    store.items = store.items.map((item) => item.id === mutation.objectId
      ? applyPatch(item, mutation.payload)
      : item)
  } else if (mutation.type === 'item.delete') {
    store.items = store.items.filter((item) => item.id !== mutation.objectId)
    store.selected.delete(mutation.objectId)
  } else if (mutation.type === 'item.order') {
    const order = new Map(mutation.payload.ids.map((id, index) => [id, index]))
    store.items = [...store.items].sort((left, right) => (
      (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    ))
  } else if (mutation.type === 'archive.add') {
    store.items = store.items.filter((item) => item.id !== mutation.objectId)
    store.archive = [
      ...store.archive.filter((item) => item.id !== mutation.objectId),
      { ...mutation.payload, id: mutation.objectId },
    ]
    store.selected.delete(mutation.objectId)
  } else if (mutation.type === 'archive.restore') {
    store.archive = store.archive.filter((item) => item.id !== mutation.objectId)
    store.items = [
      ...store.items.filter((item) => item.id !== mutation.objectId),
      { ...mutation.payload, id: mutation.objectId },
    ]
  } else if (mutation.type === 'archive.delete') {
    store.archive = store.archive.filter((item) => item.id !== mutation.objectId)
  } else if (mutation.type === 'asset.pin') {
    store.assets = [...store.assets.filter((asset) => asset.slot !== mutation.payload.slot), { ...mutation.payload }]
  } else if (mutation.type === 'asset.unpin') {
    store.assets = store.assets.filter((asset) => asset.slot !== mutation.payload.slot)
  } else if (mutation.type === 'pending.add') {
    store.pending = [
      ...store.pending.filter((item) => item.id !== mutation.objectId),
      { ...mutation.payload, id: mutation.objectId },
    ]
  } else if (mutation.type === 'pending.patch') {
    store.pending = store.pending.map((item) => item.id === mutation.objectId
      ? applyPatch(item, mutation.payload)
      : item)
  } else if (mutation.type === 'pending.delete') {
    store.pending = store.pending.filter((item) => item.id !== mutation.objectId)
    store.selected.delete(mutation.objectId)
  } else if (mutation.type === 'pending.complete') {
    // ⚠️ Экран повторяет ядро доски, а не спорит с ним. Сюда правка приходит
    // только от него (cloudProjectSync), и «карточка стала объектом» значит,
    // что сервер это уже сделал. Раньше здесь сверялся номер задачи на
    // карточке: стоило ему разойтись с ядром — завершение пропускалось, у
    // сервера стоял готовый объект, а у человека карточка крутилась вечно и
    // не убиралась ничем (жалоба 01.10.2026). Удалённую человеком карточку
    // это не воскрешает: ядро такое завершение сюда не присылает вовсе.
    const pendingId = mutation.payload.pendingId
    const card = store.pending.find((pending) => pending.id === pendingId && !pending.transient)
    if (card) {
      store.completePendingResult(pendingId, card.jobId, mutation.payload.item, {
        notify: false, publish: false, fresh: false,
      })
    } else {
      store.items = [
        ...store.items.filter((item) => item.id !== pendingId),
        { ...mutation.payload.item, id: pendingId },
      ]
      store.archive = store.archive.filter((item) => item.id !== pendingId)
    }
  } else if (mutation.type === 'board.patch') {
    // Множество, а не значение: списки объединяются так же, как на сервере.
    store.handledGenerationLaunchIds = applyBoardPatch(store.handledGenerationLaunchIds, mutation.payload)
  }
}
