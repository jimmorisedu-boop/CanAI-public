import assert from 'node:assert/strict'
import test from 'node:test'
import { computeContextMeter } from './contextMeterModel.js'
import type { PromptChatMessage } from './promptChatTypes.js'

test('computeContextMeter estimates tokens, percentages, and compaction warning thresholds', () => {
  const empty = computeContextMeter({ messages: [] })
  assert.equal(empty.usedTokens, 0)
  assert.equal(empty.percentUsed, 0)
  assert.equal(empty.level, 'normal')
  assert.equal(empty.compactRecommended, false)

  const heavyMessages: PromptChatMessage[] = Array.from({ length: 8 }, (_, index) => ({
    id: `m-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: index % 2 === 0 ? 'x'.repeat(2_000) : '',
    reply: index % 2 === 1 ? 'y'.repeat(8_000) : undefined,
    createdAt: index + 1,
  }))
  const high = computeContextMeter({
    messages: heavyMessages,
    attachmentsCount: 4,
    summaryPresent: true,
    contextWindowTokens: 16_000,
  })
  assert.equal(high.level, 'high')
  assert.equal(high.compactRecommended, true)
  assert.ok(high.percentUsed >= 80 && high.percentUsed <= 100)
})
