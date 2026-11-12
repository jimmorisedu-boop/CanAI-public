import type { Router, Request, Response } from 'express'
import type { WorkspaceFolderService } from './workspaceFolder.js'
import { WorkspaceError } from './projectWorkspace.js'
import { parseCheckedFolderReferences, resolveFolderActionReferences, prepareFolderActionReferences } from './folderActionReferences.js'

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
}
