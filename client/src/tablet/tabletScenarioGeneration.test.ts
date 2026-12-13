import assert from 'node:assert/strict'
import test from 'node:test'
import { LOCAL_DOCK_MODELS, dockState } from '../spaces/canvas/localDockCatalogTestKit'
import { targetForAssistant } from '../spaces/canvas/assistantCanvasLaunch'
import { planTabletScenarioGeneration, runTabletScenarioGeneration } from './tabletScenarioGeneration'

function plan() {
  const generationTarget = targetForAssistant({ ...dockState({ modelId: 'grok', params: {} }), kind: 'video', items: [] })!
  return planTabletScenarioGeneration({
    scenarioGeneration: { version: 1, kind: 'video', generationTarget, prompts: [
      { title: 'First scene', prompt: 'A quiet opening shot.' }, { title: 'Second scene', prompt: 'A continuous closing shot.' },
    ] }, refs: [], models: LOCAL_DOCK_MODELS, itemById: () => undefined,
  })
}

test('tablet scenario pins the prepared video model and quotes every scene before launch', async () => {
  const planned = plan()
  const events: string[] = []
  const result = await runTabletScenarioGeneration(planned, async (cost, count, model) => {
    assert.equal(cost, planned.totalCost); assert.equal(count, 2); assert.equal(model, planned.modelName)
    events.push('approved'); return true
  }, async request => {
    assert.equal(request.kind, 'video'); assert.equal(request.selectModel([]).model?.id, 'grok')
    events.push(request.prompt); return true
  })
  assert.equal(result, true)
  assert.deepEqual(events, ['approved', 'A quiet opening shot.', 'A continuous closing shot.'])
})

test('declining the tablet media quote submits no generation', async () => {
  let calls = 0
  assert.equal(await runTabletScenarioGeneration(plan(), async () => false, async () => { calls++; return true }), false)
  assert.equal(calls, 0)
})

test('retrying the remaining tablet scenes does not repeat an already launched scene', async () => {
  const planned = plan(), completed = new Set<number>(), prompts: string[] = []
  assert.equal(await runTabletScenarioGeneration(planned, async () => true, async request => {
    prompts.push(request.prompt); return prompts.length === 1
  }, completed), false)
  assert.equal(await runTabletScenarioGeneration(planned, async (_cost, count) => { assert.equal(count, 1); return true }, async request => {
    prompts.push(request.prompt); return true
  }, completed), true)
  assert.deepEqual(prompts, ['A quiet opening shot.', 'A continuous closing shot.', 'A continuous closing shot.'])
})

test('an unavailable scenario model cannot silently fall back before a paid launch', () => {
  assert.throws(() => planTabletScenarioGeneration({ scenarioGeneration: { version: 1, kind: 'video', generationTarget: { kind: 'video', modelId: 'missing', params: {} }, prompts: [{ title: 'Scene', prompt: 'A shot.' }] }, refs: [], models: LOCAL_DOCK_MODELS, itemById: () => undefined }), /unavailable/u)
})

test('tablet scenario keeps a resolved folder ref in every paid scene request', () => {
  const folderRef = {
    shapeId: 'agent-ref-a', assetId: 'agent-ref-a', kind: 'image' as const,
    label: 'photo.jpg', src: '/media/agent-ref-a.jpg', w: 1200, h: 800,
  }
  const generationTarget = targetForAssistant({ ...dockState({ kind: 'video', modelId: 'grok', refs: [folderRef] }), items: [] })!
  const planned = planTabletScenarioGeneration({
    scenarioGeneration: {
      version: 1,
      kind: 'video',
      generationTarget,
      prompts: [{ title: 'Scene', prompt: 'Use the supplied photo as the visual anchor.' }],
      artifactRefs: [{ artifactId: 'agent-ref-a', revision: 1, checksum: 'a'.repeat(64) }],
    },
    refs: [folderRef],
    models: LOCAL_DOCK_MODELS,
    itemById: () => undefined,
  })
  assert.deepEqual(planned.requests[0]?.refs, [folderRef])
})
