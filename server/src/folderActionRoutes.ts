import type { Router, Request, Response } from 'express'
import type { WorkspaceFolderService } from './workspaceFolder.js'
import { WorkspaceError } from './projectWorkspace.js'
import { parseCheckedFolderReferences, resolveFolderActionReferences, prepareFolderActionReferences } from './folderActionReferences.js'
import { materializeFolderOriginals, parseOriginalReferences, resolveFolderOriginalBytes, resolveFolderOriginals } from './originalFolderReferences.js'

export function attachFolderActionRoutes(router: Router, options: {
  desktop(req: Request, res: Response): boolean
  run<T>(req: Request, operation: (service: WorkspaceFolderService, id: string) => Promise<T>): Promise<T>
  fail(res: Response, error: unknown): void
}) {
  for (const mode of ['prepare', 'preview'] as const) router.post(`/projects/:projectId/workspace/folder/references/${mode}`, (req, res) => {
    if (!options.desktop(req, res)) return
    void options.run(req, async (service, id) => {
      const refs = parseCheckedFolderReferences(req.body?.references)
      if (mode === 'preview' && refs.length !== 1) throw new WorkspaceError('Preview requires one reference', 400)
      const folder = await service.readContext(id, 'Prepare selected project references')
      return mode === 'prepare' ? { refs: await prepareFolderActionReferences(folder, refs) }
        : { preview: (await resolveFolderActionReferences(folder, refs))[0]! }
    }).then(value => {
      res.set('Cache-Control', 'no-store')
      if ('refs' in value) res.json(value)
      else res.set({ 'Content-Type': value.preview.mime, 'X-Content-Type-Options': 'nosniff' }).send(value.preview.data)
    }).catch(error => options.fail(res, error))
  })
  // Original packaging assets are resolved from the connected folder's
  // presentation cache.  This path is proposal/preview only until the caller
  // explicitly invokes prepare; it never starts media review or generation.
  router.post('/projects/:projectId/workspace/folder/originals/resolve', (req, res) => {
    if (!options.desktop(req, res)) return
    void options.run(req, async (service, id) => {
      const query = typeof req.body?.query === 'string' ? req.body.query.trim() : ''
      if (!query || query.length > 500) throw new WorkspaceError('An original-asset query is required', 400, 'ORIGINAL_INVALID')
      const folder = await service.readContext(id, query)
      return { selection: resolveFolderOriginals(folder, query) ?? { version: 1, status: 'not-found' as const, query, candidates: [], question: 'No packaging-original request was detected.' } }
    }).then(value => { res.set('Cache-Control', 'no-store').json(value) }).catch(error => options.fail(res, error))
  })
  for (const mode of ['prepare', 'preview'] as const) router.post(`/projects/:projectId/workspace/folder/originals/${mode}`, (req, res) => {
    if (!options.desktop(req, res)) return
    void options.run(req, async (service, id) => {
      const refs = parseOriginalReferences(req.body?.references)
      if (mode === 'preview' && refs.length !== 1) throw new WorkspaceError('Preview requires one original reference', 400, 'ORIGINAL_INVALID')
      const folder = await service.readContext(id, 'Prepare selected embedded PPTX originals')
      if (mode === 'prepare') return { refs: await materializeFolderOriginals(folder, refs) }
      const value = (await resolveFolderOriginalBytes(folder, refs))[0]!
      return { preview: value }
    }).then(value => {
      res.set('Cache-Control', 'no-store')
      if ('refs' in value) res.json(value)
      else res.set({ 'Content-Type': value.preview.mime, 'X-Content-Type-Options': 'nosniff' }).send(value.preview.data)
    }).catch(error => options.fail(res, error))
  })
  router.post('/projects/:projectId/workspace/folder/external-links/download', (req, res) => {
    if (!options.desktop(req, res)) return
    const raw = req.body?.linkIds
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20 || raw.some(id => typeof id !== 'string' || !/^link_[a-f0-9]{16}$/u.test(id))) {
      res.status(400).json({ error: 'Select 1 to 20 external links to download', code: 'EXTERNAL_LINKS_INVALID' })
      return
    }
    const linkIds = [...new Set(raw as string[])]
    void options.run(req, (service, id) => service.downloadExternalLinks(id, linkIds))
      .then(value => { res.set('Cache-Control', 'no-store').json(value) })
      .catch(error => options.fail(res, error))
  })
}
