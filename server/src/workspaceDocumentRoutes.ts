import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import express, { type Router, type Request, type Response } from 'express'
import { workspaceDocuments } from './workspaceDocuments.js'
import { DocumentError, type WorkspaceDocuments } from '../../packages/document-analysis/documents.js'
import { MAX_DOCUMENT_BYTES } from '../../packages/document-analysis/types.js'

type Remote = {
  projectId(value: string): string | null
  request(projectId: string, suffix: string, options?: {
    method?: 'GET' | 'POST'; body?: unknown; contentType?: string; headers?: Record<string, string>
    responseType?: 'stream'; signal?: AbortSignal; timeoutMs?: number
  }): Promise<unknown>
  subscribeLogout?(listener: () => void): () => void
}
export function attachWorkspaceDocumentRoutes(router: Router, options: {
  documents?: WorkspaceDocuments; remote?: Remote; fail(res: Response, error: unknown): void
}) {
  const documents = options.documents ?? workspaceDocuments
  const base = '/projects/:projectId/workspace/documents'
  const route = (work: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    void work(req, res).catch(error => {
      if (res.headersSent) { res.destroy(); return }
      if (error instanceof DocumentError) res.status(error.status).json({ error: error.message, code: 'WORKSPACE_DOCUMENT_ERROR' })
      else options.fail(res, error)
    })
  }
  router.use(base, (req, res, next) => {
    if (options.remote?.projectId(req.params.projectId) && res.locals.remoteTablet) {
      res.status(403).json({ error: 'Team documents are available only on the computer', code: 'WORKSPACE_DESKTOP_ONLY' })
      return
    }
    next()
  })
  router.get(base, route(async (req, res) => {
    const remote = options.remote?.projectId(req.params.projectId)
    res.json(remote ? await options.remote!.request(remote, '/documents') : { documents: await documents.list(req.params.projectId) })
  }))
  router.post(base, express.raw({ type: () => true, limit: MAX_DOCUMENT_BYTES }), route(async (req, res) => {
    let name: string
    try { name = decodeURIComponent(req.get('x-canai-file-name') ?? '') } catch { throw new DocumentError('Invalid document name') }
    if (!Buffer.isBuffer(req.body)) throw new DocumentError('A binary document file is required')
    const remote = options.remote?.projectId(req.params.projectId)
    const value = remote ? await options.remote!.request(remote, '/documents', {
      method: 'POST', body: req.body, contentType: 'application/octet-stream',
      headers: { 'x-canai-file-name': encodeURIComponent(name) }, timeoutMs: 120_000,
    }) : { document: await documents.add(req.params.projectId, 'local', name, req.body) }
    res.status(202).json(value)
  }))
  router.post(`${base}/:documentId/retry`, route(async (req, res) => {
    const remote = options.remote?.projectId(req.params.projectId)
    const suffix = `/documents/${encodeURIComponent(req.params.documentId)}/retry`
    res.status(202).json(remote ? await options.remote!.request(remote, suffix, { method: 'POST', body: {} })
      : { document: await documents.retry(req.params.projectId, req.params.documentId) })
  }))
  router.get(`${base}/:documentId/original`, route(async (req, res) => {
    const remote = options.remote?.projectId(req.params.projectId)
    res.set({ 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' })
    if (!remote) {
      const { document, file } = await documents.original(req.params.projectId, req.params.documentId)
      res.type(document.mime).set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(document.name)}`)
      await new Promise<void>((resolve, reject) => res.sendFile(file, error => error ? reject(error) : resolve()))
      return
    }
    const controller = new AbortController()
    const unsubscribe = options.remote!.subscribeLogout?.(() => { controller.abort(); if (res.headersSent) res.destroy() }) ?? (() => {})
    const close = () => controller.abort()
    res.once('close', close)
    try {
      const upstream = await options.remote!.request(remote, `/documents/${encodeURIComponent(req.params.documentId)}/original`, { responseType: 'stream', signal: controller.signal })
      if (!(upstream instanceof globalThis.Response) || !upstream.body) throw new DocumentError('Could not download the original document', 502)
      res.type(upstream.headers.get('content-type') ?? 'application/octet-stream')
      res.set('content-disposition', upstream.headers.get('content-disposition') ?? 'attachment')
      await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res)
    } finally { unsubscribe(); res.off('close', close) }
  }))
  router.get(`${base}/:documentId/pages/:page`, route(async (req, res) => {
    if (!/^\d+$/u.test(req.params.page)) throw new DocumentError('Page preview not found', 404)
    const page = Number.parseInt(req.params.page, 10)
    const remote = options.remote?.projectId(req.params.projectId)
    res.set({ 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' })
    if (!remote) {
      const preview = await documents.pagePreview(req.params.projectId, req.params.documentId, page)
      res.type(preview.mime).set('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(preview.name)}`)
      await new Promise<void>((resolve, reject) => res.sendFile(preview.file, error => error ? reject(error) : resolve()))
      return
    }
    const controller = new AbortController()
    const unsubscribe = options.remote!.subscribeLogout?.(() => { controller.abort(); if (res.headersSent) res.destroy() }) ?? (() => {})
    const close = () => controller.abort()
    res.once('close', close)
    try {
      const upstream = await options.remote!.request(remote, `/documents/${encodeURIComponent(req.params.documentId)}/pages/${page}`, { responseType: 'stream', signal: controller.signal })
      if (!(upstream instanceof globalThis.Response) || !upstream.body) throw new DocumentError('Could not load page preview', 502)
      res.type(upstream.headers.get('content-type') ?? 'image/png')
      res.set('content-disposition', upstream.headers.get('content-disposition') ?? 'inline')
      await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res)
    } finally { unsubscribe(); res.off('close', close) }
  }))
}
