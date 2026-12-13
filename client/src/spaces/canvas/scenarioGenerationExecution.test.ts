import assert from 'node:assert/strict'
import test from 'node:test'
import { detectGenerationIntent } from './assistantIntent'
import { claimAssistantDispatch } from './AssistantShelf'
import type { PromptChatMessage } from './promptChatTypes'
import { approvePreparedGenerationQuotes, prepareGeneration, startPreparedGeneration } from './useGeneration'
import { createGenerationLaunch } from './generationLaunches'
import { dismissGenerationTask } from './generationRegistry'
import { registerConfirmHost } from '../../ui/confirmBus'

test('генери по сценарию submits an approved video job with the pinned model and settings', async () => {
  const target = { kind: 'video' as const, modelId: 'scenario-video', params: { duration: 5, aspect_ratio: '9:16' } }
  const prompts = [{ title: 'Scene 1', prompt: 'A continuous shot following the supplied scenario.' }]
  const answer: PromptChatMessage = { id: 'scenario-answer', role: 'assistant', text: '', createdAt: 2, status: 'done', workspaceAgent: true, prompts, generationTarget: target, scenarioGeneration: { version: 1, kind: 'video', prompts, generationTarget: target } }
  const intent = detectGenerationIntent([{ id: 'scenario-request', role: 'user', text: 'генери по сценарию', createdAt: 1 }, answer], 1)
  assert.equal(intent.isGenerationOrder, true)
  assert.equal(intent.mediaKind, 'video')
  const claims = new Set<string>()
  assert.equal(claimAssistantDispatch(answer.id, claims, {}), true)
  assert.equal(claimAssistantDispatch(answer.id, claims, {}), false)
  const originalFetch = globalThis.fetch
  const originalWindow = (globalThis as typeof globalThis & { window?: unknown }).window
  const requests: Array<Record<string, unknown>> = []
  let confirmations = 0, jobId: string | undefined
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  registerConfirmHost((_request, resolve) => { confirmations++; resolve(true) })
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
    if (requests.length === 1) return Response.json({ quote: { id: 'scenario-quote', requestHash: 'scenario-hash', amountMicro: 500000, amountUsd: .5, quantity: 1, expiresAt: Date.now() + 60000, needsConfirmation: true, confirmAboveMicro: 0 } })
    if (requests.length === 2) return Response.json({ jobId: 'scenario-video-job' })
    return Response.json({ entries: [{ id: 'scenario-video-job', version: 'done-1', job: { id: 'scenario-video-job', kind: 'video', prompt: prompts[0].prompt, status: 'done', result: { url: '/media/scenario-result.mp4' } } }] })
  }
  try {
    const prepared = await prepareGeneration('scenario-board', 'cloud', target.kind, prompts[0].prompt, [], target.modelId, target.params, 'scenario-preflight')
    assert.equal(requests.length, 1, 'only a quote exists before media approval')
    const variant = { ...createGenerationLaunch({ variantCount: 1, projectId: 'scenario-board', promptPreview: prompts[0].prompt, modelName: target.modelId, createdAt: 1 }), variantIndex: 1 }
    assert.equal(await approvePreparedGenerationQuotes([{ variant, slotId: 'scenario-slot', value: prepared }]), true)
    jobId = await startPreparedGeneration({ projectId: 'scenario-board', projectSource: 'cloud', kind: target.kind, prompt: prompts[0].prompt, refs: [], model: target.modelId, params: target.params, placeholderId: 'scenario-slot', preparation: prepared })
    assert.equal(jobId, 'scenario-video-job')
    assert.equal(confirmations, 1)
    assert.equal(requests[1].model, target.modelId)
    assert.deepEqual(requests[1].params, target.params)
    assert.equal(requests[1].quoteConfirmed, true)
    assert.equal(requests[1].idempotencyKey, requests[0].idempotencyKey)
    await new Promise(resolve => setTimeout(resolve, 30))
  } finally {
    if (jobId) dismissGenerationTask(jobId)
    registerConfirmHost(null)
    globalThis.fetch = originalFetch
    if (originalWindow === undefined) delete (globalThis as typeof globalThis & { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow })
  }
})
