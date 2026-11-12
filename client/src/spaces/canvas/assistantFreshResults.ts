import { isGifReference, itemToRef, type SelectionRef } from './konva/selection'
import type { CanvasItem } from './konva/types'

// Замечание к генерации бессмысленно без самой генерации: выделение на холсте
// после запуска обычно остаётся на референсах, и модель видела только записанный
// промпт (просьба владельца 02.11.2026). Поэтому к вопросу сами прикрепляются
// картинки, появившиеся на доске с прошлого вопроса этого диалога.
//
// ⚠️ Только картинки: ролик помощник видит одним кадром, а по первому кадру
// замечание к видео читать нельзя. GIF сервер команды не принимает.

export const MAX_FRESH_RESULTS = 4
const MAX_REMEMBERED = 400
const keyOf = (conversationId: string) => `canai-assistant-seen-results:${conversationId}`

type Seen = Pick<Storage, 'getItem' | 'setItem'>

function remembered(storage: Seen | null, conversationId: string): Set<string> | null {
  try {
    const parsed = JSON.parse(storage?.getItem(keyOf(conversationId)) ?? 'null') as unknown
    return Array.isArray(parsed) ? new Set(parsed.filter((id): id is string => typeof id === 'string')) : null
  } catch { return null }
}

export function browserSeenStorage(): Seen | null {
  try { return window.localStorage } catch { return null }
}

export interface FreshResults {
  refs: SelectionRef[]
  /** Только после принятого вопроса: сорвавшаяся отправка не должна терять результат. */
  commit(): void
}

export function freshResultsFor(input: {
  conversationId: string
  items: readonly CanvasItem[]
  /** Уже есть в этом вопросе или в прошлых сообщениях диалога. */
  attached: ReadonlySet<string>
  hasHistory: boolean
  requireAsset: boolean
  storage: Seen | null
}): FreshResults {
  const results = input.items.filter((item) => item.kind === 'image' && item.sourceJobId)
  const seen = remembered(input.storage, input.conversationId)
  // Запоминать начали после начала диалога: что новое, неизвестно, поэтому
  // берём один последний результат. В новом диалоге замечать ещё нечего.
  const candidates = seen ? results.filter((item) => !seen.has(item.id)) : input.hasHistory ? results.slice(-1) : []
  const refs = candidates
    .filter((item) => !input.attached.has(item.id))
    .flatMap((item) => {
      const ref = itemToRef(item)
      return ref && !isGifReference({ ...ref, mime: item.mime }) && (!input.requireAsset || ref.assetId) ? [ref] : []
    })
    .slice(-MAX_FRESH_RESULTS)
  return {
    refs,
    commit() {
      try {
        const ids = results.map((item) => item.id).slice(-MAX_REMEMBERED)
        input.storage?.setItem(keyOf(input.conversationId), JSON.stringify(ids))
      } catch { /* без памяти прикрепится один последний результат, и тот один раз */ }
    },
  }
}

/** Лишняя картинка не имеет права сорвать вопрос: выбранная модель может не
 *  принять столько референсов, и тогда вопрос уходит с тем, что выбрал человек. */
export function targetWithFreshResults<T>(
  prepared: SelectionRef[],
  fresh: readonly SelectionRef[],
  resolve: (refs: SelectionRef[]) => T,
): { refs: SelectionRef[]; target: T } {
  try {
    return { refs: prepared, target: resolve(prepared) }
  } catch (error) {
    if (!fresh.length) throw error
    const chosen = prepared.filter((ref) => !fresh.some((extra) => extra.shapeId === ref.shapeId))
    return { refs: chosen, target: resolve(chosen) }
  }
}
