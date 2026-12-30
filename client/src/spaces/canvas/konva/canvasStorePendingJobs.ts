import type { JobResult } from '../../../types'
import type { GenerationLaunchBase, GenerationLaunchMeta } from '../generationLaunches'
import type { GenerationRetryDescriptor } from '../generationRegistry'
import { api } from '../../../api'
import {
  computeAdaptiveTextDimensions,
  DEFAULT_FONT_SIZE,
  DISPLAY_WIDTH,
  GAP,
  rectIntersects,
  uid,
} from './canvasLayout'
import { AUDIO_ITEM_HEIGHT, AUDIO_ITEM_WIDTH } from './audioMeta'
import { patchWithInverse } from './canvasMutations'
import {
  DELIVERY_IMAGE_DIMENSIONS_FAILED,
  probeAudioDuration,
  probeGeneratedImageSize,
  probeVideoSize,
} from './mediaProbe'
import {
  editionFastGeneratedImageSize,
  editionVerifyGeneratedImageSize,
} from './canvasStoreEditionAdapter'
import type { CanvasStoreInternals, ResolveJobOptions } from './canvasStoreState'
import type { CanvasItem, Placeholder } from './types'

// ряд заглушек: справа от референса по его НИЖНЕМУ краю (или по центру
// видимой области, если референса нет), одинаковая ширина, равные промежутки
export function addPendingRowImpl(
  store: CanvasStoreInternals,
  count: number,
  opts: {
    kind: Placeholder['kind']
    label: string
    anchorIds?: string[]
    aspect?: number
    prompt?: string
    modelId?: string
    referenceIds?: string[]
    usedReferences?: boolean
    launch?: GenerationLaunchBase
    retry?: GenerationRetryDescriptor
    transient?: boolean
    /** Ширина в мире доски; без неё — общая ширина результатов генерации. */
    width?: number
  },
): string[] {
  const w = opts.width && Number.isFinite(opts.width) && opts.width > 0 ? opts.width : DISPLAY_WIDTH
  // высота под ожидаемые пропорции результата (aspect = ширина/высота);
  // при готовности подстроится под реальный размер (см. resolveJob)
  const aspect = opts.aspect && opts.aspect > 0 ? opts.aspect : 1
  const h = Math.max(40, Math.round(w / aspect))
  const totalW = count * w + (count - 1) * GAP
  const anchor = opts.anchorIds && opts.anchorIds.length ? store.bbox(opts.anchorIds) : null
  let startX: number
  let baseBottom: number
  if (anchor) {
    startX = anchor.x + anchor.w + GAP
    baseBottom = anchor.y + anchor.h
  } else {
    const c = store.getViewportCenter()
    startX = c.x - totalW / 2
    baseBottom = c.y + h / 2
  }

  // Сдвигаем по оси X, чтобы не накладываться на существующие элементы или другие заглушки
  let x = startX
  const y = baseBottom - h
  let overlap = true
  const maxAttempts = 100
  let attempts = 0
  while (overlap && attempts < maxAttempts) {
    attempts++
    overlap = false
    const currentRect = { x, y, w: totalW, h }

    const overlappingItem = store.items.find((item) => rectIntersects(currentRect, item))
    if (overlappingItem) {
      x = overlappingItem.x + overlappingItem.w + GAP
      overlap = true
      continue
    }

    const overlappingPending = store.pending.find((p) => rectIntersects(currentRect, p))
    if (overlappingPending) {
      x = overlappingPending.x + overlappingPending.w + GAP
      overlap = true
      continue
    }
  }
  startX = x

  const created: Placeholder[] = []
  for (let i = 0; i < count; i++) {
    created.push({
      id: uid(),
      x: startX + i * (w + GAP),
      y: baseBottom - h,
      w,
      h,
      kind: opts.kind,
      label: opts.label,
      status: 'loading',
      startedAt: Date.now(),
      prompt: opts.prompt,
      modelId: opts.modelId,
      referenceIds: opts.referenceIds,
      usedReferences: opts.usedReferences,
      launch: opts.launch ? { ...opts.launch, variantIndex: i + 1 } : undefined,
      retry: opts.retry,
      transient: opts.transient,
    })
  }
  store.pending = [...store.pending, ...created]
  const bounds = { x: startX, y: baseBottom - h, w: totalW, h }
  if (anchor) store.ensureVisible(bounds)
  else store.ensureGenerationBoundsVisible(bounds)
  store.notifyContent()
  for (const pending of created) {
    if (pending.transient) continue
    store.commitMutation(
      { type: 'pending.add', objectId: pending.id, payload: pending },
      { type: 'pending.delete', objectId: pending.id, payload: {} },
    )
  }
  return created.map((p) => p.id)
}

