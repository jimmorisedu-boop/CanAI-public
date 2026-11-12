import { createHash } from 'node:crypto'
import { projectWorkspace, type ProjectWorkspaceRepository } from './projectWorkspace.js'
import { memoryUpdates, mergeProjectMemory, PROJECT_MEMORY_REQUEST, PROJECT_MEMORY_SEED } from '../../packages/project-memory/contract.js'
import type { ProjectContextSource } from './projectContext.js'

export async function rememberProjectTurn(input: { projectId: string; conversationId: string; requestMessageId: string; userText: string; response: string; at: number; sources: ProjectContextSource[] }, repository: ProjectWorkspaceRepository = projectWorkspace): Promise<void> {
  const updates = memoryUpdates(input.response, input.userText)
  if (!updates.length) return
  const seed = await repository.create(input.projectId, { requestId: PROJECT_MEMORY_REQUEST, title: 'Project memory', kind: 'memory', format: 'markdown', text: PROJECT_MEMORY_SEED })
  const source = `${input.conversationId}:${input.requestMessageId}`
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  for (let attempt = 0; attempt < 3; attempt++) {
    const manifest = await repository.get(input.projectId)
    const current = manifest.materials.find(material => material.id === seed.material.id)
    if (!current || current.state !== 'active') return
    const seen = input.sources.filter(item => item.materialId === current.id && item.revision === current.revision && item.checksum === current.checksum)
    const allowedReplacements = new Set(seen.flatMap(item => [...current.text.slice(item.start, item.end).matchAll(/fact_[a-f0-9]{24}/gu)].map(match => match[0])))
    const text = mergeProjectMemory(current.text, updates, { id: index => `fact_${digest(`${source}:${index}`).slice(0, 24)}`, author: 'Local user', at: input.at, source, allowedReplacements })
    if (text === current.text) return
    try {
      await repository.patch(input.projectId, current.id, { requestId: `pmem_${digest(source).slice(0, 48)}`, expectedRevision: current.revision, patch: { text } })
      return
    } catch (error) { if (attempt === 2 || !(error instanceof Error) || !('status' in error) || error.status !== 409) throw error }
  }
}
