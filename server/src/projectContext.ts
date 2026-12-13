import { projectWorkspace, type WorkspaceManifest } from './projectWorkspace.js'
import { buildProjectContext, type ProjectContextSource, type ProjectContext } from '../../packages/project-context/retrieval.js'
import { personalMemory } from './personalMemory.js'
import { memoryMaterials, type PersonalMemory } from '../../packages/personal-memory/types.js'
import { withFolderContext } from '../../packages/project-context/folder.js'
import { prepareFolderSources } from './folderSourcePreparation.js'
export { ProjectContextError } from '../../packages/project-context/retrieval.js'
export type { ProjectContextSource, ProjectContext } from '../../packages/project-context/retrieval.js'

export async function projectSourcesAvailable(projectId: string, sources: ProjectContextSource[]): Promise<boolean> {
  if (!sources.length) return true
  const manifest = await projectWorkspace.get(projectId)
  const memory = sources.some(source => source.scope === 'personal') ? await personalMemory.get(projectId) : undefined
  return sources.every(source => source.scope === 'folder' || source.scope === 'board' ? typeof source.excerpt === 'string' : source.scope === 'personal'
    ? memory?.enabled && memory.entries.some(entry => entry.id === source.materialId && entry.state === 'active')
    : manifest.materials.some(material => material.id === source.materialId && material.state === 'active'))
}

const loadWorkspace = (id: string) => projectWorkspace.get(id)
export async function loadFolderContext(projectId: string, query: string, base: ProjectContext = { text: '', sources: [] }): Promise<ProjectContext> {
  const { workspaceFolderService } = await import('./workspaceFolder.js')
  return withFolderContext(base, await prepareFolderSources(`local:${projectId}:${query}`, progress => workspaceFolderService.readContext(projectId, query, progress)))
}
export async function loadProjectContext(projectId: string, query: string,
  load: (id: string) => Promise<WorkspaceManifest> = loadWorkspace,
  loadPersonal: (id: string) => Promise<PersonalMemory> = load === loadWorkspace ? id => personalMemory.get(id) : async () => ({ enabled: false, entries: [] }),
  options: { includeFolder?: boolean } = {},
): Promise<ProjectContext> {
  const [manifest, memory] = await Promise.all([load(projectId), loadPersonal(projectId)])
  const base = { ...buildProjectContext({ materials: [...manifest.materials, ...memoryMaterials(memory)] }, query), personalMemoryEnabled: memory.enabled }
  if (load !== loadWorkspace || options.includeFolder !== true) return base // local folder binding is disabled by default; injected test repositories stay isolated
  return loadFolderContext(projectId, query, base)
}
