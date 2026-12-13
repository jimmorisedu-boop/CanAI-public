import { createHash } from 'node:crypto'
import type { IncomingRef } from './refs.js'
import type { ProjectContextSource } from './projectContext.js'

export interface FrozenChatPreparation {
  version: 1
  prompt: string
  refs: IncomingRef[]
  modelId: string
  systemPrompt?: string
  estimatedInputTokens: number
  sources: ProjectContextSource[]
  personalMemoryEnabled?: boolean
  projectMemoryEnabled?: boolean
  /** Source-only PPTX original selection; no private media capability is stored. */
  originalSelection?: import('../../packages/project-context/originals.js').OriginalSelection
  mediaReview?: import('../../packages/project-context/media.js').MediaReview
  mediaCostUsd?: number
  contextHash: string
}
export interface ChatPreparationBinding {
  generationTarget?: import('../../packages/assistant-generation/contract.js').GenerationTarget
  generationContract?: string
  assistantMode?: 'act' | 'plan'
  effort?: 'low' | 'medium' | 'high'
  projectId: string
  conversationId: string
  modelId: string
  text: string
  attachments: unknown[]
  boardMemoryEnabled: boolean
  projectContextEnabled: boolean
  folderContextEnabled?: boolean
  projectMemoryEnabled?: boolean
}
export const CHAT_PREPARATION = Symbol('privateChatPreparation')
export type WithChatPreparation = { [CHAT_PREPARATION]?: FrozenChatPreparation }
const cache = new Map<string, { binding: string; profile: string; preparation: FrozenChatPreparation; expires: number }>()

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]))
  return value
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')

export class ChatPreparationError extends Error {
  readonly code = 'PROMPT_CHAT_CONTEXT_EXPIRED'
  readonly status = 409
  constructor() { super('The prepared context expired or changed. Send again to refresh the sources and price.') }
}

export function saveChatPreparation(binding: ChatPreparationBinding, profile: string, preparation: Omit<FrozenChatPreparation, 'contextHash'>): FrozenChatPreparation {
  for (const [key, value] of cache) if (value.expires <= Date.now()) cache.delete(key)
  const contextHash = digest({ binding: { ...binding, text: binding.text.trim() }, profile, preparation })
  const prepared = { ...preparation, contextHash }
  cache.set(contextHash, { binding: digest({ ...binding, text: binding.text.trim() }), profile, preparation: structuredClone(prepared), expires: Date.now() + 300_000 })
  while (cache.size > 200) cache.delete(cache.keys().next().value!)
  return prepared
}

export function resolveChatPreparation(contextHash: string, binding: ChatPreparationBinding, profile: string): FrozenChatPreparation {
  const saved = cache.get(contextHash)
  if (!saved || saved.expires <= Date.now() || saved.profile !== profile || saved.binding !== digest({ ...binding, text: binding.text.trim() })) throw new ChatPreparationError()
  return structuredClone(saved.preparation)
}
