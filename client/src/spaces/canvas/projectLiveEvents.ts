export type ProjectLiveEvent =
  | { type: 'board.ready'; revision: number }
  | { type: 'board.ping'; revision: number }
  | { type: 'board.updated'; revision: number; writer?: string | null }
  | { type: 'board.sync-needed' }
  | {
      type: 'board.viewport'
      revision?: number
      action:
        | { kind: 'reveal'; itemIds: string[] }
        | { kind: 'fit' }
        | { kind: 'camera'; camera: { x: number; y: number; scale: number } }
    }

export interface BoardEventSourceLike {
  readonly readyState: number
  onerror: ((event: Event) => void) | null
  onopen: ((event: Event) => void) | null
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void
  close(): void
}

export interface ProjectLiveEventsDeps {
  createEventSource?(url: string): BoardEventSourceLike | null
  schedule?(callback: () => void, delayMs: number): unknown
  unschedule?(timer: unknown): void
  now?(): number
  isVisible?(): boolean
  subscribeWake?(callback: () => void): () => void
  reconnectBackoffMs?: readonly number[]
  heartbeatTimeoutMs?: number
  connectTimeoutMs?: number
  fallbackPollMs?: number
  staleOnWakeMs?: number
  wakeSyncMinIntervalMs?: number
}

const EVENT_SOURCE_OPEN = 1
const EVENT_SOURCE_CLOSED = 2

const DEFAULT_RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 55_000
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000
const DEFAULT_FALLBACK_POLL_MS = 3_500
const DEFAULT_STALE_ON_WAKE_MS = 25_000
const DEFAULT_WAKE_SYNC_MIN_INTERVAL_MS = 1_500

function defaultCreateEventSource(url: string): BoardEventSourceLike | null {
  if (typeof window === 'undefined' || typeof EventSource !== 'function') return null
  return new EventSource(url)
}

function defaultIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

function defaultSubscribeWake(callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const onVisibility = () => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      callback()
    }
  }
  const onWindowWake = () => callback()
  const hasDocumentEvents = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
  if (hasDocumentEvents) {
    document.addEventListener('visibilitychange', onVisibility)
  }
  window.addEventListener('focus', onWindowWake)
  window.addEventListener('online', onWindowWake)
  return () => {
    if (hasDocumentEvents && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibility)
    }
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', onWindowWake)
      window.removeEventListener('online', onWindowWake)
    }
  }
}

