// Кто сейчас держит доску.
//
// Требование: оператор начинает на компьютере и продолжает на планшете. Оба
// клиента пишут одну доску автосейвом, и без разговора о том, кто за рулём,
// вторая вкладка ничего не теряет, но и не продолжает: сервер отвечает 409 и
// делает конфликтную копию, а человек получает вместо одной доски две.
//
// ПРАВИЛО, КОТОРОЕ НЕЛЬЗЯ НАРУШАТЬ: владение — СОВЕТУЕМОЕ. Сервер никогда не
// отказывает в сохранении из-за того, что доску держит кто-то другой. Отказ в
// записи — это риск потерять работу, а конфликтные копии остаются страховкой.
// Решение принимает клиент: увидел чужое владение — ушёл в просмотр.
//
// Живёт только в памяти и НАМЕРЕННО не переживает перезапуск: после рестарта
// сервера доску не держит никто, и это правда.

export interface BoardHolder {
  clientId: string
  device: string
  since: number
  lastSeen: number
  /** True when the holder connected from this computer rather than LAN tablet. */
  local?: boolean
}

export interface BoardPresenceAnswer {
  holder: BoardHolder | null
  /** Держит ли доску тот, кто спрашивает. */
  mine: boolean
}

export interface BoardViewportBounds {
  x: number
  y: number
  w: number
  h: number
}

export interface BoardViewportState {
  bounds: BoardViewportBounds
  clientId: string
  device: string
  updatedAt: number
}

// Планшет засыпает, вкладку сворачивают, сеть моргает — держатель обязан
// протухать сам, иначе доска останется занятой навсегда. Пятнадцать секунд на
// heartbeat, три пропуска подряд — освобождение.
export const BOARD_HOLD_TTL_MS = 45_000

// Держатель и «доска у кого-то открыта» — РАЗНЫЕ вещи, и путать их дорого.
// Свёрнутая вкладка держателем быть не должна (иначе переход на планшет
// требовал бы перехвата), но доска у неё ОТКРЫТА: она по-прежнему сохраняет
// холст, когда туда приезжают результаты. Если считать такую доску ничьей,
// серверная доставка запишет результат под открытым клиентом — и следующее
// его сохранение уедет в конфликтную копию (поймано живым прогоном).
//
// Отсюда второй срок, длиннее: спрятанная вкладка отмечается редко (браузер
// душит её таймеры), поэтому три минуты, а не сорок пять секунд.
export const BOARD_ATTACH_TTL_MS = 180_000

// ⚠️ Сразу после запуска сервер НЕ ЗНАЕТ, какие доски открыты: присутствие
// живёт в памяти, а вкладки, пережившие перезапуск, отметятся не сразу —
// видимая за пятнадцать секунд, спрятанная не чаще раза в минуту (браузер
// душит её таймеры). А при старте как раз доезжают результаты, готовые, пока
// сервер лежал. Поставить их в этот миг значит писать под открытой доской, и
// её следующее сохранение уйдёт в конфликтную копию. Поэтому первые секунды
// считаем занятой любую доску: доставка подождёт свой обычный повтор.
export const PRESENCE_WARMUP_MS = 75_000
let warmupUntil = 0

/** Сервер только что запущен: открытые вкладки ещё не успели отметиться. */
export function startPresenceWarmup(now: number = Date.now()): void {
  warmupUntil = now + PRESENCE_WARMUP_MS
}

export function presenceWarmingUp(now: number = Date.now()): boolean {
  return now < warmupUntil
}

const holders = new Map<string, BoardHolder>()
const attached = new Map<string, Map<string, number>>()
const viewports = new Map<string, BoardViewportState>()

export function sanitizeViewportBounds(raw: unknown): BoardViewportBounds | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const x = obj.x
  const y = obj.y
  const w = obj.w
  const h = obj.h
  if (
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > 1_000_000
    || typeof h !== 'number' || !Number.isFinite(h) || h <= 0 || h > 1_000_000
  ) {
    return null
  }
  return { x, y, w, h }
}

