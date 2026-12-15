// @ts-expect-error Тест запускается через tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import test from 'node:test'
import type { BoardHolder } from '../../../types'
import type { BoardTabChannelFactory, BoardTabHandlers } from './boardTabChannel'
import type { BoardLeaseHooks } from './boardTabLease'
import {
  RELEASE_WAIT_MS,
  SILENT_HOLDER_MS,
  STALE_AFTER_MS,
  TAKE_WAIT_MS,
  startBoardOwnership,
  type BoardLeaseFactory,
  type BoardOwnership,
} from './boardOwnership'

// Правило, ради которого всё и написано: доску держит то устройство, на
// которое человек смотрит. Здесь проверяется именно оно.

function holder(clientId: string, device: string): BoardHolder {
  return { clientId, device, since: 1, lastSeen: 1 }
}

interface Answer {
  holder: BoardHolder | null
  mine: boolean
}

type ReleaseReason = 'hidden' | 'taken'

interface HarnessExtra {
  /** Ответ на отметку; позволяет задержать его «в сети». */
  answer?(kind: string, visible: boolean, claimFree: boolean, index: number): Answer | Promise<Answer>
  lease?: BoardLeaseFactory | null
  sameBrowser?(owner: string): boolean
  now?(): number
  channel?: BoardTabChannelFactory | null
  beforeRelease?(reason: ReleaseReason): Promise<unknown>
  sleep?(ms: number): Promise<void>
  /** Кто эта вкладка; по умолчанию — безымянная. Обещание — как в настоящем браузере. */
  owner?(): string | Promise<string>
}

function harness(answers: Answer[], extra: HarnessExtra = {}) {
  const calls: Array<{ action: string; visible: boolean; claimFree: boolean }> = []
  let visible = true
  let tick: (() => void) | null = null
  let onVisibility: (() => void) | null = null
  const states: BoardOwnership[] = []
  let index = 0

  const session = startBoardOwnership('доска', (state) => states.push(state), {
    action: async (_project: string, _clientId: string, _device: string, action: string, visible = true, claimFree = true) => {
      calls.push({ action, visible, claimFree })
      const at = index
      index += 1
      if (extra.answer) return extra.answer(action, visible, claimFree, at)
      const answer = answers[Math.min(at, answers.length - 1)]
      return answer
    },
    schedule: (callback: () => void) => {
      tick = callback
      return 1
    },
    unschedule: () => {},
    isVisible: () => visible,
    // Имя вкладки здесь ни при чём — его проверяет свой тест ниже.
    owner: () => 'me',
    // Замки и канал вкладок здесь тоже ни при чём: это поведение без замков
    // (планшет по http); с замками — свой набор ниже. Настоящий канал в Node
    // держал бы процесс открытым, его открывают только подменным.
    lease: null,
    channel: null,
    subscribeVisibility: (callback: () => void) => {
      onVisibility = callback
      return () => {
        onVisibility = null
      }
    },
    ...extra,
  })

  return {
    session,
    calls,
    states,
    setVisible(next: boolean) {
      visible = next
      onVisibility?.()
    },
    tick() {
      tick?.()
    },
  }
}

test('открытая доска занимается сразу', async () => {
  const h = harness([{ holder: holder('me', 'Windows'), mine: true }])
  await Promise.resolve()
  assert.deepEqual(h.calls.map((call) => call.action), ['heartbeat'])
  assert.equal(h.states[0]?.status, 'mine')
})

test('спрятанная вкладка перестаёт держать доску, но продолжает отмечаться', async () => {
  // Две вещи сразу. Ради первой всё и затевалось: отложил компьютер, взял
  // планшет — перехватывать ничего не надо. Вторая не менее важна: доска у
  // спрятанной вкладки ОТКРЫТА, она по-прежнему сохраняет холст, и серверная
  // доставка не должна писать под ней.
  const h = harness([{ holder: holder('me', 'Windows'), mine: true }])
  await Promise.resolve()
  h.setVisible(false)
  await Promise.resolve()
  h.tick()
  await Promise.resolve()
  assert.deepEqual(h.calls.map((call) => call.action), ['heartbeat', 'heartbeat', 'heartbeat'])
  assert.deepEqual(h.calls.map((call) => call.visible), [true, false, false])
})

test('уходя, клиент отпускает доску даже если не держал её', async () => {
  // Иначе сервер считал бы доску открытой ещё три минуты после закрытия
  // вкладки — и всё это время не ставил бы на неё результаты.
  const h = harness([{ holder: holder('other', 'iPad'), mine: false }])
  await Promise.resolve()
  h.session.stop()
  await Promise.resolve()
  assert.equal(h.calls.at(-1)?.action, 'release')
})

test('чужое владение доезжает до подписчика ровно один раз', async () => {
  const h = harness([{ holder: holder('ipad', 'iPad'), mine: false }])
  await Promise.resolve()
  h.tick()
  await Promise.resolve()
  h.tick()
  await Promise.resolve()
  assert.deepEqual(h.states.map((state) => state.status), ['other'])
})

test('сетевая ошибка не выбивает из-за руля', async () => {
  // Уводить человека в режим просмотра из-за моргнувшей сети — худшее, что
  // тут можно сделать: работа продолжается, а сохранять её уже некому.
  const states: BoardOwnership[] = []
  let calls = 0
  const session = startBoardOwnership('доска', (state) => states.push(state), {
    action: async () => {
      calls += 1
      if (calls === 1) return { holder: holder('me', 'Windows'), mine: true }
      throw new Error('сеть недоступна')
    },
    schedule: () => 1,
    unschedule: () => {},
    isVisible: () => true,
    subscribeVisibility: () => () => {},
    owner: () => 'me',
    lease: null,
  })
  await Promise.resolve()
  await session.ping().catch(() => {})
  assert.deepEqual(states.map((state) => state.status), ['mine'])
  session.stop()
})

