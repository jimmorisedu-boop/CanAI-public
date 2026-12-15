import { api } from '../../../api'
import type { BoardHolder } from '../../../types'
import { deviceName, isSameDevice, verifiedOwnerId } from './deviceIdentity'
import { decideBoardAnswer } from './boardAnswerRules'
import {
  openBoardTabChannel,
  type BoardTabChannel,
  type BoardTabChannelFactory,
  type BoardTabHandlers,
} from './boardTabChannel'
import { watchBoardLease, type BoardLeaseHooks, type BoardLeaseWatch } from './boardTabLease'
import { listenBoardUnloadRelease } from './boardUnloadRelease'

// Кто за рулём доски.
//
// Правило простоты, ради которого всё и делается: **доску держит то
// устройство, на которое человек сейчас смотрит**. Спрятанная вкладка
// держателем быть перестаёт, и обычный переход выглядит так, как человек его и
// представляет: отложил компьютер, открыл планшет — доска уже твоя, никаких
// вопросов. И наоборот: вернулся к компьютеру, а планшет заблокирован — доска
// возвращается сама.
//
// ⚠️ Но отмечаться спрятанная вкладка ПРОДОЛЖАЕТ: доска у неё открыта, она
// по-прежнему сохраняет холст (туда приезжают результаты генераций), и
// серверная доставка не имеет права писать под ней. «Держит» и «открыта» —
// разные вещи, и на сервере это разные сроки жизни.
//
// Спрашивать «перехватить?» приходится ровно в одном случае: оба устройства
// смотрят на одну доску одновременно. Это и правда стоит вопроса.
//
// ⚠️ Для вкладок ОДНОГО браузера «чужая» проверяется замком (boardTabLease),
// а не словом сервера. Сервер узнаёт о вкладках по отметкам и опаздывает: при
// переключении вкладок его ответ «доска у другой вкладки» приходил видимой
// вкладке раньше, чем доезжало «та спряталась», и карточка висела пятнадцать
// секунд; вкладка же, закрытая без прощания, числилась держателем сорок пять
// (замерено на настоящем коде 11.12.2026). Замок свободен — на экране с доской
// в этом браузере никого, кроме нас, и доска наша. Занят — соседняя вкладка
// вправду на экране, и тогда карточка честная.
//
// Отсюда правило, которое нельзя нарушать: в этом браузере доску на сервере
// занимает только вкладка с замком. Остальные отмечаются, не занимая
// свободную доску, — иначе при одновременном открытии двух окон обе успели бы
// услышать от сервера «твоя», и каждая вторая запись уехала бы в конфликтную
// копию. Планшет замка не знает, и для него всё по-прежнему решает сервер.
//
// ⚠️ Уступая доску, замок отдают только ПОСЛЕ того, как дописали своё
// (`beforeRelease`): по замку соседняя вкладка понимает, что доску можно
// перечитывать. Отдать раньше — и та перечитает старый снимок, а её первая же
// запись уедет в конфликтную копию. Саму просьбу «уступи» привозит прямой канал
// между вкладками (boardTabChannel), поэтому в двух окнах передача занимает
// мгновения, а не очередную отметку.
//
// ⚠️ И в обратную сторону тем же каналом: заняв доску, вкладка сразу говорит
// соседям «доска у меня». По одним отметкам уступившая узнала бы об этом лишь
// через пятнадцать секунд и всё это время писала бы доску второй рукой —
// результат генерации, запущенной в ней, записали бы обе вкладки.
//
// ⚠️ Открывшаяся вкладка сразу спрашивает соседей «у кого доска?» — и не ждёт
// ради этого ни своего имени (его проверяет отдельный замок, и оно приходит
// через несколько миллисекунд; поймано живым прогоном 11.12.2026: вопрос,
// поставленный в зависимость от имени, молча не отправлялся), ни решения по
// замку: одно его ожидание — полсекунды, и всё это время второе окно выглядело
// бы рабочим. Ответ приходит за миллисекунды, а до ПЕРВОГО решения (`decided`:
// наш замок, чужой, чужое слово) рабочий вид вовсе не показывают. Ждут его
// недолго — холст не имеет права не появиться.

export type BoardOwnership =
  | { status: 'unknown' }
  | { status: 'mine'; holder: BoardHolder }
  | { status: 'other'; holder: BoardHolder }
  // Клиент долго не отмечался (ноутбук уснул, вкладку заморозили): сервер к
  // этому времени мог посчитать доску ничьей и сам поставить на неё
  // результат. Снимок в памяти устарел, и писать его поверх нельзя — доску
  // надо перечитать.
  | { status: 'stale' }