export function subscribeProjectEvents(
  projectId: string,
  onEvent: (event: ProjectLiveEvent) => void,
  deps: ProjectLiveEventsDeps = {},
): () => void {
  const createSource = deps.createEventSource ?? defaultCreateEventSource
  const schedule = deps.schedule ?? ((cb, ms) => window.setTimeout(cb, ms))
  const unschedule = deps.unschedule ?? ((timer) => window.clearTimeout(timer as number))
  const now = deps.now ?? (() => Date.now())
  const isVisible = deps.isVisible ?? defaultIsVisible
  const subscribeWake = deps.subscribeWake ?? defaultSubscribeWake
  const reconnectBackoffMs = deps.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS
  const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const fallbackPollMs = deps.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS
  const staleOnWakeMs = deps.staleOnWakeMs ?? DEFAULT_STALE_ON_WAKE_MS
  const wakeSyncMinIntervalMs = deps.wakeSyncMinIntervalMs ?? DEFAULT_WAKE_SYNC_MIN_INTERVAL_MS

  const url = `/api/projects/${encodeURIComponent(projectId)}/events`

  let disposed = false
  let source: BoardEventSourceLike | null = null
  let connected = false
  let reconnectAttempt = 0
  let lastActivityAt = 0
  let lastWakeSyncAt = 0

  let reconnectTimer: unknown
  let connectTimeoutTimer: unknown
  let watchdogTimer: unknown
  let fallbackPollTimer: unknown

  const clearTimer = (timer: unknown): undefined => {
    if (timer !== undefined) unschedule(timer)
    return undefined
  }

  const closeCurrentSource = () => {
    if (!source) return
    const prev = source
    source = null
    prev.onerror = null
    prev.onopen = null
    try {
      prev.close()
    } catch {
      // Closing a broken EventSource must never throw.
    }
  }

  const stopFallbackPoll = () => {
    fallbackPollTimer = clearTimer(fallbackPollTimer)
  }

  const scheduleFallbackPoll = () => {
    if (disposed || connected || fallbackPollTimer !== undefined) return
    fallbackPollTimer = schedule(() => {
      fallbackPollTimer = undefined
      if (disposed || connected) return
      if (isVisible()) onEvent({ type: 'board.sync-needed' })
      scheduleFallbackPoll()
    }, fallbackPollMs)
  }

  const armWatchdog = () => {
    watchdogTimer = clearTimer(watchdogTimer)
    connectTimeoutTimer = clearTimer(connectTimeoutTimer)
    watchdogTimer = schedule(() => {
      watchdogTimer = undefined
      if (disposed) return
      connected = false
      closeCurrentSource()
      scheduleFallbackPoll()
      if (isVisible()) onEvent({ type: 'board.sync-needed' })
      scheduleReconnect()
    }, heartbeatTimeoutMs)
  }

  const armConnectTimeout = (expected: BoardEventSourceLike) => {
    connectTimeoutTimer = clearTimer(connectTimeoutTimer)
    connectTimeoutTimer = schedule(() => {
      connectTimeoutTimer = undefined
      if (disposed || source !== expected || connected) return
      closeCurrentSource()
      scheduleFallbackPoll()
      if (isVisible()) onEvent({ type: 'board.sync-needed' })
      scheduleReconnect()
    }, connectTimeoutMs)
  }

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== undefined) return
    const delay = reconnectBackoffMs[Math.min(reconnectAttempt, reconnectBackoffMs.length - 1)] ?? 10_000
    reconnectAttempt += 1
    reconnectTimer = schedule(() => {
      reconnectTimer = undefined
      openSource()
    }, delay)
  }

  const openSource = () => {
    if (disposed) return
    reconnectTimer = clearTimer(reconnectTimer)
    connectTimeoutTimer = clearTimer(connectTimeoutTimer)
    watchdogTimer = clearTimer(watchdogTimer)
    closeCurrentSource()
    connected = false

    const next = createSource(url)
    if (!next) return
    source = next
    scheduleFallbackPoll()
    armConnectTimeout(next)

    const markAlive = () => {
      if (disposed || source !== next) return
      connected = true
      reconnectAttempt = 0
      lastActivityAt = now()
      stopFallbackPoll()
      armWatchdog()
    }

    const handle = (eventType: 'board.ready' | 'board.ping' | 'board.updated' | 'board.viewport') => (
      message: MessageEvent<string>,
    ) => {
      if (disposed || source !== next) return
      markAlive()
      try {
        const parsed = JSON.parse(message.data) as Record<string, unknown>
        if (eventType === 'board.ready' && typeof parsed.revision === 'number') {
          onEvent({ type: 'board.ready', revision: parsed.revision })
        } else if (eventType === 'board.ping' && typeof parsed.revision === 'number') {
          onEvent({ type: 'board.ping', revision: parsed.revision })
        } else if (eventType === 'board.updated' && typeof parsed.revision === 'number') {
          onEvent({
            type: 'board.updated',
            revision: parsed.revision,
            writer: typeof parsed.writer === 'string' ? parsed.writer : null,
          })
        } else if (eventType === 'board.viewport' && parsed.action && typeof parsed.action === 'object') {
          onEvent({
            type: 'board.viewport',
            ...(typeof parsed.revision === 'number' ? { revision: parsed.revision } : {}),
            action: parsed.action as Extract<ProjectLiveEvent, { type: 'board.viewport' }>['action'],
          })
        }
      } catch {
        // Ignore malformed SSE payloads rather than breaking the live listener.
      }
    }

    next.addEventListener('ready', handle('board.ready'))
    next.addEventListener('ping', handle('board.ping'))
    next.addEventListener('board.updated', handle('board.updated'))
    next.addEventListener('board.viewport', handle('board.viewport'))

    next.onerror = () => {
      if (disposed || source !== next) return
      connected = false
      watchdogTimer = clearTimer(watchdogTimer)
      scheduleFallbackPoll()
      if (next.readyState === EVENT_SOURCE_CLOSED) {
        closeCurrentSource()
        connectTimeoutTimer = clearTimer(connectTimeoutTimer)
        scheduleReconnect()
      } else {
        // Browser EventSource is retrying automatically (CONNECTING); guard
        // against a permanently wedged reconnect attempt.
        armConnectTimeout(next)
      }
    }
  }

  const handleWake = () => {
    if (disposed || !isVisible()) return
    const currentNow = now()
    const streamStale = !source
      || source.readyState !== EVENT_SOURCE_OPEN
      || !connected
      || (lastActivityAt > 0 && currentNow - lastActivityAt > staleOnWakeMs)
    if (streamStale) {
      reconnectAttempt = 0
      openSource()
    }
    if (currentNow - lastWakeSyncAt >= wakeSyncMinIntervalMs) {
      lastWakeSyncAt = currentNow
      onEvent({ type: 'board.sync-needed' })
    }
  }

  const unsubscribeWake = subscribeWake(handleWake)
  openSource()

  return () => {
    disposed = true
    unsubscribeWake()
    reconnectTimer = clearTimer(reconnectTimer)
    connectTimeoutTimer = clearTimer(connectTimeoutTimer)
    watchdogTimer = clearTimer(watchdogTimer)
    fallbackPollTimer = clearTimer(fallbackPollTimer)
    closeCurrentSource()
  }
}