test('перехват возвращает доску себе', async () => {
  const h = harness([
    { holder: holder('ipad', 'iPad'), mine: false },
    { holder: holder('me', 'Windows'), mine: true },
  ])
  await Promise.resolve()
  const after = await h.session.claim()
  assert.equal(after.status, 'mine')
  assert.equal(h.calls.at(-1)?.action, 'claim')
})

test('проспавший клиент узнаёт, что его снимок устарел', async () => {
  // Ноутбук уснул, вкладку заморозили — сервер за это время посчитал доску
  // ничьей и мог сам поставить на неё результат. Дописывать доску по памяти
  // после такого нельзя: там уже не то, что мы помним.
  let clock = 1000
  const states: BoardOwnership[] = []
  let tick: (() => void) | null = null
  startBoardOwnership('доска', (state) => states.push(state), {
    action: async () => ({ holder: holder('me', 'Windows'), mine: true }),
    schedule: (callback: () => void) => {
      tick = callback
      return 1
    },
    unschedule: () => {},
    isVisible: () => true,
    subscribeVisibility: () => () => {},
    now: () => clock,
    owner: () => 'me',
    lease: null,
  })
  await Promise.resolve()
  clock += STALE_AFTER_MS + 1
  tick?.()
  await Promise.resolve()
  assert.equal(states.at(-1)?.status, 'stale')
})

test('вторая вкладка не выдаётся за другое устройство', async () => {
  const { boardHandoffTitle } = await import('./BoardHandoffState')
  // Сказать «доска на устройстве Windows» человеку, который сидит за этим же
  // Windows, значит отправить его искать несуществующий второй компьютер.
  assert.equal(boardHandoffTitle('Windows', true), 'Board is open in another tab')
  assert.match(boardHandoffTitle('iPad', false), /device “iPad”/)
})

test('отмечается под ПРОВЕРЕННЫМ именем вкладки и не раньше', async () => {
  // Вкладка, открытая из этой, получает копию sessionStorage — а с ним и чужое
  // имя. Отметка под ним и делала две вкладки одним держателем доски.
  let resolveOwner: (id: string) => void = () => {}
  const owner = new Promise<string>((resolve) => {
    resolveOwner = resolve
  })
  const seen: string[] = []
  const session = startBoardOwnership('доска', () => {}, {
    action: async (_project: string, clientId: string) => {
      seen.push(clientId)
      return { holder: holder(clientId, 'Windows'), mine: true }
    },
    schedule: () => 1,
    unschedule: () => {},
    isVisible: () => true,
    subscribeVisibility: () => () => {},
    owner: () => owner,
    lease: null,
  })
  await Promise.resolve()
  assert.deepEqual(seen, [], 'до проверки имени отмечаться нельзя')
  resolveOwner('устройство~проверенная-вкладка')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(seen, ['устройство~проверенная-вкладка'])
  session.stop()
})

test('BoardHandoffState treats same-PC local holder as another tab even with foreign clientId', async () => {
  const React = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { BoardHandoffState } = await import('./BoardHandoffState')

  const localOtherBrowserHtml = renderToStaticMarkup(
    React.createElement(BoardHandoffState, {
      holder: {
        clientId: 'foreign-browser-profile~tab-1234',
        device: 'Windows',
        since: Date.now(),
        lastSeen: Date.now(),
        local: true,
      },
      returning: false,
      onReturn: () => {},
    }),
  )
  assert.match(localOtherBrowserHtml, /Board is open in another tab/)
  assert.doesNotMatch(localOtherBrowserHtml, /on device “Windows”/)

  const remoteTabletHtml = renderToStaticMarkup(
    React.createElement(BoardHandoffState, {
      holder: {
        clientId: 'ipad-client-1234~tab-5678',
        device: 'iPad',
        since: Date.now(),
        lastSeen: Date.now(),
        local: false,
      },
      returning: false,
      onReturn: () => {},
    }),
  )
  assert.match(remoteTabletHtml, /The board is currently on device “iPad”/)
})

// ─── Замок доски среди вкладок одного браузера ───
//
// «браузер~эта-вкладка» — та, что проверяем; «браузер~соседняя-вкладка» —
// вторая вкладка или окно того же браузера; «ipad~вкладка» — планшет.

const ME = holder('браузер~эта-вкладка', 'Windows')
const SIBLING = holder('браузер~соседняя-вкладка', 'Windows')
const TABLET = holder('ipad~вкладка', 'iPad')
const NOBODY: Answer = { holder: null, mine: false }
const sameBrowser = (owner: string) => owner.startsWith('браузер~')

