import type { MediaImportManager } from '../mediaImportManager.js'
import type { VoiceNoteService } from '../voiceNotes.js'

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }

export interface McpToolResult {
  content: McpContentBlock[]
  isError?: boolean
  structuredContent?: Record<string, unknown>
}

export interface McpToolDefinition {
  name: string
  title?: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
    additionalProperties?: boolean
  }
  annotations?: {
    title?: string
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

export interface McpResource {
  uri: string
  name: string
  title?: string
  description?: string
  mimeType?: string
}

export interface McpResourceTemplate {
  uriTemplate: string
  name: string
  title?: string
  description?: string
  mimeType?: string
}

export interface McpPrompt {
  name: string
  title?: string
  description?: string
  arguments?: Array<{
    name: string
    description?: string
    required?: boolean
  }>
}

export type McpErrorCode =
  | 'INVALID_ARGS'
  | 'NO_BOARDS'
  | 'NO_ACTIVE_BOARD'
  | 'AMBIGUOUS_BOARD'
  | 'BOARD_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'NO_SELECTION'
  | 'NO_VIEWPORT'
  | 'GENERATION_DISABLED'
  | 'SHUTTING_DOWN'
  | 'VERSION_NOT_FOUND'
  | 'LIMIT_EXCEEDED'
  | 'MEDIA_ERROR'
  | 'NOT_CONNECTED'
  | 'UNAVAILABLE'
  | 'INTERNAL_ERROR'

export interface McpServerContext {
  mediaImportManager?: Pick<MediaImportManager, 'preview' | 'cancel'>
  voiceNoteService?: Pick<VoiceNoteService, 'transcribe' | 'getStatus' | 'locate'>
  isShuttingDown: () => boolean
  port?: () => number
  extraTools?: readonly RegisteredMcpTool[]
  extraInstructions?: string
  extraStatus?: () => Promise<Record<string, unknown> | undefined>
}

export type McpToolHandler = (
  args: Record<string, unknown>,
  ctx: McpServerContext,
) => Promise<McpToolResult>

export interface RegisteredMcpTool {
  definition: McpToolDefinition
  handler: McpToolHandler
}

export class McpToolError extends Error {
  readonly code?: McpErrorCode

  constructor(message: string, code?: McpErrorCode) {
    super(message)
    this.name = 'McpToolError'
    if (code) this.code = code
  }
}

export function jsonTextResult(data: unknown, extraBlocks: McpContentBlock[] = []): McpToolResult {
  const structured = data && typeof data === 'object' && !Array.isArray(data)
    ? data as Record<string, unknown>
    : undefined
  return {
    content: [
      {
        type: 'text',
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
      ...extraBlocks,
    ],
    ...(structured ? { structuredContent: structured } : {}),
  }
}

export function toolErrorResult(message: string, code?: McpErrorCode): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
    ...(code ? { structuredContent: { error: message, code } } : {}),
  }
}
