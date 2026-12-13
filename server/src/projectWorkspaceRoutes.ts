import { execFile, spawn } from 'node:child_process'
import os from 'node:os'
import { attachWorkspaceDocumentRoutes } from './workspaceDocumentRoutes.js'
import { attachPersonalMemoryRoutes } from './personalMemoryRoutes.js'
import { attachFolderEditRoutes } from './workspaceFolderEditRoutes.js'
import { attachFolderActionRoutes } from './folderActionRoutes.js'
import type { WorkspaceDocuments } from '../../packages/document-analysis/documents.js'
import { Router, type Request, type Response } from 'express'
import { loadProjectSnapshot } from './projects.js'
import { projectWorkspace, ProjectWorkspaceRepository, WorkspaceError } from './projectWorkspace.js'
import { workspaceFolderService, WorkspaceFolderService } from './workspaceFolder.js'

interface WorkspaceRouterOptions {
  cloudFolders?: false
  documents?: WorkspaceDocuments
  repository?: ProjectWorkspaceRepository
  folderService?: WorkspaceFolderService
  folderEnabled?: boolean
  projectExists?: (projectId: string) => Promise<boolean>
}

function writeError(res: Response, error: unknown): void {
  if (error instanceof WorkspaceError) {
    res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ?? {}) })
    return
  }
  res.status(502).json({ error: error instanceof Error ? error.message : 'Could not open project workspace', code: 'WORKSPACE_UNAVAILABLE' })
}

function jsonBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {}
}

const MAX_WORKSPACE_STREAMS_PER_BOARD = 32
const MAX_TOTAL_WORKSPACE_STREAMS = 128

const sseBoardClosers = new Map<string, Set<() => void>>()
let totalSseStreams = 0

function acquireSseSlot(projectId: string, close: () => void): (() => void) | null {
  if (totalSseStreams >= MAX_TOTAL_WORKSPACE_STREAMS) return null
  let boardSet = sseBoardClosers.get(projectId)
  if (boardSet && boardSet.size >= MAX_WORKSPACE_STREAMS_PER_BOARD) return null
  if (!boardSet) {
    boardSet = new Set()
    sseBoardClosers.set(projectId, boardSet)
  }
  boardSet.add(close)
  totalSseStreams += 1
  let released = false
  return () => {
    if (released) return
    released = true
    if (boardSet!.delete(close)) {
      totalSseStreams = Math.max(0, totalSseStreams - 1)
    }
    if (boardSet!.size === 0) sseBoardClosers.delete(projectId)
  }
}

export function closeWorkspaceEventStreams(projectId?: string): void {
  const targets = projectId === undefined
    ? [...sseBoardClosers.values()]
    : [sseBoardClosers.get(projectId)].filter((set): set is Set<() => void> => Boolean(set))
  for (const boardSet of targets) {
    for (const close of [...boardSet]) {
      try {
        close()
      } catch {
        // Ignore stream cleanup failures during shutdown.
      }
    }
  }
}

