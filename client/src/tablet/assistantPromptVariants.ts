import type { PromptChatSuggestion } from '../spaces/canvas/promptChatTypes'
import { extractAssistantPromptSegments } from '../spaces/canvas/assistantPromptSegments'

/** Старые ответы без JSON: извлекаем только явно помеченные промпты. */
export function assistantPromptVariants(text: string): PromptChatSuggestion[] {
  return extractAssistantPromptSegments(text)
    .slice(0, 4)
    .map((segment, index) => ({
      title: segment.title ?? `Variant ${index + 1}`,
      prompt: segment.prompt,
    }))
}
