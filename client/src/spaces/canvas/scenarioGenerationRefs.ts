import { api } from '../../api'
import type {
  ScenarioGenerationArtifactRef,
  ScenarioGenerationReferenceResolution,
  ScenarioGenerationResolvedRef,
  PromptChatMessage,
} from './promptChatTypes'
import { parseProjectKey } from '../../projects/projectRef'
import type { SelectionRef } from './konva/selection'
import { isWorkspaceScenarioMessage } from '../../../../packages/prompt-chat/scenarioGeneration'

const LOCAL_MEDIA_SRC = /^\/media\/[^/?#]+$/u
const PRIVATE_MEDIA_SRC = /^private-folder-media:[a-f0-9]{64}$/u
const NATIVE_MEDIA_SRC = { test: (_value: string) => false }
const SAFE_ARTIFACT_ID = /^[A-Za-z0-9_-]{1,100}$/u
const SAFE_CHECKSUM = /^[a-f0-9]{64}$/u

function refKey(ref: SelectionRef): string {
  const value = ref as SelectionRef & { artifactId?: string; revision?: number; checksum?: string }
  if (value.artifactId && Number.isSafeInteger(value.revision) && value.checksum) {
    return `artifact:${value.artifactId}:${value.revision}:${value.checksum}`
  }
  if (ref.assetId) return `asset:${ref.assetId}`
  if (ref.src) return `src:${ref.src}`
  return `shape:${ref.shapeId}`
}

/** Explicit board/user refs stay first; Host-owned scenario refs append once. */
export function mergeScenarioGenerationRefs(
  explicit: readonly SelectionRef[],
  captured: readonly SelectionRef[],
): SelectionRef[] {
  const result = explicit.map((ref) => ({ ...ref }))
  const seen = new Set(result.map(refKey))
  for (const ref of captured) {
    const key = refKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...ref })
  }
  return result
}

function validArtifactRef(value: unknown): value is ScenarioGenerationArtifactRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return Object.keys(row).every((key) => ['artifactId', 'revision', 'checksum'].includes(key))
    && typeof row.artifactId === 'string' && SAFE_ARTIFACT_ID.test(row.artifactId)
    && Number.isSafeInteger(row.revision) && Number(row.revision) >= 1
    && typeof row.checksum === 'string' && SAFE_CHECKSUM.test(row.checksum)
}

function artifactKey(ref: ScenarioGenerationArtifactRef): string {
  return `${ref.artifactId}\0${ref.revision}\0${ref.checksum}`
}

function validResolvedRef(value: unknown): value is ScenarioGenerationResolvedRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (Object.keys(row).some((key) => !['shapeId', 'assetId', 'kind', 'label', 'src', 'localSrc', 'mime', 'artifactId', 'revision', 'checksum'].includes(key))) return false
  if (typeof row.shapeId !== 'string' || !row.shapeId || typeof row.kind !== 'string' || row.kind !== 'image'
    || typeof row.label !== 'string' || !row.label || typeof row.src !== 'string' || !row.src
    || typeof row.artifactId !== 'string' || !SAFE_ARTIFACT_ID.test(row.artifactId)
    || !Number.isSafeInteger(row.revision) || Number(row.revision) < 1
    || typeof row.checksum !== 'string' || !SAFE_CHECKSUM.test(row.checksum)) return false
  if (row.assetId !== undefined && (typeof row.assetId !== 'string' || !row.assetId)) return false
  if (row.mime !== undefined && (typeof row.mime !== 'string' || !row.mime)) return false
  if (row.localSrc !== undefined && (typeof row.localSrc !== 'string' || !(LOCAL_MEDIA_SRC.test(row.localSrc) || PRIVATE_MEDIA_SRC.test(row.localSrc)))) return false
  // Local Host gives /media; NativeSession exposes a scoped public view and a
  // separate localSrc. Never pass an arbitrary response URL to generation.
  return LOCAL_MEDIA_SRC.test(row.src) || NATIVE_MEDIA_SRC.test(row.src)
}

function parseResolution(
  value: unknown,
  requested: readonly ScenarioGenerationArtifactRef[],
): ScenarioGenerationResolvedRef[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The scenario image references are unavailable. Ask Assistant to review the request again.')
  const response = value as Partial<ScenarioGenerationReferenceResolution>
  if (!Array.isArray(response.refs) || response.refs.length !== requested.length || !response.refs.every(validResolvedRef)) {
    throw new Error('The scenario image references are unavailable. Ask Assistant to review the request again.')
  }
  if (response.refs.some((row, index) => artifactKey(row) !== artifactKey(requested[index]!))) {
    throw new Error('The scenario image references changed. Ask Assistant to review the request again.')
  }
  if (!Array.isArray(response.artifactRefs)
    || response.artifactRefs.length !== requested.length
    || !response.artifactRefs.every(validArtifactRef)
    || response.artifactRefs.some((row, index) => artifactKey(row) !== artifactKey(requested[index]!))) {
    throw new Error('The scenario image references changed. Ask Assistant to review the request again.')
  }
  return response.refs
}

function toSelectionRef(ref: ScenarioGenerationResolvedRef): SelectionRef {
  // `localSrc` is issued only by the Host/NativeSession for this desktop. It
  // is intentionally preferred over the public-view URL so generation reads
  // the private host media without publishing it to a board. NativeSession
  // may return an opaque private-folder-media capability because its media
  // directory is account-scoped rather than the generic local /media store.
  return {
    shapeId: ref.shapeId,
    assetId: ref.assetId ?? ref.artifactId,
    kind: 'image',
    label: ref.label,
    src: ref.localSrc ?? ref.src,
    ...(ref.mime ? { mime: ref.mime } : {}),
  }
}

/**
 * Resolve a completed workspace scenario's captured folder refs only when a
 * user actually dispatches generation. Opening/reloading chat never calls it.
 */
export async function resolveScenarioGenerationRefs(input: {
  projectId: string
  conversationId: string
  message: PromptChatMessage
  refs: readonly SelectionRef[]
}): Promise<SelectionRef[]> {
  const scenario = isWorkspaceScenarioMessage(input.message) ? input.message.scenarioGeneration : undefined
  const requested = scenario?.artifactRefs
  if (!requested?.length) return input.refs.map((ref) => ({ ...ref }))
  if (!input.message.agentTaskId) throw new Error('The scenario image references are no longer available. Ask Assistant to review the request again.')
  const project = parseProjectKey(input.projectId)
  const response = await api.resolveScenarioReferenceRefs(
    project,
    input.conversationId,
    input.message.agentTaskId,
    requested.map((ref) => ({ ...ref })),
  )
  const resolved = parseResolution(response, requested).map(toSelectionRef)
  return mergeScenarioGenerationRefs(input.refs, resolved)
}
