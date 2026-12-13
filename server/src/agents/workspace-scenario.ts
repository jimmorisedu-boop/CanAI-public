import {
  parseWorkspaceScenarioGeneration,
  parseWorkspaceScenarioGenerationRequest,
  type WorkspaceScenarioGeneration,
} from '../../../packages/prompt-chat/scenarioGeneration.js'
import type { AgentTaskRecord } from './types.js'

/**
 * Return only a server-pinned scenario handoff from a completed workspace
 * task.  The bundled child is untrusted: its marker is accepted only when the
 * task was admitted with a matching generation target and the final prompts
 * pass the shared bounded validator.
 */
export function workspaceScenarioResult(task: Pick<AgentTaskRecord, 'input' | 'output'> & Partial<Pick<AgentTaskRecord, 'artifacts' | 'llmBudget'>>): WorkspaceScenarioGeneration | undefined {
  const request = parseWorkspaceScenarioGenerationRequest(task.input?.workspaceScenarioGeneration)
  if (!request) return undefined
  const candidate = task.output?.scenarioGeneration
  const parsed = parseWorkspaceScenarioGeneration(candidate, request.target)
  if (!parsed) return undefined
  // Folder captures are Host-owned receipts.  The child cannot invent or
  // reorder these refs in its scenario marker; preserve the exact order in
  // the approved LLM ledger for the normal generation composer handoff.
  const artifacts = new Map((task.artifacts ?? [])
    .filter(artifact => artifact.kind === 'image' && artifact.provenance === 'reference')
    .map(artifact => [`${artifact.artifactId}\0${artifact.revision}\0${artifact.checksum}`, artifact]))
  const refs = (task.llmBudget?.artifactRefs ?? [])
    .filter(ref => artifacts.has(`${ref.artifactId}\0${ref.revision}\0${ref.checksum}`))
    .slice(0, 4)
    .map(ref => ({ artifactId: ref.artifactId, revision: ref.revision, checksum: ref.checksum }))
  return refs.length > 0 ? { ...parsed, artifactRefs: refs } : parsed
}

