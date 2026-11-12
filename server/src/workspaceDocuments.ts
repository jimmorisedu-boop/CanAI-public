import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from './config.js'
import { projectWorkspace } from './projectWorkspace.js'
import { notifyWorkspaceSource } from './workspaceSourceEvents.js'
import { WorkspaceDocuments } from '../../packages/document-analysis/documents.js'

export const workspaceDocuments = new WorkspaceDocuments({
  root: path.join(path.dirname(config.projectFile), 'workspace-documents'),
  packageJson: fileURLToPath(new URL('../package.json', import.meta.url)),
  changed: projectId => notifyWorkspaceSource({ projectId, dataRoot: path.dirname(config.projectFile) }),
  publish: async (document, text) => (await projectWorkspace.create(document.projectId, {
    requestId: `extract_${document.id}_v1`, title: document.name, kind: 'reference', format: 'markdown', text,
  })).material.id,
})
