import { raw, Router, type NextFunction, type Request, type Response } from 'express'
import type { AgentDecisionPayload, AgentGenerationAuthorization, AgentGenerationCaptureInput, AgentGenerationCaptureReceipt, AgentGenerationCaptureRequest, AgentLlmAuthorization } from '../../../packages/agent-protocol/index.js'
import { AgentHostError, type AgentHost } from './host.js'
import type { AgentPackageRegistry } from './packages.js'
import { AgentPackageError } from './package-errors.js'
import type { AgentPackageManager } from './package-manager.js'
import { logNote } from '../log.js'
import { loadSettings } from '../settings.js'
import { workspaceScenarioResult } from './workspace-scenario.js'

function bodyOf(request: Request): Record<string, unknown> {
  return request.body && typeof request.body === 'object' && !Array.isArray(request.body)
    ? request.body as Record<string, unknown>
    : {}
}

function httpError(error: unknown): { status: number; body: { error: string; code: string } } {
  if (error instanceof AgentHostError) return { status: error.status, body: { error: error.message, code: error.code } }
  if (error instanceof AgentPackageError) return { status: error.status, body: { error: error.message, code: error.code } }
  logNote('agents', `unexpected request error: ${error instanceof Error ? error.message : String(error)}`)
  return { status: 500, body: { error: 'Agent request failed', code: 'AGENT_INTERNAL_ERROR' } }
}

function sendTask(host: AgentHost, response: Response, task: Awaited<ReturnType<AgentHost['get']>>): void {
  if (!task) {
    response.status(404).json({ error: 'Agent task not found', code: 'TASK_NOT_FOUND' })
    return
  }
  response.json({ task: host.view(task) })
}

function remoteTablet(response: Response): boolean {
  return response.locals.remoteTablet === true
}

function rejectRemoteCloudCreate(response: Response, body: Record<string, unknown>): void {
  if (!remoteTablet(response)) return
  const project = body.projectRef
  if (project && typeof project === 'object' && !Array.isArray(project)
    && (project as Record<string, unknown>).source !== 'local') {
    throw new AgentHostError(
      'REMOTE_CLOUD_TASK_DENIED',
      'The tablet controls only local Desktop Host tasks',
      403,
    )
  }
}

function hiddenRemoteCloudTask(response: Response, task: Awaited<ReturnType<AgentHost['get']>>): boolean {
  const source = task && typeof task === 'object' && task.projectRef && typeof task.projectRef === 'object'
    ? (task.projectRef as { source?: unknown }).source
    : undefined
  if (!remoteTablet(response) || !task || source === 'local') return false
  response.status(404).json({ error: 'Agent task not found', code: 'TASK_NOT_FOUND' })
  return true
}