export interface BoardOwnershipSession {
  /**
   * Первое решение о том, чья доска, принято: замок наш, занят или замков
   * нет — либо первой успела сказать соседняя вкладка или сервер. Рабочий вид
   * ждёт его (недолго): открывшееся вторым окно иначе на мгновение выглядело
   * бы рабочим, в котором ничего не сохранится.
   */
  readonly decided: Promise<void>
  /** Перехватить доску себе (кнопка «Вернуть сюда»). */
  claim(): Promise<BoardOwnership>
  /**
   * Человек начал работать в этой вкладке, а доска — у соседней. Просим ту
   * уступить и ждём, пока она допишет; не уступила — забираем через сервер.
   */
  take(): Promise<BoardOwnership>
  /** Разовая внеочередная отметка — например, после того как что-то сохранили. */
  ping(): Promise<BoardOwnership>
  stop(): void
}

export const HEARTBEAT_MS = 15_000

// Столько же, сколько живёт «доска открыта» на сервере. Пропустили больше —
// значит нас там уже забыли, и всё, что мы помним о доске, может быть неправдой.
export const STALE_AFTER_MS = 180_000

// Столько сервер помнит молчащего держателя (BOARD_HOLD_TTL_MS). Если вкладка
// с замком столько не отзывается, а сервер говорит, что доска свободна, — она
// зависла: доску берём и без замка, иначе карточка в этой вкладке навсегда.
export const SILENT_HOLDER_MS = 45_000

// Столько можно удерживать доску за собой, дописывая сохранение, когда её
// уже ждут. Дольше — значит, сеть или диск подвели: отпускаем и так, страховка
// конфликтных копий остаётся.
export const RELEASE_WAIT_MS = 1500

// Столько ждём, пока рабочая вкладка уступит по просьбе. Не уступила — она
// замёрзла или канала между вкладками нет, и доску забирают через сервер.
export const TAKE_WAIT_MS = 1500

// Столько можно ждать первое решение, прежде чем показать доску как есть.
// Настоящее приходит за миллисекунды (занятый замок — через BOARD_LEASE_WAIT_MS);
// дольше — значит, ответ где-то потерялся, и холст не имеет права не появиться.
export const DECIDED_MAX_MS = 2000

type PresenceAnswer = Awaited<ReturnType<typeof api.boardPresenceAction>>

/** Следить за замком доски среди вкладок браузера; в тестах подменяется. */
export type BoardLeaseFactory = (projectId: string, hooks: BoardLeaseHooks) => BoardLeaseWatch

export interface BoardOwnershipDeps {
  action?: typeof api.boardPresenceAction
  now?(): number
  schedule?(callback: () => void, delayMs: number): unknown
  unschedule?(timer: unknown): void
  subscribeVisibility?(callback: () => void): () => void
  isVisible?(): boolean
  /**
   * Кто отмечается. По умолчанию — устройство плюс ПРОВЕРЕННОЕ имя вкладки:
   * вкладка, открытая из этой, получает копию её sessionStorage, и без
   * проверки две вкладки одной доски были бы для сервера одним держателем
   * (см. verifiedTabId).
   */
  owner?(): string | Promise<string>
  /**
   * Замок доски среди вкладок этого браузера (см. boardTabLease). null —
   * замками не пользуемся, и всё решает сервер, как раньше.
   */
  lease?: BoardLeaseFactory | null
  /** Тот же ли это браузер — «своя вкладка», а не другое устройство. */
  sameBrowser?(owner: string): boolean
  /** Прямой канал между вкладками браузера (см. boardTabChannel). null — его нет. */
  channel?: BoardTabChannelFactory | null
  /**
   * Дописать несохранённое прежде, чем отпускать доску. «hidden» — вкладку
   * спрятали (дописать и дальше сохранять, как всякая открытая); «taken» — её
   * сменили (дописать и заглушить автосейв).
   */
  beforeRelease?(reason: 'hidden' | 'taken'): Promise<unknown>
  /** Ожидание по таймеру; подменяется в тестах. */
  sleep?(ms: number): Promise<void>
  getViewport?(): { x: number; y: number; w: number; h: number } | null
  subscribeViewport?(callback: () => void): () => void
}

