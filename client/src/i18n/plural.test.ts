import assert from 'node:assert/strict'
import test from 'node:test'
import { PLURAL_UNITS, formatCount, pluralWord } from './plural.js'

test('pluralWord selects Russian one/few/many forms via Intl.PluralRules', () => {
  const cases: Array<[number, string, string, string]> = [
    [0, 'нод', 'объектов', 'клипов'],
    [1, 'нода', 'объект', 'клип'],
    [2, 'ноды', 'объекта', 'клипа'],
    [3, 'ноды', 'объекта', 'клипа'],
    [4, 'ноды', 'объекта', 'клипа'],
    [5, 'нод', 'объектов', 'клипов'],
    [11, 'нод', 'объектов', 'клипов'],
    [12, 'нод', 'объектов', 'клипов'],
    [14, 'нод', 'объектов', 'клипов'],
    [21, 'нода', 'объект', 'клип'],
    [22, 'ноды', 'объекта', 'клипа'],
    [25, 'нод', 'объектов', 'клипов'],
    [101, 'нода', 'объект', 'клип'],
    [111, 'нод', 'объектов', 'клипов'],
  ]
  for (const [n, node, obj, clip] of cases) {
    assert.equal(pluralWord('ru', n, PLURAL_UNITS.node), node, `node(${n})`)
    assert.equal(pluralWord('ru', n, PLURAL_UNITS.object), obj, `object(${n})`)
    assert.equal(pluralWord('ru', n, PLURAL_UNITS.clip), clip, `clip(${n})`)
  }
})

test('pluralWord and formatCount keep standard English one/other forms', () => {
  assert.equal(formatCount('en', 0, PLURAL_UNITS.error), '0 errors')
  assert.equal(formatCount('en', 1, PLURAL_UNITS.error), '1 error')
  assert.equal(formatCount('en', 2, PLURAL_UNITS.error), '2 errors')
  assert.equal(formatCount('en', 21, PLURAL_UNITS.error), '21 errors')
  assert.equal(formatCount('en', 1, PLURAL_UNITS.savedFrame), '1 saved frame')
  assert.equal(formatCount('en', 3, PLURAL_UNITS.savedFrame), '3 saved frames')
})
