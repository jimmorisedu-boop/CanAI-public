import test from 'node:test'
import assert from 'node:assert/strict'
import {
  accumulateStreamChunk,
  appendProgressStep,
  extractStreamingPreview,
  MAX_PROGRESS_STEPS,
} from './streaming.js'

test('appendProgressStep tracks active/done transitions, deduplicates consecutive labels, and bounds length', () => {
  const s1 = appendProgressStep(undefined, 'Preparing board context…', 100)
  assert.deepEqual(s1, [{ label: 'Preparing board context…', status: 'active', startedAt: 100 }])

  const dup = appendProgressStep(s1, 'Preparing board context…', 200)
  assert.deepEqual(dup, s1)

  const empty = appendProgressStep(s1, '   ', 250)
  assert.deepEqual(empty, s1)

  const s2 = appendProgressStep(s1, 'Sending request to assistant…', 300)
  assert.deepEqual(s2, [
    { label: 'Preparing board context…', status: 'done', startedAt: 100 },
    { label: 'Sending request to assistant…', status: 'active', startedAt: 300 },
  ])

  let many = s2
  for (let i = 0; i < MAX_PROGRESS_STEPS + 5; i += 1) {
    many = appendProgressStep(many, `Step ${i}`, 400 + i)
  }
  assert.equal(many.length, MAX_PROGRESS_STEPS)
  assert.equal(many[many.length - 1]?.status, 'active')
  assert.equal(many[many.length - 2]?.status, 'done')
})

test('accumulateStreamChunk handles cumulative OpenRouter chunks and incremental deltas', () => {
  assert.equal(accumulateStreamChunk('', 'Hello'), 'Hello')
  assert.equal(accumulateStreamChunk('Hello', 'Hello world'), 'Hello world')
  assert.equal(accumulateStreamChunk('Hello', ', world!'), 'Hello, world!')
  assert.equal(accumulateStreamChunk('Hello', ''), 'Hello')
})

test('extractStreamingPreview suppresses incomplete JSON headers and extracts partial reply safely', () => {
  assert.equal(extractStreamingPreview(''), '')
  assert.equal(extractStreamingPreview('{'), '')
  assert.equal(extractStreamingPreview('{"re'), '')
  assert.equal(extractStreamingPreview('```'), '')
  assert.equal(extractStreamingPreview('```json\n{"reply":"'), '')

  assert.equal(
    extractStreamingPreview('{"reply":"Hello **world**\\nLine 2\\'),
    'Hello **world**\nLine 2',
  )
  assert.equal(
    extractStreamingPreview('```json\n{"reply":"First variant ready","prompts":[{"title":"V1"'),
    'First variant ready',
  )
  assert.equal(
    extractStreamingPreview('Here are two ideas:\n\n- Sunset\n- Neon\n```json\n{"reply":"'),
    'Here are two ideas:\n\n- Sunset\n- Neon',
  )
  assert.equal(
    extractStreamingPreview('{"reply":"Look at data:image/png;base64,AAAA here"}'),
    'Look at [inline data removed] here',
  )
})
