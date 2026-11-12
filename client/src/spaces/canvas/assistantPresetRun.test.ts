import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantPresetRequest, createAssistantPresetRunner } from './assistantPresetRun'

test('assistant activation finishes before sending; rapid clicks produce one request', async () => {
  const runner = createAssistantPresetRunner()
  const events: string[] = []
  let acknowledge!: (accepted: boolean) => void
  const first = runner.run(() => { events.push('select'); return new Promise(resolve => { acknowledge = resolve }) }, async () => { events.push('send') })
  assert.equal(runner.busy, true)
  assert.deepEqual(events, ['select'])
  assert.equal(await runner.run(async () => { events.push('duplicate select'); return true }, async () => { events.push('duplicate send') }), false)
  acknowledge(true)
  assert.equal(await first, true)
  assert.deepEqual(events, ['select', 'send'])
  assert.equal(runner.busy, false)
})

test('rejected selection never sends, and a failed run releases the click lock', async () => {
  const runner = createAssistantPresetRunner()
  let sent = 0
  const send = async () => { sent++ }
  assert.equal(await runner.run(async () => false, send), false)
  await assert.rejects(runner.run(async () => { throw new Error('selection refused') }, send), /selection refused/)
  assert.equal(sent, 0)
  await assert.rejects(runner.run(async () => true, async () => { throw new Error('sending failed') }), /sending failed/)
  assert.equal(runner.busy, false)
  assert.equal(await runner.run(async () => true, send), true)
  assert.equal(sent, 1)
})

test('switching board/chat or unmounting during selection cannot send into the abandoned conversation', async () => {
  const runner = createAssistantPresetRunner()
  let current = true, sent = 0
  let acknowledge!: (accepted: boolean) => void
  const request = runner.run(() => new Promise(resolve => { acknowledge = resolve }), async () => { sent++ }, () => current)
  current = false
  acknowledge(true)
  assert.equal(await request, false)
  assert.equal(sent, 0)
})

test('a profile runs with the existing draft or a real fallback task when the composer is empty', () => {
  assert.equal(assistantPresetRequest('  Моя задача из папки  ', 'Run profile'), 'Моя задача из папки')
  assert.equal(assistantPresetRequest(' \n ', 'Run profile'), 'Run profile')
})
