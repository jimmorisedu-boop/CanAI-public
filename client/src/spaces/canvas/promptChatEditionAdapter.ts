import { createPromptChatTransport, type PromptChatHttpTransport } from './promptChatTransport'

export function setBrowserCloudPromptChatTransport(_next: unknown): void {}

export function createEditionPromptChatTransport(localApi: PromptChatHttpTransport): PromptChatHttpTransport {
  return createPromptChatTransport(localApi, localApi)
}
