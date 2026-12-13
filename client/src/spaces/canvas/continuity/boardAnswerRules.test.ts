// @ts-expect-error Тест запускается через tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import test from 'node:test'
import type { BoardHolder } from '../../../types'
import { decideBoardAnswer } from './boardAnswerRules'

// Таблица решений для ответа сервера — см. boardAnswerRules.

const SIBLING: BoardHolder = { clientId: 'браузер~соседняя-вкладка', device: 'Windows', since: 1, lastSeen: 1 }
const TABLET: BoardHolder = { clientId: 'ipad~вкладка', device: 'iPad', since: 1, lastSeen: 1 }

function decide(over: Partial<Parameters<typeof decideBoardAnswer>[0]>) {
  return decideBoardAnswer({
    mine: false,
    holderElsewhere: null,
    confirmed: false,
    leaseHeld: false,
    sameBrowser: (owner: string) => owner.startsWith('браузер~'),
    silentTooLong: false,
    ...over,
  })
}

test('без замка вкладка только смотрит и доску не занимает', () => {
  // Свою — взятую без замка — держит спокойно.
  assert.deepEqual(decide({ mine: true }), { kind: 'hold' })
  assert.deepEqual(decide({ mine: true, confirmed: true }), { kind: 'hold' })
  // Чужую показывает, чью бы то ни было.
  assert.deepEqual(decide({ holderElsewhere: SIBLING }), { kind: 'state', status: 'other' })
  assert.deepEqual(decide({ holderElsewhere: TABLET }), { kind: 'state', status: 'other' })
  // Свободную не занимает, пока не решится, что её держатель завис.
  assert.deepEqual(decide({}), { kind: 'state', status: 'unknown' })
  assert.deepEqual(decide({ silentTooLong: true }), { kind: 'claim' })
})

test('с замком вкладка — единственная в браузере, кто может держать доску', () => {
  assert.deepEqual(decide({ leaseHeld: true, mine: true }), { kind: 'state', status: 'mine' })
  // Свободна — занимает.
  assert.deepEqual(decide({ leaseHeld: true }), { kind: 'claim' })
  // «Чужая» от своей вкладки — устаревание, а не отказ.
  assert.deepEqual(decide({ leaseHeld: true, holderElsewhere: SIBLING }), { kind: 'claim' })
})

test('нас сменили, когда мы уже держали, — уступаем; планшет — не свой', () => {
  assert.deepEqual(
    decide({ leaseHeld: true, holderElsewhere: SIBLING, confirmed: true }),
    { kind: 'yield', holder: SIBLING },
  )
  // Перед планшетом замок не уступают: он нашего замка не знает.
  assert.deepEqual(decide({ leaseHeld: true, holderElsewhere: TABLET, confirmed: true }), { kind: 'state', status: 'other' })
})
