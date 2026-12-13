import { uid } from './canvasLayout'
import { patchWithInverse } from './canvasMutations'
import { probeImageSize, probeVideoSize } from './mediaProbe'
import type { MediaImportResult, MediaImportTask, MediaLinkPreview, MediaProvider } from '../mediaImportTypes'
import { layoutLinkImport } from './linkImportLayout'
import type { Placeholder } from './types'
import { LOCAL_PROGRESS_KEYS, type CanvasStoreInternals } from './canvasStoreState'

export function placeLinkImpl(
  store: CanvasStoreInternals,
  url: string,
  at?: { x: number; y: number },
): string {
  const w = 360
  const h = 280
  const center = at ?? store.getViewportCenter()
  return store.addItem({
    kind: 'link',
    x: center.x - w / 2,
    y: center.y - h / 2,
    w,
    h,
    name: url,
    link: {
      url,
      normalizedUrl: url,
      provider: 'direct',
      sourceLabel: 'Link',
      title: url,
      state: 'loading-preview',
      entries: [],
    },
  }, { select: true })
}

export function applyLinkPreviewImpl(
  store: CanvasStoreInternals,
  id: string,
  preview: MediaLinkPreview,
): void {
  const item = store.getItem(id)
  if (item?.kind !== 'link' || !item.link) return
  store.updateItem(id, {
    name: preview.title,
    link: {
      ...item.link,
      ...preview,
      state: 'ready',
      error: undefined,
      // Вход сработал — иначе флаг пережил бы удачное превью и карточка
      // продолжала бы предлагать войти.
      needsLogin: false,
      transientError: undefined,
      downloadedItemIds: item.link.downloadedItemIds ?? {},
    },
  }, false)
}

export function failLinkPreviewImpl(
  store: CanvasStoreInternals,
  id: string,
  error: string,
  options: {
    needsLogin?: boolean
    // ⚠️ Площадку приносит САМ отказ: превью не доехало, и без этого карточка
    // осталась бы с заглушкой «Ссылка» — и на кнопке, и в запросе входа.
    source?: { provider: MediaProvider; sourceLabel: string }
    /** CanAI не ответил вовремя — о ссылке это не говорит ничего. */
    transient?: boolean
  } = {},
): void {
  const item = store.getItem(id)
  if (item?.kind !== 'link' || !item.link) return
  store.updateItem(id, {
    link: {
      ...item.link,
      ...(options.source ?? {}),
      state: 'error',
      error,
      needsLogin: options.needsLogin ?? false,
      transientError: options.transient || undefined,
    },
  }, false)
}

export function reserveMediaImportImpl(
  store: CanvasStoreInternals,
  linkId: string,
  task: MediaImportTask,
): string[] {
  const link = store.getItem(linkId)
  if (link?.kind !== 'link' || !link.link) return []
  const occupied = [
    ...store.items.filter((item) => item.id !== linkId),
    ...store.pending,
  ].map(({ x, y, w, h }) => ({ x, y, w, h }))
  const slots = layoutLinkImport(link, task.items, occupied)
  const now = Date.now()
  const created: Placeholder[] = slots.map((slot, index) => ({
    id: uid(),
    jobId: task.id,
    taskType: 'media-import',
    importEntryId: task.items[index].id,
    sourceLinkId: linkId,
    x: slot.x,
    y: slot.y,
    w: slot.w,
    h: slot.h,
    kind: slot.kind,
    label: task.items[index].title || 'Media',
    stage: 'Preparing…',
    status: 'loading',
    startedAt: now,
    downloadedBytes: 0,
  }))
  store.pending = [...store.pending, ...created]
  store.items = store.items.map((item) => item.id === linkId ? {
    ...item,
    link: { ...item.link!, activeImportId: task.id },
  } : item)
  if (created.length > 0) {
    const minX = Math.min(...created.map((item) => item.x))
    const minY = Math.min(...created.map((item) => item.y))
    const maxX = Math.max(...created.map((item) => item.x + item.w))
    const maxY = Math.max(...created.map((item) => item.y + item.h))
    store.ensureVisible({ x: minX, y: minY, w: maxX - minX, h: maxY - minY })
  }
  store.notifyContent()
  for (const pending of created) {
    if (pending.transient) continue
    store.commitMutation(
      { type: 'pending.add', objectId: pending.id, payload: pending },
      { type: 'pending.delete', objectId: pending.id, payload: {} },
    )
  }
  const changedLink = store.getItem(linkId)
  if (changedLink) {
    const patches = patchWithInverse(link, { link: changedLink.link })
    store.commitMutation(
      { type: 'item.patch', objectId: linkId, payload: patches.forward },
      { type: 'item.patch', objectId: linkId, payload: patches.inverse },
    )
  }
  return created.map((item) => item.id)
}

