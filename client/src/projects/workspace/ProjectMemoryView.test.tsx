import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { mergeProjectMemory, projectMemoryFacts, PROJECT_MEMORY_SEED } from '../../../../packages/project-memory/contract'
import { ProjectMemoryView } from './ProjectMemoryView'
import { ProjectMemoryNotice } from './ProjectMemoryNotice'

const quote = 'Ролик вертикальный, 15 секунд, фон синий'
const provenance = { id: (index: number) => `fact_${String(index).padStart(24, '0')}`, author: 'Маша (mb_testuser)', at: Date.UTC(2026, 9, 30, 12), source: 'conversation-private:message-private', allowedReplacements: new Set<string>() }
const memory = mergeProjectMemory(PROJECT_MEMORY_SEED, [
  { kind: 'requirement', key: 'video.aspect', text: 'Вертикальный ролик 9:16', quote },
  { kind: 'requirement', key: 'video.duration', text: 'Длительность — 15 секунд', quote },
  { kind: 'decision', key: 'visual.background', text: 'Синий фон', quote },
], provenance)

test('readable memory preserves all facts and provenance without modifying the stored document', () => {
  const facts = projectMemoryFacts(memory)!
  assert.equal(facts.length, 3)
  assert.equal(facts[0].quote, quote)
  assert.equal(facts[0].source, provenance.source)
  assert.equal(mergeProjectMemory(memory, [], provenance), memory)
  const html = renderToStaticMarkup(<ProjectMemoryView facts={facts} />)
  for (const text of ['Вертикальный ролик 9:16', 'Длительность — 15 секунд', 'Синий фон', 'Маша', quote]) assert.ok(html.includes(text))
  assert.match(html, /<h3>Requirements<\/h3>/)
  assert.match(html, /<h3>Decisions<\/h3>/)
  assert.doesNotMatch(html, /CANAI_PROJECT_MEMORY|fact_0|mb_testuser|conversation-private|## Requirements|Open questions/)
  assert.match(html, /<details><summary>Source<\/summary>/)
  assert.doesNotMatch(html, /<details open/)
})

test('manual or damaged memory falls back to the original text instead of showing stale hidden facts', () => {
  assert.equal(projectMemoryFacts('My own memory notes'), null)
  assert.equal(projectMemoryFacts(memory.replace('Вертикальный ролик 9:16', 'My correction')), null)
  assert.equal(projectMemoryFacts(memory.slice(0, -10)), null)
  assert.deepEqual(projectMemoryFacts(PROJECT_MEMORY_SEED), [])
})

test('memory facts and source quotes render as inert text', () => {
  const text = mergeProjectMemory(PROJECT_MEMORY_SEED, [{ kind: 'question', key: 'unsafe.sample', text: '<img src=x onerror=alert(1)>', quote: '<script>run()</script>' }], provenance)
  const html = renderToStaticMarkup(<ProjectMemoryView facts={projectMemoryFacts(text)!} />)
  assert.match(html, /&lt;img/)
  assert.match(html, /&lt;script/)
  assert.doesNotMatch(html, /<img|<script|href=/)
})

test('compact memory notice keeps shared and local storage explicit and details collapsed', () => {
  const shared = renderToStaticMarkup(<ProjectMemoryNotice shared />)
  assert.match(shared, /<summary>Shared board memory<\/summary>/)
  assert.match(shared, /saved to shared board memory/)
  assert.doesNotMatch(shared, /<details[^>]* open/)
  const local = renderToStaticMarkup(<ProjectMemoryNotice shared={false} />)
  assert.match(local, /<summary>Project memory<\/summary>/)
  assert.doesNotMatch(local, /shared board/)
})
