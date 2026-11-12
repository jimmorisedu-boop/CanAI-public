import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantCostConfirmation } from './folderReviewConfirmation'
import { languageStore } from '../../i18n/language'
import type { CatalogModel } from '../../types'
import { estimatePromptChatCost } from './promptChatCost'

test('оценивает длинный ответ по входным и выходным токенам', () => {
  const model = {
    id: 'gemini',
    name: 'Gemini 3.8 Flash',
    kind: 'text',
    endpoint: 'openrouter/router',
    refs: false,
    params: [],
    textPricing: {
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      checkedAt: '2026-07-28',
    },
  } as CatalogModel

  assert.equal(estimatePromptChatCost(model, 8_000, 1_000), 0.0195)
  assert.equal(estimatePromptChatCost(undefined, 8_000, 1_000), null)
})


test('whole-folder confirmation names all parts, text documents, unread files and one total price', () => {
  const previous = languageStore.getSnapshot()
  try {
    languageStore.set('ru')
    const confirmation = assistantCostConfirmation({ modelId: 'gemini', inputTokens: 1, outputTokens: 1, costUsd: 12.345, requiresConfirmation: true, contextHealth: 'ready', mediaReview: { files: 1668, documents: 2, images: 1600, videos: 65, audio: 1, parts: 3, batches: 120, models: ['Gemini'], unprocessedFiles: 4 } })
    assert.match(confirmation.title, /12\.345/)
    assert.ok(confirmation.rows!.some(row => row[1] === '3 / 120'))
    assert.ok(confirmation.rows!.some(row => row[1] === '1600'))
    assert.ok(confirmation.rows!.some(row => row[1] === '65'))
    assert.ok(confirmation.rows!.some(row => row[1] === '4'))
    assert.match(confirmation.detail!, /Все части обрабатываются автоматически/)
    assert.match(confirmation.confirmLabel, /12\.345/)
  } finally { languageStore.set(previous) }
})
