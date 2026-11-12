export const CHAT_MEMORY_MAX_OUTPUT_TOKENS = 4096

export interface PromptChatMemoryUpdate {
  status: 'idle' | 'queued' | 'running' | 'confirmation-required' | 'error'
  jobId?: string
  modelId?: string
  estimatedCostUsd?: number
  error?: string
}

export interface RebuildChatMemoryInput { confirmedCostUsd?: number; modelId?: string }
export interface RebuildChatMemoryResult {
  status: 'skipped' | 'confirmation-required' | 'queued'
  memoryUpdate?: PromptChatMemoryUpdate
}
