import assert from 'node:assert/strict'
import test from 'node:test'
import type { CatalogModel } from '../../types'
import { applyPlanCardEstimates, estimateMessagePlanCost, summarizeBoardGenerationTasks } from './assistantPlanEstimate.js'
import type { GenerationTask } from './generationRegistry.js'

const sampleModels: CatalogModel[] = [
  {
    id: 'img-fast',
    name: 'Studio Image Fast',
    kind: 'image',
    endpoint: 'fal-ai/flux/schnell',
    refs: true,
    pricing: { unit: 'image', usd: 0.04 },
    defaults: {},
    params: [
      { name: 'aspect_ratio', label: 'Aspect', widget: 'select', default: '1:1', options: [{ value: '1:1', label: '1:1' }] },
    ],
  },
]

test('estimateMessagePlanCost sums compatible prepare-generation cards using catalog prices', () => {
  const summary = estimateMessagePlanCost({
    actions: [
      { kind: 'prepare-generation', title: 'Shot A', mediaKind: 'image', prompt: 'Hero', references: [], modelId: 'img-fast' },
      { kind: 'prepare-generation', title: 'Shot B', mediaKind: 'image', prompt: 'Hero 2', references: [], modelId: 'img-fast' },
    ],
  }, sampleModels)

  assert.equal(summary.itemCount, 2)
  assert.equal(summary.knownCount, 2)
  assert.equal(summary.totalUsd, 0.08)
})

test('summarizeBoardGenerationTasks counts active, done, and failed canvas tasks for the current project', () => {
  const tasks: GenerationTask[] = [
    { jobId: 'j1', jobKind: 'image', target: { kind: 'canvas', projectId: 'p1', placeholderId: 'ph1' }, state: 'running', createdAt: 1 },
    { jobId: 'j2', jobKind: 'image', target: { kind: 'canvas', projectId: 'p1', placeholderId: 'ph2' }, state: 'done', createdAt: 2 },
    { jobId: 'j3', jobKind: 'image', target: { kind: 'canvas', projectId: 'p1' }, state: 'error', createdAt: 3 },
    { jobId: 'j4', jobKind: 'image', target: { kind: 'canvas', projectId: 'other' }, state: 'running', createdAt: 4 },
  ]
  const summary = summarizeBoardGenerationTasks(tasks, 'p1')
  assert.equal(summary.active, 1)
  assert.equal(summary.done, 1)
  assert.equal(summary.failed, 1)
  assert.deepEqual(summary.donePlaceholderIds, ['ph2'])
})

test('applyPlanCardEstimates updates totalUsd and knownCount without mutating the base summary', () => {
  const base = estimateMessagePlanCost({
    actions: [
      { kind: 'prepare-generation', title: 'Shot A', mediaKind: 'image', prompt: 'Hero', references: [], modelId: 'img-fast' },
      { kind: 'prepare-generation', title: 'Shot B', mediaKind: 'image', prompt: 'Hero 2', references: [], modelId: 'img-fast' },
    ],
  }, sampleModels)

  const updated = applyPlanCardEstimates(base, { 0: 0.35 })
  assert.equal(updated.itemCount, 2)
  assert.equal(updated.knownCount, 2)
  assert.equal(updated.totalUsd, 0.39)
  assert.equal(base.totalUsd, 0.08)

  const unknownSecond = applyPlanCardEstimates(updated, { 1: null })
  assert.equal(unknownSecond.knownCount, 1)
  assert.equal(unknownSecond.totalUsd, 0.35)
})
