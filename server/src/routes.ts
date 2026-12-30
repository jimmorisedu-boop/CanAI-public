import { Router } from 'express'
import { createAgentRouter } from './agents/routes.js'
import { agentHost, agentPackageManager, agentPackageRegistry } from './agents/runtime.js'
import { assistantRouter } from './assistantRoutes.js'
import { canvasActionRouter } from './canvasActionRoutes.js'
import { catalogLibraryRouter } from './catalogLibraryRoutes.js'
import { config } from './config.js'
import { continuityRouter } from './continuityRoutes.js'
import type { DesktopUpdateService } from './desktopUpdate.js'
import { createFaceRouter } from './faceRoutes.js'
import { falBillingRouter } from './falBillingRoutes.js'
import { ffmpegBinary } from './ffmpegTools.js'
import { generationGate } from './generationGate.js'
import type { LifecycleManager } from './lifecycle.js'
import { loginBrowser, loginBrowserInstall } from './loginBrowser.js'
import { createLoginBrowserRouter } from './loginBrowserRoutes.js'
import { macroRunRouter } from './macroRunRoutes.js'
import { MediaImportManager } from './mediaImportManager.js'
import { createMediaImportRouter } from './mediaImportRoutes.js'
import { MediaImportStore } from './mediaImportStore.js'
import { createMediaToolsRouter } from './mediaToolsRoutes.js'
import { createVoiceNoteRouter } from './voiceNoteRoutes.js'
import { defaultVoiceModelDir, VoiceNoteService } from './voiceNotes.js'
import { createMcpHttpService } from './mcp/httpRouter.js'
import { resolveMediaLink } from './mediaLinkResolver.js'
import { PortableMediaTools } from './portableMediaTools.js'
import { projectRouter } from './projectRoutes.js'
import { projectWorkspaceRouter } from './projectWorkspaceRoutes.js'
import { promptChatRouter } from './promptChatRoutes.js'
import { remoteAccessRouter } from './remoteRoutes.js'
import { editionMcpExtraStatus, editionMcpInstructions, editionMcpTools, mountEditionRoutes } from './routesEditionAdapter.js'
import { createGenerationRoutes } from './routesGeneration.js'
import { createMediaEditRoutes } from './routesMediaEdit.js'
import { createSettingsRoutes } from './routesSettings.js'
import { createSystemRoutes } from './routesSystem.js'
import { workflowRouter } from './workflowRoutes.js'

export const apiRouter = Router()
mountEditionRoutes(apiRouter)

const portableMediaTools = new PortableMediaTools({ toolsDir: config.mediaToolsDir })
export const mediaImportManager = new MediaImportManager({
  store: new MediaImportStore(config.mediaImportsFile),
  mediaDir: config.mediaDir,
  resolve: (url) => resolveMediaLink(url, { tools: portableMediaTools }),
  locateTool: (tool) => portableMediaTools.locate(tool),
})

let lifecycle: LifecycleManager | null = null
let lifecycleShutdown: (() => Promise<void>) | null = null
let desktopUpdates: DesktopUpdateService | null = null
let mcpAllowViteDev = false
let mcpAuthToken: string | null = null

const voiceNoteService = new VoiceNoteService({
  modelDir: defaultVoiceModelDir(),
  ffmpeg: ffmpegBinary,
})

const mcpService = createMcpHttpService({
  mediaImportManager,
  voiceNoteService,
  isShuttingDown: () => Boolean(lifecycle?.shuttingDown || generationGate.shuttingDown),
  allowViteDev: () => mcpAllowViteDev,
  authToken: () => mcpAuthToken,
  extraTools: editionMcpTools(),
  extraInstructions: editionMcpInstructions(),
  extraStatus: editionMcpExtraStatus,
})

export const mcpRouter = mcpService.mcpRouter

export function closeMcpStreams(): void {
  mcpService.closeAllSse()
}

export function attachMcpAllowViteDev(allow: boolean): void {
  mcpAllowViteDev = allow
}

export function attachMcpAuthToken(token: string | null): void {
  mcpAuthToken = token
}

/** Public identity only; the shutdown token remains private. */
export function localRuntimeInstanceId(): string | null {
  return lifecycle?.instanceId ?? null
}

export function attachLifecycle(
  manager: LifecycleManager,
  shutdown: () => Promise<void>,
): void {
  lifecycle = manager
  lifecycleShutdown = shutdown
}

/** Desktop updater is wired only by the local desktop process.  The remote
 * tablet allowlist intentionally has no entries for these routes. */
export function attachDesktopUpdates(service: DesktopUpdateService): void {
  desktopUpdates = service
}

// под-роутеры: workflow, доски, billing fal
apiRouter.use(workflowRouter)
apiRouter.use(catalogLibraryRouter)
apiRouter.use(projectWorkspaceRouter)
apiRouter.use(projectRouter)
apiRouter.use(assistantRouter)
apiRouter.use(continuityRouter)
apiRouter.use(macroRunRouter)
apiRouter.use(remoteAccessRouter)
apiRouter.use(promptChatRouter)
apiRouter.use(falBillingRouter)
apiRouter.use(createMediaImportRouter(mediaImportManager))
apiRouter.use(createLoginBrowserRouter(loginBrowser, loginBrowserInstall))
apiRouter.use(createMediaToolsRouter(ffmpegBinary))
apiRouter.use(createVoiceNoteRouter(ffmpegBinary, voiceNoteService))
apiRouter.use(createFaceRouter())
if (process.env.CANAI_ENABLE_AGENTS === '1') {
  apiRouter.use(createAgentRouter(agentHost, agentPackageRegistry, agentPackageManager, { workspaceAssistantEnabled: false }))
} else {
  apiRouter.use(['/agent-tasks', '/agent-packages'], (_req, res) => {
    res.status(503).json({ error: 'Autonomous agent runtime is disabled', code: 'AGENT_RUNTIME_DISABLED' })
  })
}
// Text-only preparation for the canvas action dock. It never launches media
// and is deliberately mounted as a separate narrow router.
apiRouter.use(canvasActionRouter)

apiRouter.use(createSystemRoutes({
  getLifecycle: () => lifecycle,
  getLifecycleShutdown: () => lifecycleShutdown,
  getDesktopUpdates: () => desktopUpdates,
}))
apiRouter.use(createGenerationRoutes({
  isShuttingDown: () => Boolean(lifecycle?.shuttingDown || generationGate.shuttingDown),
}))
apiRouter.use(createMediaEditRoutes())
apiRouter.use(createSettingsRoutes({
  onMcpDisabled: () => mcpService.disable(),
}))
apiRouter.use('/mcp', mcpService.adminRouter)
