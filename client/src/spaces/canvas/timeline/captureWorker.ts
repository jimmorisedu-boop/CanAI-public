// Рабочий захвата кадра для очереди (FrameCaptureQueue). Здесь — весь
// browser-specific код: frameBlob (декодер), upload и постановка готового кадра
// на холст с записью provenance (CanvasItem.timelineCapture). Сам менеджмент
// фаз/дедупа — в frameCaptureQueue.ts (чистый, тестируемый).

import { frameBlob, type VideoFrame } from '../konva/videoFrameReader'
import { captureFrameToCanvas } from '../konva/videoFrameCapture'
import type { CanvasStore } from '../konva/canvasStore'
import type { CanvasItem } from '../konva/types'
import type { CanvasMediaUploader } from '../konva/cropApply'
import type { CaptureRunContext, FrameCaptureWork } from './frameCaptureQueue'

export interface FrameCacheEntry {
  get(): VideoFrame | undefined
  set(frame: VideoFrame): void
  clear(): void
}

export function makeFrameCaptureWork(
  store: CanvasStore,
  source: CanvasItem,
  opts: {
    video?: HTMLVideoElement | null
    upload: CanvasMediaUploader
    board?: string
    /** Кеш декодированного кадра на время повторных попыток загрузки. */
    frameCache?: FrameCacheEntry
    /** Декодер кадра. По умолчанию настоящий; подмена нужна проверке без DOM. */
    decode?: (
      src: string,
      time: number,
      options: { video?: HTMLVideoElement | null; timeoutMs?: number; signal?: AbortSignal },
    ) => Promise<VideoFrame>
  },
): FrameCaptureWork {
  const decode = opts.decode ?? frameBlob
  return async (ctx: CaptureRunContext): Promise<{ itemId?: string; url?: string; assetId?: string }> => {
    const src = source.src
    if (!src) throw new Error('Clip has no file')
    let frame = opts.frameCache?.get()
    if (frame) {
      ctx.emitPhase('encoding')
    } else {
      ctx.emitPhase('seeking')
      // ✂️ Снимок — в отдельном декодере, чтобы не дёргать картинку под курсором.
      // Время передаём ЗАМОРОЖЕННОЕ: живой currentTime после seek уже уехал.
      frame = await decode(src, ctx.frozenTime, {
        video: opts.video,
        timeoutMs: 15_000,
        signal: ctx.signal,
      })
      if (ctx.signal.aborted) {
        opts.frameCache?.clear()
        throw abortError()
      }
      opts.frameCache?.set(frame)
      ctx.emitPhase('encoding')
    }
    const name = `frame${ctx.frozenTime.toFixed(2)} s.png`
    ctx.emitPhase('uploading')
    let id: string | null
    try {
      id = await captureFrameToCanvas(
        store,
        source,
        async () => ({ blob: frame.blob, width: frame.width, height: frame.height, name }),
        opts.upload,
        ctx.signal,
      )
    } catch (error) {
      if (ctx.signal.aborted) opts.frameCache?.clear()
      throw error
    }
    opts.frameCache?.clear()
    if (ctx.signal.aborted) throw abortError()
    const created = id ? store.getItem(id) : undefined
    if (id) {
      // Происхождение кадра — в metadata объекта (раздел 11 ТЗ). Свойство
      // обычное, поэтому проходит через обычный item-mutation/serialization.
      store.updateItem(id, {
        timelineCapture: {
          originBoard: opts.board,
          originItemId: source.id,
          originAssetId: source.assetId,
          originAssetRevision: source.assetRevision,
          originChecksum: source.assetChecksum,
          time: ctx.frozenTime,
          resultItemId: id,
          ...(created?.assetId ? { resultAssetId: created.assetId } : {}),
          createdAt: Date.now(),
        },
      }, false)
    }
    // ⚠️ Адрес обязан доехать до очереди: полка рисует по нему миниатюру, а
    // «Скачать» и клавиша D берут файл из записи (`resultUrl`). Раньше
    // возвращался один itemId — у готового кадра спиннер крутился вечно, а
    // скачать его было нельзя. Берём `src` созданного объекта: это тот же
    // адрес, что на доске.
    return {
      itemId: id ?? undefined,
      url: created?.src,
      ...(created?.assetId ? { assetId: created.assetId } : {}),
    }
  }
}

function abortError(): Error {
  const error = new Error('Frame capture canceled')
  error.name = 'AbortError'
  return error
}