async function settle(times = 12) {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

// Подмена замка: тест сам говорит, когда замок достался и когда не дождались.
function fakeLease() {
  const watches: Array<{ hooks: BoardLeaseHooks; cancelled: boolean }> = []
  const factory: BoardLeaseFactory = (_board: string, hooks: BoardLeaseHooks) => {
    const entry = { hooks, cancelled: false }
    watches.push(entry)
    return {
      cancel: () => {
        entry.cancelled = true
      },
    }
  }
  const latest = () => watches.at(-1)!
  return {
    factory,
    watches,
    granted: () => latest().hooks.onGranted(),
    timedOut: () => latest().hooks.onTimeout(),
  }
}

/** Что ушло на сервер: действие, видимость, занимать ли свободную доску. */
function sent(h: ReturnType<typeof harness>) {
  return h.calls.map((call) => [call.action, call.visible, call.claimFree])
}

function statuses(h: ReturnType<typeof harness>) {
  return h.states.map((state) => state.status)
}

test('пока замок не решён, человека не тревожат и серверу не верят', async () => {
  // Вкладка только стала видимой. Замок достаётся за миллисекунды — но пока
  // он не наш, ни карточки, ни отметки: ответ сервера в этот миг устаревает.
  const lease = fakeLease()
  const h = harness([NOBODY], { lease: lease.factory, sameBrowser })
  await settle()
  assert.deepEqual(sent(h), [])
  assert.deepEqual(statuses(h), [])
})

test('соседняя вкладка спряталась: устаревшее «доска не твоя» не показывают, доску забирают сами', async () => {
  // Та самая гонка переключения вкладок: сервер ещё помнит прежнюю вкладку
  // держателем, хотя она уже отпустила замок. Раньше здесь висела карточка
  // до пятнадцати секунд.
  const lease = fakeLease()
  const h = harness([{ holder: SIBLING, mine: false }, { holder: ME, mine: true }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.granted()
  await settle()
  assert.deepEqual(sent(h), [['heartbeat', true, true], ['claim', true, true]])
  assert.deepEqual(statuses(h), ['mine'], 'карточка не появилась вовсе')
})

test('вкладка закрылась без прощания: свободный замок значит, что её нет', async () => {
  // Сервер помнит такую вкладку держателем ещё сорок пять секунд — их больше
  // не ждут.
  const lease = fakeLease()
  const h = harness([{ holder: SIBLING, mine: false }, { holder: ME, mine: true }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.granted()
  await settle()
  assert.deepEqual(statuses(h), ['mine'])
})

test('два окна рядом: соседняя вкладка и правда на экране — карточка честная', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: SIBLING, mine: false }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.timedOut()
  await settle()
  assert.deepEqual(sent(h), [['heartbeat', true, false]], 'отмечается, но свободную доску не занимает')
  assert.deepEqual(statuses(h), ['other'])
  h.tick()
  await settle()
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat', 'heartbeat'], 'не перехватывает')
  assert.deepEqual(statuses(h), ['other'])
})

test('соседнее окно свернули или закрыли — доска возвращается сама, без кнопки', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: SIBLING, mine: false }, { holder: ME, mine: true }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.timedOut()
  await settle()
  assert.deepEqual(statuses(h), ['other'])
  // Замок ждал в очереди и достался, как только соседняя вкладка его отдала.
  lease.granted()
  await settle()
  assert.deepEqual(statuses(h), ['other', 'mine'])
})

test('замок наш, а доска на планшете: планшет не перехватывают', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: TABLET, mine: false }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.granted()
  await settle()
  h.tick()
  await settle()
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat', 'heartbeat'])
  assert.deepEqual(statuses(h), ['other'])
})

test('в соседней вкладке нажали «Вернуть сюда» — уступаем и доску, и замок', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: ME, mine: true }, { holder: SIBLING, mine: false }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.granted()
  await settle()
  assert.deepEqual(statuses(h), ['mine'])
  h.tick()
  await settle()
  assert.deepEqual(statuses(h), ['mine', 'other'])
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat', 'heartbeat'], 'не отбирает обратно')
  assert.equal(lease.watches[0].cancelled, true, 'замок отдан')
  assert.equal(lease.watches.length, 2, 'и встал в очередь за ним')
})

test('доску, взятую без замка, свои не отбирают молча', async () => {
  // «Вернуть сюда» в этой вкладке: доску взяли без замка (соседняя отдаст его,
  // когда узнает). Пока сервер подтверждает «твоя», карточки не появляется.
  const lease = fakeLease()
  const h = harness([{ holder: SIBLING, mine: false }, { holder: ME, mine: true }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.timedOut()
  await settle()
  await h.session.claim()
  await settle()
  assert.deepEqual(statuses(h), ['other', 'mine'])
  h.tick()
  await settle()
  assert.deepEqual(statuses(h), ['other', 'mine'])
})

test('спрятанная вкладка отпускает замок тем же мгновением', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: ME, mine: true }, NOBODY], { lease: lease.factory, sameBrowser })
  await settle()
  lease.granted()
  await settle()
  h.setVisible(false)
  await settle()
  assert.equal(lease.watches[0].cancelled, true)
  assert.deepEqual(sent(h).at(-1), ['heartbeat', false, true])
  h.tick()
  await settle()
  assert.equal(lease.watches.length, 1, 'спрятанная за замком не стоит')
})

test('уходя, вкладка отдаёт замок', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: ME, mine: true }], { lease: lease.factory, sameBrowser })
  await settle()
  lease.granted()
  await settle()
  h.session.stop()
  await settle()
  assert.equal(lease.watches[0].cancelled, true)
  assert.equal(h.calls.at(-1)?.action, 'release')
})

test('замки отказали — вкладка живёт по отметкам, как раньше', async () => {
  const refusing: BoardLeaseFactory = (_board, hooks) => {
    hooks.onUnavailable()
    return { cancel: () => {} }
  }
  const h = harness([{ holder: SIBLING, mine: false }], { lease: refusing, sameBrowser })
  await settle()
  assert.deepEqual(sent(h), [['heartbeat', true, true]], 'отметка уходит ровно одна')
  assert.deepEqual(statuses(h), ['other'])
})

test('опоздавший ответ прежней отметки ничего не решает', async () => {
  // Вкладка спросила сервер и сразу спряталась. Ответ «доска на планшете»
  // приедет уже после того, как она отпустила замок, — он устарел.
  const lease = fakeLease()
  let deliver!: (answer: Answer) => void
  const stuck = new Promise<Answer>((resolve) => { deliver = resolve })
  const h = harness([], {
    lease: lease.factory,
    sameBrowser,
    answer: (_kind, _visible, _claimFree, index) => (index === 0 ? stuck : NOBODY),
  })
  await settle()
  lease.granted()
  h.setVisible(false)
  await settle()
  deliver({ holder: TABLET, mine: false })
  await settle()
  assert.deepEqual(statuses(h), [])
  assert.deepEqual(sent(h).map((call) => call[1]), [true, false])
})

