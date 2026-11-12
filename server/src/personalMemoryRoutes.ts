import type { Request, Response, Router } from 'express'
import { personalMemory, type PersonalMemoryRepository } from './personalMemory.js'
import { WorkspaceError } from './projectWorkspace.js'

export function attachPersonalMemoryRoutes(router: Router, options: {
  repository?: PersonalMemoryRepository
  remote?: { projectId(value: string): string | null; request(id: string, suffix: string, options?: { method?: 'GET' | 'PATCH'; body?: unknown }): Promise<unknown> }
  fail(res: Response, error: unknown): void
}) {
  const repository = options.repository ?? personalMemory
  const base = '/projects/:projectId/workspace/personal-memory'
  const run = (work: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    if (options.remote?.projectId(req.params.projectId) && res.locals.remoteTablet) {
      res.status(403).json({ error: 'Team personal memory is available only on the computer', code: 'WORKSPACE_DESKTOP_ONLY' })
      return
    }
    void work(req, res).catch(error => options.fail(res, error))
  }
  router.get(base, run(async (req, res) => {
    const remote = options.remote?.projectId(req.params.projectId)
    res.set('cache-control', 'private, no-store').json(remote ? await options.remote!.request(remote, '/personal-memory') : await repository.get(req.params.projectId))
  }))
  router.patch(base, run(async (req, res) => {
    const patch = personalMemoryPatch(req.body)
    const remote = options.remote?.projectId(req.params.projectId)
    res.json(remote ? await options.remote!.request(remote, '/personal-memory', { method: 'PATCH', body: patch }) : await repository.update(req.params.projectId, patch))
  }))
  router.get(`${base}/:entryId`, run(async (req, res) => {
    if (!/^pmem_[a-f0-9]{48}$/u.test(req.params.entryId)) throw new WorkspaceError('Personal memory entry not found', 404, 'PERSONAL_MEMORY_NOT_FOUND')
    const remote = options.remote?.projectId(req.params.projectId)
    if (remote) { res.set('cache-control', 'private, no-store').json(await options.remote!.request(remote, `/personal-memory/${req.params.entryId}`)); return }
    const entry = (await repository.get(req.params.projectId)).entries.find(item => item.id === req.params.entryId)
    if (!entry) { res.status(404).json({ error: 'Personal memory entry not found', code: 'PERSONAL_MEMORY_NOT_FOUND' }); return }
    res.set('cache-control', 'private, no-store').json({ entry })
  }))
}

export function personalMemoryPatch(raw: unknown): { enabled?: boolean; entryId?: string; state?: 'active' | 'hidden' } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Object.assign(new Error('Invalid personal memory change'), { status: 400 })
  const value = raw as Record<string, unknown>
  if (Object.keys(value).some(key => !['enabled', 'entryId', 'state'].includes(key))
    || ('enabled' in value && typeof value.enabled !== 'boolean')
    || ('entryId' in value && (typeof value.entryId !== 'string' || !/^pmem_[a-f0-9]{48}$/u.test(value.entryId)))
    || ('state' in value && !['active', 'hidden'].includes(String(value.state)))
    || (('state' in value) !== ('entryId' in value)) || !('enabled' in value || 'entryId' in value)) {
    throw Object.assign(new Error('Invalid personal memory change'), { status: 400 })
  }
  return value as { enabled?: boolean; entryId?: string; state?: 'active' | 'hidden' }
}
