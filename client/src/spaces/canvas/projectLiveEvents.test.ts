import assert from 'node:assert/strict'
import test from 'node:test'
import {
  subscribeProjectEvents,
  type BoardEventSourceLike,
  type ProjectLiveEvent,
} from './projectLiveEvents.js'

class FakeEventSource implements BoardEventSourceLike {
  readyState = 0
  onerror: ((event: Event) => void) | null = null
  onopen: ((event: Event) => void) | null = null
  closed = false
  private listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>()

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  emit(type: string, data: unknown): void {
    if (this.closed) return
    this.readyState = 1
    const list = this.listeners.get(type) ?? []
    const payload = typeof data === 'string' ? data : JSON.stringify(data)
    for (const listener of [...list]) {
      listener({ data: payload } as MessageEvent<string>)
    }
  }

  fail(nextReadyState: 0 | 2): void {
    if (this.closed) return
    this.readyState = nextReadyState
    this.onerror?.({} as Event)
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }
}

interface ScheduledTask {
  id: number
  at: number
  cb: () => void
  cancelled: boolean
}

function fakeClock(initialNow = 10_000) {
  let current = initialNow
  let nextId = 1
  const tasks: ScheduledTask[] = []

  return {
    now: () => current,
    schedule: (cb: () => void, delayMs: number) => {
      const task: ScheduledTask = { id: nextId++, at: current + delayMs, cb, cancelled: false }
      tasks.push(task)
      return task.id
    },
    unschedule: (timer: unknown) => {
      const found = tasks.find((t) => t.id === timer)
      if (found) found.cancelled = true
    },
    advance(ms: number) {
      const target = current + ms
      while (true) {
        const due = tasks
          .filter((t) => !t.cancelled && t.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (!due) break
        due.cancelled = true
        current = due.at
        due.cb()
      }
      current = target
    },
  }
}

test('subscribeProjectEvents reconnects after EventSource enters CLOSED and stops fallback polling once ready', () => {
  const clock = fakeClock()
  const sources: FakeEventSource[] = []
  const events: ProjectLiveEvent[] = []

  const unsub = subscribeProjectEvents('board-1', (e) => events.push(e), {
    createEventSource: (url) => {
      const src = new FakeEventSource(url)
      sources.push(src)
      return src
    },
    schedule: clock.schedule,
    unschedule: clock.unschedule,
    now: clock.now,
    isVisible: () => true,
    subscribeWake: () => () => {},
    reconnectBackoffMs: [100, 200],
    fallbackPollMs: 500,
    connectTimeoutMs: 5_000,
    heartbeatTimeoutMs: 2_000,
  })

  assert.equal(sources.length, 1)
  assert.equal(sources[0]!.url, '/api/projects/board-1/events')

  // Server restart / 503 closes the EventSource permanently unless we recreate it.
  sources[0]!.fail(2)
  assert.equal(sources[0]!.closed, true)

  clock.advance(100)
  assert.equal(sources.length, 2, 'must open a fresh EventSource after backoff')

  sources[1]!.emit('ready', { projectId: 'board-1', revision: 7 })
  assert.deepEqual(events, [{ type: 'board.ready', revision: 7 }])

  // While connected and receiving pings, no fallback board.sync-needed should fire.
  clock.advance(1_500)
  sources[1]!.emit('ping', { projectId: 'board-1', revision: 8 })
  assert.deepEqual(events, [
    { type: 'board.ready', revision: 7 },
    { type: 'board.ping', revision: 8 },
  ])

  unsub()
  assert.equal(sources[1]!.closed, true)
})

test('subscribeProjectEvents watchdog recycles silent SSE and runs fallback polling while disconnected', () => {
  const clock = fakeClock()
  const sources: FakeEventSource[] = []
  const events: ProjectLiveEvent[] = []

  const unsub = subscribeProjectEvents('board-2', (e) => events.push(e), {
    createEventSource: (url) => {
      const src = new FakeEventSource(url)
      sources.push(src)
      return src
    },
    schedule: clock.schedule,
    unschedule: clock.unschedule,
    now: clock.now,
    isVisible: () => true,
    subscribeWake: () => () => {},
    reconnectBackoffMs: [200],
    fallbackPollMs: 300,
    connectTimeoutMs: 5_000,
    heartbeatTimeoutMs: 1_000,
  })

  sources[0]!.emit('ready', { projectId: 'board-2', revision: 3 })

  // Silence beyond heartbeatTimeoutMs means a half-open / wedged TCP stream.
  clock.advance(1_000)
  assert.equal(sources[0]!.closed, true)
  assert.equal(events.some((e) => e.type === 'board.sync-needed'), true)

  // Reconnect opens after backoff; if it does not receive ready, fallback polls kick in.
  clock.advance(200)
  assert.equal(sources.length, 2)
  const syncCountBefore = events.filter((e) => e.type === 'board.sync-needed').length
  clock.advance(350)
  assert.ok(events.filter((e) => e.type === 'board.sync-needed').length > syncCountBefore)

  unsub()
})

test('subscribeProjectEvents triggers throttled sync-needed and revives stale SSE on tab wake', () => {
  const clock = fakeClock()
  const sources: FakeEventSource[] = []
  const events: ProjectLiveEvent[] = []
  let triggerWake: (() => void) | null = null

  const unsub = subscribeProjectEvents('board-3', (e) => events.push(e), {
    createEventSource: (url) => {
      const src = new FakeEventSource(url)
      sources.push(src)
      return src
    },
    schedule: clock.schedule,
    unschedule: clock.unschedule,
    now: clock.now,
    isVisible: () => true,
    subscribeWake: (cb) => {
      triggerWake = cb
      return () => { triggerWake = null }
    },
    staleOnWakeMs: 1_000,
    wakeSyncMinIntervalMs: 500,
    heartbeatTimeoutMs: 10_000,
  })

  sources[0]!.emit('ready', { projectId: 'board-3', revision: 10 })

  // Returning to the tab after being away > staleOnWakeMs revives SSE and asks for sync.
  clock.advance(1_500)
  triggerWake?.()
  assert.equal(sources.length, 2, 'must reconnect stale stream on wake')
  assert.equal(events.filter((e) => e.type === 'board.sync-needed').length, 1)

  // Immediate double wake (visibilitychange + focus together) is throttled to one sync.
  clock.advance(50)
  sources[1]!.emit('ready', { projectId: 'board-3', revision: 10 })
  triggerWake?.()
  assert.equal(events.filter((e) => e.type === 'board.sync-needed').length, 1)

  // After throttle window passes, waking again requests a fresh check.
  clock.advance(600)
  triggerWake?.()
  assert.equal(events.filter((e) => e.type === 'board.sync-needed').length, 2)

  unsub()
})