test('вкладка с замком зависла: доску берут, когда сервер забывает её держателя', async () => {
  const lease = fakeLease()
  let clock = 1000
  const h = harness([], {
    lease: lease.factory,
    sameBrowser,
    now: () => clock,
    // На отметки отвечают лишь «свободна»; доску отдаёт только перехват.
    answer: (kind) => (kind === 'claim' ? { holder: ME, mine: true } : NOBODY),
  })
  await settle()
  lease.timedOut()
  await settle()
  assert.deepEqual(statuses(h), [], 'доска свободна — карточки нет')
  clock += SILENT_HOLDER_MS - 1000
  h.tick()
  await settle()
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat', 'heartbeat'], 'срок держателя ещё не вышел')
  clock += 2000
  h.tick()
  await settle()
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat', 'heartbeat', 'heartbeat', 'claim'])
  assert.deepEqual(statuses(h), ['mine'])
})

test('свой компьютер узнают и по имени браузера, и по отметке сервера', async () => {
  const { isSameComputer } = await import('./BoardHandoffState')
  const { clientId } = await import('./deviceIdentity')
  // Вкладка этого браузера.
  assert.equal(isSameComputer({ clientId: `${clientId()}~соседняя-вкладка` }), true)
  // Другой браузер на этом же компьютере: имя чужое, но сервер видел, что
  // запрос пришёл с этого компьютера.
  assert.equal(isSameComputer({ clientId: 'другой-браузер~вкладка', local: true }), true)
  // Планшет по сети.
  assert.equal(isSameComputer({ clientId: 'ipad-клиент~вкладка', local: false }), false)
  assert.equal(isSameComputer({ clientId: 'ipad-клиент~вкладка' }), false)
})

// ─── Передача доски по просьбе: «уступи, я здесь работаю» ───

const A_TAB = 'браузер~вкладка-A'
const B_TAB = 'браузер~вкладка-B'

// Подмена канала между вкладками: все вкладки одного «браузера» слышат друг друга.
function fakeTabBus() {
  const tabs: Array<{ handlers: BoardTabHandlers; closed: boolean }> = []
  const asked: string[] = []
  const held: string[] = []
  const questions: number[] = []
  const factory: BoardTabChannelFactory = (_board, handlers) => {
    const tab = { handlers, closed: false }
    tabs.push(tab)
    return {
      requestTake: (from) => {
        asked.push(from)
        for (const other of tabs) if (other !== tab && !other.closed) other.handlers.onTake(from)
      },
      announceHeld: (from) => {
        held.push(from)
        for (const other of tabs) if (other !== tab && !other.closed) other.handlers.onHeld?.(from)
      },
      askWhoHolds: () => {
        questions.push(tabs.length)
        for (const other of tabs) if (other !== tab && !other.closed) other.handlers.onAsk?.()
      },
      close: () => {
        tab.closed = true
      },
    }
  }
  return { factory, asked, held, questions }
}

// Таймеры по руке: тест сам «проживает» срок, когда ему нужно.
function fakeClock() {
  const waits: Array<{ ms: number; resolve(): void }> = []
  const sleep = (ms: number) => new Promise<void>((resolve) => { waits.push({ ms, resolve }) })
  return {
    sleep,
    /** Наступил ожидаемый срок длиной `ms`. */
    async pass(ms: number) {
      const index = waits.findIndex((wait) => wait.ms === ms)
      assert.ok(index >= 0, `таймер на ${ms} мс не был заведён`)
      waits.splice(index, 1)[0].resolve()
      await settle()
    },
  }
}

test('соседняя вкладка просит уступить: дописывают сохранение и лишь потом отдают замок', async () => {
  // Два окна рядом. В одном человек работает, во втором нажал «Работать здесь».
  const lease = fakeLease()
  const bus = fakeTabBus()
  const flushed: ReleaseReason[] = []
  let finishFlush!: () => void
  const flush = new Promise<void>((resolve) => { finishFlush = resolve })
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
    beforeRelease: async (reason) => {
      flushed.push(reason)
      await flush
    },
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  assert.deepEqual(statuses(a), ['mine'])

  // Сервер для второй вкладки всё ещё помнит первой, пока та не уступила.
  const b = harness([], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
    answer: (kind) => (kind === 'claim'
      ? { holder: holder(B_TAB, 'Windows'), mine: true }
      : { holder: holder(A_TAB, 'Windows'), mine: false }),
  })
  await settle()
  // Второе окно спросило, у кого доска, и узнало это сразу — без ожидания замка.
  assert.deepEqual(bus.held, [A_TAB, A_TAB], 'рабочая вкладка ответила на вопрос')
  assert.deepEqual(statuses(b), ['other'], 'второе окно пока только смотрит')
  lease.watches[1].hooks.onTimeout()
  await settle()
  assert.deepEqual(statuses(b), ['other', 'other'], 'замок не достался — то же самое пересказали ещё раз')

  const taking = b.session.take()
  await settle()
  assert.deepEqual(bus.asked, [B_TAB], 'просьба ушла рабочей вкладке')
  assert.deepEqual(flushed, ['taken'], 'рабочая вкладка начала дописывать')
  assert.deepEqual(statuses(a), ['mine', 'other'], 'и сразу объявила, что больше не за рулём')
  assert.equal(lease.watches[0].cancelled, false, 'но замок ещё у неё, пока пишется сохранение')

  finishFlush()
  await settle()
  assert.equal(lease.watches[0].cancelled, true, 'дописала — отдала замок')
  assert.equal(lease.watches.length, 3, 'и встала за ним в очередь')

  // Замок достался просящей — ровно теперь ей можно перечитывать доску.
  lease.watches[1].hooks.onGranted()
  await settle()
  assert.equal((await taking).status, 'mine')
  assert.deepEqual(sent(b).map((call) => call[0]), ['heartbeat', 'heartbeat', 'claim'])
  assert.deepEqual(statuses(b), ['other', 'other', 'mine'])
  assert.deepEqual(bus.held, [A_TAB, A_TAB, B_TAB], 'каждая занявшая доску объявила об этом')
})

