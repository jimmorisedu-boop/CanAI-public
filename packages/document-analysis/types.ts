export const DOCUMENT_PARSER_VERSION = 'local-pdf-ocr-v1'
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024
export const MAX_DOCUMENT_PAGES = 80
export const MAX_EXTRACTED_CHARS = 500_000
export interface DocumentPage {
  page: number
  method: 'text' | 'ocr' | 'text+ocr'
  text: string
  confidence?: number
  hasImage?: boolean
}
export interface DocumentAnalysis {
  parserVersion: string
  pages: DocumentPage[]
}
export interface WorkspaceDocument {
  id: string; projectId: string; name: string; mime: string; checksum: string; bytes: number
  state: 'queued' | 'processing' | 'ready' | 'error'
  createdBy: string; createdAt: number; updatedAt: number
  parserVersion?: string; materialId?: string; pages?: number; pagePreviews?: number[]; error?: string
}
export function validDocumentAnalysis(value: unknown): value is DocumentAnalysis {
  if (!value || typeof value !== 'object') return false
  const result = value as DocumentAnalysis
  return result.parserVersion === DOCUMENT_PARSER_VERSION && Array.isArray(result.pages)
    && result.pages.length > 0 && result.pages.length <= MAX_DOCUMENT_PAGES
    && result.pages.every((page, index) => page.page === index + 1 && typeof page.text === 'string'
      && ['text', 'ocr', 'text+ocr'].includes(page.method)
      && (page.hasImage === undefined || typeof page.hasImage === 'boolean'))
    && result.pages.reduce((sum, page) => sum + page.text.length, 0) <= MAX_EXTRACTED_CHARS
}
