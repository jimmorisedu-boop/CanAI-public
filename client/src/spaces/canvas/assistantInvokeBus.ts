import type { SelectionRef } from './konva/selection'
import type { AssistantMode } from './promptChatTypes'

export interface AssistantInvokeRequest {
  text?: string
  refs?: SelectionRef[]
  assistantMode?: AssistantMode
  autoSend?: boolean
  focusComposer?: boolean
}

export type AssistantInvokeHandler = (request: AssistantInvokeRequest) => void

let activeInvokeHandler: AssistantInvokeHandler | null = null

export function registerAssistantInvokeHandler(
  handler: AssistantInvokeHandler | null,
): () => void {
  activeInvokeHandler = handler
  return () => {
    if (activeInvokeHandler === handler) activeInvokeHandler = null
  }
}

export function requestAssistantInvoke(request: AssistantInvokeRequest): boolean {
  if (!activeInvokeHandler) return false
  activeInvokeHandler({
    ...request,
    ...(request.refs ? { refs: request.refs.map((ref) => ({ ...ref })) } : {}),
  })
  return true
}
