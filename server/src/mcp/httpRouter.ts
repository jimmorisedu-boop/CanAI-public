import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { json as parseJsonBody, Router, type Request, type Response } from 'express'
import { asyncHandler } from '../asyncHandler.js'
import { config, serverRootDir } from '../config.js'
import { isAllowedLocalOrigin } from '../localOrigin.js'
import { loadSettings, saveSettings } from '../settings.js'
import { verifyMcpBearerHeader } from './authToken.js'
import { mcpSkillFilePath } from './resources.js'
import { createCanaiMcpServer, DEFAULT_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, type CanaiMcpServer } from './server.js'
import type { JsonRpcResponse, McpServerContext } from './types.js'

const MAX_SESSIONS = 64
const MAX_MCP_SSE_STREAMS = 32
const DEFAULT_SESSION_IDLE_TTL_MS = 60 * 60 * 1000

export interface McpSessionSummary {
  id: string
  clientName: string
  createdAt: number
  lastSeen: number
}

interface McpSessionRecord extends McpSessionSummary {
  protocolVersion: string
}

export interface McpHttpService {
  mcpRouter: Router
  adminRouter: Router
  server: CanaiMcpServer
  activeSessions(): McpSessionSummary[]
  closeAllSse(): void
  disable(): void
}

export function createMcpHttpService(
  deps: McpServerContext & {
    allowViteDev?: boolean | (() => boolean)
    authToken?: string | null | (() => string | null)
    port?: () => number
    sessionIdleTtlMs?: number
    now?: () => number
  },
): McpHttpService {
  const resolvePort = deps.port ?? (() => config.port)
  const resolveAuthToken: () => string | null = typeof deps.authToken === 'function'
    ? deps.authToken
    : () => (typeof deps.authToken === 'string' && deps.authToken.trim() ? deps.authToken.trim() : null)
  const mcpServer = createCanaiMcpServer({
    mediaImportManager: deps.mediaImportManager,
    voiceNoteService: deps.voiceNoteService,
    isShuttingDown: deps.isShuttingDown,
    port: resolvePort,
    extraTools: deps.extraTools,
    extraInstructions: deps.extraInstructions,
    extraStatus: deps.extraStatus,
  })
  const sessions = new Map<string, McpSessionRecord>()
  const activeSseClosers = new Set<() => void>()
  const sessionSseClosers = new Map<string, Set<() => void>>()
  const resolveAllowViteDev: () => boolean = typeof deps.allowViteDev === 'function'
    ? deps.allowViteDev
    : () => Boolean(deps.allowViteDev)
  const now = deps.now ?? (() => Date.now())
  const sessionIdleTtlMs = typeof deps.sessionIdleTtlMs === 'number' && Number.isFinite(deps.sessionIdleTtlMs) && deps.sessionIdleTtlMs > 0
    ? deps.sessionIdleTtlMs
    : DEFAULT_SESSION_IDLE_TTL_MS

  function closeAllSse(): void {
    for (const closer of [...activeSseClosers]) {
      activeSseClosers.delete(closer)
      try {
        closer()
      } catch {
        // Ignore stream cleanup failures during shutdown or disable.
      }
    }
    sessionSseClosers.clear()
  }

  function closeSessionSse(sid: string): void {
    const closers = sessionSseClosers.get(sid)
    if (!closers) return
    sessionSseClosers.delete(sid)
    for (const closer of [...closers]) {
      activeSseClosers.delete(closer)
      try {
        closer()
      } catch {
        // Ignore stream cleanup failures on session delete.
      }
    }
  }

  function disable(): void {
    closeAllSse()
    sessions.clear()
  }

  function pruneExpiredSessions(timestamp: number = now()): void {
    for (const [id, entry] of [...sessions]) {
      if (timestamp - entry.lastSeen > sessionIdleTtlMs) {
        sessions.delete(id)
        closeSessionSse(id)
      }
    }
  }

  function pruneOldestIfFull(): void {
    pruneExpiredSessions()
    while (sessions.size >= MAX_SESSIONS) {
      let oldestId: string | null = null
      let oldestSeen = Infinity
      for (const [id, entry] of sessions) {
        if (entry.lastSeen < oldestSeen) {
          oldestSeen = entry.lastSeen
          oldestId = id
        }
      }
      if (!oldestId) break
      sessions.delete(oldestId)
      closeSessionSse(oldestId)
    }
  }

  function rejectBadOrigin(req: Request, res: Response): boolean {
    const origin = req.headers.origin
    if (origin && !isAllowedLocalOrigin(origin, resolvePort(), resolveAllowViteDev())) {
      res.status(403).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Invalid Origin' },
      })
      return true
    }
    return false
  }

  async function buildStatusView() {
    pruneExpiredSessions()
    const settings = await loadSettings()
    const port = resolvePort()
    const stdioScriptPath = path.resolve(serverRootDir, 'bin', 'canai-mcp.mjs')
    const dataDir = process.env.CANAI_DATA_DIR?.trim()
      ? path.resolve(process.env.CANAI_DATA_DIR.trim())
      : null
    return {
      enabled: settings.mcpEnabled !== false,
      allowGeneration: settings.mcpAllowGeneration === true,
      endpointUrl: `http://127.0.0.1:${port}/mcp`,
      port,
      stdioScriptPath,
      nodeExecutable: process.execPath,
      skillPath: mcpSkillFilePath(),
      dataDir,
      ...(resolveAuthToken() ? { authToken: resolveAuthToken()! } : {}),
      toolCount: mcpServer.toolCount,
      activeSessions: [...sessions.values()].map((s) => ({
        id: s.id,
        clientName: s.clientName,
        createdAt: s.createdAt,
        lastSeen: s.lastSeen,
      })),
    }
  }

  const mcpRouter = Router()

  mcpRouter.use(asyncHandler(async (req, res, next) => {
    if (rejectBadOrigin(req, res)) return
    const expectedToken = resolveAuthToken()
    if (expectedToken && !verifyMcpBearerHeader(req.headers.authorization, expectedToken)) {
      res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Unauthorized MCP request. Include Authorization: Bearer <token>.' },
      })
      return
    }
    const headerProto = typeof req.headers['mcp-protocol-version'] === 'string'
      ? req.headers['mcp-protocol-version'].trim()
      : ''
    if (headerProto && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(headerProto)) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${headerProto}` },
      })
      return
    }
    let settings
    try {
      settings = await loadSettings()
    } catch {
      res.status(503).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Could not verify MCP settings.' },
      })
      return
    }
    if (settings.mcpEnabled === false) {
      res.status(403).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'MCP server is disabled in CanAI Settings.' },
      })
      return
    }
    next()
  }))

  mcpRouter.use(parseJsonBody({ limit: '4mb' }))

  mcpRouter.post('/', asyncHandler(async (req, res) => {
    const requestTime = now()
    pruneExpiredSessions(requestTime)
    const body = req.body as unknown
    const isBatch = Array.isArray(body)
    const messages = isBatch ? body : [body]
    if (messages.length === 0 || messages.length > 50) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC payload' },
      })
      return
    }

    const incomingSessionId = typeof req.headers['mcp-session-id'] === 'string'
      ? req.headers['mcp-session-id'].trim()
      : ''
    const hasInitialize = messages.some(
      (msg) => msg && typeof msg === 'object' && !Array.isArray(msg) && (msg as { method?: unknown }).method === 'initialize',
    )
    const hasInitializeRequest = messages.some(
      (msg) => msg && typeof msg === 'object' && !Array.isArray(msg)
        && (msg as { method?: unknown }).method === 'initialize'
        && 'id' in msg
        && (msg as { id?: unknown }).id !== undefined,
    )
    const initRequestedProto = messages.reduce<string>((found, msg) => {
      if (found) return found
      if (msg && typeof msg === 'object' && !Array.isArray(msg) && (msg as { method?: unknown }).method === 'initialize') {
        const params = (msg as { params?: unknown }).params
        if (params && typeof params === 'object' && typeof (params as { protocolVersion?: unknown }).protocolVersion === 'string') {
          return (params as { protocolVersion: string }).protocolVersion.trim()
        }
      }
      return ''
    }, '')
    const headerProto = typeof req.headers['mcp-protocol-version'] === 'string'
      ? req.headers['mcp-protocol-version'].trim()
      : ''

    let sessionId = incomingSessionId
    const existingSession = sessionId ? sessions.get(sessionId) : undefined
    const isStandaloneInitialize = !isBatch && hasInitializeRequest
    if (incomingSessionId && !existingSession && !isStandaloneInitialize) {
      res.status(404).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unknown or expired MCP session' },
      })
      return
    }
    if (incomingSessionId && !existingSession && isStandaloneInitialize) {
      sessionId = ''
    }
    let session = existingSession
    if (!session) {
      if (!hasInitialize) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Mcp-Session-Id header is required' },
        })
        return
      }
      if (!hasInitializeRequest) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'initialize must be a JSON-RPC request with id' },
        })
        return
      }
      const effectiveInitProto = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(initRequestedProto)
        ? initRequestedProto
        : DEFAULT_PROTOCOL_VERSION
      if (isBatch && (headerProto === '2025-06-18' || effectiveInitProto === '2025-06-18')) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'JSON-RPC batch requests are not supported in protocol 2025-06-18' },
        })
        return
      }
      sessionId = randomUUID()
      session = {
        id: sessionId,
        clientName: 'External MCP client',
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        createdAt: requestTime,
        lastSeen: requestTime,
      }
    } else {
      session.lastSeen = requestTime
      if (isBatch && (session.protocolVersion === '2025-06-18' || headerProto === '2025-06-18')) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'JSON-RPC batch requests are not supported in protocol 2025-06-18' },
        })
        return
      }
    }

    const responses: JsonRpcResponse[] = []
    let initSucceeded = false
    for (const msg of messages) {
      const isInitReq = Boolean(
        !existingSession
        && msg
        && typeof msg === 'object'
        && !Array.isArray(msg)
        && (msg as { method?: unknown }).method === 'initialize'
        && 'id' in msg
        && (msg as { id?: unknown }).id !== undefined,
      )
      const response = await mcpServer.handleRpcMessage(msg, {
        get clientName() {
          return session!.clientName
        },
        get protocolVersion() {
          return session!.protocolVersion
        },
        setClientName: (name) => {
          session!.clientName = name
        },
        setProtocolVersion: (version) => {
          session!.protocolVersion = version
        },
      })
      if (response) {
        if (isInitReq && !response.error && response.result !== undefined) {
          initSucceeded = true
        }
        responses.push(response)
      }
    }

    if (!existingSession && initSucceeded) {
      pruneOldestIfFull()
      sessions.set(sessionId, session)
    }

    if (existingSession || initSucceeded) {
      res.setHeader('Mcp-Session-Id', sessionId)
      res.setHeader('MCP-Protocol-Version', session.protocolVersion)
    }
    if (responses.length === 0) {
      res.status(202).end()
      return
    }
    res.status(200).json(isBatch ? responses : responses[0])
  }))

  mcpRouter.get('/', (req, res) => {
    const requestTime = now()
    pruneExpiredSessions(requestTime)
    const accept = String(req.headers.accept ?? '')
    if (!accept.includes('text/event-stream')) {
      res.setHeader('Allow', 'POST, DELETE')
      res.status(405).json({ error: 'Use POST for MCP requests or Accept: text/event-stream for SSE' })
      return
    }
    const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : ''
    if (!sid) {
      res.status(400).json({ error: 'Mcp-Session-Id header is required' })
      return
    }
    const session = sessions.get(sid)
    if (!session) {
      res.status(404).json({ error: 'Unknown or expired MCP session' })
      return
    }
    if (activeSseClosers.size >= MAX_MCP_SSE_STREAMS) {
      res.status(429).json({ error: 'Too many active MCP SSE streams' })
      return
    }
    session.lastSeen = requestTime
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('Mcp-Session-Id', sid)
    res.setHeader('MCP-Protocol-Version', session.protocolVersion)
    res.flushHeaders?.()
    res.write(': canai-mcp-ready\n\n')
    const ping = setInterval(() => {
      if (!res.writableEnded) {
        session.lastSeen = now()
        res.write(': ping\n\n')
      }
    }, 25_000)
    ping.unref()
    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(ping)
      activeSseClosers.delete(closeStream)
      const set = sessionSseClosers.get(sid)
      if (set) {
        set.delete(closeStream)
        if (set.size === 0) sessionSseClosers.delete(sid)
      }
    }
    const closeStream = () => {
      cleanup()
      if (!res.writableEnded) res.end()
    }
    activeSseClosers.add(closeStream)
    let perSession = sessionSseClosers.get(sid)
    if (!perSession) {
      perSession = new Set()
      sessionSseClosers.set(sid, perSession)
    }
    perSession.add(closeStream)
    req.on('close', cleanup)
    res.on('close', cleanup)
  })

  mcpRouter.delete('/', (req, res) => {
    pruneExpiredSessions()
    const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : ''
    if (sid) {
      sessions.delete(sid)
      closeSessionSse(sid)
    }
    res.status(204).end()
  })

  mcpRouter.use((err: unknown, _req: Request, res: Response, next: (err?: unknown) => void) => {
    if (
      err instanceof Error
      && ((err as { status?: unknown }).status === 413 || (err as { type?: unknown }).type === 'entity.too.large')
    ) {
      res.status(413).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'MCP payload exceeds 4MB limit' },
      })
      return
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }
    next(err)
  })

  const adminRouter = Router()

  adminRouter.get('/status', asyncHandler(async (_req, res) => {
    try {
      res.json(await buildStatusView())
    } catch {
      res.status(500).json({ error: 'Could not read MCP status' })
    }
  }))

  adminRouter.patch('/settings', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as { enabled?: unknown; allowGeneration?: unknown }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean' })
    }
    if (body.allowGeneration !== undefined && typeof body.allowGeneration !== 'boolean') {
      return res.status(400).json({ error: 'allowGeneration must be a boolean' })
    }
    try {
      const current = await loadSettings()
      await saveSettings({
        ...current,
        mcpEnabled: typeof body.enabled === 'boolean' ? body.enabled : current.mcpEnabled,
        mcpAllowGeneration: typeof body.allowGeneration === 'boolean' ? body.allowGeneration : current.mcpAllowGeneration === true,
      })
      if (body.enabled === false) {
        disable()
      }
      res.json(await buildStatusView())
    } catch {
      res.status(500).json({ error: 'Could not save MCP settings' })
    }
  }))

  adminRouter.delete('/sessions', asyncHandler(async (_req, res) => {
    closeAllSse()
    sessions.clear()
    try {
      res.json(await buildStatusView())
    } catch {
      res.status(500).json({ error: 'Could not clear MCP sessions' })
    }
  }))

  return {
    mcpRouter,
    adminRouter,
    server: mcpServer,
    activeSessions: () => {
      pruneExpiredSessions()
      return [...sessions.values()]
    },
    closeAllSse,
    disable,
  }
}