test('открывшаяся второй вкладка спрашивает, у кого доска, и не ждёт замка', async () => {
  // Два окна рядом. Без вопроса новичок полсекунды ждал бы замка — и всё это
  // время выглядел бы рабочим, в котором ничего не сохраняется.
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  const b = harness([{ holder: holder(A_TAB, 'Windows'), mine: false }], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  assert.deepEqual(bus.questions, [1, 2], 'спросил, едва открылась, — не дожидаясь решения по замку')
  assert.deepEqual(statuses(b), ['other'], 'и услышал ответ в тот же миг')
  const learned = b.states.at(-1)
  assert.equal(learned?.status === 'other' && learned.holder.clientId, A_TAB)
  assert.deepEqual(sent(b), [], 'сервер для этого не понадобился')
})

test('спрятанная вкладка на вопрос «у кого доска» не отвечает — доску забирают молча', async () => {
  // Обычное переключение вкладок: прежняя спряталась и доску отдала.
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }, NOBODY], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  a.setVisible(false)
  await settle()
  const b = harness([{ holder: holder(B_TAB, 'Windows'), mine: true }], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  assert.deepEqual(bus.questions, [1, 2], 'вторая вкладка спросила — как и всякая, что открылась')
  assert.deepEqual(bus.held, [A_TAB], 'вопрос ушёл в пустоту: прежней вкладки на экране нет')
  assert.deepEqual(statuses(b), [], 'никакой карточки')
  lease.watches[1].hooks.onGranted()
  await settle()
  assert.deepEqual(statuses(b), ['mine'])
})

test('вкладка, ещё не узнавшая своё имя, всё равно спрашивает, у кого доска, — и слышит ответ', async () => {
  // В настоящем браузере имя вкладки проверяет отдельный замок, и оно приходит
  // через несколько миллисекунд. Ждать его нельзя: второе окно открывается
  // сейчас (поймано живым прогоном 11.12.2026 — вопрос молча не отправлялся,
  // и второе окно полсекунды выглядело рабочим).
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  let name!: (id: string) => void
  const b = harness([{ holder: holder(A_TAB, 'Windows'), mine: false }], {
    owner: () => new Promise<string>((resolve) => { name = resolve }),
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  let decided = false
  void b.session.decided.then(() => { decided = true })
  await settle()
  assert.deepEqual(bus.questions, [1, 2], 'спросил, не дожидаясь имени')
  assert.deepEqual(statuses(b), ['other'], 'и ответ услышал — тоже не дожидаясь')
  assert.equal(decided, true, 'слово соседней вкладки — уже решение')
  assert.deepEqual(sent(b), [], 'а отмечаться можно только с проверенным именем')
  name(B_TAB)
  await settle()
  assert.deepEqual(sent(b), [], 'имя пришло, но замок не наш — отмечаться рано')
})

test('первое решение узнают те, кто его ждёт: замок наш — сразу, не дожидаясь сервера', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: ME, mine: true }], { owner: () => ME.clientId, lease: lease.factory, sameBrowser })
  let decided = false
  void h.session.decided.then(() => { decided = true })
  await settle()
  assert.equal(decided, false, 'пока замок не решён, решения нет')
  lease.granted()
  await settle()
  assert.equal(decided, true, 'замок наш — решение принято')
})

test('первое решение узнают те, кто его ждёт: замок занят, замков нет, сказала только сеть', async () => {
  const busy = fakeLease()
  const waiting = harness([NOBODY], { lease: busy.factory, sameBrowser })
  let decided = false
  void waiting.session.decided.then(() => { decided = true })
  await settle()
  assert.equal(decided, false)
  busy.timedOut()
  await settle()
  assert.equal(decided, true, 'замок занят: это окно пока только смотрит')

  const broken: BoardLeaseFactory = (_board, hooks) => {
    hooks.onUnavailable()
    return { cancel: () => {} }
  }
  let plain = false
  void harness([{ holder: ME, mine: true }], { lease: broken, sameBrowser }).session.decided.then(() => { plain = true })
  await settle()
  assert.equal(plain, true, 'замков нет: решает сервер, ждать нечего')

  let byServer = false
  void harness([NOBODY]).session.decided.then(() => { byServer = true })
  await settle()
  assert.equal(byServer, true, 'ответ сервера — тоже решение, даже «ничьей»')
})

test('без канала при занятом замке первое решение ждёт ответа сервера или ошибки сети', async () => {
  const lease = fakeLease()
  let reply!: (answer: Answer) => void
  const waiting = harness([], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: null,
    sameBrowser,
    answer: () => new Promise<Answer>((resolve) => { reply = resolve }),
  })
  let decided = false
  void waiting.session.decided.then(() => { decided = true })
  await settle()
  lease.timedOut()
  await settle()
  assert.equal(decided, false, 'пока сервер не ответил «чужая», рабочий вид не открывают')
  assert.deepEqual(statuses(waiting), [])

  reply({ holder: holder(A_TAB, 'Windows'), mine: false })
  await settle()
  assert.deepEqual(statuses(waiting), ['other'], 'сначала узнали о чужой вкладке')
  assert.equal(decided, true, 'и только потом сняли ожидание')

  const failingLease = fakeLease()
  let failReply!: (reason: Error) => void
  const broken = harness([], {
    owner: () => B_TAB,
    lease: failingLease.factory,
    channel: null,
    sameBrowser,
    answer: () => new Promise<Answer>((_resolve, reject) => { failReply = reject }),
  })
  let brokenDecided = false
  void broken.session.decided.then(() => { brokenDecided = true })
  await settle()
  failingLease.timedOut()
  await settle()
  assert.equal(brokenDecided, false)
  failReply(new Error('network down'))
  await settle()
  assert.equal(brokenDecided, true, 'ошибка сети тоже снимает ожидание, не дожидаясь предельного срока')
})

