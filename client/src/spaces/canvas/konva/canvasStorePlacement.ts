import type { JobResult } from '../../../types'
import {
  computeAdaptiveTextDimensions,
  DEFAULT_FONT_SIZE,
  DISPLAY_WIDTH,
  GAP,
  rectIntersects,
} from './canvasLayout'
import { AUDIO_ITEM_HEIGHT, AUDIO_ITEM_WIDTH } from './audioMeta'
import { probeImageSize, probeVideoSize } from './mediaProbe'
import type { CanvasStoreInternals } from './canvasStoreState'
import type { CanvasItem } from './types'

export function nextPositionImpl(
  store: CanvasStoreInternals,
  w: number,
  h: number,
  startPos?: { x: number; y: number },
): { x: number; y: number } {
  let startX: number
  let startY: number
  if (startPos) {
    startX = startPos.x
    startY = startPos.y
  } else if (store.lastRect) {
    startX = store.lastRect.x + store.lastRect.w + GAP
    startY = store.lastRect.y
  } else {
    const c = store.getViewportCenter()
    startX = c.x - w / 2
    startY = c.y - h / 2
  }

  let x = startX
  const y = startY
  let overlap = true
  const maxAttempts = 100
  let attempts = 0
  while (overlap && attempts < maxAttempts) {
    attempts++
    overlap = false
    const currentRect = { x, y, w, h }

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
  return { x, y }
}

export function placeMediaImpl(
  store: CanvasStoreInternals,
  media: {
    kind: 'image' | 'video' | 'audio'
    src: string
    assetId?: string
    assetRevision?: number
    assetChecksum?: string
    mime: string
    name: string
    naturalW: number
    naturalH: number
    prompt?: string
    modelId?: string
    duration?: number
    peaks?: number[]
    externalEditSessionId?: string
    sourceJobId?: string
  },
  at?: { x: number; y: number },
): string {
  // У звука натуральных размеров нет — плашка всегда одного размера
  // (см. audioMeta), а пропорции картинки/видео считаются от исходника.
  const isAudio = media.kind === 'audio'
  const w = isAudio ? AUDIO_ITEM_WIDTH : DISPLAY_WIDTH
  const h = isAudio
    ? AUDIO_ITEM_HEIGHT
    : Math.max(40, Math.round((DISPLAY_WIDTH * media.naturalH) / media.naturalW))
  const { x, y } = nextPositionImpl(store, w, h, at)
  const id = store.addItem(
    isAudio
      ? { kind: 'audio', x, y, w, h, src: media.src, assetId: media.assetId, assetRevision: media.assetRevision, assetChecksum: media.assetChecksum, mime: media.mime, name: media.name, prompt: media.prompt, modelId: media.modelId, duration: media.duration, peaks: media.peaks, sourceJobId: media.sourceJobId }
      : { kind: media.kind, x, y, w, h, src: media.src, assetId: media.assetId, assetRevision: media.assetRevision, assetChecksum: media.assetChecksum, mime: media.mime, name: media.name, naturalWidth: media.naturalW, naturalHeight: media.naturalH, prompt: media.prompt, modelId: media.modelId, externalEditSessionId: media.externalEditSessionId, sourceJobId: media.sourceJobId },
    { select: true, fresh: true },
  )
  // если объект вне видимой области — мягко подвинем камеру к нему
  const s = store.camera.scale
  const sx = x * s + store.camera.x
  const sy = y * s + store.camera.y
  const outside = sx < 0 || sy < 0 || sx + w * s > store.container.w || sy + h * s > store.container.h
  if (outside) store.centerOn(x + w / 2, y + h / 2)
  return id
}

// at — центр (мировые координаты), напр. клик правой кнопкой по пустому
// месту; без at — обычная лента результатов (nextPosition)
export function placeTextImpl(
  store: CanvasStoreInternals,
  text: string,
  at?: { x: number; y: number },
  sourceJobId?: string,
): string {
  let fontSize = DEFAULT_FONT_SIZE
  if (!text) {
    // Подбираем такой кегль, чтобы текст казался размером ~32px на текущем зуме (чтобы было видно)
    const visualSize = 32
    fontSize = Math.max(DEFAULT_FONT_SIZE, Math.round(visualSize / store.camera.scale))
    fontSize = Math.min(fontSize, 1000) // разумный предел
  }
  const dims = computeAdaptiveTextDimensions(text, fontSize)
  const w = dims.w
  const h = dims.h
  const pos = at ? { x: at.x - w / 2, y: at.y - h / 2 } : nextPositionImpl(store, w, h)
  return store.addItem({ kind: 'text', x: pos.x, y: pos.y, w, h, text, fontSize, name: 'text', sourceJobId }, { select: true })
}

export function autoFitTextImpl(store: CanvasStoreInternals, id: string): void {
  const item = store.getItem(id)
  if (!item || item.kind !== 'text' || !item.text) return
  const fontSize = item.fontSize ?? DEFAULT_FONT_SIZE
  const dims = computeAdaptiveTextDimensions(item.text, fontSize, item.w)
  store.updateItem(id, { w: dims.w, h: dims.h })
}

export async function placeResultImpl(
  store: CanvasStoreInternals,
  result: JobResult,
  name: string,
): Promise<void> {
  if (!result.url) {
    if (result.text) placeTextImpl(store, result.text)
    return
  }
  const mime = result.mime ?? 'image/jpeg'
  if (mime.startsWith('video/')) {
    const size =
      result.width && result.width > 0
        ? { width: result.width, height: result.height ?? 576 }
        : await probeVideoSize(result.url)
    placeMediaImpl(store, { kind: 'video', src: result.url, assetId: result.assetId, assetRevision: result.assetRevision, assetChecksum: result.assetChecksum, mime, name, naturalW: size.width, naturalH: size.height, prompt: `Macro: ${name}` })
  } else {
    // размеры читаем из файла (см. resolveJob) — не из ненадёжных серверных
    const size = await probeImageSize(result.url)
    placeMediaImpl(store, { kind: 'image', src: result.url, assetId: result.assetId, assetRevision: result.assetRevision, assetChecksum: result.assetChecksum, mime, name, naturalW: size.width, naturalH: size.height, prompt: `Macro: ${name}` })
  }
}

// версия из внешнего редактора встаёт рядом с исходной картинкой
export function placeImageNearImpl(
  store: CanvasStoreInternals,
  anchorId: string,
  image: { assetId?: string; assetRevision?: number; assetChecksum?: string; url: string; mime: string; width: number; height: number },
  name: string,
): string {
  const anchor = store.getItem(anchorId)
  const at = anchor ? { x: anchor.x + anchor.w + GAP, y: anchor.y } : undefined
  return placeMediaImpl(
    store,
    { kind: 'image', src: image.url, assetId: image.assetId, assetRevision: image.assetRevision, assetChecksum: image.assetChecksum, mime: image.mime, name, naturalW: image.width, naturalH: image.height },
    at,
  )
}

export function placeExternalEditImageImpl(
  store: CanvasStoreInternals,
  anchorId: string,
  // ⚠️ assetId — для командной доски: там надёжная ссылка одна, а src лишь
  // локальный адрес для показа. У личной доски его нет и быть не должно.
  image: { url: string; mime: string; width: number; height: number; assetId?: string; assetRevision?: number; assetChecksum?: string },
  name: string,
  sessionId: string,
): string {
  const anchor = store.getItem(anchorId)
  const at = anchor ? { x: anchor.x + anchor.w + GAP, y: anchor.y } : undefined
  return placeMediaImpl(
    store,
    {
      kind: 'image',
      src: image.url,
      assetId: image.assetId,
      assetRevision: image.assetRevision,
      assetChecksum: image.assetChecksum,
      mime: image.mime,
      name,
      naturalW: image.width,
      naturalH: image.height,
      externalEditSessionId: sessionId,
    },
    at,
  )
}

export function updateImageItemImpl(
  store: CanvasStoreInternals,
  id: string,
  image: { url: string; width: number; height: number; assetId?: string; assetRevision?: number; assetChecksum?: string },
): void {
  const item = store.getItem(id)
  if (!item) return
  const w = item.w || DISPLAY_WIDTH
  const h = Math.max(40, Math.round((w * image.height) / image.width))
  store.updateItem(id, {
    src: image.url,
    ...(image.assetId ? { assetId: image.assetId } : {}),
    ...(image.assetRevision !== undefined ? { assetRevision: image.assetRevision } : {}),
    ...(image.assetChecksum ? { assetChecksum: image.assetChecksum } : {}),
    w,
    h,
    naturalWidth: image.width,
    naturalHeight: image.height,
    crop: undefined,
  })
}

// добавить импортированный файл в точке (мировые координаты)
export function addImportedAtImpl(
  store: CanvasStoreInternals,
  file: { kind: 'image' | 'video'; src: string; mime: string; name: string; naturalW: number; naturalH: number },
  world: { x: number; y: number },
): string {
  const w = DISPLAY_WIDTH
  const h = Math.max(40, Math.round((DISPLAY_WIDTH * file.naturalH) / file.naturalW))
  return addImportedRectImpl(store, file, { x: world.x - w / 2, y: world.y - h / 2, w, h })
}

/** Куски, нарезанные из клипа, — рядом с оригиналом одним рядом.
 *
 * Оригинал НЕ трогаем: он оплачен, и подменять его результатом резки
 * значило бы терять исходник ради правки, которую можно было и не угадать.
 * Один шаг истории на весь ряд — Ctrl+Z убирает нарезку целиком. */
export function placeVideoPiecesImpl(
  store: CanvasStoreInternals,
  source: CanvasItem,
  pieces: ReadonlyArray<{
    url: string; mime: string; duration: number; width?: number; height?: number
    assetId?: string; assetRevision?: number; assetChecksum?: string
    name?: string; referenceIds?: string[]
  }>,
): string[] {
  if (pieces.length === 0 || store.taskChangeLocks > 0) return []
  store.capture()
  const gap = 24
  const created: string[] = []
  const sizes = pieces.map((piece) => {
    const ratio = piece.width && piece.height ? piece.width / piece.height : source.w / source.h
    const h = source.h
    const w = Math.max(40, h * ratio)
    return { w, h }
  })
  const totalW = sizes.reduce((sum, s, index) => sum + s.w + (index > 0 ? gap : 0), 0)
  const maxH = sizes.reduce((max, s) => Math.max(max, s.h), source.h)
  const rowX = source.x
  let rowY = source.y + source.h + gap
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const rowRect = { x: rowX, y: rowY, w: totalW, h: maxH }
    const hitItem = store.items.find((existing) => rectIntersects(rowRect, existing))
    const hitPending = store.pending.find((existing) => rectIntersects(rowRect, existing))
    const hit = hitItem ?? hitPending
    if (!hit) break
    rowY = hit.y + hit.h + gap
  }
  let x = rowX
  const y = rowY
  store.collectMutations(() => {
    for (const [index, piece] of pieces.entries()) {
      const { w, h } = sizes[index]!
      const id = store.addItem(
        {
          kind: 'video',
          x,
          y,
          w,
          h,
          src: piece.url,
          // adoptForBoard уже загрузил файл нарезки на сервер команды.
          // Без его identity синхронизация оставит клип только у автора.
          ...(piece.assetId ? { assetId: piece.assetId } : {}),
          ...(piece.assetRevision !== undefined ? { assetRevision: piece.assetRevision } : {}),
          ...(piece.assetChecksum ? { assetChecksum: piece.assetChecksum } : {}),
          mime: piece.mime,
          naturalWidth: piece.width,
          naturalHeight: piece.height,
          name: piece.name ?? `${source.name ?? 'clip'} — ${index + 1}`,
          referenceIds: piece.referenceIds ?? [source.id],
        },
        { select: false, captureHistory: false },
      )
      if (id) created.push(id)
      x += w + gap
    }
  })
  store.setSelection(created)
  return created
}

export function addImportedRectImpl(
  store: CanvasStoreInternals,
  file: {
    kind: 'image' | 'video' | 'audio'
    src: string
    mime: string
    name: string
    naturalW: number
    naturalH: number
    // только для звука: натуральных размеров у него нет, зато есть длительность
    duration?: number
    assetId?: string
    assetRevision?: number
    assetChecksum?: string
  },
  rect: { x: number; y: number; w: number; h: number },
  select = true,
  captureHistory = true,
): string {
  const base = {
    x: rect.x, y: rect.y, w: rect.w, h: rect.h,
    src: file.src, assetId: file.assetId, mime: file.mime, name: file.name,
    assetRevision: file.assetRevision,
    assetChecksum: file.assetChecksum,
  }
  if (file.kind === 'audio') {
    return store.addItem({ kind: 'audio', ...base, duration: file.duration }, { select, captureHistory })
  }
  return store.addItem(
    { kind: file.kind, ...base, naturalWidth: file.naturalW, naturalHeight: file.naturalH },
    { select, captureHistory },
  )
}
