// @ts-expect-error Тест запускается через tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import test from 'node:test'
import type { TabLockApi } from './deviceIdentity'
import { BOARD_LEASE_PREFIX, BOARD_LEASE_WAIT_MS, watchBoardLease } from './boardTabLease'

// Кто из вкладок браузера на экране с доской — см. boardTabLease.

interface Waiter {
  callback: (lock: unknown) => unknown
  resolve(value: unknown): void
  reject(error: unknown): void
}

// Настоящих Web Locks в Node нет — это их маленькая копия: замок исключающий,
// очередь живая, первая просьба в ней получает замок, как только он освободится.
function fakeLocks() {
  const owner = new Map<string, Waiter>()
  const line = new Map<string, Waiter[]>()
  const handOver = (name: string) => {
    if (owner.has(name)) return
    const next = line.get(name)?.shift()
    if (!next) return
    owner.set(name, next)
    const letGo = () => {
      if (owner.get(name) !== next) return
      owner.delete(name)
      handOver(name)
    }
    Promise.resolve(next.callback({ name })).then(
      (value) => { letGo(); next.resolve(value) },
      (error) => { letGo(); next.reject(error) },
    )
  }
  const request = (
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => unknown,
  ) => new Promise((resolve, reject) => {
    const waiter: Waiter = { callback, resolve, reject }
    options.signal?.addEventListener('abort', () => {
      // Замок уже у нас: отмена на него не действует, только на очередь.
      if (owner.get(name) === waiter) return
      const queue = line.get(name)
      const index = queue?.indexOf(waiter) ?? -1
      if (queue && index >= 0) queue.splice(index, 1)
      waiter.reject(new Error('AbortError'))
    })
    if (options.ifAvailable && owner.has(name)) {
      resolve(callback(null))
      return
    }
    line.set(name, [...(line.get(name) ?? []), waiter])
    handOver(name)
  })
  const locks: TabLockApi = { request }
  return locks
}

async function settle(times = 12) {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

function tab(locks: TabLockApi | null, board = 'доска') {
  const events: string[] = []
  let expire: (() => void) | null = null
  const watch = watchBoardLease(board, {
    onGranted: () => { events.push('получил') },
    onTimeout: () => { events.push('не дождался') },
    onUnavailable: () => { events.push('замков нет') },
  }, {
    locks,
    // Настоящий setTimeout срабатывает один раз — заглушка тоже.
    schedule: (callback) => { expire = () => { expire = null; callback() }; return 1 },
    unschedule: (timer) => { if (timer === 1) expire = null },
  })
  return {
    events,
    watch,
    /** Наступило BOARD_LEASE_WAIT_MS с момента просьбы. */
    timePasses() { expire?.() },
  }
}

test('свободный замок достаётся сразу', async () => {
  const first = tab(fakeLocks())
  await settle()
  assert.deepEqual(first.events, ['получил'])
  first.timePasses()
  assert.deepEqual(first.events, ['получил'], 'после ответа вопрос закрыт')
})

test('срок ожидания — полсекунды: отпускают замок за миллисекунды', () => {
  assert.equal(BOARD_LEASE_WAIT_MS, 500)
  assert.equal(BOARD_LEASE_PREFIX, 'canai-board:')
})

test('занятый замок ждут, а не отбирают', async () => {
  const locks = fakeLocks()
  const first = tab(locks)
  const second = tab(locks)
  await settle()
  assert.deepEqual(first.events, ['получил'])
  // Спрятанная вкладка отпускает замок мгновенно, поэтому пока тишина: может
  // быть, соседняя прячется прямо сейчас.
  assert.deepEqual(second.events, [])
  second.timePasses()
  assert.deepEqual(second.events, ['не дождался'])
  second.timePasses()
  assert.deepEqual(second.events, ['не дождался'], 'о том же не говорят дважды')
})

test('соседняя вкладка спряталась или закрылась — ждущий получает замок сам', async () => {
  const locks = fakeLocks()
  const first = tab(locks)
  const second = tab(locks)
  await settle()
  second.timePasses()
  first.watch.cancel()
  await settle()
  assert.deepEqual(second.events, ['не дождался', 'получил'])
})

test('отменённую просьбу замком не награждают', async () => {
  // Вкладку спрятали, пока она ждала: замок ей не нужен, а «отказ» браузера на
  // отменённую просьбу не должен читаться как «замков нет».
  const locks = fakeLocks()
  const first = tab(locks)
  const second = tab(locks)
  await settle()
  second.timePasses()
  second.watch.cancel()
  first.watch.cancel()
  await settle()
  assert.deepEqual(second.events, ['не дождался'])
})

test('отмена отдаёт замок, который уже у нас', async () => {
  const locks = fakeLocks()
  const first = tab(locks)
  const second = tab(locks)
  await settle()
  first.watch.cancel()
  await settle()
  assert.deepEqual(second.events, ['получил'])
})

test('повторная отмена безвредна', async () => {
  const locks = fakeLocks()
  const first = tab(locks)
  const second = tab(locks)
  await settle()
  first.watch.cancel()
  first.watch.cancel()
  await settle()
  assert.deepEqual(second.events, ['получил'])
})

test('без замков говорят об этом сразу и ничего не ждут', async () => {
  const withoutLocks = tab(null)
  assert.deepEqual(withoutLocks.events, ['замков нет'])
  await settle()
  withoutLocks.timePasses()
  assert.deepEqual(withoutLocks.events, ['замков нет'])
})

test('отказ браузера равен отсутствию замков', async () => {
  const refusing: TabLockApi = {
    request: () => Promise.reject(new Error('SecurityError')),
  }
  const refused = tab(refusing)
  await settle()
  assert.deepEqual(refused.events, ['замков нет'])
  // Вопрос закрыт: опоздавший таймер не должен сказать «не дождался».
  refused.timePasses()
  assert.deepEqual(refused.events, ['замков нет'])
})

test('замок просится по имени доски', () => {
  const asked: string[] = []
  const recording: TabLockApi = {
    request: (name, _options, callback) => {
      asked.push(name)
      return Promise.resolve(callback({ name }))
    },
  }
  tab(recording, 'board-42')
  assert.deepEqual(asked, ['canai-board:board-42'])
})

test('замки разных досок не мешают друг другу', async () => {
  const locks = fakeLocks()
  const onFirst = tab(locks, 'первая')
  const onSecond = tab(locks, 'вторая')
  await settle()
  assert.deepEqual(onFirst.events, ['получил'])
  assert.deepEqual(onSecond.events, ['получил'])
})
