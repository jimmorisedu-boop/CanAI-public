import type { MediaImportManager } from '../mediaImportManager.js'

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

export interface McpServerContext {
  mediaImportManager?: Pick<MediaImportManager, 'preview' | 'cancel'>
  isShuttingDown: () => boolean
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
  constructor(message: string) {
    super(message)
    this.name = 'McpToolError'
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

export function toolErrorResult(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  }
}