test('спрятанная вкладка, уже знавшая о чужой доске, при показе сразу переспрашивает и показывает полоску без 500 мс ожидания', async () => {
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()

  const b = harness([{ holder: holder(A_TAB, 'Windows'), mine: false }], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  // Во время скрытия b узнала «чужую», но полоску ей не показывали (hidden).
  b.setVisible(false)
  await settle()
  const beforeShow = statuses(b).length

  // Стала видимой рядом с открытой a: тут же переспрашивает, у кого доска,
  // и получает повторное «other» для показа полоски без ожидания onTimeout.
  b.setVisible(true)
  await settle()
  assert.equal(statuses(b).length, beforeShow + 1)
  assert.equal(statuses(b).at(-1), 'other')

  // Последующие плановые объявления (раз в 15 с) повторно не дёргают подписчика.
  a.tick()
  await settle()
  assert.equal(statuses(b).length, beforeShow + 1)
})

test('уступившая вкладка узнаёт о новом держателе сразу, а не на следующей отметке', async () => {
  // Человек запустил генерацию в первой вкладке и переключился на вторую.
  // Вторая заняла доску — первая обязана узнать об этом в тот же миг. По
  // отметкам сервера она узнала бы лишь через пятнадцать секунд и всё это
  // время писала бы доску второй рукой: результат записывали бы обе вкладки
  // (поймано живым прогоном 11.12.2026).
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }, NOBODY], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  assert.deepEqual(statuses(a), ['mine'])

  // Человек ушёл с первой вкладки: та уступила, сервер отвечает «свободна».
  a.setVisible(false)
  await settle()
  assert.deepEqual(statuses(a), ['mine', 'unknown'], 'ничьей доску из-за этого не объявляют: она остаётся открытой')

  const b = harness([{ holder: holder(B_TAB, 'Windows'), mine: true }], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[1].hooks.onGranted()
  await settle()
  assert.deepEqual(statuses(b), ['mine'])
  assert.deepEqual(bus.held, [A_TAB, B_TAB], 'занявшая доску объявила об этом соседям')
  assert.deepEqual(statuses(a), ['mine', 'unknown', 'other'], 'уступившая узнала сразу, без своей отметки')
  const learned = a.states.at(-1)
  assert.equal(learned?.status, 'other')
  assert.equal(learned.status === 'other' && learned.holder.clientId, B_TAB)
  assert.deepEqual(a.calls.map((call) => call.visible), [true, false], 'и никакой лишней отметки для этого не понадобилось')
})