/** Локальная карточка появляется на месте файла, пока тот едет на сервер команды. */
export function addTransientUploadPendingImpl(
  store: CanvasStoreInternals,
  rect: { x: number; y: number; w: number; h: number },
  kind: Placeholder['kind'],
  label: string,
  extra: Pick<Placeholder, 'previewSrc' | 'previewCrop' | 'rotation' | 'stage'> = {},
): string {
  const id = uid()
  store.pending = [...store.pending, {
    id, ...rect, kind, label, status: 'loading', startedAt: Date.now(), transient: true, ...extra,
  }]
  store.notifyContent()
  return id
}

/**
 * Встать объектом на место карточки своей работы. Нужен там, где объект
 * собирает сам вызывающий: у внешней правки своя пометка сеанса, которую
 * `resolveJob` не знает. Ширина и низ — у карточки, высота — по пропорциям
 * файла; один шаг истории, как у кадра из клипа.
 */
export function completeLocalWorkImpl(
  store: CanvasStoreInternals,
  cardId: string,
  item: Omit<CanvasItem, 'id' | 'x' | 'y' | 'w' | 'h'>,
): string | null {
  const card = store.pending.find((pending) => pending.id === cardId)
  if (!card?.jobId || !card.transient) return null
  const natW = item.naturalWidth
  const natH = item.naturalHeight
  const h = natW && natH ? Math.max(1, Math.round((card.w * natH) / natW)) : card.h
  const completed = completePendingResultImpl(
    store,
    cardId,
    card.jobId,
    { ...item, id: cardId, x: card.x, y: card.y + card.h - h, w: card.w, h } as CanvasItem,
    { notify: true, publish: true, fresh: true },
  )
  return completed ? cardId : null
}

export function setPendingJobImpl(
  store: CanvasStoreInternals,
  pendingId: string,
  jobId: string,
  launch?: GenerationLaunchMeta,
): void {
  const current = store.pending.find((pending) => pending.id === pendingId)
  if (!current) return
  const patch = { jobId, ...(launch ? { launch } : {}) }
  store.pending = store.pending.map((p) => (p.id === pendingId ? { ...p, ...patch } : p))
  store.notifyContent()
  if (current.transient) return
  const patches = patchWithInverse(current, patch)
  store.commitMutation(
    { type: 'pending.patch', objectId: pendingId, payload: patches.forward },
    { type: 'pending.patch', objectId: pendingId, payload: patches.inverse },
  )
}

/**
 * Задача переезжает на номер сервера команды — вместе с ней и её карточка.
 *
 * ⚠️ Карточку ищем и по её СОБСТВЕННОМУ номеру (`placeholderId`), а не только
 * по номеру задачи. Номер задачи нашего сервера на общую доску не едет, и
 * свежий снимок после переподключения стирает его с карточки. На серии
 * генераций окно для этого широкое: наш сервер ведёт не больше трёх задач
 * разом, и четвёртая узнаёт номер сервера команды, только когда освободится
 * место. Карточка без номера оставалась крутиться, а готовый результат
 * вставал копией рядом с ней (жалоба 30.09.2026).
 */
export function updatePendingJobIdImpl(
  store: CanvasStoreInternals,
  oldJobId: string,
  newJobId: string,
  placeholderId?: string,
): void {
  const bound = store.pending.filter((candidate) => candidate.jobId === oldJobId)
  for (const pending of bound) {
    updatePendingImpl(store, pending.id, { jobId: newJobId }, { system: true })
  }
  if (bound.length > 0) return
  const card = adoptablePending(store, placeholderId, newJobId)
  if (card && card.jobId !== newJobId) updatePendingImpl(store, card.id, { jobId: newJobId }, { system: true })
}