export function startBoardOwnership(
  projectId: string,
  onChange: (state: BoardOwnership) => void,
  deps: BoardOwnershipDeps = {},
): BoardOwnershipSession {
  const action = deps.action ?? ((...args: Parameters<typeof api.boardPresenceAction>) => api.boardPresenceAction(...args))
  const schedule = deps.schedule ?? ((callback, delayMs) => window.setInterval(callback, delayMs))
  const unschedule = deps.unschedule ?? ((timer) => window.clearInterval(timer as number))
  const isVisible = deps.isVisible ?? (() => document.visibilityState === 'visible')
  const subscribeVisibility = deps.subscribeVisibility ?? ((callback) => {
    document.addEventListener('visibilitychange', callback)
    return () => document.removeEventListener('visibilitychange', callback)
  })
  const leaseFactory = deps.lease === undefined
    ? (board: string, hooks: BoardLeaseHooks) => watchBoardLease(board, hooks)
    : deps.lease
  const sameBrowser = deps.sameBrowser ?? isSameDevice

  // Имя вкладки проверяется замком, и это занимает миллисекунды. До ответа
  // не отмечаемся вовсе: отметка под чужим (скопированным) именем и есть та
  // беда, от которой проверка защищает. ⚠️ Спрашивать соседей «у кого доска»
  // имени не нужно — вопрос анонимный, а ждать нельзя.
  const initialOwner = (deps.owner ?? verifiedOwnerId)()
  let me: string | null = typeof initialOwner === 'string' ? initialOwner : null
  const identity: Promise<string> = Promise.resolve(initialOwner).then((id) => (me = id))
  const now = deps.now ?? (() => Date.now())
  let stopped = false
  let state: BoardOwnership = { status: 'unknown' }
  let lastBeatAt = 0

  // Первое решение принято. Ждут его те, кто рисует доску: до решения
  // неизвестно, рабочий это вид или только просмотр.
  let tellDecided!: () => void
  const decided = new Promise<void>((resolve) => { tellDecided = resolve })

  // Замок доски. «Наш» — пока вкладка видима и никто из своих его не забрал.
  let watch: BoardLeaseWatch | null = null
  let leaseHeld = false
  let leaseLost = false
  let leaseOff = false
  // Сервер подтвердил: доска у нас.
  let holder = false
  // С каких пор сервер говорит «свободна», а замок всё у соседней вкладки.
  let freeSince = 0
  // Счётчик перемен: ответ на отметку, отправленную до него, устарел.
  let epoch = 0
  // Сюда приходит «доска твоя», когда `take()` её ждёт.
  let mineWaiter: ((state: BoardOwnership) => void) | null = null
  // Пересказать чужую доску, когда дойдёт ответ: вкладка ждала замок и не
  // дождалась. Спрятанной вкладке полоску не показывают — иначе она мигала бы
  // при каждом возвращении, — поэтому ставшей видимой надо сказать заново.
  let remind = false
  // Ждём ответа на вопрос «у кого доска?»: если вкладка уже знала о чужом
  // владении, будучи спрятанной, при показе ей нужно пересказать «чужую»
  // сразу, а не ждать 500 мс замка. Периодические объявления (раз в 15 с) этот
  // флаг не трогают и не вызывают лишних перерисовок.
  let asked = false
  // Чья доска, по нашим сведениям, — чтобы не отнимать её силой у планшета.
  let passiveFor: BoardHolder | null = null
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let viewportDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let lastSentViewportKey = ''
  const viewportKey = (vp: { x: number; y: number; w: number; h: number }): string =>
    `${Math.round(vp.x)},${Math.round(vp.y)},${Math.round(vp.w)},${Math.round(vp.h)}`

  const publish = (next: BoardOwnership, again = false) => {
    // Слово сервера или соседней вкладки — уже решение, каким бы оно ни было.
    tellDecided()
    if (next.status === 'mine') {
      // Ждущий `take()` узнаёт о доске из любого пути — своего или чужого.
      const waiting = mineWaiter
      mineWaiter = null
      waiting?.(next)
    }
    // Дёргаем подписчика только на настоящих сменах: тик раз в пятнадцать
    // секунд не должен перерисовывать интерфейс.
    if (next.status === state.status && next.status !== 'other') return
    if (next.status === 'other' && state.status === 'other'
      && next.holder.clientId === (state as { holder: BoardHolder }).holder.clientId) {
      // Та же чужая доска. Пересказываем её лишь по просьбе (`again`): вкладка
      // стала видимой, а за замок её не пустили — значит, соседняя и правда на
      // экране, и полоску пора показать.
      if (again) onChange(state)
      return
    }
    if (next.status === 'other') passiveFor = next.holder
    state = next
    onChange(next)
  }

  const fromAnswer = (answer: PresenceAnswer): BoardOwnership => !answer.holder
    ? { status: 'unknown' }
    : { status: answer.mine ? 'mine' : 'other', holder: answer.holder }

  // Перестаём держать доску и ждать замка: спрятались, ушли или уступили.
  // С этого мига ответы на прежние отметки ничего не значат — с тех пор всё
  // могло измениться. Возвращает прежний запрос замка — его отменяет вызывающий.
  const forgetLease = (): BoardLeaseWatch | null => {
    epoch += 1
    holder = false
    freeSince = 0
    leaseHeld = false
    leaseLost = false
    asked = false
    const current = watch
    watch = null
    return current
  }

  const dropLease = () => { forgetLease()?.cancel() }

  // Перестаём держать доску, потому что нас сменили и доску ждут. Замок
  // отдаём только после того, как дописали сохранение (и не дольше
  // RELEASE_WAIT_MS): по нему берущая вкладка видит, что доску можно
  // перечитывать. Дописывание начинается СИНХРОННО и раньше `meanwhile`:
  // иначе тот, кто узнает из `meanwhile`, что доска чужая, заглушит автосейв
  // сам — и мы отдадим замок, не дождавшись записи.
  const yieldBoard = (reason: 'hidden' | 'taken', meanwhile?: () => void): Promise<void> => {
    const current = forgetLease()
    let finishing: Promise<void>
    try {
      finishing = Promise.resolve(deps.beforeRelease?.(reason)).then(() => undefined, () => undefined)
    } catch {
      // Не удалось даже начать дописывание: доску не держим из-за этого.
      finishing = Promise.resolve()
    }
    meanwhile?.()
    if (!current) return finishing
    return Promise.race([finishing, sleep(RELEASE_WAIT_MS)]).then(() => current.cancel())
  }

  // Соседняя вкладка заняла доску и сказала об этом. Без её слова мы, спрятанные,
  // считали бы доску ничьей до следующей отметки — до пятнадцати секунд — и
  // писали бы её второй рукой: результат генерации, запущенной здесь, записали
  // бы обе вкладки, и вторая запись ушла бы в конфликтную копию (поймано живым
  // прогоном 11.12.2026: та же картинка записана дважды). Раз замка у нас нет,
  // доска чужая с этого мгновения.
  const siblingHeld = (from: string) => {
    // Своего имени к этому мигу может ещё не быть (см. `identity`), а ответ
    // услышать надо: вопрос «у кого доска» задаётся именно тогда.
    if (stopped || from === me || !sameBrowser(from)) return
    // Держатель с замком с чужим словом не спорит: кто за рулём на самом деле,
    // решит сервер на ближайшей отметке.
    if (holder || leaseHeld) return
    const again = asked && isVisible()
    asked = false
    publish({
      status: 'other',
      holder: { clientId: from, device: deviceName(), since: now(), lastSeen: now(), local: true },
    }, again)
  }

  // Канал имеет смысл только при замках: нечего уступать без них. Запросы
  // чужого браузера не рассматриваются — тот общается только через сервер.
  const tabHandlers: BoardTabHandlers = {
    onTake: (from) => { void yieldToTab(from) },
    onHeld: siblingHeld,
    // «У кого доска?» слышит каждый, а отвечает только держатель с замком —
    // тем же «доска у меня». Спрятанная ответить не может: она доску отдала.
    onAsk: () => { if (holder && leaseHeld) announceHeld() },
  }
  const channel = !leaseFactory || deps.channel === null ? null
    : deps.channel ? deps.channel(projectId, tabHandlers) : openBoardTabChannel(projectId, tabHandlers)

  // Мы за рулём — говорим соседним вкладкам: та, что только что уступила,
  // перестаёт писать сразу, а не на следующей отметке.
  const announceHeld = () => {
    if (channel && me && holder) channel.announceHeld(me)
  }

  // Соседняя вкладка просит уступить: человек начал работать в ней. Спорить
  // не о чем. Доску объявляем чужой сразу (править больше не выйдет), а замок
  // отдаём, когда дописали, — и встаём за ним в очередь.
  const yieldToTab = async (from: string) => {
    if (stopped || !holder || !leaseHeld || from === me || !sameBrowser(from)) return
    const taken: BoardHolder = { clientId: from, device: deviceName(), since: now(), lastSeen: now(), local: true }
    await yieldBoard('taken', () => publish({ status: 'other', holder: taken }))
    if (!stopped) takeLease()
  }

  // Человек начал работать в этой вкладке, а доска — у соседней. Просим ту
  // уступить и ждём: замок достанется нам ровно тогда, когда она допишет
  // сохранение. Не уступила за TAKE_WAIT_MS — замёрзла или канала нет.
  const take = async (): Promise<BoardOwnership> => {
    if (holder && leaseHeld) return state
    if (!channel || !leaseFactory || leaseOff) return send('claim')
    const who = me ?? await identity
    const granted = new Promise<BoardOwnership>((resolve) => { mineWaiter = resolve })
    channel.requestTake(who)
    return Promise.race([
      granted,
      sleep(TAKE_WAIT_MS).then(() => {
        // У планшета доску силой не забирают: для него есть «Вернуть сюда».
        if (holder || (passiveFor && !sameBrowser(passiveFor.clientId))) return state
        return send('claim')
      }),
    ])
  }

  const takeLease = () => {
    if (watch || leaseOff || !leaseFactory) return
    const created = leaseFactory(projectId, {
      // Любой ответ замка — первое решение: наш, занят или замков нет.
      onGranted: () => {
        tellDecided()
        leaseHeld = true
        leaseLost = false
        asked = false
        freeSince = 0
        // Замок наш, а кто за рулём на сервере, мы не знаем: пока ждали, доску
        // мог взять планшет. Спрашиваем — свободную при этом занимаем.
        if (!stopped) void send('heartbeat', true)
      },
      onTimeout: () => {
        leaseLost = true
        remind = true
        // Соседняя вкладка и правда на экране. Отмечаемся, но свободную доску
        // не занимаем: в этом браузере её занимает только вкладка с замком.
        // Первое решение (`decided`) придёт с ответом сервера в `send()`,
        // чтобы без BroadcastChannel не мигнуть рабочим видом до прихода `other`.
        if (!stopped) void send('heartbeat', true, false)
      },
      onUnavailable: () => {
        // Замков нет — дальше всё решает сервер, как и раньше. Отметку
        // отправляем сами: до сих пор мы её придерживали из-за ожидания.
        // Первое решение (`decided`) придёт с ответом сервера в `send()`.
        leaseOff = true
        if (!stopped) void send('heartbeat', true)
      },
    })
    // Отказ мог прийти прямо из фабрики — тогда хранить нечего.
    if (!leaseOff) watch = created
    // Встали в очередь за замком — значит, сами доску не держим. Спрашиваем
    // соседей сейчас и без своего имени: одного ожидания замка хватило бы на
    // полсекунды, и всё это время открывшееся второе окно выглядело бы рабочим.
    if (watch && channel) {
      asked = true
      channel.askWhoHolds()
    }
  }

  const send = async (
    kind: 'claim' | 'heartbeat' | 'release',
    visible = true,
    // Занимать ли свободную доску; false — только отмечаться.
    claimFree = true,
  ): Promise<BoardOwnership> => {
    const sent = epoch
    try {
      const who = me ?? await identity
      const vp = (kind === 'claim' || kind === 'heartbeat') && visible ? (deps.getViewport?.() ?? null) : null
      if (vp) lastSentViewportKey = viewportKey(vp)
      const answer = vp
        ? await action(projectId, who, deviceName(), kind, visible, claimFree, vp)
        : await action(projectId, who, deviceName(), kind, visible, claimFree)
      if (kind === 'release') return state
      if (stopped) return state
      if (sent !== epoch) return state
      if (!leaseFactory || leaseOff) {
        // Замков нет: верим серверу как есть.
        publish(fromAnswer(answer))
        return state
      }
      if (!visible) {
        // Спрятанная вкладка держателем быть не может, что бы ни сказал сервер.
        holder = false
        publish(fromAnswer(answer))
        return state
      }
      if (kind === 'claim') {
        // Перехват: осознанный («Вернуть сюда»), по замку (сервер ещё помнит
        // прежнюю вкладку либо доска свободна) или у зависшей. Держателем
        // становимся, что бы ни было с замком, — соседняя вкладка уступит
        // замок сама, как только узнает, что доску держим уже не мы.
        const next = fromAnswer(answer)
        holder = next.status === 'mine'
        publish(next)
        announceHeld()
        return next
      }
      const other = answer.mine ? null : answer.holder
      if (answer.mine || other) freeSince = 0
      else if (freeSince === 0) freeSince = now()
      const decision = decideBoardAnswer({
        mine: answer.mine,
        holderElsewhere: other,
        confirmed: holder,
        leaseHeld,
        sameBrowser,
        silentTooLong: now() - freeSince >= SILENT_HOLDER_MS,
      })
      if (decision.kind === 'hold') {
        tellDecided()
        holder = true
        announceHeld()
        return state
      }
      if (decision.kind === 'state') {
        holder = decision.status === 'mine'
        const again = remind
        remind = false
        publish(fromAnswer(answer), again)
        announceHeld()
        return state
      }
      if (decision.kind === 'claim') {
        void send('claim')
        return state
      }
      // Нас сменили свои же (см. decideBoardAnswer): уступаем замок и встаём
      // за ним в очередь — соседняя вкладка отдаст, когда спрячется.
      dropLease()
      takeLease()
      publish({ status: 'other', holder: decision.holder })
      return state
    } catch {
      if (!stopped && kind !== 'release') tellDecided()
      // Сервер недоступен или моргнула сеть. Состояние НЕ меняем: уводить
      // человека в просмотр из-за сетевой заминки — худшее, что тут можно
      // сделать. Ближайший тик всё поправит.
      return state
    }
  }

  const beat = () => {
    if (stopped) return
    const at = now()
    if (lastBeatAt > 0 && at - lastBeatAt > STALE_AFTER_MS) {
      // Проспали дольше, чем сервер нас помнит. Сообщаем об этом ДО
      // отметки: доску надо перечитать, а не дописывать по памяти.
      lastBeatAt = at
      onChange({ status: 'stale' })
      return
    }
    lastBeatAt = at
    if (!isVisible()) {
      // Отмечаемся ВСЕГДА, но по-разному. Спрятанная вкладка держателем быть
      // перестаёт (чтобы другому устройству не пришлось ничего перехватывать),
      // однако сообщает, что доска у неё открыта: она продолжает её
      // сохранять, и серверная доставка не имеет права писать под ней.
      // Замок отпускаем, лишь дописав сохранение, — по нему соседняя вкладка
      // видит, что экран свободен и доску можно перечитывать.
      void yieldBoard('hidden')
      void send('heartbeat', false)
      return
    }
    if (!leaseFactory) {
      void send('heartbeat', true)
      return
    }
    takeLease()
    // Без замков отметку уже отправил сам отказ.
    if (leaseOff) return
    // Пока замок не наш, отмечаться рано: им решится, занимать ли доску.
    if (leaseHeld) void send('heartbeat', true)
    else if (leaseLost) void send('heartbeat', true, false)
  }

  // Уходящая страница обязана сказать «меня больше нет».
  const unsubscribeUnload = listenBoardUnloadRelease(projectId, () => me)

  const unsubscribeViewport = deps.subscribeViewport && deps.getViewport
    ? deps.subscribeViewport(() => {
        if (stopped || (state.status !== 'mine' && !holder) || !isVisible() || !me) return
        if (viewportDebounceTimer) clearTimeout(viewportDebounceTimer)
        viewportDebounceTimer = setTimeout(() => {
          viewportDebounceTimer = null
          if (stopped || (state.status !== 'mine' && !holder) || !isVisible() || !me) return
          const vp = deps.getViewport?.() ?? null
          if (!vp) return
          const key = viewportKey(vp)
          if (key === lastSentViewportKey) return
          lastSentViewportKey = key
          void action(projectId, me, deviceName(), 'viewport', true, true, vp).catch(() => {})
        }, 600)
      })
    : () => {}

  const timer = schedule(beat, HEARTBEAT_MS)
  const unsubscribeVisibility = subscribeVisibility(beat)
  beat()

  return {
    decided,
    claim: () => send('claim'),
    take,
    ping: () => send('heartbeat'),
    stop: () => {
      if (stopped) return
      stopped = true
      if (viewportDebounceTimer) {
        clearTimeout(viewportDebounceTimer)
        viewportDebounceTimer = null
      }
      unsubscribeViewport()
      unschedule(timer)
      unsubscribeVisibility()
      unsubscribeUnload()
      channel?.close()
      dropLease()
      // Release шлём ВСЕГДА, а не только когда держали: доска у нас была
      // открыта в любом случае, и серверу пора об этом забыть.
      void send('release')
    },
  }
}