test('держатель с замком чужому «доска у меня» не подчиняется', async () => {
  // Объявление — вежливость, а не приказ: если доску за спиной держателя
  // заняли без замка (или сообщение устарело), кто за рулём на самом деле,
  // решит сервер на ближайшей отметке — по своему правилу.
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  const b = harness([{ holder: holder(B_TAB, 'Windows'), mine: true }], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[1].hooks.onGranted()
  await settle()
  assert.deepEqual(bus.held, [A_TAB, A_TAB, B_TAB], 'первая ответила на вопрос второй — и потом вторая заняла доску сама')
  assert.deepEqual(statuses(a), ['mine'], 'работа продолжается')
})

test('объявление чужого браузера не слушают', async () => {
  // Другой браузер на этом же компьютере общается только через сервер: у него
  // свои вкладки и свои правила — карточка, а не полоска.
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }, NOBODY], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  a.setVisible(false)
  await settle()
  const stranger = harness([{ holder: holder('другой-браузер~вкладка', 'Windows'), mine: true }], {
    owner: () => 'другой-браузер~вкладка',
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[1].hooks.onGranted()
  await settle()
  assert.deepEqual(bus.held, [A_TAB, 'другой-браузер~вкладка'])
  assert.deepEqual(statuses(a), ['mine', 'unknown'], 'уступившая вкладка своего браузера слову чужого не верит')
})

test('вкладке, которой при показе не достался замок, чужую доску пересказывают заново', async () => {
  // Вкладка стала пассивной, пока была спрятана, — полоску ей тогда не
  // показывают. Человек вернулся, а соседняя всё ещё на экране: замок не дали,
  // и об этом надо сказать ещё раз, иначе вкладка осталась бы с рабочим видом,
  // в котором ничего не сохраняется. На каждом тике этого не делают.
  const lease = fakeLease()
  const bus = fakeTabBus()
  const a = harness([{ holder: holder(A_TAB, 'Windows'), mine: true }, NOBODY, { holder: holder(B_TAB, 'Windows'), mine: false }], {
    owner: () => A_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[0].hooks.onGranted()
  await settle()
  a.setVisible(false)
  await settle()
  const b = harness([{ holder: holder(B_TAB, 'Windows'), mine: true }], {
    owner: () => B_TAB,
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
  })
  await settle()
  lease.watches[1].hooks.onGranted()
  await settle()
  assert.deepEqual(statuses(a), ['mine', 'unknown', 'other'])

  // Человек вернулся на первую вкладку, а вторая так и держит замок.
  // Вторая отвечает на вопрос «у кого доска?» сразу, не дожидаясь 500 мс замка —
  // чтобы полоска показалась сразу, как вкладка стала видимой.
  a.setVisible(true)
  await settle()
  assert.deepEqual(statuses(a), ['mine', 'unknown', 'other', 'other'], 'держатель ответил сразу — не ждут 500 мс замка')
  lease.timedOut()
  await settle()
  assert.deepEqual(statuses(a), ['mine', 'unknown', 'other', 'other', 'other'], 'замок не достался — то же самое подтвердили при таймауте')
  a.tick()
  await settle()
  assert.deepEqual(statuses(a), ['mine', 'unknown', 'other', 'other', 'other'], 'но не на каждом тике')
})

test('дописывание не держит доску вечно', async () => {
  // Сеть или диск подвели: сохранение не заканчивается. Доску всё равно
  // отпускают — страховка конфликтных копий остаётся.
  const lease = fakeLease()
  const clock = fakeClock()
  const h = harness([{ holder: ME, mine: true }], {
    lease: lease.factory,
    sameBrowser,
    beforeRelease: () => new Promise<void>(() => {}),
    sleep: clock.sleep,
  })
  await settle()
  lease.granted()
  await settle()
  h.setVisible(false)
  await settle()
  assert.equal(lease.watches[0].cancelled, false)
  await clock.pass(RELEASE_WAIT_MS)
  assert.equal(lease.watches[0].cancelled, true)
})

test('спрятанная вкладка: отметку шлёт сразу, замок отдаёт после сохранения', async () => {
  const lease = fakeLease()
  const flushed: ReleaseReason[] = []
  let finishFlush!: () => void
  const h = harness([{ holder: ME, mine: true }, NOBODY], {
    lease: lease.factory,
    sameBrowser,
    beforeRelease: async (reason) => {
      flushed.push(reason)
      await new Promise<void>((resolve) => { finishFlush = resolve })
    },
  })
  await settle()
  lease.granted()
  await settle()
  h.setVisible(false)
  await settle()
  assert.deepEqual(flushed, ['hidden'])
  assert.deepEqual(sent(h).at(-1), ['heartbeat', false, true], 'сервер узнал, что мы не за рулём, не дожидаясь записи')
  assert.equal(lease.watches[0].cancelled, false)
  finishFlush()
  await settle()
  assert.equal(lease.watches[0].cancelled, true)
})

test('рабочая вкладка не уступила за срок — доску забирают через сервер', async () => {
  // Она замёрзла или канал не работает. Запасной путь — тот же, что у «Вернуть сюда».
  const lease = fakeLease()
  const bus = fakeTabBus()
  const clock = fakeClock()
  const h = harness([{ holder: SIBLING, mine: false }, { holder: ME, mine: true }], {
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
    sleep: clock.sleep,
  })
  await settle()
  lease.timedOut()
  await settle()
  const taking = h.session.take()
  await settle()
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat'], 'сначала только просят')
  await clock.pass(TAKE_WAIT_MS)
  assert.equal((await taking).status, 'mine')
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat', 'claim'])
})

test('у планшета доску силой не забирают', async () => {
  const lease = fakeLease()
  const bus = fakeTabBus()
  const clock = fakeClock()
  const h = harness([{ holder: TABLET, mine: false }], {
    lease: lease.factory,
    channel: bus.factory,
    sameBrowser,
    sleep: clock.sleep,
  })
  await settle()
  lease.granted()
  await settle()
  const taking = h.session.take()
  await settle()
  await clock.pass(TAKE_WAIT_MS)
  assert.equal((await taking).status, 'other')
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat'], 'перехвата не было')
})

test('без канала «работать здесь» действует как «Вернуть сюда»', async () => {
  const lease = fakeLease()
  const h = harness([{ holder: SIBLING, mine: false }, { holder: ME, mine: true }], {
    lease: lease.factory,
    sameBrowser,
  })
  await settle()
  lease.timedOut()
  await settle()
  assert.equal((await h.session.take()).status, 'mine')
  assert.deepEqual(sent(h).map((call) => call[0]), ['heartbeat', 'claim'])
})

async function canvasSpaceSources(): Promise<Array<[string, string]>> {
  const { existsSync, readFileSync } = await import('node:fs')
  const sources: Array<[string, string]> = [
    ['CanvasSpace.tsx', readFileSync(new URL('../CanvasSpace.tsx', import.meta.url), 'utf8')],
  ]
  const overrideUrl = new URL('../../../../../local-edition/overrides/client/src/spaces/canvas/CanvasSpace.tsx', import.meta.url)
  if (existsSync(overrideUrl)) {
    sources.push(['local-edition CanvasSpace.tsx', readFileSync(overrideUrl, 'utf8')])
  }
  return sources
}

test('CanvasSpace, local-edition override, and TabletBoard keep startBoardOwnership alive across handoff and require mine on claim', async () => {
  const { readFileSync } = await import('node:fs')
  const tabletBoard = readFileSync(new URL('../../../tablet/TabletBoard.tsx', import.meta.url), 'utf8')

  for (const [label, source] of await canvasSpaceSources()) {
    assert.match(source, /useEffect\(\(\) => \{\s*if \(!ownershipReady\) return[\s\S]*?startBoardOwnership[\s\S]*?\}, \[ownershipReady, projectId\]\)/, `${label} must keep startBoardOwnership decoupled from loadState/boardUsable`)
    const idx = source.indexOf('startBoardOwnership(')
    assert.notEqual(idx, -1)
    const deps = /\}, \[([^\]]+)\]\)/.exec(source.slice(idx))?.[1] ?? ''
    assert.doesNotMatch(deps, /\b(?:loadState|boardUsable)\b/, `${label} must not tear down startBoardOwnership on handoff/reload`)
    assert.match(source, /if \(state\.status !== 'mine'\)/, `${label} returnBoardHere must require state.status === 'mine'`)
    // Возврат доски из вкладки этого же компьютера не объявляют «доска
    // вернулась на это устройство»: человек просто переключил вкладку.
    assert.match(source, /!isSameComputer\(returnedFrom\)/, `${label} must keep the return toast quiet for a same-computer holder`)
  }

  assert.match(tabletBoard, /useEffect\(\(\) => \{\s*if \(!ownershipReady\) return[\s\S]*?startBoardOwnership[\s\S]*?\}, \[ownershipReady, projectId\]\)/, 'TabletBoard must keep startBoardOwnership decoupled from loadState')
  const tabletIdx = tabletBoard.indexOf('startBoardOwnership(')
  assert.notEqual(tabletIdx, -1)
  const tabletDeps = /\}, \[([^\]]+)\]\)/.exec(tabletBoard.slice(tabletIdx))?.[1] ?? ''
  assert.doesNotMatch(tabletDeps, /\bloadState\b/, 'TabletBoard must not tear down startBoardOwnership on loadState changes')
  assert.match(tabletBoard, /if \(state\.status !== 'mine'\) return/, 'TabletBoard takeBoard must require state.status === mine')
})

