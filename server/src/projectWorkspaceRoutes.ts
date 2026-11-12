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

export function createProjectWorkspaceRouter(options: WorkspaceRouterOptions = {}): Router {
  const repository = options.repository ?? projectWorkspace
  const folderService = options.folderService ?? workspaceFolderService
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
    void repository.get(req.params.projectId).then((manifest) => {
      res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.flushHeaders?.()
      res.write(`event: workspace.ready\nid: ${manifest.headSeq}\ndata:${JSON.stringify({ projectId: manifest.projectId, headSeq: manifest.headSeq })}\n\n`)
      const unsubscribe = repository.subscribe(req.params.projectId, (event) => {
        res.write(`event: workspace.changed\nid: ${event.headSeq}\ndata:${JSON.stringify(event)}\n\n`)
      })
      const after = Number(req.get('Last-Event-ID'))
      if (Number.isInteger(after) && after >= 0) {
        for (const event of repository.replay(req.params.projectId, after)) res.write(`event: workspace.changed\nid: ${event.headSeq}\ndata:${JSON.stringify(event)}\n\n`)
      }
      req.on('close', unsubscribe)
    }).catch((error) => writeError(res, error))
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
    if (res.locals.remoteTablet === true || req.params.projectId.startsWith('cloud:')) {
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

export const projectWorkspaceRouter = createProjectWorkspaceRouter()