function queryNumber(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

const packageZipBody = raw({
  limit: '128mb',
  type: (request) => {
    const contentType = String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
    return contentType === 'application/zip' || contentType === 'application/x-zip-compressed' || contentType === 'application/octet-stream'
  },
})

function uploadProvenance(request: Request): unknown {
  const header = request.get('x-canai-package-provenance')
  if (!header) return undefined
  if (header.length > 4_096) throw new AgentPackageError('SOURCE_INVALID', 'provenance header is too large', 400)
  try { return JSON.parse(header) as unknown }
  catch { throw new AgentPackageError('SOURCE_INVALID', 'provenance header must be JSON', 400) }
}

const FROZEN_WORKSPACE_ASSISTANT_PACKAGE_ID = 'canai.workspace-assistant'
const WORKSPACE_ASSISTANT_DISABLED_ERROR = 'Project folder and workspace file agent are disabled. Connect an external AI client via Settings -> MCP for folder workflows.'

const MAX_AGENT_SSE_STREAMS = 32
const activeAgentSseStreams = new Set<() => void>()

export function createAgentRouter(
  host: AgentHost,
  packages: AgentPackageRegistry,
  manager?: AgentPackageManager,
  options: { workspaceAssistantEnabled?: boolean } = {},
): Router {
  const workspaceAssistantEnabled = options.workspaceAssistantEnabled !== false
  const router = Router()

  router.get('/agents/llm/catalog', (_request, response) => {
    return response.json(host.llmCatalog())
  })

  router.get('/agents/generation/catalog', (_request, response) => {
    return response.json(host.generationCatalog())
  })

  router.post('/agents/generation/capture', async (request, response) => {
    try {
      const body = bodyOf(request)
      const project = body.projectRef && typeof body.projectRef === 'object' && !Array.isArray(body.projectRef)
        ? body.projectRef as Record<string, unknown>
        : {}
      const inputs: AgentGenerationCaptureInput[] = Array.isArray(body.inputs)
        ? body.inputs.map((value) => {
          const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
          return { itemId: typeof row.itemId === 'string' ? row.itemId : '', kind: row.kind as AgentGenerationCaptureInput['kind'] }
        })
        : []
      const projectRevision = Number.isSafeInteger(body.projectRevision) && (body.projectRevision as number) >= 1
        ? body.projectRevision as number
        : null
      if (projectRevision === null) throw new AgentHostError('CAPTURE_INVALID', 'projectRevision must be the saved board revision', 400)
      const capture = await host.captureGenerationInputs({
        projectRef: { source: 'local', id: typeof project.id === 'string' ? project.id : '' },
        inputs,
        projectRevision,
      } satisfies AgentGenerationCaptureRequest)
      return response.json({ receipts: capture })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.get('/agents/runtime/python', async (_request, response) => {
    if (!manager) return response.status(503).json({ error: 'Agent installer is unavailable', code: 'PACKAGE_MANAGER_UNAVAILABLE' })
    try {
      return response.json({ runtime: await manager.runtimeStatus() })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.post('/agents/runtime/python/install', async (request, response) => {
    if (!manager) return response.status(503).json({ error: 'Agent installer is unavailable', code: 'PACKAGE_MANAGER_UNAVAILABLE' })
    try {
      if (bodyOf(request).confirm !== true) throw new AgentPackageError('TRUST_REQUIRED', 'Explicit confirmation is required to download the official portable Python runtime', 403)
      return response.status(201).json({ runtime: await manager.installPythonRuntime() })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.get('/agents/packages', async (_request, response) => {
    try {
      if (manager) {
        const library = await manager.list()
        return response.json({
          library: workspaceAssistantEnabled
            ? library
            : { ...library, packages: library.packages.filter((pkg) => pkg.id !== FROZEN_WORKSPACE_ASSISTANT_PACKAGE_ID) },
        })
      }
      const list = packages.list()
        .map((pkg) => packages.summary(pkg))
        .filter((pkg) => workspaceAssistantEnabled || pkg.id !== FROZEN_WORKSPACE_ASSISTANT_PACKAGE_ID)
      return response.json({ packages: list })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.get('/agents/packages/:packageId', async (request, response) => {
    try {
      if (!workspaceAssistantEnabled && request.params.packageId === FROZEN_WORKSPACE_ASSISTANT_PACKAGE_ID) {
        return response.status(404).json({ error: 'Agent package was not found', code: 'PACKAGE_NOT_FOUND' })
      }
      const library = manager ? await manager.list() : null
      const summary = (library?.packages ?? packages.list().map((pkg) => packages.summary(pkg))).find((candidate) => candidate.id === request.params.packageId)
      if (!summary) return response.status(404).json({ error: 'Agent package was not found', code: 'PACKAGE_NOT_FOUND' })
      return response.json({ package: summary })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.post('/agents/packages/upload', packageZipBody, async (request, response) => {
    if (!manager) return response.status(503).json({ error: 'Agent installer is unavailable', code: 'PACKAGE_MANAGER_UNAVAILABLE' })
    try {
      const requestId = request.get('idempotency-key') || request.get('x-request-id') || ''
      const archive = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
      const upload = await manager.uploadArchive(requestId, archive, uploadProvenance(request))
      return response.status(201).json({ upload })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.post('/agents/packages/check', async (request, response) => {
    if (!manager) return response.status(503).json({ error: 'Agent installer is unavailable', code: 'PACKAGE_MANAGER_UNAVAILABLE' })
    try {
      const body = bodyOf(request)
      const source = body.source && typeof body.source === 'object' && !Array.isArray(body.source) ? body.source as { kind?: unknown; url?: unknown; ref?: unknown; archiveId?: unknown; subdir?: unknown } : {}
      const checkedSource = source.kind === 'archive'
        ? { kind: 'archive' as const, archiveId: String(source.archiveId ?? ''), ...(typeof source.subdir === 'string' ? { subdir: source.subdir } : {}) }
        : { kind: 'git' as const, url: String(source.url ?? ''), ...(typeof source.ref === 'string' ? { ref: source.ref } : {}), ...(typeof source.subdir === 'string' ? { subdir: source.subdir } : {}) }
      const check = await manager.check({
        requestId: String(body.requestId ?? ''),
        source: checkedSource,
      })
      return response.json({ check })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.post('/agents/packages/install', async (request, response) => {
    if (!manager) return response.status(503).json({ error: 'Agent installer is unavailable', code: 'PACKAGE_MANAGER_UNAVAILABLE' })
    try {
      const body = bodyOf(request)
      if (body.trustConfirmed !== true) throw new AgentPackageError('TRUST_REQUIRED', 'Explicit package confirmation is required', 403)
      const installation = await manager.install({
        requestId: String(body.requestId ?? ''), checkId: String(body.checkId ?? ''), expectedRevision: Number(body.expectedRevision),
        trustConfirmed: true, approvedPermissions: Array.isArray(body.approvedPermissions) ? body.approvedPermissions.map(String) : [],
        ...(typeof body.priorInstallationId === 'string' ? { priorInstallationId: body.priorInstallationId } : {}),
      })
      return response.json({ installation, library: await manager.list() })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.post('/agents/packages/update', async (request, response) => {
    if (!manager) return response.status(503).json({ error: 'Agent installer is unavailable', code: 'PACKAGE_MANAGER_UNAVAILABLE' })
    try {
      const body = bodyOf(request)
      if (body.trustConfirmed !== true) throw new AgentPackageError('TRUST_REQUIRED', 'Explicit package confirmation is required', 403)
      const installation = await manager.install({
        requestId: String(body.requestId ?? ''), checkId: String(body.checkId ?? ''), expectedRevision: Number(body.expectedRevision),
        trustConfirmed: true, approvedPermissions: Array.isArray(body.approvedPermissions) ? body.approvedPermissions.map(String) : [], priorInstallationId: String(body.priorInstallationId ?? ''),
      })
      return response.json({ installation, library: await manager.list() })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  for (const action of ['enable', 'disable', 'rollback', 'remove'] as const) {
    router.post(`/agents/packages/${action}`, async (request, response) => {
      if (!manager) return response.status(503).json({ error: 'Agent installer is unavailable', code: 'PACKAGE_MANAGER_UNAVAILABLE' })
      try {
        const body = bodyOf(request)
        const installation = await manager.manage(action, {
          requestId: String(body.requestId ?? ''), expectedRevision: Number(body.expectedRevision),
          ...(typeof body.installationId === 'string' ? { installationId: body.installationId } : {}),
          ...(typeof body.packageId === 'string' ? { packageId: body.packageId } : {}),
        })
        return response.json({ installation, library: await manager.list() })
      } catch (error) {
        const failure = httpError(error)
        return response.status(failure.status).json(failure.body)
      }
    })
  }

  router.post('/agent-tasks', async (request, response) => {
    const body = bodyOf(request)
    if (!workspaceAssistantEnabled && body.packageId === FROZEN_WORKSPACE_ASSISTANT_PACKAGE_ID) {
      return response.status(503).json({
        error: WORKSPACE_ASSISTANT_DISABLED_ERROR,
        code: 'WORKSPACE_FOLDER_UNAVAILABLE',
      })
    }
    try {
      rejectRemoteCloudCreate(response, body)
      const llm = body.llm && typeof body.llm === 'object' && !Array.isArray(body.llm)
        ? body.llm as Record<string, unknown>
        : undefined
      const generation = body.generation && typeof body.generation === 'object' && !Array.isArray(body.generation)
        ? body.generation as Record<string, unknown>
        : undefined
      const task = await host.create({
        requestId: String(body.requestId ?? ''),
        packageId: String(body.packageId ?? ''),
        taskType: String(body.taskType ?? ''),
        instruction: String(body.instruction ?? ''),
        input: body.input && typeof body.input === 'object' && !Array.isArray(body.input) ? body.input as Record<string, unknown> : {},
        projectRef: body.projectRef as { source: 'local'; id: string },
        inputs: Array.isArray(body.inputs) ? body.inputs as never : [],
        ...(Array.isArray(body.capturedArtifacts) ? { capturedArtifacts: body.capturedArtifacts as AgentGenerationCaptureReceipt[] } : {}),
        ...(llm ? {
          llm: {
            connectionId: String(llm.connectionId ?? ''),
            textTransferConsent: llm.textTransferConsent === true,
            maxCostMicros: Number(llm.maxCostMicros),
            ...(typeof llm.expectedModelId === 'string' ? { expectedModelId: llm.expectedModelId } : {}),
            ...(llm.expectedCatalogRevision !== undefined ? { expectedCatalogRevision: Number(llm.expectedCatalogRevision) } : {}),
          } as AgentLlmAuthorization,
        } : {}),
        ...(generation ? {
          generation: {
            connectionId: String(generation.connectionId ?? ''),
            mediaTransferConsent: generation.mediaTransferConsent === true,
            maxCostMicros: Number(generation.maxCostMicros),
            ...(generation.maxCalls !== undefined ? { maxCalls: Number(generation.maxCalls) } : {}),
            ...(typeof generation.expectedModelId === 'string' ? { expectedModelId: generation.expectedModelId } : {}),
            ...(generation.expectedCatalogRevision !== undefined ? { expectedCatalogRevision: Number(generation.expectedCatalogRevision) } : {}),
            ...(Array.isArray(generation.artifactRefs) ? { artifactRefs: generation.artifactRefs } : {}),
            ...(generation.params && typeof generation.params === 'object' && !Array.isArray(generation.params) ? { params: generation.params as Record<string, unknown> } : {}),
          } as AgentGenerationAuthorization,
        } : {}),
      })
      return response.status(201).json({ task: host.view(task) })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.get('/agent-tasks', async (request, response) => {
    try {
      const all = await host.list()
      const source = request.query.projectSource
      const id = request.query.projectId
      const tasks = all.filter((task) => (
        (!remoteTablet(response) || task.projectRef.source === 'local')
        && (source === undefined || task.projectRef.source === source)
        && (id === undefined || task.projectRef.id === id)
      ))
      return response.json({ tasks: tasks.map((task) => host.view(task)) })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.get('/agent-tasks/:taskId/events', async (request, response) => {
    try {
      const task = await host.get(request.params.taskId)
      if (!task) return response.status(404).json({ error: 'Agent task not found', code: 'TASK_NOT_FOUND' })
      if (hiddenRemoteCloudTask(response, task)) return undefined
      if (activeAgentSseStreams.size >= MAX_AGENT_SSE_STREAMS) {
        return response.status(429).json({ error: 'Too many active agent event streams', code: 'SSE_LIMIT_REACHED' })
      }
      response.status(200)
      response.setHeader('content-type', 'text/event-stream; charset=utf-8')
      response.setHeader('cache-control', 'no-cache, no-transform')
      response.setHeader('connection', 'keep-alive')
      let closed = false
      let keepAlive: NodeJS.Timeout | undefined
      let unsubscribe: (() => void) | undefined
      const cleanup = () => {
        if (closed) return
        closed = true
        activeAgentSseStreams.delete(closeStream)
        if (keepAlive) {
          clearInterval(keepAlive)
          keepAlive = undefined
        }
        unsubscribe?.()
        unsubscribe = undefined
      }
      const closeStream = () => {
        cleanup()
        if (!response.writableEnded && !response.destroyed) response.end()
      }
      activeAgentSseStreams.add(closeStream)
      request.on('close', cleanup)
      response.on('close', cleanup)
      const write = (event: unknown) => {
        if (closed || response.writableEnded || response.destroyed) return
        response.write(`event: agent\ndata: ${JSON.stringify(event)}\n\n`)
      }
      const after = queryNumber(request.query.after)
      let replaying = true
      const buffered: Array<{ cursor: number }> = []
      unsubscribe = host.subscribe(task.taskId, (event) => {
        if (closed) return
        if (replaying) {
          buffered.push(event as { cursor: number })
          return
        }
        write(event)
      })
      try {
        const backlog = await host.events(task.taskId, after)
        if (closed || request.destroyed || response.writableEnded) {
          cleanup()
          return undefined
        }
        const seen = new Set<number>()
        for (const event of backlog) { seen.add(event.cursor); write(event) }
        replaying = false
        for (const event of buffered) if (event.cursor > after && !seen.has(event.cursor)) { seen.add(event.cursor); write(event) }
      } catch (error) {
        cleanup()
        throw error
      }
      keepAlive = setInterval(() => {
        if (!closed && !response.writableEnded && !response.destroyed) response.write(': keep-alive\n\n')
        else cleanup()
      }, 15_000)
      keepAlive.unref()
      return undefined
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  router.get('/agent-tasks/:taskId', async (request, response) => {
    try {
      const task = await host.get(request.params.taskId)
      if (hiddenRemoteCloudTask(response, task)) return undefined
      return sendTask(host, response, task)
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  /** Resolve Host-issued scenario image refs for the normal local generator. */
  router.post('/agent-tasks/:taskId/reference-refs', async (request, response) => {
    if (!workspaceAssistantEnabled) {
      return response.status(503).json({
        error: WORKSPACE_ASSISTANT_DISABLED_ERROR,
        code: 'WORKSPACE_FOLDER_UNAVAILABLE',
      })
    }
    try {
      const task = await host.get(request.params.taskId)
      if (!task) return response.status(404).json({ error: 'Agent task not found', code: 'TASK_NOT_FOUND' })
      if (hiddenRemoteCloudTask(response, task)) return undefined
      if (task.projectRef.source !== 'local' || task.taskType !== 'workspace-chat' || task.state !== 'succeeded') {
        throw new AgentHostError('WORKSPACE_REF_HANDOFF_UNAVAILABLE', 'Scenario image refs are no longer available for this task', 409)
      }
      if (!task.workspaceBinding) throw new AgentHostError('WORKSPACE_REF_HANDOFF_UNAVAILABLE', 'The task has no bound local folder', 409)
      const scenario = workspaceScenarioResult(task)
      const available = scenario?.artifactRefs ?? []
      const rawRefs = bodyOf(request).refs
      if (!Array.isArray(rawRefs) || rawRefs.length < 1 || rawRefs.length > 4) {
        throw new AgentHostError('WORKSPACE_REF_HANDOFF_INVALID', 'Provide one to four scenario image refs', 400)
      }
      const key = (ref: { artifactId: string; revision: number; checksum: string }) => `${ref.artifactId}\0${ref.revision}\0${ref.checksum}`
      const availableKeys = new Set(available.map(key))
      const requested = rawRefs.map((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AgentHostError('WORKSPACE_REF_HANDOFF_INVALID', 'Scenario image refs are invalid', 400)
        const row = value as Record<string, unknown>
        if (Object.keys(row).some(name => !['artifactId', 'revision', 'checksum'].includes(name))
          || typeof row.artifactId !== 'string' || !Number.isSafeInteger(row.revision) || typeof row.checksum !== 'string') {
          throw new AgentHostError('WORKSPACE_REF_HANDOFF_INVALID', 'Scenario image refs are invalid', 400)
        }
        return { artifactId: row.artifactId, revision: Number(row.revision), checksum: row.checksum }
      })
      if (available.length !== requested.length || requested.some((ref, index) => key(ref) !== key(available[index]!))) {
        throw new AgentHostError('WORKSPACE_REF_NOT_APPROVED', 'The requested scenario image refs changed; review the scenario again', 409)
      }
      const seen = new Set<string>()
      for (const ref of requested) {
        const refKey = key(ref)
        if (seen.has(refKey) || !availableKeys.has(refKey)) throw new AgentHostError('WORKSPACE_REF_NOT_APPROVED', 'The requested scenario image ref is not approved for this task', 409)
        seen.add(refKey)
      }
      await host.assertWorkspaceBinding(task)
      const artifacts = new Map(task.artifacts.map(artifact => [key(artifact), artifact]))
      const refs = requested.map((ref) => {
        const artifact = artifacts.get(key(ref))
        if (!artifact || artifact.kind !== 'image' || artifact.provenance !== 'reference' || typeof artifact.mediaSrc !== 'string'
          || !artifact.mediaSrc.startsWith('/media/') || artifact.mediaSrc.includes('..')) {
          throw new AgentHostError('WORKSPACE_REF_NOT_AVAILABLE', 'The scenario image is no longer available', 409)
        }
        return {
          shapeId: artifact.artifactId,
          assetId: artifact.artifactId,
          kind: 'image' as const,
          label: artifact.caption,
          src: artifact.mediaSrc,
          mime: artifact.mimeType,
          artifactId: artifact.artifactId,
          revision: artifact.revision,
          checksum: artifact.checksum,
        }
      })
      return response.json({ refs, artifactRefs: requested })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  for (const action of ['pause', 'resume', 'cancel'] as const) {
    router.post(`/agent-tasks/:taskId/${action}`, async (request, response) => {
      try {
        const current = await host.get(request.params.taskId)
        if (hiddenRemoteCloudTask(response, current)) return undefined
        const body = bodyOf(request)
        const task = await host.control(request.params.taskId, action, {
          requestId: String(body.requestId ?? ''),
          expectedRevision: Number(body.expectedRevision),
          reason: String(body.reason ?? ''),
        })
        return response.json({ task: host.view(task) })
      } catch (error) {
        const failure = httpError(error)
        return response.status(failure.status).json(failure.body)
      }
    })
  }

  router.post('/agent-tasks/:taskId/reviews/:reviewId/decision', async (request, response) => {
    try {
      const current = await host.get(request.params.taskId)
      if (hiddenRemoteCloudTask(response, current)) return undefined
      const body = bodyOf(request)
      // Откуда пришёл запрос и какой дневной лимит подтверждений стоит на
      // планшете — решает ТОЛЬКО сервер (client сообщать «я планшет» нельзя:
      // это подделывается). Лимит читаем из настроек; при сбое чтения — 0
      // (не блокируем решение чужим сбоем, хуже не станет).
      const fromTablet = remoteTablet(response)
      let settings
      try {
        settings = await loadSettings()
      } catch {
        if (fromTablet) {
          return response.status(503).json({
            error: 'Could not verify daily tablet approval limit',
            code: 'TABLET_APPROVE_LIMIT_UNAVAILABLE',
          })
        }
        settings = null
      }
      const task = await host.decide(request.params.taskId, request.params.reviewId, {
        requestId: String(body.requestId ?? ''),
        expectedRevision: Number(body.expectedRevision),
        revision: Number(body.revision),
        decision: body.decision as AgentDecisionPayload['decision'],
        comment: typeof body.comment === 'string' ? body.comment : '',
        answers: body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers) ? body.answers as Record<string, string> : {},
        consent: body.consent === true,
      }, {
        tablet: fromTablet,
        tabletApproveDailyLimit: settings ? settings.tabletApproveDailyLimit : 0,
      })
      return response.json({ task: host.view(task) })
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded && !response.destroyed) response.end()
        return undefined
      }
      const failure = httpError(error)
      return response.status(failure.status).json(failure.body)
    }
  })

  // Route-specific raw parsing happens before the upload handler's try/catch;
  // keep parser failures in the same small JSON API contract and never expose
  // Express parser internals to the client.
  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    const type = error && typeof error === 'object' ? String((error as { type?: unknown }).type ?? '') : ''
    if (type === 'entity.too.large') return response.status(413).json({ error: 'ZIP upload exceeds the limit', code: 'ARCHIVE_TOO_LARGE' })
    if (type === 'entity.parse.failed' || type === 'encoding.unsupported') return response.status(400).json({ error: 'ZIP upload is invalid', code: 'ARCHIVE_INVALID' })
    return next(error)
  })

  return router
}
