import assert from 'node:assert/strict'
import test from 'node:test'
import { api } from '../../api'
import type { PromptChatMessage } from './promptChatTypes'
import { toGenRefs } from './konva/selection'
import { mergeScenarioGenerationRefs, resolveScenarioGenerationRefs } from './scenarioGenerationRefs'

const checksum = 'a'.repeat(64)

function scenarioMessage(overrides: Partial<PromptChatMessage> = {}): PromptChatMessage {
  const artifactRefs = [{ artifactId: 'agent-ref-a', revision: 1, checksum }]
  const target = { kind: 'image' as const, modelId: 'image-model', params: {} }
  return {
    id: 'answer-1',
    role: 'assistant',
    text: 'Ready',
    createdAt: 2,
    status: 'done',
    workspaceAgent: true,
    agentTaskId: 'task-local',
    scenarioGeneration: {
      version: 1,
      kind: 'image',
      prompts: [{ title: 'Shot', prompt: 'A reference-led image.' }],
      generationTarget: target,
      artifactRefs,
    },
    ...overrides,
  }
}

function withBrowser<T>(run: () => Promise<T>): Promise<T> {
  const originalWindow = (globalThis as typeof globalThis & { window?: unknown }).window
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  return run().finally(() => {
    if (originalWindow === undefined) delete (globalThis as typeof globalThis & { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow })
  })
}

test('folder-only scenario resolves approved refs through the local Host payload', async () => {
  const originalFetch = globalThis.fetch
  const requests: Array<{ url: string; body: unknown }> = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
    return Response.json({
      refs: [{
        shapeId: 'agent-ref-a', assetId: 'agent-ref-a', kind: 'image', label: 'photo.jpg',
        src: '/media/agent-ref-a.jpg', mime: 'image/jpeg', artifactId: 'agent-ref-a', revision: 1, checksum,
      }],
      artifactRefs: [{ artifactId: 'agent-ref-a', revision: 1, checksum }],
    })
  }
  try {
    await withBrowser(async () => {
      const refs = await resolveScenarioGenerationRefs({
        projectId: 'local:board-1', conversationId: 'chat-1', message: scenarioMessage(), refs: [],
      })
      assert.deepEqual(refs.map((ref) => ({ kind: ref.kind, src: ref.src, assetId: ref.assetId })), [
        { kind: 'image', src: '/media/agent-ref-a.jpg', assetId: 'agent-ref-a' },
      ])
    })
    assert.equal(requests[0]?.url, '/api/agent-tasks/task-local/reference-refs')
    assert.deepEqual(requests[0]?.body, { refs: [{ artifactId: 'agent-ref-a', revision: 1, checksum }] })
  } finally {
    globalThis.fetch = originalFetch
  }
})
test('duplicate captured ref never displaces the explicit user ref', () => {
  const explicit = { shapeId: 'canvas-1', assetId: 'agent-ref-a', kind: 'image' as const, label: 'Selected', src: '/media/selected.jpg' }
  const captured = { shapeId: 'agent-ref-a', assetId: 'agent-ref-a', kind: 'image' as const, label: 'Folder', src: '/media/folder.jpg' }
  assert.deepEqual(mergeScenarioGenerationRefs([explicit], [captured]), [explicit])
})

test('a stale or malformed handoff fails instead of falling back to an arbitrary URL', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({
    refs: [{
      shapeId: 'agent-ref-a', assetId: 'agent-ref-a', kind: 'image', label: 'photo.jpg',
      src: 'https://untrusted.invalid/photo.jpg', artifactId: 'agent-ref-a', revision: 1, checksum,
    }],
    artifactRefs: [{ artifactId: 'agent-ref-a', revision: 1, checksum }],
  })
  try {
    await withBrowser(async () => {
      await assert.rejects(
        resolveScenarioGenerationRefs({ projectId: 'local:board-1', conversationId: 'chat-1', message: scenarioMessage(), refs: [] }),
        /unavailable/u,
      )
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the opaque resolved source survives the real generation submit payload', async () => {
  const originalFetch = globalThis.fetch
  const privateSrc = `private-folder-media:${'c'.repeat(64)}`
  let payload: Record<string, unknown> | undefined
  globalThis.fetch = async (_url, init) => {
    payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return Response.json({ jobId: 'job-folder-ref' })
  }
  try {
    await withBrowser(async () => {
      const refs = await toGenRefs([{ shapeId: 'agent-ref-a', kind: 'image', label: 'Folder', src: privateSrc }], 'image')
      await api.generate('image', 'Use the folder photo', refs, 'image-model')
    })
    assert.deepEqual(payload?.refs, [{ kind: 'image', src: privateSrc }])
  } finally {
    globalThis.fetch = originalFetch
  }
})
