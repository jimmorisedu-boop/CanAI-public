import { browserTabLocks, type TabLockApi } from './deviceIdentity'

// Кто из вкладок ЭТОГО браузера сейчас на экране с этой доской.
//
// Сервер судит о вкладках по плановым отметкам и потому неизбежно опаздывает.
// Спрятанная вкладка отпускает доску в тот же миг, когда видимая за неё
// берётся, но по сети две отметки приходят в произвольном порядке — и видимая
// получает ответ «доска у другой вкладки», хотя той уже нет на экране
// (замерено на настоящем коде 11.12.2026: карточка висела 15 секунд). А
// вкладка, закрывшаяся без прощания, числится держателем ещё сорок пять.
//
// Внутри одного браузера есть свидетель точнее — замок Web Locks. Его держит
// вкладка, которая ВИДИМА и открыла эту доску; спряталась — отпустила.
// Закрывшаяся или упавшая вкладка отпускает его сама, в тот же миг. Поэтому
// соседней вкладке не надо верить серверу на слово: замок свободен — значит,
// на экране с этой доской в этом браузере никого, кроме неё.
//
// Замок ничего не знает про планшет и второй браузер: для них по-прежнему
// единственный судья — сервер.

export const BOARD_LEASE_PREFIX = 'canai-board:'

// Столько ждём замок, занятый соседней вкладкой. Отпускают его в тот же миг,
// когда соседняя вкладка прячется, и ответ приходит за миллисекунды — полсекунды
// хватает с запасом даже на занятую вкладку. Не дождались: она и правда на
// экране, и ждать дальше незачем. Сама просьба при этом остаётся в очереди.
export const BOARD_LEASE_WAIT_MS = 500

export interface BoardLeaseHooks {
  /** Замок у этой вкладки — сразу или позже, когда соседняя его отпустит. */
  onGranted(): void
  /** Прошло BOARD_LEASE_WAIT_MS, а замок всё ещё у соседней вкладки. */
  onTimeout(): void
  /** Замков в этом браузере нет: вкладка живёт по отметкам, как раньше. */
  onUnavailable(): void
}

export interface BoardLeaseWatch {
  /** Перестать ждать и отдать замок, если он уже у нас. */
  cancel(): void
}

export interface BoardLeaseDeps {
  /** null — замков заведомо нет. */
  locks?: TabLockApi | null
  waitMs?: number
  schedule?(callback: () => void, delayMs: number): unknown
  unschedule?(timer: unknown): void
}

export function watchBoardLease(
  projectId: string,
  hooks: BoardLeaseHooks,
  deps: BoardLeaseDeps = {},
): BoardLeaseWatch {
  const locks = deps.locks === undefined ? browserTabLocks() : deps.locks
  if (!locks) {
    hooks.onUnavailable()
    return { cancel: () => {} }
  }
  const waitMs = deps.waitMs ?? BOARD_LEASE_WAIT_MS
  // Глобальные таймеры, а не window.*: модуль исполняется и вне браузера.
  const schedule = deps.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs))
  const unschedule = deps.unschedule ?? ((timer) => clearTimeout(timer as NodeJS.Timeout | number))

  let cancelled = false
  // Замок у нас: этот вызов его отпускает.
  let release: (() => void) | null = null
  const giveUp = new AbortController()

  // Таймер жив, пока вопрос открыт: получил замок, отказался ждать или замков
  // не оказалось — «не дождался» уже никого не касается.
  let timer: unknown
  const closeTimer = () => {
    unschedule(timer)
    timer = null
  }
  timer = schedule(() => {
    timer = null
    if (cancelled || release) return
    hooks.onTimeout()
  }, waitMs)

  // Замок держится, пока не исполнится обещание из обратного вызова: отдали
  // его — обещание исполнилось. Отменённую просьбу браузер отклоняет сам.
  try {
    void locks.request(`${BOARD_LEASE_PREFIX}${projectId}`, { signal: giveUp.signal }, () => {
      if (cancelled) return undefined
      closeTimer()
      return new Promise<void>((resolve) => {
        release = resolve
        hooks.onGranted()
      })
    }).catch(() => {
      // Отказ в замке (замки запрещены настройкой) приравниваем к их
      // отсутствию: вкладка не должна остаться без руля из-за замка.
      if (cancelled) return
      closeTimer()
      hooks.onUnavailable()
    })
  } catch {
    closeTimer()
    hooks.onUnavailable()
  }

  return {
    cancel: () => {
      if (cancelled) return
      cancelled = true
      closeTimer()
      giveUp.abort()
      release?.()
    },
  }
}
