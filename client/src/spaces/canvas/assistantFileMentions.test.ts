import assert from 'node:assert/strict'
import test from 'node:test'
import { applyMentionInsertion, collectMentionCandidates, detectMentionTrigger, rankMentionCandidates } from './assistantFileMentions.js'

test('detectMentionTrigger identifies active @token and ignores mid-word emails', () => {
  assert.deepEqual(detectMentionTrigger('Use @bri', 8), { start: 4, end: 8, query: 'bri' })
  assert.deepEqual(detectMentionTrigger('@', 1), { start: 0, end: 1, query: '' })
  assert.equal(detectMentionTrigger('mail@example.com', 16), null)
  assert.equal(detectMentionTrigger('Use @brief next', 15), null)
})

test('rankMentionCandidates and applyMentionInsertion insert file or board references cleanly', () => {
  const candidates = [
    { id: 'f1', kind: 'file' as const, label: 'assets/brief.md', insertText: 'assets/brief.md' },
    { id: 'f2', kind: 'file' as const, label: 'brief-v2.txt', insertText: 'brief-v2.txt' },
    { id: 'b1', kind: 'board' as const, label: 'Hero frame', insertText: 'Hero frame' },
  ]
  const ranked = rankMentionCandidates(candidates, 'brief')
  assert.equal(ranked[0]?.id, 'f2')
  assert.equal(ranked[1]?.id, 'f1')
  const trigger = detectMentionTrigger('Check @bri', 10)!
  const applied = applyMentionInsertion('Check @bri', trigger, ranked[0]!)
  assert.equal(applied.text, 'Check brief-v2.txt ')
  assert.equal(applied.cursor, 'Check brief-v2.txt '.length)
})

test('collectMentionCandidates ranks studio kit aliases and macro mentions cleanly', () => {
  const all = collectMentionCandidates({
    studioKit: [{ id: 'kit-1', alias: 'Hero', itemId: 'item_h1', kind: 'image', label: 'Hero.png', pinnedAt: 1 }],
    files: [{ path: 'brief.md' }],
    boardItems: [{ id: 'item_h1', kind: 'image', name: 'Hero.png' }],
    macros: [{ id: 'mac-1', name: 'Upscale 2x', scope: 'canvas' }],
  })
  assert.equal(all[0]?.kind, 'kit')
  assert.equal(all[0]?.itemId, 'item_h1')
  const kitMatch = rankMentionCandidates(all, 'he')
  assert.equal(kitMatch[0]?.label, '@Hero')
  const macroMatch = rankMentionCandidates(all, 'macro:')
  assert.equal(macroMatch[0]?.kind, 'macro')
  assert.equal(macroMatch[0]?.insertText, '@macro:Upscale 2x')
})
