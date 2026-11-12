import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { freshResultsFor, MAX_FRESH_RESULTS, targetWithFreshResults } from './assistantFreshResults.js'
import type { SelectionRef } from './konva/selection.js'
import type { CanvasItem } from './konva/types.js'

const result = (id: string, extra: Partial<CanvasItem> = {}) => ({
  id, kind: 'image', x: 0, y: 0, w: 10, h: 10, src: `/media/${id}.png`, sourceJobId: `job-${id}`, ...extra,
}) as CanvasItem
function memory() {
  const data = new Map<string, string>()
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) }
}
const ask = (items: CanvasItem[], storage: ReturnType<typeof memory> | null, extra: { attached?: string[]; hasHistory?: boolean; requireAsset?: boolean } = {}) =>
  freshResultsFor({ conversationId: 'c1', items, storage, attached: new Set(extra.attached ?? []), hasHistory: extra.hasHistory ?? true, requireAsset: extra.requireAsset ?? false })

test('первый вопрос нового диалога ничего не прикрепляет, а результат после него прикрепляется один раз', () => {
  const storage = memory()
  const first = ask([result('old')], storage, { hasHistory: false })
  assert.deepEqual(first.refs, [])
  first.commit()
  const second = ask([result('old'), result('new')], storage)
  assert.deepEqual(second.refs.map((ref) => ref.shapeId), ['new'])
  second.commit()
  assert.deepEqual(ask([result('old'), result('new')], storage).refs, [])
})

test('неудачная отправка не теряет результат: он прикрепится к следующему вопросу', () => {
  const storage = memory()
  ask([], storage, { hasHistory: false }).commit()
  assert.deepEqual(ask([result('a')], storage).refs.map((ref) => ref.shapeId), ['a'])
  assert.deepEqual(ask([result('a')], storage).refs.map((ref) => ref.shapeId), ['a'])
})

test('диалог старше памяти получает один последний результат, а не всю доску', () => {
  assert.deepEqual(ask([result('a'), result('b')], memory()).refs.map((ref) => ref.shapeId), ['b'])
})

test('прикрепляются только новые картинки-результаты и не больше предела', () => {
  const storage = memory()
  ask([], storage).commit()
  const items = [
    result('import', { sourceJobId: undefined }),
    result('clip', { kind: 'video' }),
    result('anim', { mime: 'image/gif' }),
    result('chosen'),
    ...Array.from({ length: MAX_FRESH_RESULTS + 2 }, (_, index) => result(`r${index}`)),
  ]
  const refs = ask(items, storage, { attached: ['chosen'] }).refs.map((ref) => ref.shapeId)
  assert.deepEqual(refs, ['r2', 'r3', 'r4', 'r5'])
})

test('на сетевой доске картинка без файла команды не прикрепляется', () => {
  const storage = memory()
  ask([], storage).commit()
  assert.deepEqual(ask([result('ghost')], storage, { requireAsset: true }).refs, [])
  assert.deepEqual(ask([result('good', { assetId: 'ast_1' })], storage, { requireAsset: true }).refs.map((ref) => ref.shapeId), ['good'])
})

test('модель, не принимающая столько референсов, не срывает вопрос', () => {
  const ref = (shapeId: string) => ({ shapeId, kind: 'image', label: shapeId, src: `/media/${shapeId}` }) as SelectionRef
  const chosen = ref('chosen'), extra = ref('extra')
  const resolve = (refs: SelectionRef[]) => {
    if (refs.length > 1) throw Error('too many')
    return refs.length
  }
  assert.deepEqual(targetWithFreshResults([chosen, extra], [extra], resolve), { refs: [chosen], target: 1 })
  assert.throws(() => targetWithFreshResults([chosen, extra], [], resolve), /too many/)
})

test('компьютер и планшет передают доску в отправку вопроса', () => {
  for (const file of ['PromptBar.tsx', '../../tablet/TabletPrompt.tsx']) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(source, /boardMemoryEnabled[^\n]*\n\s*\}\), \(\) => store\.getItems\(\)(?:, assistantWorkspace\.enabled)?\)/, file)
  }
})
