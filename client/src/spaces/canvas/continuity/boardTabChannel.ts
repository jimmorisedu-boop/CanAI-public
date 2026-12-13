// Прямое сообщение между вкладками одного браузера.
//
// Замок (boardTabLease) отвечает на вопрос «кто сейчас на экране с доской», но
// ничего не знает о намерениях. Когда человек начинает работать в соседнем
// окне, рабочей вкладки мало известить, что её сменили: она должна успеть
// ДОПИСАТЬ сохранение прежде, чем новая перечитает доску, — иначе новая
// стартует со старым снимком, и её первая же запись уедет в конфликтную копию.
// Поэтому новая вкладка сначала просит: «уступи доску», — а замок получает
// лишь тогда, когда та дописала и отпустила его.
//
// Обратное сообщение — «доска у меня». Отметки сервера приходят раз в
// пятнадцать секунд, и всё это время уступившая вкладка считала бы доску
// ничьей и писала бы её второй рукой (поймано живым прогоном 11.12.2026:
// результат генерации записали обе вкладки). Той же новостью отвечает держатель
// на вопрос «у кого доска?»: без него открывшееся второе окно полсекунды ждало
// бы замка и всё это время выглядело рабочим.
//
// Канала может не быть (планшет по http, старый браузер, запрет настройки).
// Тогда вкладки узнают друг о друге только по отметкам сервера — как раньше,
// только медленнее.

export const BOARD_TAB_CHANNEL = 'canai-board-tabs'

/** «Уступи доску: человек перешёл ко мне». */
export interface BoardTabTakeMessage {
  type: 'take'
  project: string
  from: string
}

/** «Доска теперь у меня»: услышав это, уступившая сразу перестаёт писать. */
export interface BoardTabHeldMessage {
  type: 'held'
  project: string
  from: string
}

/** «У кого доска?»: спрашивает вкладка, которая только что открылась или показалась. */
export interface BoardTabAskMessage {
  type: 'ask'
  project: string
}

export type BoardTabMessage = BoardTabTakeMessage | BoardTabHeldMessage | BoardTabAskMessage

export interface BoardTabHandlers {
  /** Соседняя вкладка просит уступить доску; `from` — кто просит. */
  onTake(from: string): void
  /** Соседняя вкладка заняла доску. */
  onHeld?(from: string): void
  /** Соседняя вкладка спрашивает, у кого доска. */
  onAsk?(): void
}

export interface BoardTabChannel {
  /** Просить рабочую вкладку уступить доску; `from` — кто просит. */
  requestTake(from: string): void
  /** Сказать соседним вкладкам, что доска теперь у этой. */
  announceHeld(from: string): void
  /** Спросить соседние вкладки, не у них ли доска. */
  askWhoHolds(): void
  close(): void
}

export type BoardTabChannelFactory = (
  projectId: string,
  handlers: BoardTabHandlers,
) => BoardTabChannel | null

/** То немногое, что нужно от BroadcastChannel; в тестах подменяется. */
export interface TabChannelApi {
  postMessage(data: unknown): void
  close(): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

function browserChannel(name: string): TabChannelApi | null {
  return typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null
}

export function openBoardTabChannel(
  projectId: string,
  handlers: BoardTabHandlers,
  create: (name: string) => TabChannelApi | null = browserChannel,
): BoardTabChannel | null {
  let api: TabChannelApi | null
  try {
    api = create(BOARD_TAB_CHANNEL)
  } catch {
    // Канал запрещён настройками браузера: остаётся путь через сервер.
    api = null
  }
  if (!api || typeof api.postMessage !== 'function' || typeof api.addEventListener !== 'function') return null
  const live = api
  const post = (message: BoardTabMessage) => {
    try {
      live.postMessage(message)
    } catch {
      // Канал умер: у просящего есть запасной путь через сервер, а об
      // объявлении соседи узнают по отметкам.
    }
  }
  const listener = (event: { data: unknown }) => {
    const data = event.data as { type?: unknown; project?: unknown; from?: unknown } | null
    // Чужую доску и собственные сообщения не читаем: у каждой доски своя
    // передача, а BroadcastChannel не доставляет сообщение отправителю.
    if (!data || data.project !== projectId) return
    if (data.type === 'ask') {
      handlers.onAsk?.()
      return
    }
    if (typeof data.from !== 'string' || data.from.length === 0) return
    if (data.type === 'take') handlers.onTake(data.from)
    else if (data.type === 'held') handlers.onHeld?.(data.from)
  }
  live.addEventListener('message', listener)
  return {
    requestTake: (from) => {
      post({ type: 'take', project: projectId, from } satisfies BoardTabTakeMessage)
    },
    announceHeld: (from) => {
      post({ type: 'held', project: projectId, from } satisfies BoardTabHeldMessage)
    },
    askWhoHolds: () => {
      post({ type: 'ask', project: projectId } satisfies BoardTabAskMessage)
    },
    close: () => {
      try {
        live.removeEventListener('message', listener)
        live.close()
      } catch {
        // Уже закрыт.
      }
    },
  }
}
