import {
  generationTarget,
  sameGenerationTarget,
  type GenerationTarget,
} from '../assistant-generation/contract.js'

/**
 * A bounded, server-pinned media handoff produced by the local workspace
 * assistant.  The assistant may write the prompt text, but it never chooses
 * the model, kind, parameters, references, or spend limit.
 */
export const WORKSPACE_SCENARIO_GENERATION_VERSION = 1 as const
export const WORKSPACE_SCENARIO_MAX_PROMPTS = 10
export const WORKSPACE_SCENARIO_MAX_TITLE_CHARS = 200
export const WORKSPACE_SCENARIO_MAX_PROMPT_CHARS = 12_000

export interface WorkspaceScenarioGenerationRequest {
  version: typeof WORKSPACE_SCENARIO_GENERATION_VERSION
  kind: 'image' | 'video'
  target: GenerationTarget
}

export interface WorkspaceScenarioPrompt {
  title: string
  prompt: string
}

/** Host-issued visual refs carried into the normal generation composer. */
export interface WorkspaceScenarioArtifactRef {
  artifactId: string
  revision: number
  checksum: string
}

export interface WorkspaceScenarioGeneration {
  version: typeof WORKSPACE_SCENARIO_GENERATION_VERSION
  kind: 'image' | 'video'
  prompts: WorkspaceScenarioPrompt[]
  generationTarget: GenerationTarget
  /** Optional, server-authoritative order of captured visual refs. */
  artifactRefs?: WorkspaceScenarioArtifactRef[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function safeText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > max) return undefined
  // Keep the marker JSON-safe and prevent a model from smuggling an inline
  // asset into a normal prompt-chat message.
  if (/data:|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/iu.test(value)) return undefined
  return value.trim()
}

const SAFE_ARTIFACT_ID = /^[A-Za-z0-9_-]{1,100}$/u
const SAFE_CHECKSUM = /^[a-f0-9]{64}$/u

function artifactRefs(value: unknown): WorkspaceScenarioArtifactRef[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 4) return undefined
  const seen = new Set<string>()
  const refs: WorkspaceScenarioArtifactRef[] = []
  for (const item of value) {
    const row = record(item)
    if (!row || Object.keys(row).some(key => !['artifactId', 'revision', 'checksum'].includes(key))) return undefined
    const artifactId = row.artifactId
    const revision = row.revision
    const checksum = row.checksum
    if (typeof artifactId !== 'string' || !SAFE_ARTIFACT_ID.test(artifactId)
      || !Number.isSafeInteger(revision) || Number(revision) < 1
      || typeof checksum !== 'string' || !SAFE_CHECKSUM.test(checksum)) return undefined
    const key = `${artifactId}\0${revision}\0${checksum}`
    if (seen.has(key)) return undefined
    seen.add(key)
    refs.push({ artifactId, revision: Number(revision), checksum })
  }
  return refs
}

/** Parse and pin the task input supplied by the trusted server admission. */
export function parseWorkspaceScenarioGenerationRequest(raw: unknown): WorkspaceScenarioGenerationRequest | undefined {
  const value = record(raw)
  if (!value || value.version !== WORKSPACE_SCENARIO_GENERATION_VERSION
    || (value.kind !== 'image' && value.kind !== 'video')
    || Object.keys(value).some(key => !['version', 'kind', 'target'].includes(key))) return undefined
  try {
    const target = generationTarget(value.target)
    if (!target || target.kind !== value.kind) return undefined
    return {
      version: WORKSPACE_SCENARIO_GENERATION_VERSION,
      kind: value.kind,
      target: structuredClone(target),
    }
  } catch {
    return undefined
  }
}

/**
 * Validate untrusted child output. `expectedTarget` is the server-pinned
 * target from task admission; if the child omitted its copy, this function
 * fills it in from that pin. No model-authored target can widen the grant.
 */
export function parseWorkspaceScenarioGeneration(
  raw: unknown,
  expectedTarget?: GenerationTarget,
): WorkspaceScenarioGeneration | undefined {
  const value = record(raw)
  if (!value || value.version !== WORKSPACE_SCENARIO_GENERATION_VERSION
    || (value.kind !== 'image' && value.kind !== 'video')
    || Object.keys(value).some(key => !['version', 'kind', 'prompts', 'generationTarget', 'artifactRefs'].includes(key))
    || !Array.isArray(value.prompts)
    || value.prompts.length < 1
    || value.prompts.length > WORKSPACE_SCENARIO_MAX_PROMPTS) return undefined
  let target: GenerationTarget | undefined = expectedTarget
  try {
    const supplied = value.generationTarget === undefined
      ? undefined
      : generationTarget(value.generationTarget)
    if (supplied && expectedTarget && !sameGenerationTarget(expectedTarget, supplied)) return undefined
    target = supplied ?? expectedTarget
  } catch {
    return undefined
  }
  if (!target || target.kind !== value.kind) return undefined
  const refs = artifactRefs(value.artifactRefs)
  if (value.artifactRefs !== undefined && !refs) return undefined
  const prompts: WorkspaceScenarioPrompt[] = []
  for (const item of value.prompts) {
    const row = record(item)
    const title = safeText(row?.title, WORKSPACE_SCENARIO_MAX_TITLE_CHARS)
    const prompt = safeText(row?.prompt, WORKSPACE_SCENARIO_MAX_PROMPT_CHARS)
    if (!title || !prompt) return undefined
    prompts.push({ title, prompt })
  }
  return {
    version: WORKSPACE_SCENARIO_GENERATION_VERSION,
    kind: value.kind,
    prompts,
    generationTarget: structuredClone(target),
    ...(refs && refs.length > 0 ? { artifactRefs: refs } : {}),
  }
}

/** Message-level guard used by desktop/tablet renderers before auto-dispatch. */
export function isWorkspaceScenarioMessage(message: unknown): message is { scenarioGeneration: WorkspaceScenarioGeneration } {
  const value = record(message)
  if (!value || value.workspaceAgent !== true && typeof value.agentTaskId !== 'string') return false
  return Boolean(parseWorkspaceScenarioGeneration(value.scenarioGeneration))
}

