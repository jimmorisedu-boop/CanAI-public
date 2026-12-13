import { config } from '../config.js'
import { AgentTaskJournal } from './journal.js'
import { AgentHost } from './host.js'
import { AgentPackageRegistry } from './packages.js'
import { AgentToolBroker } from './tools.js'
import { AgentPackageLibrary } from './library.js'
import { AgentPackageManager, defaultPackageManager } from './package-manager.js'
import { GitHubSourceTransport } from './package-source.js'
import { logError } from '../log.js'
import { catalogLibrary } from '../catalogLibrary.js'
import { AgentLlmBroker } from './llm-broker.js'
import { AgentGenerationBroker } from './generation-broker.js'
import { AgentPackageUploadStore } from './package-upload.js'
import { AgentHostAdmission } from './host-admission.js'
import { cleanMediaRenderScratch } from './tool-media-render.js'
import { WorkspaceFileTools } from '../workspaceFileTools.js'
import { workspaceFolderService } from '../workspaceFolder.js'
import { WorkspaceChatAgent } from './workspace-chat.js'
import { WorkspaceProjectChecks } from '../workspaceProjectChecks.js'
import { WorkspaceProjectContext } from '../workspaceProjectContext.js'
import { WorkspaceExecution } from '../workspaceExecution.js'
import { WorkspaceDraftBindings } from '../workspace-drafts/bindings.js'
import { WorkspaceDraftEngine } from '../workspace-drafts/engine.js'
import {PackageVisualQuality} from '../workspace-drafts/quality-vision.js'
import {WorkspacePackageCycle} from '../workspace-drafts/cycle.js'
import { jobs } from '../jobs.js'

export const agentPackageRegistry = new AgentPackageRegistry()
export const agentPackageLibrary = new AgentPackageLibrary(config.agentLibraryFile)
export const agentTaskJournal = new AgentTaskJournal(config.agentTasksFile, {
  workspaceRoot: config.agentWorkspaceDir,
  checkpointRoot: config.agentCheckpointDir,
})
export const agentHostAdmission = new AgentHostAdmission()
export const agentLlmBroker = new AgentLlmBroker({
  journal: agentTaskJournal,
  catalog: catalogLibrary,
  // Mock mode deliberately fails closed for Agent LLM: the deterministic
  // demo agent remains available, while no real fal key/provider can be used
  // accidentally when CANAI_MOCK=1 is set.
  mockMode: config.mockMode,
  connectionReady: () => !config.mockMode && Boolean(config.falKey),
})
export const agentGenerationBroker = new AgentGenerationBroker({
  journal: agentTaskJournal,
  catalog: catalogLibrary,
  mediaDir: config.mediaDir,
  // Mock mode deliberately fails closed for Agent generation; tests inject
  // an explicit runner instead of allowing a paid provider call.
  mockMode: config.mockMode,
  connectionReady: () => !config.mockMode && Boolean(config.falKey),
})
const workspaceBindings = new WorkspaceDraftBindings(workspaceFolderService, agentTaskJournal, config.agentWorkspaceDir)
export const workspaceFileTools = new WorkspaceFileTools({ folderService: workspaceBindings })
export const workspaceProjectChecks = new WorkspaceProjectChecks({ folderService: workspaceBindings })
export const workspaceProjectContext = new WorkspaceProjectContext({ folderService: workspaceBindings })
export const workspaceExecution = new WorkspaceExecution({ folders: workspaceBindings, files: workspaceFileTools })
export const workspaceDrafts = new WorkspaceDraftEngine({ journal: agentTaskJournal, folders: workspaceFolderService, files: workspaceFileTools, execution: workspaceExecution, workspaceRoot: config.agentWorkspaceDir })
export const workspacePackageVisualQuality = new PackageVisualQuality(workspaceDrafts,{catalog:catalogLibrary})
let hostRef: AgentHost | null = null
export const agentPackageManager: AgentPackageManager = defaultPackageManager({
  library: agentPackageLibrary,
  registry: agentPackageRegistry,
  source: new GitHubSourceTransport(),
  packageRoot: config.agentPackageDir,
  stateRoot: config.agentPackageStateDir,
  stagingRoot: config.agentPackageStagingDir,
  runtimeDir: config.runtimeDir,
  uploads: new AgentPackageUploadStore(config.agentPackageUploadRoot),
  activeTaskPins: async () => new Set((await hostRef?.list() ?? []).filter((task) => !['cancelled', 'succeeded', 'failed'].includes(task.state)).flatMap((task) => task.installationId ? [task.installationId] : [])),
  packageLifecycleLock: (operation) => agentHostAdmission.withPackageLifecycleLock(operation),
})
export const agentToolBroker = new AgentToolBroker({
  mediaDir: config.mediaDir,
  workspaceRoot: config.agentWorkspaceDir,
  llm: agentLlmBroker,
  generation: agentGenerationBroker,
  workspaceFiles: workspaceFileTools,
  workspaceChecks: workspaceProjectChecks,
  workspaceProjectContext,
  workspaceExecution,
  workspaceDrafts
})
export const agentHost = new AgentHost({
  journal: agentTaskJournal,
  packages: agentPackageRegistry,
  broker: agentToolBroker,
  workspaceRoot: config.agentWorkspaceDir,
  stateRoot: config.agentPackageStateDir,
  mediaDir: config.mediaDir,
  runtimeDir: config.runtimeDir,
  admission: agentHostAdmission,
  deferWorkspaceWrapperTasks: true,
  workspaceWrapperExists: task => jobs.hasWorkspaceTask(task.taskId,
    typeof task.input.responseMessageId === 'string' ? task.input.responseMessageId : undefined),
})
hostRef = agentHost
export const workspacePackageCycle = new WorkspacePackageCycle(workspaceDrafts,workspacePackageVisualQuality,agentHost)
export const workspaceChatAgent = new WorkspaceChatAgent(agentHost, workspaceFolderService, Date.now, workspaceExecution, workspaceDrafts,workspacePackageCycle)

export async function startAgentRuntime(): Promise<void> {
  // Freeze the trusted native helper before any project task can edit source.
  // An unavailable sandbox disables commands without affecting file-only work.
  await workspaceExecution.runtime.helper().catch(error => logError('workspace-exec-runtime', error))
  // Оборванный рендер оставляет в медиа приватную папку с копиями исходников.
  // На томе без жёстких ссылок это настоящие гигабайты, поэтому убираем сразу.
  await cleanMediaRenderScratch(config.mediaDir)
  await agentPackageRegistry.loadBundled()
  try { await agentPackageManager.initialize() }
  catch (error) { logError('agent-package-library', error) }
  await agentHost.restore()
  await workspacePackageCycle.restore()
}
