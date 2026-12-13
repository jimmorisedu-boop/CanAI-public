import assert from 'node:assert/strict'
import test from 'node:test'
import { AssistantKnowledgeDraft } from './assistantKnowledgeDraft'

test('knowledge attachments can be selected and removed over LAN without randomUUID', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
  const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto)
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues } })
  try {
    const draft = new AssistantKnowledgeDraft([])
    draft.attach('first.txt', 'First')
    draft.attach('second.txt', 'Second')
    const [first, second] = draft.documents
    assert.ok(first?.id)
    assert.ok(second?.id)
    assert.notEqual(first.id, second.id)
    draft.detach(first.id)
    assert.deepEqual(draft.documents, [second])
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor)
  }
})

test('cancelled knowledge edits leave the original profile untouched, including new profiles', () => {
  const original = [{ id: 'old', name: 'old.txt', chars: 5 }]
  const draft = new AssistantKnowledgeDraft(original)
  draft.detach('old')
  draft.attach('новый.txt', 'new knowledge')
  assert.deepEqual(original, [{ id: 'old', name: 'old.txt', chars: 5 }])
  assert.equal(new AssistantKnowledgeDraft(original).documents[0]?.id, 'old')
  const fresh = new AssistantKnowledgeDraft([])
  fresh.attach('temporary.txt', 'temporary')
  fresh.detach(fresh.documents[0]!.id)
  assert.deepEqual(fresh.documents, [])
})

test('knowledge save sends additions and removals only once across a failed retry', async () => {
  const draft = new AssistantKnowledgeDraft([{ id: 'old', name: 'old.txt', chars: 5 }])
  draft.detach('old'); draft.attach('a.txt', 'A'); draft.attach('b.txt', 'B')
  const calls: string[] = []
  let failAdd = true, failRemove = true
  const transport = {
    async add(id: string, name: string, text: string) {
      assert.equal(id, 'profile'); assert.equal(text, name[0]!.toUpperCase())
      calls.push(`add:${name}`)
      if (name === 'b.txt' && failAdd) { failAdd = false; throw new Error('upload failed') }
      return { doc: { id: name, name, chars: 1 } }
    },
    async remove(id: string, docId: string) {
      assert.equal(id, 'profile'); calls.push(`remove:${docId}`)
      if (failRemove) { failRemove = false; throw new Error('remove failed') }
    },
  }
  await assert.rejects(draft.commit('profile', transport), /upload failed/)
  await assert.rejects(draft.commit('profile', transport), /remove failed/)
  assert.deepEqual(await draft.commit('profile', transport), [
    { id: 'a.txt', name: 'a.txt', chars: 1 }, { id: 'b.txt', name: 'b.txt', chars: 1 },
  ])
  await draft.commit('profile', transport)
  assert.deepEqual(calls, ['add:a.txt', 'add:b.txt', 'add:b.txt', 'remove:old', 'remove:old'])
})
