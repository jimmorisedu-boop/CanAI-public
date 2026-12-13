import assert from 'node:assert/strict'
import test from 'node:test'
import {
  enqueueQueuedFollowUp,
  queuedFollowUpsFor,
  removeQueuedFollowUp,
  shouldDispatchQueuedFollowUp,
  type QueuedFollowUpState,
} from './promptFollowUpQueue'
import type { QueuedFollowUp } from './promptChatTypes'

function item(conversationId: string, text: string, messageId = `assistant-${conversationId}`): QueuedFollowUp {
  return {
    text,
    attachments: [],
    refs: [{ shapeId: `${conversationId}-${text}`, kind: 'image', label: text, src: `/media/${text}.png` }],
    assistantMode: 'plan',
    effort: 'high',
    createdAt: Date.now(),
    conversationId,
    assistantMessageId: messageId,
  }
}

test('switching A → B → A keeps each chat queue and its frozen request data', () => {
  const a = item('chat-a', 'question-a')
  const b = item('chat-b', 'question-b')
  let state: QueuedFollowUpState = {}
  state = enqueueQueuedFollowUp(state, a)
  state = enqueueQueuedFollowUp(state, b)

  assert.deepEqual(queuedFollowUpsFor(state, 'chat-a'), [a])
  assert.deepEqual(queuedFollowUpsFor(state, 'chat-b'), [b])
  assert.equal(queuedFollowUpsFor(state, 'chat-a')[0]!.refs[0]!.src, '/media/question-a.png')
  assert.equal(queuedFollowUpsFor(state, 'chat-a')[0]!.assistantMode, 'plan')
})

test('queued approved-plan metadata survives chat switching', () => {
  const queued: QueuedFollowUp = {
    ...item('chat-a', 'execute'),
    generationTarget: { kind: 'video', modelId: 'video-model', params: { duration: 5 } },
    preserveReferences: true,
    workspaceAgent: false,
  }
  const state = enqueueQueuedFollowUp({}, queued)
  assert.deepEqual(queuedFollowUpsFor(state, 'chat-a')[0], queued)
})

test('a second follow-up in B is FIFO and does not replace the first', () => {
  const first = item('chat-b', 'first')
  const second = item('chat-b', 'second', 'assistant-second')
  let state: QueuedFollowUpState = {}
  state = enqueueQueuedFollowUp(state, first)
  state = enqueueQueuedFollowUp(state, second)

  assert.deepEqual(queuedFollowUpsFor(state, 'chat-b'), [first, second])
  state = removeQueuedFollowUp(state, 'chat-b', first)
  assert.deepEqual(queuedFollowUpsFor(state, 'chat-b'), [second])
})

test('a closed or different chat never dispatches a queued follow-up', () => {
  const queued = item('chat-a', 'keep-me')
  const state: QueuedFollowUpState = enqueueQueuedFollowUp({}, queued)
  const base = {
    item: queued,
    activeAssistantId: null,
    completedAssistantMessageId: queued.assistantMessageId,
  }
  assert.equal(shouldDispatchQueuedFollowUp({ ...base, discussOpen: false, activeConversationId: 'chat-a' }), false)
  assert.deepEqual(queuedFollowUpsFor(state, 'chat-a'), [queued])
  assert.equal(shouldDispatchQueuedFollowUp({ ...base, discussOpen: true, activeConversationId: 'chat-b' }), false)
  assert.deepEqual(queuedFollowUpsFor(state, 'chat-a'), [queued])
  assert.equal(shouldDispatchQueuedFollowUp({ ...base, discussOpen: true, activeConversationId: 'chat-a' }), true)
})