export function updateBoardViewport(
  projectId: string,
  clientId: string,
  device: string,
  bounds: BoardViewportBounds,
  now: number = Date.now(),
): BoardViewportState | null {
  const safe = sanitizeViewportBounds(bounds)
  if (!safe) return null
  const holder = boardHolder(projectId, now)
  if (holder && holder.clientId !== clientId) return null
  const entry: BoardViewportState = {
    bounds: safe,
    clientId,
    device,
    updatedAt: now,
  }
  viewports.set(projectId, entry)
  return entry
}

export function boardViewport(projectId: string, now: number = Date.now()): BoardViewportState | null {
  const entry = viewports.get(projectId)
  if (!entry) return null
  if (now - entry.updatedAt > BOARD_HOLD_TTL_MS) {
    viewports.delete(projectId)
    return null
  }
  return entry
}

function noteAttached(projectId: string, clientId: string, now: number): void {
  const byClient = attached.get(projectId) ?? new Map<string, number>()
  byClient.set(clientId, now)
  attached.set(projectId, byClient)
}

function forgetAttached(projectId: string, clientId: string): void {
  const byClient = attached.get(projectId)
  if (!byClient) return
  byClient.delete(clientId)
  if (byClient.size === 0) attached.delete(projectId)
}

/** Открыта ли доска хоть где-нибудь — включая свёрнутые вкладки. */
export function boardAttached(projectId: string, now: number = Date.now()): boolean {
  const byClient = attached.get(projectId)
  if (!byClient) return false
  for (const [clientId, seen] of [...byClient]) {
    if (now - seen > BOARD_ATTACH_TTL_MS) byClient.delete(clientId)
  }
  if (byClient.size === 0) {
    attached.delete(projectId)
    return false
  }
  return true
}

/**
 * Занята ли доска кем-то живым.
 *
 * Именно этот вопрос задаёт серверная доставка результата: писать в доску
 * можно, только когда её не держит и не смотрит никто.
 */
export function boardBusy(projectId: string, now: number = Date.now()): boolean {
  return Boolean(boardHolder(projectId, now)) || boardAttached(projectId, now)
}

function fresh(holder: BoardHolder | undefined, now: number): BoardHolder | null {
  if (!holder) return null
  return now - holder.lastSeen <= BOARD_HOLD_TTL_MS ? holder : null
}

/** Кто держит доску прямо сейчас (протухшего не показываем — его уже нет). */
export function boardHolder(projectId: string, now: number = Date.now()): BoardHolder | null {
  const holder = fresh(holders.get(projectId), now)
  if (!holder) holders.delete(projectId)
  return holder
}

/**
 * Перехват: доска переходит к этому клиенту, кто бы её ни держал.
 *
 * Это осознанное действие человека («Перехватить» в карточке), поэтому спорить
 * не с чем. Прежний держатель узнает об этом на ближайшем heartbeat.
 */
export function claimBoard(
  projectId: string,
  clientId: string,
  device: string,
  now: number = Date.now(),
  local?: boolean,
): BoardPresenceAnswer {
  noteAttached(projectId, clientId, now)
  const previous = boardHolder(projectId, now)
  const holder: BoardHolder = {
    clientId,
    device,
    since: previous?.clientId === clientId ? previous.since : now,
    lastSeen: now,
    ...(local !== undefined ? { local } : {}),
  }
  holders.set(projectId, holder)
  return { holder, mine: true }
}

/**
 * Отметиться. Свободную доску heartbeat занимает сам — это и есть обычный
 * случай «открыл доску, никого нет». Занятую чужим не трогает: клиент увидит
 * чужого держателя и уйдёт в просмотр.
 *
 * `claimFree: false` — только отмечаться. Так отмечается видимая вкладка
 * браузера, не получившая замок доски среди своих вкладок (замок на клиенте,
 * см. boardTabLease): в одном браузере доску занимает только вкладка с замком,
 * иначе при одновременном открытии двух окон обе услышали бы «твоя», и каждая
 * вторая запись уехала бы в конфликтную копию.
 */
