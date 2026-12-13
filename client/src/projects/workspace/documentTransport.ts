import { ApiError } from '../../api'
import type { WorkspaceDocument, WorkspaceDocumentTransport } from './types'

export function documentTransport(base: string, projectId: string, fetcher: typeof fetch = fetch): WorkspaceDocumentTransport {
  const scoped = (document: WorkspaceDocument) => {
    if (document.projectId !== projectId || !/^doc_[a-f0-9]{48}$/u.test(document.id)) throw new Error('The document belongs to another board.')
    return document
  }
  async function request<T>(suffix: string, init: RequestInit | undefined, read: (response: Response) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 120_000)
    try {
      const response = await fetcher(base + '/documents' + suffix, { cache: 'no-store', ...init, signal: controller.signal })
      if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new ApiError(error?.error ?? 'Could not load project documents', error?.code, response.status)
      }
      return await read(response)
    } finally { clearTimeout(timeout) }
  }
  return {
    list: async () => {
      const value = await request('', undefined, response => response.json()) as { documents: WorkspaceDocument[] }
      if (!Array.isArray(value.documents)) throw new Error('Could not load project documents')
      return value.documents.map(scoped)
    },
    upload: async file => {
      if (!file.size || file.size > 32 * 1024 * 1024) throw new Error('Documents must be between 1 byte and 32 MB.')
      return scoped((await request('', { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-canai-file-name': encodeURIComponent(file.name) }, body: file }, response => response.json())).document)
    },
    retry: async id => scoped((await request(`/${encodeURIComponent(id)}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, response => response.json())).document),
    download: async id => {
      const blob = await request(`/${encodeURIComponent(id)}/original`, undefined, response => response.blob())
      if (blob.size > 32 * 1024 * 1024) throw new Error('The original document is too large to download.')
      return blob
    },
    pageImageUrl: (id, page) => `${base}/documents/${encodeURIComponent(id)}/pages/${page}`,
    pageImage: async (id, page) => {
      const blob = await request(`/${encodeURIComponent(id)}/pages/${page}`, undefined, response => response.blob())
      if (blob.size > 32 * 1024 * 1024) throw new Error('The page image is too large to load.')
      return blob
    },
  }
}
