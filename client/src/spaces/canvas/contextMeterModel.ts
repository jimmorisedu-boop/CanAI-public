import type { PromptChatMessage } from './promptChatTypes'

export interface ContextMeterInput {
  messages: readonly PromptChatMessage[]
  draftText?: string
  attachmentsCount?: number
  summaryPresent?: boolean
  contextWindowTokens?: number
}

export interface ContextMeterReading {
  usedTokens: number
  windowTokens: number
  percentUsed: number
  level: 'normal' | 'warn' | 'high'
  compactRecommended: boolean
}

export function computeContextMeter(input: ContextMeterInput): ContextMeterReading {
  const charCount = input.messages.reduce((sum, item) => {
    const textChars = item.text?.length ?? 0
    const replyChars = item.reply?.length ?? 0
    return sum + textChars + replyChars
  }, 0) + (input.draftText?.length ?? 0)
  const textTokens = Math.ceil(charCount / 3.5)
  const attachmentTokens = Math.max(0, input.attachmentsCount ?? 0) * 850
  const summaryTokens = input.summaryPresent ? 600 : 0
  const usedTokens = textTokens + attachmentTokens + summaryTokens
  const windowTokens = Math.max(4_000, input.contextWindowTokens ?? 32_000)
  const percentUsed = Math.min(100, Math.round((usedTokens / windowTokens) * 100))
  const level: ContextMeterReading['level'] = percentUsed >= 80
    ? 'high'
    : percentUsed >= 55
      ? 'warn'
      : 'normal'
  const compactRecommended = percentUsed >= 65 && input.messages.length >= 6
  return { usedTokens, windowTokens, percentUsed, level, compactRecommended }
}