export function updateMediaImportProgressImpl(
  store: CanvasStoreInternals,
  task: MediaImportTask,
): void {
  const previous = new Map(store.pending.map((item) => [item.id, item]))
  const byId = new Map(task.items.map((item) => [item.id, item]))
  let changed = false
  store.pending = store.pending.map((placeholder) => {
    if (placeholder.taskType !== 'media-import' || placeholder.jobId !== task.id || !placeholder.importEntryId) return placeholder
    const item = byId.get(placeholder.importEntryId)
    if (!item) return placeholder
    const failed = item.status === 'error' || item.status === 'cancelled' || item.status === 'interrupted'
    const next: Placeholder = {
      ...placeholder,
      status: failed ? 'error' : 'loading',
      error: item.error ?? (item.status === 'cancelled' ? 'Download canceled' : item.status === 'interrupted' ? 'Download interrupted' : undefined),
      downloadedBytes: Math.max(placeholder.downloadedBytes ?? 0, item.downloadedBytes),
      totalBytes: item.totalBytes ?? placeholder.totalBytes,
      percent: item.percent ?? placeholder.percent,
      stage: item.stage ?? placeholder.stage,
    }
    const keys: Array<keyof Placeholder> = [
      'status', 'error', 'downloadedBytes', 'totalBytes', 'percent', 'stage',
    ]
    if (keys.every((key) => Object.is(next[key], placeholder[key]))) return placeholder
    changed = true
    return next
  })
  if (changed) {
    store.notifyContent()
    for (const pending of store.pending) {
      const before = previous.get(pending.id)
      if (!before || before === pending) continue
      // ⚠️ Счётчики байтов и процент — только на этом экране (пункт 3.8,
      // находка С-8): они менялись раз в 0,8 с на каждую карточку, и каждая
      // такая правка уезжала в общую доску и будила интерфейс у всех
      // коллег. На доску уходят только перемены, которые им нужны: статус,
      // ошибка и стадия.
      const patch = Object.fromEntries(Object.entries(pending).filter(
        ([key, value]) => !LOCAL_PROGRESS_KEYS.has(key) && before[key as keyof Placeholder] !== value,
      )) as Partial<Placeholder>
      if (Object.keys(patch).length === 0) continue
      const patches = patchWithInverse(before, patch)
      store.commitMutation(
        { type: 'pending.patch', objectId: pending.id, payload: patches.forward },
        { type: 'pending.patch', objectId: pending.id, payload: patches.inverse },
        false,
      )
    }
  }
}

