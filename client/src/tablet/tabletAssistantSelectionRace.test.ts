import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAssistantSelectionRaceGuard,
  readLatestAssistantSelection,
  runLatestAssistantSelection,
} from './tabletAssistantSelectionRace'

type Deferred<T> = {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((next, fail) => {
    resolve = next
    reject = fail
  })
  return { promise, resolve, reject }
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = read()
    if (value !== undefined) return value
    await Promise.resolve()
  }
  throw new Error('Timed out waiting for deferred selection')
}

test('последний выбор профиля побеждает и серверная запись остаётся последней', async () => {
  const guard = createAssistantSelectionRaceGuard()
  const pending = new Map<string, Deferred<{ activeId: string }>>()
  let activeId = 'A'
  let busyId: string | null = null
  let persistedId = 'A'

  const select = async (nextId: string): Promise<void> => {
    busyId = nextId
    await runLatestAssistantSelection(
      guard,
      async () => {
        const wait = deferred<{ activeId: string }>()
        pending.set(nextId, wait)
        const result = await wait.promise
        persistedId = result.activeId
        return result
      },
      result => { activeId = result.activeId },
      () => { activeId = 'A' },
      () => { busyId = null },
    )
  }

  const selectingB = select('B')
  const selectingC = select('C')
  await waitFor(() => pending.get('B'))
  assert.equal(pending.has('C'), false, 'the later mutation waits for the earlier server write')
  pending.get('B')!.resolve({ activeId: 'B' })
  await waitFor(() => pending.get('C'))
  pending.get('C')!.resolve({ activeId: 'C' })
  await selectingC
  await selectingB

  assert.equal(activeId, 'C')
  assert.equal(persistedId, 'C')
  assert.equal(busyId, null)
})

test('устаревшая ошибка профиля не откатывает более новый выбор', async () => {
  const guard = createAssistantSelectionRaceGuard()
  const pending = new Map<string, Deferred<{ activeId: string }>>()
  let activeId = 'A'
  let errors = 0

  const select = async (nextId: string): Promise<void> => runLatestAssistantSelection(
    guard,
    async () => {
      const wait = deferred<{ activeId: string }>()
      pending.set(nextId, wait)
      return wait.promise
    },
    result => { activeId = result.activeId },
    () => { errors += 1; activeId = 'A' },
    () => {},
  )

  const selectingB = select('B')
  const selectingC = select('C')
  await waitFor(() => pending.get('B'))
  pending.get('B')!.reject(new Error('old request failed'))
  await waitFor(() => pending.get('C'))
  pending.get('C')!.resolve({ activeId: 'C' })
  await selectingC
  await selectingB

  assert.equal(activeId, 'C')
  assert.equal(errors, 0)
})

test('устаревший ответ списка профилей не затирает свежую перезагрузку', async () => {
  const guard = createAssistantSelectionRaceGuard()
  const pending = new Map<string, Deferred<string>>()
  let loaded = ''

  const load = async (label: string): Promise<void> => {
    const attempt = guard.begin()
    const wait = deferred<string>()
    pending.set(label, wait)
    const value = await wait.promise
    if (attempt.isCurrent()) loaded = value
  }

  const old = load('old')
  const fresh = load('fresh')
  pending.get('fresh')!.resolve('fresh list')
  await fresh
  pending.get('old')!.resolve('old list')
  await old

  assert.equal(loaded, 'fresh list')
})

test('новый потребитель списка ждёт уже поставленный в очередь выбор', async () => {
  const scope = 'queued-list-after-selection'
  const selectionGuard = createAssistantSelectionRaceGuard()
  const selecting = deferred<{ activeId: string }>()
  let selectionStarted = false
  let listStarted = false

  const selectingB = runLatestAssistantSelection(
    selectionGuard,
    async () => {
      selectionStarted = true
      return selecting.promise
    },
    () => {},
    () => {},
    () => {},
    scope,
  )
  await waitFor(() => selectionStarted ? true : undefined)

  const list = readLatestAssistantSelection(scope, async () => {
    listStarted = true
    return { activeId: 'B' }
  })
  await Promise.resolve()
  assert.equal(listStarted, false, 'the remounted consumer must not list before the pending write')

  selecting.resolve({ activeId: 'B' })
  await Promise.all([selectingB, list])
  assert.equal(listStarted, true)
})

test('список, начатый до выбора, повторяется после записи и возвращает свежий профиль', async () => {
  const scope = 'list-before-selection'
  const selectionGuard = createAssistantSelectionRaceGuard()
  const firstList = deferred<{ activeId: string }>()
  const selectingB = deferred<{ activeId: string }>()
  const calls: string[] = []
  let selectionStarted = false

  const list = readLatestAssistantSelection(scope, async () => {
    calls.push(`list-${calls.length + 1}`)
    return calls.length === 1 ? firstList.promise : { activeId: 'B' }
  })
  await waitFor(() => calls.length === 1 ? true : undefined)

  const selecting = runLatestAssistantSelection(
    selectionGuard,
    async () => {
      selectionStarted = true
      return selectingB.promise
    },
    () => {},
    () => {},
    () => {},
    scope,
  )
  firstList.resolve({ activeId: 'A' })
  await waitFor(() => selectionStarted ? true : undefined)
  assert.deepEqual(calls, ['list-1'], 'the retry must stay behind the queued selection write')

  selectingB.resolve({ activeId: 'B' })
  const result = await list
  await selecting

  assert.deepEqual(calls, ['list-1', 'list-2'])
  assert.equal(result.activeId, 'B')
})

test('ошибка последнего выбора откатывается к последнему подтверждённому профилю', async () => {
  const guard = createAssistantSelectionRaceGuard()
  const pending = new Map<string, Deferred<{ activeId: string }>>()
  let visible = 'A'
  let confirmed = 'A'

  const select = async (nextId: string): Promise<void> => runLatestAssistantSelection(
    guard,
    async () => {
      const wait = deferred<{ activeId: string }>()
      pending.set(nextId, wait)
      return wait.promise
    },
    result => { confirmed = result.activeId; visible = result.activeId },
    () => { visible = confirmed },
    () => {},
    'rollback-test',
    result => { confirmed = result.activeId },
  )

  const b = select('B')
  const c = select('C')
  await waitFor(() => pending.get('B'))
  pending.get('B')!.reject(new Error('B failed'))
  await waitFor(() => pending.get('C'))
  pending.get('C')!.reject(new Error('C failed'))
  await Promise.all([b, c])
  assert.equal(visible, 'A')

  const b2 = select('B2')
  const c2 = select('C2')
  await waitFor(() => pending.get('B2'))
  pending.get('B2')!.resolve({ activeId: 'B2' })
  await waitFor(() => pending.get('C2'))
  pending.get('C2')!.reject(new Error('C2 failed'))
  await Promise.all([b2, c2])
  assert.equal(confirmed, 'B2')
  assert.equal(visible, 'B2')
})