/**
 * Карточка, в которую запущена задача, если её можно отдать этой задаче:
 * она свободна (номера нет или он `local:` — «задачи на сервере нет») либо
 * уже отдана ей. Правило то же, что у сервера команды (`freeFor` в
 * jobBoardDelivery): карточку, занятую ДРУГОЙ задачей (повтор), не трогаем.
 * Карточки своей работы (`transient`) — не генерации, их не отдаём никогда.
 */
function adoptablePending(
  store: CanvasStoreInternals,
  placeholderId: string | undefined,
  jobId: string,
): Placeholder | undefined {
  if (!placeholderId) return undefined
  const card = store.pending.find((pending) => pending.id === placeholderId)
  if (!card || card.transient) return undefined
  const free = !card.jobId || card.jobId.startsWith('local:') || card.jobId === jobId
  return free ? card : undefined
}

export function updatePendingImpl(
  store: CanvasStoreInternals,
  id: string,
  patch: Partial<Placeholder>,
  options: { system?: boolean } = {},
): void {
  const current = store.pending.find((pending) => pending.id === id)
  if (!current) return
  if (!options.system && !store.canMutateItems([id])) return
  store.pending = store.pending.map((p) => (p.id === id ? { ...p, ...patch } : p))
  store.notifyContent()
  if (current.transient) return
  const patches = patchWithInverse(current, patch)
  store.commitMutation(
    { type: 'pending.patch', objectId: id, payload: patches.forward },
    { type: 'pending.patch', objectId: id, payload: patches.inverse },
  )
}

// Повтор упавшей задачи ПРЯМО В ЭТОЙ карточке: она снова крутится на своём
// месте, а не создаётся новой где-то рядом. Счётчик секунд начинается заново.
export function restartPendingImpl(
  store: CanvasStoreInternals,
  id: string,
  jobId: string,
): void {
  if (!store.pending.some((p) => p.id === id)) return
  updatePendingImpl(store, id, {
    jobId, status: 'loading', error: undefined, startedAt: Date.now(),
  })
}

export function dismissPendingByIdImpl(
  store: CanvasStoreInternals,
  id: string,
): void {
  const current = store.pending.find((pending) => pending.id === id)
  if (!current) return
  if (!current.transient && !store.canMutateItems([id])) return
  store.pending = store.pending.filter((p) => p.id !== id)
  store.selected.delete(id)
  store.notifyContent()
  if (current.transient) return
  store.commitMutation(
    { type: 'pending.delete', objectId: id, payload: {} },
    { type: 'pending.add', objectId: id, payload: current },
  )
}

// задача упала — карточка краснеет с текстом ошибки. true, если заглушка нашлась.
// Карточку, потерявшую номер задачи, находим по её собственному номеру (см.
// updatePendingJobId) и заодно возвращаем ей номер — по нему живёт «Повторить».
export function failPendingByJobImpl(
  store: CanvasStoreInternals,
  jobId: string,
  error: string,
  placeholderId?: string,
  cloudJobId?: string,
): boolean {
  const matchesJob = (candidate: string | undefined): boolean => candidate === jobId
    || Boolean(cloudJobId && candidate?.startsWith('cloud-job~') && candidate.endsWith(`~${cloudJobId}`))
  const p = store.pending.find((x) => matchesJob(x.jobId))
  if (p) {
    updatePendingImpl(store, p.id, { status: 'error', error }, { system: true })
    return true
  }
  const card = adoptablePending(store, placeholderId, jobId)
  if (!card) return false
  updatePendingImpl(store, card.id, { jobId, status: 'error', error }, { system: true })
  return true
}

export function failPendingByIdImpl(
  store: CanvasStoreInternals,
  id: string,
  error: string,
): boolean {
  if (!store.pending.some((p) => p.id === id)) return false
  updatePendingImpl(store, id, { status: 'error', error }, { system: true })
  return true
}

