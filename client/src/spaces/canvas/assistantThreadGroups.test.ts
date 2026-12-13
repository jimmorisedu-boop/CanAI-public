import assert from 'node:assert/strict'
import test from 'node:test'
import { filterAndGroupThreads, formatRelativeThreadTime, recencyBucketFor } from './assistantThreadGroups.js'
import type { PromptChatSummary } from './promptChatTypes.js'

test('filterAndGroupThreads groups conversations by recency and filters by query', () => {
  const now = new Date(2026, 10, 28, 15, 0, 0).getTime()
  const day = 24 * 60 * 60 * 1_000
  const threads: PromptChatSummary[] = [
    { id: 'today', title: 'Lookbook launch', preview: 'Hero prompt ready', createdAt: now - 10_000, updatedAt: now - 5 * 60_000, attention: 'idle' },
    { id: 'yesterday', title: 'Product pack', preview: 'Need 4:5 crop', createdAt: now - day, updatedAt: now - day, attention: 'unread' },
    { id: 'week', title: 'Audio storyboard', preview: 'Scene 3 voiceover', createdAt: now - 3 * day, updatedAt: now - 3 * day, attention: 'idle' },
    { id: 'older', title: 'Archive brief', preview: 'Old notes', createdAt: now - 20 * day, updatedAt: now - 20 * day, attention: 'idle' },
  ]
  assert.equal(recencyBucketFor(threads[0]!.updatedAt, now), 'today')
  assert.equal(recencyBucketFor(threads[1]!.updatedAt, now), 'yesterday')
  assert.equal(recencyBucketFor(threads[2]!.updatedAt, now), 'week')
  assert.equal(recencyBucketFor(threads[3]!.updatedAt, now), 'older')

  const grouped = filterAndGroupThreads(threads, '', now)
  assert.deepEqual(grouped.map((g) => g.bucket), ['today', 'yesterday', 'week', 'older'])
  assert.equal(formatRelativeThreadTime(threads[0]!.updatedAt, now), '5m')

  const searched = filterAndGroupThreads(threads, 'storyboard', now)
  assert.equal(searched.length, 1)
  assert.equal(searched[0]?.items[0]?.id, 'week')
})
