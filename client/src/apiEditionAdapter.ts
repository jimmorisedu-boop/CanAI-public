import { post } from './apiTransport'
import type { GenRef, JobKind, ProjectRef } from './types'
import type { GenerationSubmitOptions, GenerationTarget } from './apiTypes'
import type {
  ScenarioGenerationArtifactRef,
  ScenarioGenerationReferenceResolution,
} from './spaces/canvas/promptChatTypes'

export function editionMediaToolUrl(_src: string, tool: string): string {
  return `/api/media/${tool}`
}

export function editionAssembleVideoUrl(_srcs: readonly string[]): string {
  return '/api/media/assemble-video'
}

export function editionWorkspaceChangePath(
  projectId: string,
  conversationId: string,
  messageId: string,
  operationId: string,
): string {
  const localId = projectId.startsWith('local:') ? projectId.slice(6) : projectId
  return `/api/prompt-chats/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/file-changes/${encodeURIComponent(operationId)}?project=${encodeURIComponent(localId)}`
}

export function editionWorkspaceTaskPath(
  projectId: string,
  conversationId: string,
  messageId: string,
  action?: string,
): string {
  const localId = projectId.startsWith('local:') ? projectId.slice(6) : projectId
  return `/api/prompt-chats/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/workspace-task${action ? '/' + action : ''}?project=${encodeURIComponent(localId)}`
}

export function editionResolveScenarioReferenceRefs(
  _project: ProjectRef,
  _conversationId: string,
  taskId: string,
  refs: ScenarioGenerationArtifactRef[],
) {
  return post<ScenarioGenerationReferenceResolution>(
    `/api/agent-tasks/${encodeURIComponent(taskId)}/reference-refs`,
    { refs },
  )
}

export async function editionGenerate(
  kind: JobKind,
  prompt: string,
  refs: GenRef[],
  model?: string,
  params?: Record<string, unknown>,
  target?: GenerationTarget,
  options?: GenerationSubmitOptions,
): Promise<{ jobId: string }> {
  return post<{ jobId: string }>('/api/generate', {
    kind,
    prompt,
    refs,
    model,
    params,
    target,
    ...(options ?? {}),
  })
}

export async function editionRevealFile(src: string): Promise<{ ok: boolean }> {
  if (!src.startsWith('/media/')) throw new Error('Invalid local media path.')
  return post<{ ok: boolean }>('/api/media/reveal', { src })
}

export function editionSubscribeNavigation(
  _onOpen: (target: { projectId: string; itemId?: string }) => void,
): () => void {
  return () => {}
}

export const editionApiMethods = {} as const
