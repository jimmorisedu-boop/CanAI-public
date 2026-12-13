import type { Request, Response, Router } from 'express'
import { WorkspaceError } from './projectWorkspace.js'
import type { WorkspaceFolderService } from './workspaceFolder.js'

export function attachFolderEditRoutes(router: Router, options: {
  desktop(req: Request, res: Response): boolean
  run<T>(req: Request, work: (service: WorkspaceFolderService, id: string) => Promise<T>): Promise<T>
  fail(res: Response, error: unknown): void
}) {
  for (const action of ['settings', 'resolve'] as const) router.post(`/projects/:projectId/workspace/folder/${action}`, (req, res) => {
    if (!options.desktop(req, res)) return
    void options.run(req, async (service, id) => {
      const body = req.body as Record<string, unknown>
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new WorkspaceError('Invalid folder change', 400)
      if (action === 'settings') {
        if (Object.keys(body).some(key => key !== 'syncEdits') || typeof body.syncEdits !== 'boolean') throw new WorkspaceError('Invalid folder setting', 400)
        return service.syncSetting(id, body.syncEdits, { background: true })
      }
      if (Object.keys(body).some(key => !['materialId', 'localChecksum', 'remoteRevision', 'choice'].includes(key))
        || typeof body.materialId !== 'string' || typeof body.localChecksum !== 'string' || !/^[a-f0-9]{64}$/u.test(body.localChecksum)
        || !Number.isSafeInteger(body.remoteRevision) || Number(body.remoteRevision) < 1 || !['local', 'shared'].includes(String(body.choice))) throw new WorkspaceError('Invalid conflict resolution', 400)
      return service.resolve(id, body as unknown as Parameters<WorkspaceFolderService['resolve']>[1])
    }).then(value => res.json(value)).catch(error => options.fail(res, error))
  })
}
