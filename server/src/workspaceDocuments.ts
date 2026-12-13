import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from './config.js'
import { projectWorkspace, ProjectWorkspaceRepository, WorkspaceError } from './projectWorkspace.js'
import { notifyWorkspaceSource } from './workspaceSourceEvents.js'
import { WorkspaceDocuments, type WorkspaceDocument } from '../../packages/document-analysis/documents.js'

export async function publishExtractedDocument(
  repository: Pick<ProjectWorkspaceRepository, 'get' | 'create'>,
  document: Pick<WorkspaceDocument, 'projectId' | 'id' | 'name' | 'checksum' | 'materialId'>,
  text: string,
): Promise<string> {
  if (document.materialId) {
    const manifest = await repository.get(document.projectId)
    if (manifest.materials.some(item => item.id === document.materialId)) return document.materialId
  }
  const requestId = `extract_${document.id}_v1`
  try {
    return (await repository.create(document.projectId, {
      requestId, title: document.name, kind: 'reference', format: 'markdown', text,
    })).material.id
  } catch (error) {
    if (!(error instanceof WorkspaceError) || error.code !== 'WORKSPACE_REQUEST_REUSE') throw error
    const manifest = await repository.get(document.projectId)
    const matched = manifest.materials.find(item => item.title === document.name && item.text.includes(document.checksum))
      ?? manifest.materials.find(item => item.text.includes(document.checksum))
    if (matched) return matched.id
    const textDigest = createHash('sha256').update(text).digest('hex').slice(0, 8)
    return (await repository.create(document.projectId, {
      requestId: `${requestId}_${textDigest}`, title: document.name, kind: 'reference', format: 'markdown', text,
    })).material.id
  }
}

export const workspaceDocuments = new WorkspaceDocuments({
  root: path.join(path.dirname(config.projectFile), 'workspace-documents'),
  packageJson: fileURLToPath(new URL('../package.json', import.meta.url)),
  changed: projectId => notifyWorkspaceSource({ projectId, dataRoot: path.dirname(config.projectFile) }),
  publish: (document, text) => publishExtractedDocument(projectWorkspace, document, text),
})
