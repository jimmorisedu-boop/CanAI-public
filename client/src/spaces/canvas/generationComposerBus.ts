import type { SelectionRef } from './konva/selection'

export interface GenerationComposerRequest {
  generationTarget?: import('../../../../packages/assistant-generation/contract.js').GenerationTarget
  prompt: string
  refs: SelectionRef[]
  /** A proposed single result must not inherit a previous batch count. */
  singleResult?: boolean
}

export interface GenerationComposerHandler {
  fill(request: GenerationComposerRequest): void
  generate(request: GenerationComposerRequest): Promise<void>
}

let handler: GenerationComposerHandler | null = null

export function registerGenerationComposer(
  next: GenerationComposerHandler | null,
): () => void {
  handler = next
  return () => {
    if (handler === next) handler = null
  }
}

export function requestGenerationComposerFill(
  request: GenerationComposerRequest,
): boolean {
  if (!handler) return false
  handler.fill(request)
  return true
}

export async function requestGenerationComposerGenerate(
  request: GenerationComposerRequest,
): Promise<boolean> {
  if (!handler) return false
  await handler.generate(request)
  return true
}
