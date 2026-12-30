import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  DesktopUpdateStatus,
} from '../../../packages/desktop-updates/protocol'
import {
  DesktopUpdateControllerImpl,
  PASSIVE_UPDATE_CHECK_INTERVAL_MS,
  PASSIVE_UPDATE_CHECK_STORAGE_KEY,
  hasAvailableDesktopUpdate,
  runPassiveDesktopUpdateCheck,
} from './desktopUpdateController'
import type { DesktopUpdateTransport } from './desktopUpdateApi'

const current = (version = '1.0.0') => ({ version, commit: 'abc', date: '2026-10-01' })

function transportOf(overrides: Partial<DesktopUpdateTransport> = {}): DesktopUpdateTransport {
  const base: DesktopUpdateTransport = {
    status: async () => ({ phase: 'idle', edition: 'full', current: current() }),
    check: async () => ({ phase: 'available', edition: 'full', current: current(), latest: { version: '1.1.0', commit: 'def', date: '2026-10-20', notes: ['Faster startup'], target: '1.1.0' } }),
    prepare: async () => ({ phase: 'preparing', edition: 'full', current: current(), jobId: 'job-1' }),
    apply: async () => ({ phase: 'restarting', edition: 'full', current: current(), jobId: 'job-1' }),
  }
  return { ...base, ...overrides }
}

test('check, prepare and apply share one status trace and stop at terminal phases', async () => {
  const trace: string[] = []
  let statusReads = 0
  const controller = new DesktopUpdateControllerImpl(transportOf({
    check: async () => { trace.push('check'); return { phase: 'available', edition: 'full', current: current(), latest: { version: '1.1.0', commit: 'def', date: null, notes: [], target: '1.1.0' } } },
    prepare: async () => { trace.push('prepare'); return { phase: 'preparing', edition: 'full', current: current(), jobId: 'job-1' } },
    apply: async () => { trace.push('apply'); return { phase: 'restarting', edition: 'full', current: current(), jobId: 'job-1' } },
    status: async () => {
      statusReads += 1
      if (statusReads === 1) return { phase: 'ready', edition: 'full', current: current(), jobId: 'job-1' }
      return { phase: 'complete', edition: 'full', current: current('1.1.0'), jobId: 'job-1' }
    },
  }), { pollIntervalMs: 0, sleep: async () => {}, maxWaitMs: 100 })

  const checked = await controller.check()
  assert.equal(checked.phase, 'available')
  const prepared = await controller.prepare('1.1.0')
  assert.equal(prepared.phase, 'ready')
  const applied = await controller.apply('job-1')
  assert.equal(applied.phase, 'complete')
  assert.deepEqual(trace, ['check', 'prepare', 'apply'])
  assert.equal(controller.getSnapshot()?.current.version, '1.1.0')
})

test('an ambiguous apply disconnect is recovered by status polling', async () => {
  let reads = 0
  const controller = new DesktopUpdateControllerImpl(transportOf({
    apply: async () => { throw Object.assign(new Error('gateway closed'), { status: 503 }) },
    status: async () => {
      reads += 1
      return reads === 1
        ? { phase: 'restarting', edition: 'local', current: current(), jobId: 'job-2' }
        : { phase: 'complete', edition: 'local', current: current('1.1.0'), jobId: 'job-2' }
    },
  }), { pollIntervalMs: 0, sleep: async () => {}, maxWaitMs: 100 })

  const result = await controller.apply('job-2')
  assert.equal(result.phase, 'complete')
  assert.equal(reads, 2)
})

test('cancel aborts a pending operation without turning it into a false success', async () => {
  let resolveStatus: ((status: DesktopUpdateStatus) => void) | undefined
  const controller = new DesktopUpdateControllerImpl(transportOf({
    check: (signal) => new Promise((resolve, reject) => {
      resolveStatus = resolve
      signal?.addEventListener('abort', () => reject(new DOMException('Update cancelled', 'AbortError')), { once: true })
    }),
  }), { maxWaitMs: 100 })
  const pending = controller.check()
  controller.cancel()
  resolveStatus?.({ phase: 'available', edition: 'full', current: current(), latest: { version: '1.1.0', commit: null, date: null, notes: [], target: '1.1.0' } })
  await assert.rejects(pending, /Abort|cancel/i)
})

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    snapshot: () => Object.fromEntries(data),
  }
}

test('passive update check loads cached status when checked within interval', async () => {
  const calls: string[] = []
  const now = 1_000_000_000
  const storage = memoryStorage({ [PASSIVE_UPDATE_CHECK_STORAGE_KEY]: String(now - 60_000) })
  const controller = {
    load: async () => { calls.push('load'); return { phase: 'up-to-date' as const, edition: 'local' as const, current: current() } },
    check: async () => { calls.push('check'); return { phase: 'available' as const, edition: 'local' as const, current: current() } },
  }
  const status = await runPassiveDesktopUpdateCheck(controller, { storage, now: () => now })
  assert.deepEqual(calls, ['load'])
  assert.equal(status?.phase, 'up-to-date')
})

test('passive update check runs check and persists timestamp when missing or stale', async () => {
  const calls: string[] = []
  const now = 2_000_000_000
  const storage = memoryStorage({ [PASSIVE_UPDATE_CHECK_STORAGE_KEY]: String(now - PASSIVE_UPDATE_CHECK_INTERVAL_MS - 1) })
  const controller = {
    load: async () => { calls.push('load'); return { phase: 'idle' as const, edition: 'local' as const, current: current() } },
    check: async () => { calls.push('check'); return { phase: 'available' as const, edition: 'local' as const, current: current(), latest: { version: '1.2.0', commit: 'abc', date: null, notes: [], target: '1.2.0' } } },
  }
  const status = await runPassiveDesktopUpdateCheck(controller, { storage, now: () => now })
  assert.deepEqual(calls, ['check'])
  assert.equal(storage.getItem(PASSIVE_UPDATE_CHECK_STORAGE_KEY), String(now))
  assert.equal(hasAvailableDesktopUpdate(status), true)
})

test('passive update check does not persist timestamp on error phase', async () => {
  const now = 3_000_000_000
  const storage = memoryStorage()
  const controller = {
    load: async () => ({ phase: 'idle' as const, edition: 'local' as const, current: current() }),
    check: async () => ({ phase: 'error' as const, edition: 'local' as const, current: current(), message: 'offline' }),
  }
  const status = await runPassiveDesktopUpdateCheck(controller, { storage, now: () => now })
  assert.equal(status?.phase, 'error')
  assert.equal(storage.getItem(PASSIVE_UPDATE_CHECK_STORAGE_KEY), null)
  assert.equal(hasAvailableDesktopUpdate(status), false)
  assert.equal(hasAvailableDesktopUpdate({ phase: 'ready', edition: 'local', current: current(), latest: { version: '1.2.0', commit: null, date: null, notes: [], target: '1.2.0' } }), true)
  assert.equal(hasAvailableDesktopUpdate({ phase: 'unsupported', edition: 'local', current: current() }), false)
  assert.equal(hasAvailableDesktopUpdate(null), false)
})
