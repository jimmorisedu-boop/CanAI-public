import type { QueuedFollowUp } from './promptChatTypes'

/** Queues are local to one PromptBar/project; the key is a conversation id. */
export type QueuedFollowUpState = Readonly<Record<string, readonly QueuedFollowUp[]>>

export function enqueueQueuedFollowUp(
  state: QueuedFollowUpState,
  item: QueuedFollowUp,
): QueuedFollowUpState {
  const current = state[item.conversationId] ?? []
  return {
    ...state,
    [item.conversationId]: [...current, item],
  }
}

export function queuedFollowUpsFor(
  state: QueuedFollowUpState,
  conversationId: string | null,
): readonly QueuedFollowUp[] {
  return conversationId ? state[conversationId] ?? [] : []
}

/** Remove exactly one item, preserving later follow-ups in the same chat. */
export function removeQueuedFollowUp(
  state: QueuedFollowUpState,
  conversationId: string,
  item: QueuedFollowUp,
): QueuedFollowUpState {
  const current = state[conversationId]
  if (!current) return state
  const index = current.indexOf(item)
  if (index < 0) return state
  const next = current.slice(0, index).concat(current.slice(index + 1))
  const result = { ...state }
  if (next.length > 0) result[conversationId] = next
  else delete result[conversationId]
  return result
}

export function shouldDispatchQueuedFollowUp(input: {
  item: QueuedFollowUp
  discussOpen: boolean
  activeConversationId: string | null
  activeAssistantId: string | null
  completedAssistantMessageId: string | null
}): boolean {
  return input.discussOpen
    && input.activeConversationId === input.item.conversationId
    && input.activeAssistantId === null
    && input.completedAssistantMessageId === input.item.assistantMessageId
}
