import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTurnTimelineModel, draftModeLabelFor, studioToolLabel } from './assistantTurnTimelineModel.js'

test('studioToolLabel maps new studio tools cleanly', () => {
  assert.equal(studioToolLabel('workspace.list_board'), 'Reviewed canvas board')
  assert.equal(studioToolLabel('workspace.list_models'), 'Checked studio models')
})

test('draftModeLabelFor never exposes git-worktree jargon to studio users', () => {
  assert.equal(
    draftModeLabelFor({
      taskId: 'task-1',
      state: 'succeeded',
      canPause: false,
      canResume: false,
      canCancel: false,
      completedOperations: 1,
      modelCallsUsed: 1,
      modelCallsLimit: 4,
      recoveryCount: 0,
      draft: { status: 'ready', mode: 'git-worktree' },
    }),
    'Private draft',
  )
})

test('buildTurnTimelineModel computes elapsed duration, commentary, and steps', () => {
  const model = buildTurnTimelineModel({
    task: {
      taskId: 'task-2',
      state: 'succeeded',
      canPause: false,
      canResume: false,
      canCancel: false,
      completedOperations: 2,
      modelCallsUsed: 2,
      modelCallsLimit: 8,
      recoveryCount: 0,
      assistantMode: 'plan',
      effort: 'high',
      startedAt: 10_000,
      finishedAt: 24_000,
      commentary: 'Inspecting board cards and brief',
      activities: [
        { id: 'a1', kind: 'canvas', label: 'Reviewed canvas board', status: 'done', startedAt: 10_500, finishedAt: 12_000 },
        { id: 'a2', kind: 'read', label: 'Read brief.md', detail: 'brief.md', status: 'done', startedAt: 12_500, finishedAt: 14_000 },
      ],
    },
  })
  assert.equal(model.isRunning, false)
  assert.equal(model.elapsedLabel, '14s')
  assert.equal(model.stepCount, 2)
  assert.equal(model.commentary, 'Inspecting board cards and brief')
  assert.equal(model.steps.length, 2)
})
