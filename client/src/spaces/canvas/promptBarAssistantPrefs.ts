import type { AssistantEffort, AssistantMode } from './promptChatTypes'

export function readStoredAssistantMode(): AssistantMode {
  if (typeof window === 'undefined') return 'act'
  try {
    return window.localStorage.getItem('canai:assistant-mode') === 'plan' ? 'plan' : 'act'
  } catch {
    return 'act'
  }
}

export function readStoredAssistantEffort(): AssistantEffort {
  if (typeof window === 'undefined') return 'medium'
  try {
    const raw = window.localStorage.getItem('canai:assistant-effort')
    return raw === 'low' || raw === 'high' ? raw : 'medium'
  } catch {
    return 'medium'
  }
}