test('доску своей вкладки оставляют на экране — только для просмотра и без автосейва', async () => {
  for (const [label, source] of await canvasSpaceSources()) {
    // Карточка осталась чужим устройствам; своя вкладка — пассивный вид.
    assert.match(source, /if \(isSameDevice\(state\.holder\.clientId\)\)/, `${label} must keep a same-browser holder on screen`)
    // Пассивный холст только смотрят: правки из него всё равно не сохранятся.
    assert.match(source, /passive \? [\s\S]{0,600}?<KonvaCanvas[\s\S]{0,300}?\sreadOnly\s+sketching=\{false\}/, `${label} passive canvas must be read-only`)
    // Промпт-бар и полки пассивной вкладке не показывают.
    assert.match(source, /!handoff && !passive/, `${label} must hide the editing chrome from a passive tab`)
    // Первый щелчок по доске — «работать здесь».
    assert.match(source, /onPointerDownCapture=\{passive \? workHereOnPointerDown : undefined\}/, `${label} must take the board on the first click`)
    // Доску отдают, только дописав сохранение.
    assert.match(source, /beforeRelease: async \(reason\)/, `${label} must finish saving before it releases the board`)
    // Пассивной вкладке автосейв не вручают, даже если доска догрузилась.
    assert.match(source, /handoffRef\.current \|\| passiveRef\.current/, `${label} must not hand autosave to a passive tab`)
    // Спрятанной вкладке полоску не показывают — иначе она мигает при каждом
    // возвращении; показать её можно лишь видимой (см. повторное «чужая» в
    // boardOwnership).
    assert.match(source, /if \(document\.visibilityState !== 'hidden'\) setPassive\(state\.holder\)/, `${label} must not show the passive strip to a hidden tab`)
  }
})

test('рабочий вид ждёт первого решения о том, чья доска, — и недолго', async () => {
  for (const [label, source] of await canvasSpaceSources()) {
    // Доска загружена, а чья она — ещё не решено. Показывают загрузку, а не
    // рабочий вид, который через мгновение окажется просмотром (живой прогон
    // 11.12.2026: второе окно полсекунды выглядело рабочим).
    assert.match(source, /const boardOpening = (?:!cloud && )?loadState === 'ready' && !boardDecided/, `${label} must not show the board before the first ownership decision`)
    assert.match(source, /loadState === 'loading' \|\| (?:loadState === 'connecting' \|\| )?boardOpening \?/, `${label} must keep the loading notice until then`)
    assert.match(source, /void session\.decided\.then\(/, `${label} must open the board on the first ownership decision`)
    // ⚠️ Ожидание ограничено: потеряйся ответ — холст всё равно появится.
    assert.match(source, /setTimeout\(show, DECIDED_MAX_MS\)/, `${label} must bound the wait`)
    // Промпт-бар и полки — не раньше холста, иначе они мигнут во втором окне.
    assert.match(source, /loadState === 'ready' && !boardOpening/, `${label} must not show the editing chrome before the canvas`)
  }
})

test('полоска пассивной вкладки объясняет, где редактируют, и предлагает работать здесь', async () => {
  const React = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { BoardPassiveStrip } = await import('./BoardHandoffState')
  const html = (takingOver: boolean) => renderToStaticMarkup(
    React.createElement(BoardPassiveStrip, { takingOver, onWorkHere: () => {} }),
  )
  const idle = html(false)
  assert.match(idle, /Board is open in another tab/)
  assert.match(idle, /Edits are saved in that tab\. This tab shows the board as you left it\./)
  assert.match(idle, />Work here</)
  assert.doesNotMatch(idle, /disabled/)
  assert.match(idle, /data-board-passive-strip/, 'щелчок по полоске не считается щелчком по доске')
  const busy = html(true)
  assert.match(busy, />Returning…</)
  assert.match(busy, /disabled/)
})

test('startBoardOwnership reports viewport on heartbeat/claim and debounced camera updates only when holder', async () => {
  const sent: Array<{ action: string; argLen: number; viewport?: { x: number; y: number; w: number; h: number } }> = []
  let currentVp: { x: number; y: number; w: number; h: number } | null = { x: 10, y: 20, w: 800, h: 600 }
  let visible = true
  let isMine = true
  let onViewportChange: (() => void) | null = null

  const session = startBoardOwnership('доска', () => {}, {
    action: async (...args) => {
      sent.push({ action: args[3], argLen: args.length, viewport: args[6] ?? undefined })
      return { holder: isMine ? holder('me', 'Windows') : holder('other', 'iPad'), mine: isMine }
    },
    schedule: () => 1,
    unschedule: () => {},
    isVisible: () => visible,
    owner: () => 'me',
    lease: null,
    channel: null,
    subscribeVisibility: () => () => {},
    getViewport: () => currentVp,
    subscribeViewport: (cb) => {
      onViewportChange = cb
      return () => {
        onViewportChange = null
      }
    },
  })

  await session.decided
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.action, 'heartbeat')
  assert.equal(sent[0]!.argLen, 7)
  assert.deepEqual(sent[0]!.viewport, { x: 10, y: 20, w: 800, h: 600 })

  // Camera pan triggers debounced 'viewport' action when holder and visible
  currentVp = { x: 250, y: 300, w: 800, h: 600 }
  onViewportChange?.()
  await new Promise((resolve) => setTimeout(resolve, 680))
  assert.equal(sent.length, 2)
  assert.equal(sent[1]!.action, 'viewport')
  assert.deepEqual(sent[1]!.viewport, { x: 250, y: 300, w: 800, h: 600 })

  // Duplicate identical viewport does not send again
  onViewportChange?.()
  await new Promise((resolve) => setTimeout(resolve, 680))
  assert.equal(sent.length, 2)

  // When hidden or no longer mine, viewport updates are suppressed
  isMine = false
  await session.ping()
  currentVp = { x: 500, y: 500, w: 800, h: 600 }
  onViewportChange?.()
  await new Promise((resolve) => setTimeout(resolve, 680))
  assert.equal(sent.some((entry) => entry.action === 'viewport' && entry.viewport?.x === 500), false)

  visible = false
  isMine = true
  await session.claim()
  session.stop()
})
