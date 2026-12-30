import { MCP_PROMPTS, MCP_RESOURCES, MCP_RESOURCE_TEMPLATES, getMcpPrompt, readMcpResource } from './resources.js'
import { batchTools } from './toolsBatch.js'
import { boardTools } from './toolsBoard.js'
import { canvasTools } from './toolsCanvas.js'
import { generationTools } from './toolsGenerate.js'
import { noteTools } from './toolsNotes.js'
import { sequenceTools } from './toolsSequence.js'
import {
  McpToolError,
  toolErrorResult,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpServerContext,
  type McpToolDefinition,
  type RegisteredMcpTool,
} from './types.js'

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
export const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]

function matchesSchemaType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    case 'array':
      return Array.isArray(value)
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    default:
      return true
  }
}

function validateSchema(schema: Record<string, unknown>, value: unknown, path: string): string | null {
  const expectedType = schema.type
  if (typeof expectedType === 'string') {
    if (!matchesSchemaType(value, expectedType)) {
      return `Invalid type at ${path}: expected ${expectedType}`
    }
  } else if (Array.isArray(expectedType)) {
    const allowed = expectedType.filter((t): t is string => typeof t === 'string')
    if (allowed.length > 0 && !allowed.some((t) => matchesSchemaType(value, t))) {
      return `Invalid type at ${path}: expected ${allowed.join(' | ')}`
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `Invalid value at ${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `Value at ${path} must be >= ${schema.minimum}`
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `Value at ${path} must be <= ${schema.maximum}`
    }
  }

  if (Boolean(value) && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const props = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? schema.properties as Record<string, Record<string, unknown>>
      : {}
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && obj[reqKey] === undefined) {
          return `Missing required field "${reqKey}" at ${path}`
        }
      }
    }
    if (schema.additionalProperties === false) {
      const unknownKeys = Object.keys(obj).filter((k) => !Object.prototype.hasOwnProperty.call(props, k))
      if (unknownKeys.length > 0) {
        return `Unknown field(s) at ${path}: ${unknownKeys.join(', ')}`
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (obj[key] !== undefined && propSchema && typeof propSchema === 'object') {
        const err = validateSchema(propSchema, obj[key], `${path}.${key}`)
        if (err) return err
      }
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
    const itemSchema = schema.items as Record<string, unknown>
    for (let i = 0; i < value.length; i += 1) {
      const err = validateSchema(itemSchema, value[i], `${path}[${i}]`)
      if (err) return err
    }
  }

  return null
}

const SERVER_INSTRUCTIONS = [
  'You are connected to CanAI, a local infinite-canvas AI content studio.',
  'Coordinates (x, y, w, h) are in world units; positive x is right, positive y is down.',
  'boardId accepts either a raw board ID or a CanAI board URL (?project=<boardId>). If boardId is omitted in board tools, CanAI targets the single open or single existing board; call canvas_list_boards if multiple exist. Tools return boardUrl so you can share clickable links.',
  'Read task guides on demand with canvas_get_guide({ topic }) (topics: core, briefs-media, storyboard-seedance, layout-visual-qc, ffmpeg-macros, motion-external-engines, sequence-export, full) or via resource canai://guide.',
  'Use canvas_batch for multi-card or multi-step layouts (adds, updates, arrangement, pins) in one atomic transaction with $ref linking and automatic rollback on failure.',
  'Always inspect the board with canvas_get_board (checking items, pending placeholders, bounds, freeRegions, selectedIds, and viewportBounds) before choosing explicit coordinates, or omit x/y (or pass nearItemId) for automatic overlap-free placement.',
  'Placement, generation, arrangement, duplication, archive restore, and move tools automatically avoid overlapping occupied items and pending placeholders unless allowOverlap=true is explicitly passed.',
  'Use selectedOnly=true or viewportOnly=true on canvas_get_board and canvas_render_preview to target items currently selected or visible in the open Desktop or iPad UI.',
  'Use canvas_get_notes to extract board voice notes and hand-drawn ink annotations grouped with their target items (including transcripts, audio disk paths, native audio blocks, and annotated previews), and canvas_transcribe_audio to transcribe any audio/voice item on demand.',
  'Use canvas_render_preview (supports png/webp/jpeg and region crops) to visually inspect layout, and canvas_get_item to inspect individual images or audio/voice notes in detail.',
  'Changes sync live to open Desktop and iPad canvases via SSE. Use canvas_list_versions and canvas_restore_version for safe board rollback.',
  'Never assume paid AI generation is wanted unless the user asked for it or mock mode is active; check canvas_status first when unsure.',
  'Use canvas_export_sequence for free local MP4 assembly or Premiere XML / CMX 3600 EDL export.',
].join(' ')

function stripLegacyStructuredContent(
  result: ReturnType<typeof toolErrorResult>,
  protocolVersion?: string,
) {
  let next = result
  if (protocolVersion === '2024-11-05' && next.content.some((block) => block.type === 'audio')) {
    next = {
      ...next,
      content: next.content.filter((block) => block.type !== 'audio'),
    }
  }
  if (protocolVersion && protocolVersion !== '2025-06-18' && 'structuredContent' in next) {
    const { structuredContent: _omitted, ...legacyResult } = next
    return legacyResult
  }
  return next
}

export interface CanaiMcpServer {
  toolCount: number
  listTools(): McpToolDefinition[]
  handleRpcMessage(
    raw: unknown,
    session?: {
      clientName?: string
      protocolVersion?: string
      setClientName?(name: string): void
      setProtocolVersion?(version: string): void
    },
  ): Promise<JsonRpcResponse | null>
}

export function createCanaiMcpServer(ctx: McpServerContext): CanaiMcpServer {
  const allTools: RegisteredMcpTool[] = [
    ...boardTools,
    ...canvasTools,
    ...noteTools,
    ...batchTools,
    ...generationTools,
    ...sequenceTools,
    ...(ctx.extraTools ?? []),
  ]
  const instructions = ctx.extraInstructions?.trim()
    ? `${SERVER_INSTRUCTIONS} ${ctx.extraInstructions.trim()}`
    : SERVER_INSTRUCTIONS
  const toolMap = new Map<string, RegisteredMcpTool>(
    allTools.map((tool) => [tool.definition.name, tool]),
  )

  return {
    toolCount: allTools.length,
    listTools: () => allTools.map((tool) => tool.definition),

    async handleRpcMessage(raw, session) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC request' },
        }
      }

      const req = raw as Partial<JsonRpcRequest>
      const hasId = 'id' in req && req.id !== undefined
      if (hasId && req.id !== null && typeof req.id !== 'string' && (typeof req.id !== 'number' || !Number.isFinite(req.id))) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC id' },
        }
      }
      const id = hasId ? (req.id ?? null) : null
      if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 envelope' },
        }
      }

      // Notifications (no id) never return a JSON-RPC response
      if (!hasId) {
        return null
      }

      const params = req.params && typeof req.params === 'object' && !Array.isArray(req.params)
        ? req.params as Record<string, unknown>
        : {}

      try {
        switch (req.method) {
          case 'initialize': {
            const clientInfo = params.clientInfo && typeof params.clientInfo === 'object'
              ? params.clientInfo as Record<string, unknown>
              : null
            if (typeof clientInfo?.name === 'string' && clientInfo.name.trim()) {
              session?.setClientName?.(clientInfo.name.trim().slice(0, 120))
            }
            const requestedVersion = typeof params.protocolVersion === 'string'
              ? params.protocolVersion
              : DEFAULT_PROTOCOL_VERSION
            const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
              ? requestedVersion
              : DEFAULT_PROTOCOL_VERSION
            session?.setProtocolVersion?.(protocolVersion)

            return {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion,
                capabilities: {
                  tools: { listChanged: false },
                  resources: { subscribe: false, listChanged: false },
                  prompts: { listChanged: false },
                },
                serverInfo: {
                  name: 'canai-canvas-mcp',
                  title: 'CanAI Canvas Studio MCP',
                  version: '1.0.0',
                },
                instructions,
              },
            }
          }

          case 'ping':
            return { jsonrpc: '2.0', id, result: {} }

          case 'tools/list':
            return {
              jsonrpc: '2.0',
              id,
              result: { tools: allTools.map((tool) => tool.definition) },
            }

          case 'tools/call': {
            const name = typeof params.name === 'string' ? params.name : ''
            const tool = toolMap.get(name)
            if (!tool) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `Unknown tool: ${name}` },
              }
            }
            if (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: 'Tool arguments must be an object' },
              }
            }
            const args = (params.arguments as Record<string, unknown> | undefined) ?? {}
            const validationError = validateSchema(tool.definition.inputSchema as Record<string, unknown>, args, 'arguments')
            if (validationError) {
              return {
                jsonrpc: '2.0',
                id,
                result: stripLegacyStructuredContent(toolErrorResult(validationError, 'INVALID_ARGS'), session?.protocolVersion),
              }
            }
            try {
              const result = await tool.handler(args, ctx)
              return { jsonrpc: '2.0', id, result: stripLegacyStructuredContent(result, session?.protocolVersion) }
            } catch (error) {
              const code = error instanceof McpToolError ? error.code : undefined
              const message = error instanceof McpToolError
                ? error.message
                : error instanceof Error
                  ? error.message
                  : 'Tool execution failed'
              return {
                jsonrpc: '2.0',
                id,
                result: stripLegacyStructuredContent(toolErrorResult(message, code), session?.protocolVersion),
              }
            }
          }

          case 'resources/list':
            return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } }

          case 'resources/templates/list':
            return { jsonrpc: '2.0', id, result: { resourceTemplates: MCP_RESOURCE_TEMPLATES } }

          case 'resources/read': {
            const uri = typeof params.uri === 'string' ? params.uri : ''
            if (!uri) {
              return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Resource uri is required' } }
            }
            try {
              return { jsonrpc: '2.0', id, result: await readMcpResource(uri) }
            } catch (error) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32002, message: error instanceof Error ? error.message : 'Resource unavailable' },
              }
            }
          }

          case 'prompts/list':
            return { jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } }

          case 'prompts/get': {
            const name = typeof params.name === 'string' ? params.name : ''
            const rawArgs = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
              ? Object.fromEntries(
                  Object.entries(params.arguments as Record<string, unknown>)
                    .filter(([, v]) => typeof v === 'string') as Array<[string, string]>,
                )
              : {}
            try {
              return { jsonrpc: '2.0', id, result: getMcpPrompt(name, rawArgs) }
            } catch (error) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: error instanceof Error ? error.message : 'Unknown prompt' },
              }
            }
          }

          default:
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Method not found: ${req.method}` },
            }
        }
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : 'Internal MCP server error',
          },
        }
      }
    },
  }
}
