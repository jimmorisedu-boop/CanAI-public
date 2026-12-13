import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceScenarioResult } from './workspace-scenario.js'
import { isWorkspaceScenarioMessage, parseWorkspaceScenarioGeneration } from '../../../packages/prompt-chat/scenarioGeneration.js'

const target = {
  kind: 'video' as const,
  modelId: 'seedance-2',
  params: { duration: '8', aspect_ratio: '16:9' },
}

function task(output: unknown, input: unknown = {
  version: 1,
  kind: 'video',
  target,
}): { input: Record<string, unknown>; output: Record<string, unknown> } {
  return {
    input: { workspaceScenarioGeneration: input },
    output: { scenarioGeneration: output },
  }
}

test('workspaceScenarioResult accepts prompts only with the admitted target', () => {
  const result = workspaceScenarioResult(task({
    version: 1,
    kind: 'video',
    prompts: [{ title: 'Shot 1', prompt: 'A slow dolly through the rainy night market.' }],
  }))
  assert.deepEqual(result, {
    version: 1,
    kind: 'video',
    prompts: [{ title: 'Shot 1', prompt: 'A slow dolly through the rainy night market.' }],
    generationTarget: target,
  })
  assert.equal(isWorkspaceScenarioMessage({ workspaceAgent: true, scenarioGeneration: result }), true)
})

test('workspaceScenarioResult rejects model-authored target changes and missing admission', () => {
  const changed = task({
    version: 1,
    kind: 'video',
    generationTarget: { ...target, modelId: 'other-video-model' },
    prompts: [{ title: 'Shot 1', prompt: 'A valid prompt.' }],
  })
  assert.equal(workspaceScenarioResult(changed), undefined)
  assert.equal(workspaceScenarioResult(task({
    version: 1,
    kind: 'video',
    prompts: [{ title: 'Shot 1', prompt: 'A valid prompt.' }],
  }, null)), undefined)
})

test('scenario validator fails closed above the bounded card limit', () => {
  const prompts = Array.from({ length: 11 }, (_, index) => ({ title: `Shot ${index + 1}`, prompt: 'A valid prompt.' }))
  assert.equal(parseWorkspaceScenarioGeneration({ version: 1, kind: 'video', prompts }, target), undefined)
})

test('scenario validator rejects inline data and malformed prompts', () => {
  assert.equal(parseWorkspaceScenarioGeneration({
    version: 1,
    kind: 'video',
    prompts: [{ title: 'Shot', prompt: 'data:image/png;base64,secret' }],
  }, target), undefined)
})

test('scenario result exposes only Host-issued captured refs in ledger order', () => {
  const first = { artifactId: 'agent-folder-ref-first', revision: 1, checksum: '1'.repeat(64) }
  const second = { artifactId: 'agent-folder-ref-second', revision: 1, checksum: '2'.repeat(64) }
  const result = workspaceScenarioResult({
    ...task({ version: 1, kind: 'video', prompts: [{ title: 'Shot 1', prompt: 'A valid prompt.' }] }),
    artifacts: [
      { ...second, kind: 'image', caption: 'second', mimeType: 'image/jpeg', sizeBytes: 2, mediaSrc: '/media/second.jpg', provenance: 'reference' },
      { ...first, kind: 'image', caption: 'first', mimeType: 'image/jpeg', sizeBytes: 1, mediaSrc: '/media/first.jpg', provenance: 'reference' },
    ],
    llmBudget: { artifactRefs: [first, second] },
  } as never)
  assert.deepEqual(result?.artifactRefs, [first, second])
})