export function createProjectWorkspaceRouter(options: WorkspaceRouterOptions = {}): Router {
  const repository = options.repository ?? projectWorkspace
  const folderService = options.folderService ?? workspaceFolderService
  const folderEnabled = options.folderEnabled ?? Boolean(options.folderService)
  const projectExists = options.projectExists ?? (async (id: string) => (await loadProjectSnapshot(id)) !== null)
  const router = Router()
  router.use('/projects/:projectId/workspace', (req, res, next) => {
    void projectExists(req.params.projectId).then((exists) => {
      if (!exists) { res.status(404).json({ error: 'Board not found', code: 'WORKSPACE_NOT_FOUND' }); return }
      next()
    }).catch((error) => writeError(res, error))
  })
  attachWorkspaceDocumentRoutes(router, { documents: options.documents, fail: writeError })
  attachPersonalMemoryRoutes(router, { fail: writeError })
  router.get('/projects/:projectId/workspace', (req, res) => {
    void repository.get(req.params.projectId).then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.get('/projects/:projectId/workspace/events', (req, res) => {
    const projectId = req.params.projectId
    void repository.get(projectId).then((manifest) => {
      if (req.destroyed || res.writableEnded || res.destroyed) return
      let closed = false
      let unsubscribe = () => {}
      let ping: NodeJS.Timeout | undefined
      let releaseSlot = () => {}
      const cleanup = () => {
        if (closed) return
        closed = true
        if (ping) clearInterval(ping)
        unsubscribe()
        releaseSlot()
      }
      const closeStream = () => {
        cleanup()
        if (!res.writableEnded && !res.destroyed) {
          try { res.end() } catch { /* Ignore closed socket during shutdown */ }
        }
      }
      const acquired = acquireSseSlot(projectId, closeStream)
      if (!acquired) {
        res.status(429).json({ error: 'Too many active workspace event streams', code: 'WORKSPACE_STREAM_LIMIT' })
        return
      }
      releaseSlot = acquired
      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      res.flushHeaders?.()
      const safeWrite = (chunk: string) => {
        if (closed || res.writableEnded || res.destroyed) return
        res.write(chunk)
      }
      safeWrite(`event: workspace.ready\nid: ${manifest.headSeq}\ndata:${JSON.stringify({ projectId: manifest.projectId, headSeq: manifest.headSeq })}\n\n`)
      unsubscribe = repository.subscribe(projectId, (event) => {
        safeWrite(`event: workspace.changed\nid: ${event.headSeq}\ndata:${JSON.stringify(event)}\n\n`)
      })
      const after = Number(req.get('Last-Event-ID'))
      if (Number.isInteger(after) && after >= 0) {
        for (const event of repository.replay(projectId, after)) safeWrite(`event: workspace.changed\nid: ${event.headSeq}\ndata:${JSON.stringify(event)}\n\n`)
      }
      ping = setInterval(() => {
        safeWrite(': ping\n\n')
      }, 25_000)
      ping.unref()
      req.on('close', cleanup)
      res.on('close', cleanup)
      if (req.destroyed || res.writableEnded || res.destroyed) {
        cleanup()
      }
    }).catch((error) => {
      if (!res.headersSent && !res.writableEnded) writeError(res, error)
    })
  })
  router.post('/projects/:projectId/workspace/materials', (req, res) => {
    const body = jsonBody(req)
    void repository.create(req.params.projectId, { requestId: body.requestId as string, title: body.title, kind: body.kind, format: body.format, text: body.text })
      .then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.patch('/projects/:projectId/workspace/materials/:materialId', (req, res) => {
    const body = jsonBody(req)
    void repository.patch(req.params.projectId, req.params.materialId, { requestId: body.requestId as string, expectedRevision: body.expectedRevision, patch: body.patch })
      .then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.get('/projects/:projectId/workspace/materials/:materialId/versions', (req, res) => {
    void repository.versions(req.params.projectId, req.params.materialId).then((versions) => res.json({ versions })).catch((error) => writeError(res, error))
  })
  router.get('/projects/:projectId/workspace/search', (req, res) => {
    void repository.search(req.params.projectId, typeof req.query.q === 'string' ? req.query.q : '').then((items) => res.json({ items })).catch((error) => writeError(res, error))
  })
  const desktopFolder = (req: Request, res: Response): boolean => {
    if (!folderEnabled) {
      res.status(503).json({
        supported: false,
        connected: false,
        status: 'error',
        notice: 'Project folder binding is disabled. Use an external AI client via Settings -> MCP to work with local folders.',
        code: 'WORKSPACE_FOLDER_UNAVAILABLE',
      })
      return false
    }
    if (res.locals.remoteTablet === true) {
      res.status(403).json({ error: 'Device folders are available only on the computer', code: 'WORKSPACE_DESKTOP_ONLY' })
      return false
    }
    // The local edition has no Cloud bridge; Cloud keys are never treated as
    // local project folders by this override.
    if (req.params.projectId.startsWith('cloud:')) {
      res.status(503).json({ supported: false, connected: false, status: 'error', notice: 'Device folders are unavailable for Cloud boards in the local edition', code: 'WORKSPACE_FOLDER_UNAVAILABLE' })
      return false
    }
    return true
  }
  router.get('/projects/:projectId/workspace/folder', (req, res) => {
    if (!folderEnabled || res.locals.remoteTablet === true || req.params.projectId.startsWith('cloud:')) {
      res.json({ supported: false, connected: false, status: 'unselected' })
      return
    }
    if (!desktopFolder(req, res)) return
    void folderService.start().then(() => folderService.status(req.params.projectId)).then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  attachFolderEditRoutes(router, { desktop: desktopFolder, run: (req, work) => work(folderService, req.params.projectId), fail: writeError })
  attachFolderActionRoutes(router, { desktop: desktopFolder, run: (req, work) => work(folderService, req.params.projectId), fail: writeError })
  router.post('/projects/:projectId/workspace/folder/browse', (req, res) => {
    if (!desktopFolder(req, res)) return
    void folderService.browse(req.params.projectId).then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.post('/projects/:projectId/workspace/folder/bind', (req, res) => {
    if (!desktopFolder(req, res)) return
    const body = jsonBody(req)
    void folderService.bind(req.params.projectId, body.selectionId, { background: true }).then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.post('/projects/:projectId/workspace/folder/reconnect', (req, res) => {
    if (!desktopFolder(req, res)) return
    void folderService.reconnect(req.params.projectId, { background: true }).then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.post('/projects/:projectId/workspace/folder/sync', (req, res) => {
    if (!desktopFolder(req, res)) return
    void folderService.requestSync(req.params.projectId).then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.post('/projects/:projectId/workspace/folder/reveal', (req, res) => {
    if (!desktopFolder(req, res)) return
    void folderService.reveal(req.params.projectId).then((folder) => {
      if (os.platform() === 'win32') spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
      else execFile(os.platform() === 'darwin' ? 'open' : 'xdg-open', [folder], () => {})
      res.json({ ok: true })
    }).catch((error) => writeError(res, error))
  })
  router.post('/projects/:projectId/workspace/scan', (req, res) => {
    if (res.locals.remoteTablet === true) { res.status(403).json({ error: 'Workspace scanning is available only on the computer', code: 'WORKSPACE_DESKTOP_ONLY' }); return }
    void repository.scan(req.params.projectId).then((value) => res.json(value)).catch((error) => writeError(res, error))
  })
  router.post('/projects/:projectId/workspace/reveal', (req, res) => {
    if (res.locals.remoteTablet === true) { res.status(403).json({ error: 'Opening a workspace folder is available only on the computer', code: 'WORKSPACE_DESKTOP_ONLY' }); return }
    void repository.reveal(req.params.projectId).then((folder) => {
      if (os.platform() === 'win32') spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
      else execFile(os.platform() === 'darwin' ? 'open' : 'xdg-open', [folder], () => {})
      res.json({ ok: true })
    }).catch((error) => writeError(res, error))
  })
  return router
}

export const projectWorkspaceRouter = createProjectWorkspaceRouter({ folderEnabled: false })