export function heartbeatBoard(
  projectId: string,
  clientId: string,
  device: string,
  now: number = Date.now(),
  visible = true,
  local?: boolean,
  claimFree = true,
): BoardPresenceAnswer {
  // Отмечаем ОТКРЫТОСТЬ всегда — и у спрятанной вкладки тоже.
  noteAttached(projectId, clientId, now)
  if (!visible) {
    // На доску не смотрят: держателем быть перестаём, чтобы другому
    // устройству не пришлось ничего перехватывать.
    const current = boardHolder(projectId, now)
    if (current?.clientId === clientId) holders.delete(projectId)
    if (viewports.get(projectId)?.clientId === clientId) viewports.delete(projectId)
    return { holder: boardHolder(projectId, now), mine: false }
  }
  const holder = boardHolder(projectId, now)
  if (!holder) {
    return claimFree ? claimBoard(projectId, clientId, device, now, local) : { holder: null, mine: false }
  }
  if (holder.clientId !== clientId) return { holder, mine: false }
  holder.lastSeen = now
  holder.device = device
  if (local !== undefined) holder.local = local
  return { holder, mine: true }
}

/**
 * Отпустить доску. Чужое владение не снимаем: закрытая вкладка, опоздавшая с
 * release, не должна выбивать из-за руля того, кто уже перехватил доску.
 */
export function releaseBoard(
  projectId: string,
  clientId: string,
  now: number = Date.now(),
): BoardPresenceAnswer {
  // Уходя, клиент перестаёт быть и держателем, и открытым: доска свободна.
  forgetAttached(projectId, clientId)
  if (viewports.get(projectId)?.clientId === clientId) viewports.delete(projectId)
  const holder = boardHolder(projectId, now)
  if (holder && holder.clientId === clientId) {
    holders.delete(projectId)
    return { holder: null, mine: false }
  }
  return { holder, mine: false }
}

/** Все доски, открытые хоть где-нибудь (включая свёрнутые вкладки). */
export function listAttachedBoardIds(now: number = Date.now()): string[] {
  const out: string[] = []
  for (const projectId of [...attached.keys()]) {
    if (boardAttached(projectId, now)) out.push(projectId)
  }
  return out
}

/** Для галереи: на карточке видно, что доска открыта на другом устройстве. */
export function listBoardHolders(now: number = Date.now()): Array<{ projectId: string; holder: BoardHolder }> {
  const out: Array<{ projectId: string; holder: BoardHolder }> = []
  for (const projectId of [...holders.keys()]) {
    const holder = boardHolder(projectId, now)
    if (holder) out.push({ projectId, holder })
  }
  return out
}

/**
 * Сколько вкладок держат доску открытой и кто за рулём — для журнала.
 *
 * ⚠️ Считаются ИМЕНА держателей, а не вкладки: если две вкладки представились
 * одним именем, здесь будет одна. Ровно это и надо видеть рядом с конфликтом.
 */
export function boardPresenceSummary(
  projectId: string,
  now: number = Date.now(),
): { openTabs: number; holder: string | null } {
  boardAttached(projectId, now)
  return {
    openTabs: attached.get(projectId)?.size ?? 0,
    holder: boardHolder(projectId, now)?.clientId ?? null,
  }
}

/** Remove all presence tracking for a board (e.g. when moved to Trash). */
export function clearBoardPresence(projectId: string): void {
  holders.delete(projectId)
  attached.delete(projectId)
  viewports.delete(projectId)
}

/** Только для тестов: между проверками память не должна протекать. */
export function resetBoardPresence(): void {
  holders.clear()
  attached.clear()
  viewports.clear()
  warmupUntil = 0
}
