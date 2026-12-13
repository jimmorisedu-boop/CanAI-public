import assert from 'node:assert/strict'
import test from 'node:test'
import { runFalTextStream, type FalTextStreamHandle } from './fal.js'

function mockStream(opts: {
  requestId?: string | null
  chunks: unknown[]
  doneData?: unknown
  errorAfterChunks?: unknown
}): FalTextStreamHandle {
  return {
    requestId: opts.requestId ?? null,
    async *[Symbol.asyncIterator]() {
      for (const chunk of opts.chunks) yield chunk
      if (opts.errorAfterChunks !== undefined) throw opts.errorAfterChunks
    },
    async done() {
      if (opts.errorAfterChunks !== undefined) throw opts.errorAfterChunks
      return opts.doneData
    },
  }
}

test('runFalTextStream accumulates OpenRouter chunks, notifies onEnqueued once, and returns final data', async () => {
  const deltas: string[] = []
  const progress: string[] = []
  const enqueued: Array<{ id: string; endpoint: string }> = []
  let fallbackCalls = 0

  const result = await runFalTextStream(
    'openrouter/router',
    { prompt: 'hi' },
    {
      onProgress: (text) => progress.push(text),
      onTextDelta: (text) => deltas.push(text),
      onEnqueued: (id, endpoint) => { enqueued.push({ id, endpoint }) },
    },
    new AbortController().signal,
    {
      openStream: async () => mockStream({
        requestId: 'req_stream_1',
        chunks: [
          { output: '{"reply":"Hel' },
          { output: '{"reply":"Hello world"}' },
        ],
        doneData: { output: '{"reply":"Hello world"}', usage: { total_tokens: 10 } },
      }),
      fallbackSubscribe: async () => {
        fallbackCalls++
        return {}
      },
    },
  )

  assert.equal(fallbackCalls, 0)
  assert.deepEqual(enqueued, [{ id: 'req_stream_1', endpoint: 'openrouter/router' }])
  assert.deepEqual(deltas, ['{"reply":"Hel', '{"reply":"Hello world"}'])
  assert.deepEqual(progress, ['Sending request to assistant…'])
  assert.deepEqual(result, { output: '{"reply":"Hello world"}', usage: { total_tokens: 10 } })
})

test('runFalTextStream joins incremental delta chunks when done() omits text', async () => {
  const deltas: string[] = []
  const result = await runFalTextStream(
    'openrouter/router/vision',
    { prompt: 'hi' },
    {
      onProgress: () => {},
      onTextDelta: (text) => deltas.push(text),
    },
    new AbortController().signal,
    {
      openStream: async () => mockStream({
        chunks: [{ text: 'First ' }, { text: 'second' }],
        doneData: { usage: { cost: 0.01 } },
      }),
      fallbackSubscribe: async () => ({}),
    },
  )

  assert.deepEqual(deltas, ['First ', 'First second'])
  assert.deepEqual(result, { usage: { cost: 0.01 }, output: 'First second' })
})

test('runFalTextStream falls back to queue subscribe on 404/405/501 before acceptance', async () => {
  for (const status of [404, 405, 501]) {
    let fallbackCalls = 0
    const result = await runFalTextStream(
      'openrouter/router',
      { prompt: 'hi' },
      { onProgress: () => {}, onTextDelta: () => {} },
      new AbortController().signal,
      {
        openStream: async () => mockStream({
          requestId: null,
          chunks: [],
          errorAfterChunks: Object.assign(new Error(`HTTP ${status}`), { status }),
        }),
        fallbackSubscribe: async () => {
          fallbackCalls++
          return { output: 'fallback ok' }
        },
      },
    )
    assert.equal(fallbackCalls, 1)
    assert.deepEqual(result, { output: 'fallback ok' })
  }
})

test('runFalTextStream refuses fallback after requestId or chunk or on 429/500 (anti-double-charge)', async () => {
  let fallbackAfterId = 0
  await assert.rejects(
    runFalTextStream(
      'openrouter/router',
      { prompt: 'hi' },
      { onProgress: () => {}, onTextDelta: () => {} },
      new AbortController().signal,
      {
        openStream: async () => mockStream({
          requestId: 'req_paid',
          chunks: [],
          errorAfterChunks: Object.assign(new Error('HTTP 404'), { status: 404 }),
        }),
        fallbackSubscribe: async () => {
          fallbackAfterId++
          return {}
        },
      },
    ),
    /HTTP 404/,
  )
  assert.equal(fallbackAfterId, 0)

  let fallbackAfterChunk = 0
  await assert.rejects(
    runFalTextStream(
      'openrouter/router',
      { prompt: 'hi' },
      { onProgress: () => {}, onTextDelta: () => {} },
      new AbortController().signal,
      {
        openStream: async () => mockStream({
          requestId: null,
          chunks: [{ output: 'partial' }],
          errorAfterChunks: Object.assign(new Error('HTTP 404'), { status: 404 }),
        }),
        fallbackSubscribe: async () => {
          fallbackAfterChunk++
          return {}
        },
      },
    ),
    /HTTP 404/,
  )
  assert.equal(fallbackAfterChunk, 0)

  let fallbackAfter500 = 0
  await assert.rejects(
    runFalTextStream(
      'openrouter/router',
      { prompt: 'hi' },
      { onProgress: () => {}, onTextDelta: () => {} },
      new AbortController().signal,
      {
        openStream: async () => mockStream({
          requestId: null,
          chunks: [],
          errorAfterChunks: Object.assign(new Error('HTTP 500'), { status: 500 }),
        }),
        fallbackSubscribe: async () => {
          fallbackAfter500++
          return {}
        },
      },
    ),
    /HTTP 500/,
  )
  assert.equal(fallbackAfter500, 0)
})