// результат готов → заменяем заглушку реальным объектом НА ЕЁ МЕСТЕ (низ ряда
// сохраняется: y = низ_заглушки − реальная_высота). Нет заглушки (напр. из
// нод) — прежнее поведение placeResult. Если заглушку успели удалить, paid
// результат не воскрешает её на доске: он остаётся в центре задач.
//
// Для общей доски завершение — одна логическая команда pending.complete.
// Поэтому pending и item меняются атомарно, а id pending сохраняется и для
// selection, и для server-side idempotency.
export function completePendingResultImpl(
  store: CanvasStoreInternals,
  pendingId: string,
  jobId: string | undefined,
  item: CanvasItem,
  options: { notify: boolean; publish: boolean; fresh: boolean },
): boolean {
  const current = store.pending.find((pending) => pending.id === pendingId && pending.jobId === jobId)
  if (!current) return false

  // Кадр/скетч собран в этой вкладке, серверной задачи для него нет.
  // Временная карточка остаётся локальной, готовый asset — обычный item.add.
  if (current.transient) store.capture()

  const completed = { ...item, id: pendingId }
  const wasSelected = store.selected.has(pendingId)
  store.pending = store.pending.filter((pending) => pending.id !== pendingId)
  // A duplicate completion must be idempotent. Filtering first also keeps an
  // old optimistic copy from creating two objects with the same logical id.
  store.items = [
    ...store.items.filter((candidate) => candidate.id !== pendingId),
    completed,
  ]
  store.archive = store.archive.filter((candidate) => candidate.id !== pendingId)
  if (wasSelected) store.selected.add(pendingId)
  else store.selected.delete(pendingId)
  if (options.fresh) store.freshIds.add(pendingId)
  store.lastRect = { x: completed.x, y: completed.y, w: completed.w, h: completed.h }

  if (options.notify) store.notifyContent()
  if (options.publish) {
    if (current.transient) {
      store.commitMutation(
        { type: 'item.add', objectId: pendingId, payload: completed },
        { type: 'item.delete', objectId: pendingId, payload: {} },
      )
      return true
    }
    // Без номера задачи завершение наружу не уходит: серверу нечего сверять.
    if (!jobId) return true
    store.commitMutation(
      {
        type: 'pending.complete',
        objectId: pendingId,
        payload: { pendingId, jobId, item: completed },
      },
      null,
    )
  }
  return true
}

/** Длительность и волна догоняют объект: он должен появиться сразу, а не
 *  ждать ни чтения метаданных, ни ffmpeg. Шагом истории это НЕ становится —
 *  иначе первый Ctrl+Z отменял бы появление волны, а не саму генерацию. */
export async function attachAudioDetailsImpl(
  store: CanvasStoreInternals,
  itemId: string,
  src: string,
): Promise<void> {
  try {
    const duration = await probeAudioDuration(src)
    if (duration !== undefined) store.updateItem(itemId, { duration }, false)
  } catch {
    // Длительность необязательна: плашка покажет прочерк.
  }
  try {
    const { peaks } = await api.audioPeaks(src)
    if (peaks && peaks.length > 0) store.updateItem(itemId, { peaks }, false)
  } catch {
    // Без ffmpeg волны не будет — плашка нарисуется полосой.
  }
}

