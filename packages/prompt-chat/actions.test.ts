import assert from 'node:assert/strict'
import test from 'node:test'
import {
  characterStageForActions,
  parseAssistantActions,
  type PrepareGenerationAction,
} from './actions.js'

function card(title: string, prompt: string, patch: Partial<PrepareGenerationAction> = {}): PrepareGenerationAction {
  return {
    kind: 'prepare-generation',
    title,
    prompt,
    mediaKind: 'image',
    references: [],
    ...patch,
  }
}

test('generation cards preserve an explicit character stage and reject unknown markers', () => {
  const portrait = parseAssistantActions([card('Casting', 'A single casting portrait.', { characterStage: 'portrait' })])[0]
  assert.equal(portrait?.kind, 'prepare-generation')
  if (portrait?.kind !== 'prepare-generation') throw new Error('portrait card missing')
  assert.equal(portrait.characterStage, 'portrait')
  assert.deepEqual(parseAssistantActions([card('Bad stage', 'A shot.', { characterStage: 'portrait-first' as never })]), [])
})

test('legacy Russian multi-shot cards infer one portrait, dependent hands, and independent product', () => {
  const portrait = card('Кастинг-портрет героини', 'Один реалистичный портрет героини в нейтральной студии, один человек, без упаковки и текста.')
  const hands = card('Кадр 2 — руки героини', 'Та же женщина в сцене: крупный план рук героини, сохраняем внешность и костюм.')
  const product = card('Продуктовый кадр', 'Чистый продуктовый packshot оригинальной бутылки на однотонном фоне, без человека.', {
    references: [{ path: 'refs/product.png', role: 'verified product original', kind: 'image' }],
  })
  // This is the shape read back from a legacy persisted message: no marker,
  // but ordinary action fields and exact product reference are retained.
  const parsed = parseAssistantActions(JSON.parse(JSON.stringify([portrait, hands, product])))
  const stages = characterStageForActions(parsed)
  assert.deepEqual(parsed.map(action => stages.get(action)), ['portrait', 'uses-portrait', 'independent'])
  assert.equal((parsed[2] as PrepareGenerationAction).references[0]?.path, 'refs/product.png')
})

test('legacy English multi-shot cards infer portrait dependencies without product-name knowledge', () => {
  const portrait = card('Character casting portrait', 'One realistic single portrait of the heroine, neutral studio, no packaging.')
  const keyframe = card('Shot 3 — heroine reaches for the glass', 'The same woman reaches for a glass; keep her face, hair and wardrobe consistent.')
  const product = card('Product-only packshot', 'A clean packshot of the original bottle on a seamless background, no person.', {
    references: [{ path: 'refs/original.png', role: 'confirmed product original', kind: 'image' }],
  })
  const persisted = JSON.parse(JSON.stringify([portrait, keyframe, product])) as PrepareGenerationAction[]
  const stages = characterStageForActions(persisted)
  assert.deepEqual(persisted.map(action => stages.get(action)), ['portrait', 'uses-portrait', 'independent'])
  assert.equal(persisted[2]!.references[0]?.path, 'refs/original.png')
})

test('a one-off portrait or negative/look wording does not create an inferred dependency', () => {
  const one = card('Mood portrait', 'An abstract room, negative prompt: no portrait, no person; soft light.')
  const stages = characterStageForActions([one])
  assert.equal(stages.get(one), 'independent')

  const unrelated = card('Colour look', 'Negative prompt: no character portrait. Abstract colour study only.')
  const batch = characterStageForActions([one, unrelated])
  assert.equal(batch.get(one), 'independent')
  assert.equal(batch.get(unrelated), 'independent')
})

test('follow-up storyboard shots referencing an existing board portrait do not re-create a portrait gate', () => {
  const shot1 = card('Кадр 1 — хук', 'Крупный план героя на кухне, разговаривает в камеру.', {
    references: [{ source: 'board', itemId: 'portrait-1', role: 'Hero casting portrait', kind: 'image' }],
  })
  const shot2 = card('Кадр 2 — показ упаковки', 'Герой держит пачку Вэйли в руке.', {
    references: [
      { source: 'board', itemId: 'pack-1', role: 'Упаковка продукта', kind: 'image' },
      { source: 'board', itemId: 'portrait-1', role: 'Hero casting portrait', kind: 'image' },
    ],
  })
  const stages = characterStageForActions([shot1, shot2])
  assert.equal(stages.get(shot1), 'independent')
  assert.equal(stages.get(shot2), 'independent')
})