export async function completeMediaImportImpl(
  store: CanvasStoreInternals,
  task: MediaImportTask,
  adoptResult?: (result: MediaImportResult) => Promise<MediaImportResult>,
): Promise<string[]> {
  const placeholders = new Map(store.pending
    .filter((item) => item.taskType === 'media-import' && item.jobId === task.id && item.importEntryId)
    .map((item) => [item.importEntryId!, item]))
  const attempts = await Promise.all(task.items.map(async (entry) => {
    const placeholder = placeholders.get(entry.id)
    if (!placeholder || entry.status !== 'completed' || !entry.result?.url) return null
    try {
      const isVideo = entry.result.mime.startsWith('video/')
      const size = entry.result.width && entry.result.height
        ? { width: entry.result.width, height: entry.result.height }
        : isVideo
          ? await probeVideoSize(entry.result.url)
          : await probeImageSize(entry.result.url)
      const result = adoptResult ? await adoptResult(entry.result) : entry.result
      return { entry, placeholder, result, isVideo, size }
    } catch (error) {
      return { entryId: entry.id, error: error instanceof Error ? error.message : 'Failed to transfer file' }
    }
  }))
  const currentLinkId = store.pending.find((item) => item.jobId === task.id && item.sourceLinkId)?.sourceLinkId
  if (currentLinkId && !store.getItem(currentLinkId)) {
    const before = store.mutationState()
    store.pending = store.pending.filter((item) => item.jobId !== task.id)
    store.notifyContent()
    store.commitMutationStateDiff(before)
    return []
  }
  // Передача большого видео может идти долго. За это время ссылку или
  // заглушку могли удалить; поздний ответ не должен воскресить файл.
  const activePlaceholderIds = new Set(store.pending.map((item) => item.id))
  const prepared = attempts.filter((value): value is Extract<NonNullable<typeof value>, { placeholder: Placeholder }> => (
    value !== null && 'placeholder' in value && activePlaceholderIds.has(value.placeholder?.id ?? '')
  ))
  const transferErrors = new Map(attempts.flatMap((value) => (
    value && 'entryId' in value ? [[value.entryId, value.error] as const] : []
  )))

  const linkId = store.pending.find((item) => item.jobId === task.id && item.sourceLinkId)?.sourceLinkId
  const link = linkId ? store.getItem(linkId) : undefined
  const mutationBefore = store.mutationState()
  // В undo-снимке ссылка уже не должна выглядеть как продолжающая скачивать:
  // серверная задача терминальна. При этом mapping результатов добавится ПОСЛЕ
  // capture, поэтому один Ctrl+Z уберёт всю группу и mappings, но не карточку.
  if (prepared.length > 0) {
    store.items = store.items.map((item) => item.id === linkId && item.link ? {
      ...item,
      link: { ...item.link, activeImportId: undefined },
    } : item)
    store.capture()
  }
  const successfulIds: string[] = []
  const mapping = { ...(link?.link?.downloadedItemIds ?? {}) }
  const successfulEntryIds = new Set(prepared.map(({ entry }) => entry.id))
  store.pending = store.pending
    .filter((placeholder) => !(placeholder.jobId === task.id && placeholder.importEntryId && successfulEntryIds.has(placeholder.importEntryId)))
    .map((placeholder) => {
      if (placeholder.jobId !== task.id || !placeholder.importEntryId) return placeholder
      const entry = task.items.find((item) => item.id === placeholder.importEntryId)
      if (!entry) return placeholder
      return {
        ...placeholder,
        status: 'error',
        stage: undefined,
        error: transferErrors.get(entry.id) ?? entry.error ?? (entry.status === 'cancelled' ? 'Download canceled' : 'Failed to download media'),
      }
    })
  for (const { entry, placeholder, result, isVideo, size } of prepared) {
    const id = uid()
    const h = Math.max(40, Math.round((placeholder.w * size.height) / size.width))
    store.items = [...store.items, {
      id,
      kind: isVideo ? 'video' : 'image',
      x: placeholder.x,
      y: placeholder.y + placeholder.h - h,
      w: placeholder.w,
      h,
      src: result.url,
      assetId: result.assetId,
      assetRevision: result.assetRevision,
      assetChecksum: result.assetChecksum,
      mime: result.mime,
      name: result.name,
      naturalWidth: size.width,
      naturalHeight: size.height,
    }]
    mapping[entry.id] = id
    successfulIds.push(id)
    store.freshIds.add(id)
  }
  if (linkId) {
    store.items = store.items.map((item) => item.id === linkId && item.link ? {
      ...item,
      link: { ...item.link, activeImportId: undefined, downloadedItemIds: mapping },
    } : item)
  }
  if (successfulIds.length > 0) store.selected = new Set(successfulIds)
  store.notifyContent()
  store.commitMutationStateDiff(mutationBefore)
  return successfulIds
}

export function cancelMediaImportPendingImpl(
  store: CanvasStoreInternals,
  task: MediaImportTask,
): void {
  updateMediaImportProgressImpl(store, task)
  const linkId = store.pending.find((item) => item.jobId === task.id)?.sourceLinkId
  if (!linkId) return
  const link = store.getItem(linkId)
  if (link?.link) store.updateItem(linkId, {
    link: { ...link.link, activeImportId: undefined },
  }, false)
}