export async function resolveJobImpl(
  store: CanvasStoreInternals,
  jobId: string,
  result: JobResult,
  name: string,
  options: ResolveJobOptions = {},
): Promise<void> {
  const { cloudJobId } = options
  // ⚠️ Ту же работу сервер команды знает под СВОИМ номером, и результат
  // сетевой доски теперь ставит он сам (пункт 3.7): объект может уже стоять
  // с `sourceJobId: cloud-job~<доска>~<его номер>`, пока приложение следит
  // за задачей под номером нашего сервера. Без этой сверки встал бы второй.
  const sameJob = (candidate: string | undefined): boolean => candidate === jobId
    || Boolean(cloudJobId && candidate?.startsWith('cloud-job~') && candidate.endsWith(`~${cloudJobId}`))
  const alreadyPlaced = (): boolean => store.items.some((item) => sameJob(item.sourceJobId))
    || store.archive.some((item) => sameJob(item.sourceJobId))
  const pendingMatchesJob = (candidate: string | undefined): boolean => candidate === jobId
    || Boolean(cloudJobId && candidate?.startsWith('cloud-job~') && candidate.endsWith(`~${cloudJobId}`))
  const pendingAtStart = store.pending.find((pending) => pendingMatchesJob(pending.jobId))
  // Местный результат существует только вместе со своей заглушкой. После
  // завершения или отмены повторный callback не должен воскрешать объект.
  if (jobId.startsWith('local:') && !pendingAtStart) return
  const pendingId = pendingAtStart?.id
  const hadPending = pendingAtStart != null
  const currentPending = (): Placeholder | undefined => (
    pendingId
      ? store.pending.find((pending) => pending.id === pendingId && pendingMatchesJob(pending.jobId))
      : undefined
  )

  const existingItem = store.items.find((item) => sameJob(item.sourceJobId))
  const existingArchive = store.archive.find((item) => sameJob(item.sourceJobId))
  if (existingItem || existingArchive) {
    // A completion can be observed twice after reconnect. If the pending
    // row is still around, converge it through the same atomic operation;
    // never route this cleanup through the user-facing dismiss action.
    if (existingItem && pendingAtStart) {
      completePendingResultImpl(store, pendingAtStart.id, currentPending()?.jobId ?? pendingAtStart.jobId, existingItem, {
        notify: true, publish: true, fresh: false,
      })
    }
    // Звук, поставленный сервером, приходит без длительности и волны: их
    // считает приложение (ffmpeg живёт здесь). Досчитываем один раз.
    if (existingItem?.kind === 'audio' && existingItem.duration === undefined && existingItem.src
      && !store.audioDetailsRequested.has(existingItem.id)) {
      store.audioDetailsRequested.add(existingItem.id)
      void attachAudioDetailsImpl(store, existingItem.id, existingItem.src)
    }
    return
  }

  const sourceJobIdFor = (pending?: Placeholder): string | undefined => {
    if (jobId.startsWith('local:')) return undefined
    return pending?.jobId && !pending.jobId.startsWith('local:') ? pending.jobId : jobId
  }
  if (!result.url) {
    const p = currentPending()
    // The user deleted/cancelled this row while an earlier delivery was in
    // flight. Keep the paid output in the task centre instead of reviving it.
    if (hadPending && !p) return
    if (!result.text) return
    if (!p) {
      store.placeText(result.text, undefined, sourceJobIdFor(p))
      return
    }
    const fontSize = DEFAULT_FONT_SIZE
    const dims = computeAdaptiveTextDimensions(result.text, fontSize, p.w)
    const h = Math.max(40, dims.h)
    completePendingResultImpl(
      store,
      p.id,
      p.jobId,
      {
        id: p.id,
        kind: 'text',
        x: p.x,
        y: p.y + p.h - h,
        w: p.w,
        h,
        text: result.text,
        fontSize,
        name: 'text',
        prompt: p.prompt,
        modelId: p.modelId,
        referenceIds: p.referenceIds,
        sourceJobId: sourceJobIdFor(p),
        sourceLaunch: p.launch,
      },
      { notify: true, publish: true, fresh: true },
    )
    return
  }
  const mime = result.mime ?? 'image/jpeg'
  const isVideo = mime.startsWith('video/')
  const isAudio = mime.startsWith('audio/')
  const fastImageSize = editionFastGeneratedImageSize(result, {
    isVideo,
    isAudio,
    hasPending: pendingAtStart != null,
  })
  // Звук становится плашкой на месте заглушки: размеров у него нет, зато
  // есть длительность и волна — их дочитываем ПОСЛЕ появления объекта, чтобы
  // результат не ждал ни сети, ни ffmpeg.
  if (isAudio) {
    const p = currentPending()
    if (hadPending && !p) return
    if (!p) {
      const id = store.addItem(
        {
          kind: 'audio',
          x: 0,
          y: 0,
          w: AUDIO_ITEM_WIDTH,
          h: AUDIO_ITEM_HEIGHT,
          src: result.url,
          assetId: result.assetId,
          assetRevision: result.assetRevision,
          assetChecksum: result.assetChecksum,
          mime,
          name,
          prompt: options.prompt,
          modelId: options.modelId,
          sourceJobId: sourceJobIdFor(p),
        },
        { select: true, fresh: true },
      )
      void attachAudioDetailsImpl(store, id, result.url)
      return
    }
    const rect = p ?? { x: 0, y: 0, w: AUDIO_ITEM_WIDTH, h: AUDIO_ITEM_HEIGHT }
    const completed = completePendingResultImpl(
      store,
      p.id,
      p.jobId,
      {
        id: p.id,
        kind: 'audio',
        x: rect.x,
        y: rect.y + rect.h - AUDIO_ITEM_HEIGHT,
        w: AUDIO_ITEM_WIDTH,
        h: AUDIO_ITEM_HEIGHT,
        src: result.url,
        assetId: result.assetId,
        assetRevision: result.assetRevision,
        assetChecksum: result.assetChecksum,
        mime,
        name,
        prompt: p.prompt,
        modelId: p.modelId,
        referenceIds: p.referenceIds,
        sourceJobId: sourceJobIdFor(p),
      },
      { notify: true, publish: true, fresh: true },
    )
    if (completed) void attachAudioDetailsImpl(store, p.id, result.url)
    return
  }
  // размеры берём из самого файла: fal (особенно GPT Image) не всегда отдаёт
  // width/height. Декодированный размер всегда побеждает провайдерскую пару;
  // при сбое/таймауте берём только валидные конечные положительные API-размеры.
  let size: { width: number; height: number }
  if (isVideo) {
    size = result.width && result.height
      ? { width: result.width, height: result.height }
      : await probeVideoSize(result.url)
  } else if (pendingAtStart?.transient && result.width && result.height) {
    size = { width: result.width, height: result.height }
  } else if (fastImageSize) {
    size = fastImageSize
  } else {
    const probed = await probeGeneratedImageSize(result.url, {
      apiWidth: result.width,
      apiHeight: result.height,
    })
    if (!probed) {
      const failing = currentPending()
      if (failing) {
        failPendingByIdImpl(store, failing.id, DELIVERY_IMAGE_DIMENSIONS_FAILED)
      } else {
        throw new Error(DELIVERY_IMAGE_DIMENSIONS_FAILED)
      }
      return
    }
    size = probed
  }
  const natW = size.width
  const natH = size.height
  const p = currentPending()
  // The pending row existed when delivery started but disappeared while the
  // media dimensions were being probed. Do not resurrect a deleted row.
  if (hadPending && !p) return
  if (!p) {
    // ⚠️ Пока мерили файл, результат мог поставить сервер команды (он ставит
    // его сам, пункт 3.7). Сверка в начале этого не видела — без повторной
    // встал бы второй объект рядом с его.
    if (alreadyPlaced()) return
    store.placeMedia({
      kind: isVideo ? 'video' : 'image', src: result.url, assetId: result.assetId, assetRevision: result.assetRevision, assetChecksum: result.assetChecksum,
      mime, name, naturalW: natW, naturalH: natH, prompt: options.prompt, modelId: options.modelId, sourceJobId: sourceJobIdFor(currentPending()),
    })
    return
  }
  // Высоту НЕ подпираем снизу: картинка обязана сохранить пропорции файла.
  // Подпорка в 40 писалась под заглушку генерации шириной 440 и там не
  // срабатывала никогда, а кадр с крохотного ролика она бы растянула.
  const h = Math.max(1, Math.round((p.w * natH) / natW))
  const bottom = p.y + p.h
  const completedItem: CanvasItem = {
    id: p.id,
    kind: isVideo ? 'video' : 'image',
    x: p.x,
    y: bottom - h,
    w: p.w,
    h,
    src: result.url,
    assetId: result.assetId,
    assetRevision: result.assetRevision,
    assetChecksum: result.assetChecksum,
    mime,
    name,
    prompt: p.prompt,
    modelId: p.modelId,
    referenceIds: p.referenceIds,
    sourceJobId: sourceJobIdFor(p),
    sourceLaunch: p.launch,
    naturalWidth: natW,
    naturalHeight: natH,
  }
  const completed = completePendingResultImpl(
    store,
    p.id,
    p.jobId,
    completedItem,
    { notify: true, publish: true, fresh: true },
  )
  if (completed && fastImageSize) {
    editionVerifyGeneratedImageSize({
      url: result.url,
      natW,
      natH,
      pendingId: p.id,
      sourceJobId: sourceJobIdFor(p),
      completedItem,
      findCurrent: () => store.items.find((item) => item.id === p.id
        && item.src === result.url && item.sourceJobId === sourceJobIdFor(p)),
      onCorrected: (patch) => store.updateItem(p.id, patch, false),
    })
  }
}
