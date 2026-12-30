#!/usr/bin/env node
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const serverDir = path.resolve(scriptDir, '..')

const MAX_IN_FLIGHT = 16
const REQUEST_TIMEOUT_MS = 180_000
const INIT_TIMEOUT_MS = Number(process.env.CANAI_MCP_INIT_TIMEOUT_MS) > 0
  ? Number(process.env.CANAI_MCP_INIT_TIMEOUT_MS)
  : 5_000
const REINIT_TIMEOUT_MS = 15_000
const PROBE_TIMEOUT_MS = 750
const DEFAULT_PROBE_PORTS = Array.from({ length: 10 }, (_, i) => 8787 + i)

const SAFE_READ_METHODS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
])

const SAFE_READ_TOOLS = new Set([
  'canvas_get_guide',
  'canvas_status',
  'canvas_team_status',
  'canvas_list_boards',
  'canvas_list_team_boards',
  'canvas_list_versions',
  'canvas_get_board',
  'canvas_get_item',
  'canvas_render_preview',
  'canvas_list_models',
  'canvas_get_job',
  'canvas_list_macros',
  'canvas_get_macro_run',
])

function cliUrlArg() {
  const index = process.argv.indexOf('--url')
  if (index >= 0 && process.argv[index + 1]) {
    return process.argv[index + 1].trim()
  }
  return null
}

function discoverRuntimeControl() {
  const dataRoot = process.env.CANAI_DATA_DIR?.trim()
    ? path.resolve(process.env.CANAI_DATA_DIR.trim())
    : path.join(serverDir, 'data')
  const controlFile = path.join(dataRoot, 'runtime-control.json')
  try {
    const raw = JSON.parse(fs.readFileSync(controlFile, 'utf8'))
    const port = raw && typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0
      ? raw.port
      : Number(process.env.PORT || 8787)
    const mcpToken = raw && typeof raw.mcpToken === 'string' && raw.mcpToken.trim()
      ? raw.mcpToken.trim()
      : null
    return { port, mcpToken }
  } catch {
    // Fall back to default port when runtime-control.json is absent
  }
  return { port: Number(process.env.PORT || 8787), mcpToken: null }
}

function discoverRuntimePort() {
  return discoverRuntimeControl().port
}

function discoverMcpToken() {
  if (process.env.CANAI_MCP_TOKEN?.trim()) return process.env.CANAI_MCP_TOKEN.trim()
  return discoverRuntimeControl().mcpToken
}

function resolveMcpEndpoint() {
  const arg = cliUrlArg()
  if (arg) return arg
  if (process.env.CANAI_MCP_URL?.trim()) return process.env.CANAI_MCP_URL.trim()
  if (process.env.CANAI_SERVER_URL?.trim()) {
    return `${process.env.CANAI_SERVER_URL.trim().replace(/\/+$/u, '')}/mcp`
  }
  return `http://127.0.0.1:${discoverRuntimePort()}/mcp`
}

function hasExplicitEndpointConfig() {
  return Boolean(
    cliUrlArg()
    || process.env.CANAI_MCP_URL?.trim()
    || process.env.CANAI_SERVER_URL?.trim(),
  )
}

function parseProbePorts() {
  const raw = process.env.CANAI_MCP_PROBE_PORTS?.trim()
  if (!raw) return DEFAULT_PROBE_PORTS
  const ports = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535)
  return ports
}

function allowLoopbackPortProbe() {
  if (process.env.CANAI_MCP_PROBE_PORTS?.trim()) return true
  return !hasExplicitEndpointConfig() && !process.env.PORT?.trim()
}

function samePath(left, right) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function requestLocalHttp(rawUrl, { method = 'GET', headers = {}, body = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(rawUrl)
    } catch (err) {
      reject(err)
      return
    }
    const transport = parsed.protocol === 'https:' ? https : http
    const outgoingHeaders = { ...headers }
    const bodyBuf = body !== null && body !== undefined ? Buffer.from(body, 'utf8') : null
    if (bodyBuf !== null) {
      outgoingHeaders['Content-Length'] = String(bodyBuf.length)
    }

    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      fn(value)
    }

    const req = transport.request(
      parsed,
      { method, headers: outgoingHeaders, agent: false },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const rawHeaders = res.headers
          const bodyText = Buffer.concat(chunks).toString('utf8')
          finish(resolve, {
            status,
            ok: status >= 200 && status < 300,
            headers: {
              get(name) {
                const value = rawHeaders[String(name).toLowerCase()]
                if (Array.isArray(value)) return value.join(', ')
                return typeof value === 'string' ? value : null
              },
            },
            text: async () => bodyText,
            json: async () => JSON.parse(bodyText),
          })
        })
        res.on('error', (err) => finish(reject, err))
      },
    )

    timer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    req.on('error', (err) => finish(reject, err))
    if (bodyBuf !== null) req.end(bodyBuf)
    else req.end()
  })
}

function parsePortFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.port) {
      const port = Number(parsed.port)
      return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
    }
    return parsed.protocol === 'https:' ? 443 : 80
  } catch {
    return null
  }
}

async function isLiveCanaiMcpPort(port) {
  try {
    const statusRes = await requestLocalHttp(`http://127.0.0.1:${port}/api/status`, {
      timeoutMs: PROBE_TIMEOUT_MS,
    })
    if (!statusRes.ok) return false
    const status = await statusRes.json()
    if (!status || typeof status.falConfigured !== 'boolean' || status.mockMode !== false) {
      return false
    }
    const mcpRes = await requestLocalHttp(`http://127.0.0.1:${port}/api/mcp/status`, {
      timeoutMs: PROBE_TIMEOUT_MS,
    })
    if (!mcpRes.ok) return false
    const mcp = await mcpRes.json()
    if (!mcp || typeof mcp.enabled !== 'boolean') return false

    const configuredDataDir = process.env.CANAI_DATA_DIR?.trim()
    if (configuredDataDir) {
      const expectedDataDir = path.resolve(configuredDataDir)
      const remoteDataDir = typeof mcp.dataDir === 'string' && mcp.dataDir.trim()
        ? path.resolve(mcp.dataDir.trim())
        : typeof mcp.stdioScriptPath === 'string' && mcp.stdioScriptPath.trim()
          ? path.resolve(path.dirname(mcp.stdioScriptPath.trim()), '..', 'data')
          : null
      if (!process.env.CANAI_MCP_PROBE_PORTS?.trim()) {
        if (remoteDataDir === null || !samePath(expectedDataDir, remoteDataDir)) return false
      } else if (remoteDataDir !== null && !samePath(expectedDataDir, remoteDataDir)) {
        return false
      }
    }

    return true
  } catch {
    return false
  }
}

async function probeLocalCanaiEndpoint(excludeUrl = null) {
  if (!allowLoopbackPortProbe()) return null
  const excludePort = excludeUrl ? parsePortFromUrl(excludeUrl) : null
  const candidates = parseProbePorts().filter((port) => port !== excludePort)
  if (candidates.length === 0) return null
  const results = await Promise.all(
    candidates.map(async (port) => ((await isLiveCanaiMcpPort(port)) ? port : null)),
  )
  const matchedPort = results.find((port) => port !== null)
  return matchedPort ? `http://127.0.0.1:${matchedPort}/mcp` : null
}

async function discoverReplacementEndpoint(currentUrl) {
  const refreshed = resolveMcpEndpoint()
  if (refreshed !== currentUrl) return refreshed
  if (allowLoopbackPortProbe()) {
    const probed = await probeLocalCanaiEndpoint(currentUrl)
    if (probed && probed !== currentUrl) return probed
  }
  return null
}

let endpointUrl = resolveMcpEndpoint()
let sessionId = null
let negotiatedProtocolVersion = null
let lastInitializeBody = null
let reinitPromise = null
let initChain = Promise.resolve()
const pendingQueue = []
let inFlight = 0

function writeJsonLine(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function isSingleSafeRetryable(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false
  const method = msg.method
  if (typeof method !== 'string') return false
  if (method.startsWith('notifications/')) return true
  if (SAFE_READ_METHODS.has(method)) return true
  if (method === 'tools/call') {
    const name = msg.params && typeof msg.params === 'object' ? msg.params.name : ''
    return typeof name === 'string' && SAFE_READ_TOOLS.has(name)
  }
  return false
}

function isSafeToRetryOnReconnect(parsed) {
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && parsed.every(isSingleSafeRetryable)
  }
  return isSingleSafeRetryable(parsed)
}

function containsInitialize(parsed) {
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.some((m) => m && typeof m === 'object' && !Array.isArray(m) && m.method === 'initialize')
}

function extractInitializePayload(parsed, fallbackText) {
  if (!Array.isArray(parsed)) return fallbackText
  const initMsg = parsed.find((m) => m && typeof m === 'object' && !Array.isArray(m) && m.method === 'initialize')
  return initMsg ? JSON.stringify(initMsg) : fallbackText
}

function writeConnectionError(parsed, rpcId, expectsResponse, message) {
  if (!expectsResponse) return
  if (Array.isArray(parsed)) {
    const errors = parsed
      .filter((m) => m && typeof m === 'object' && !Array.isArray(m) && 'id' in m && m.id !== undefined)
      .map((m) => ({
        jsonrpc: '2.0',
        id: m.id ?? null,
        error: { code: -32000, message },
      }))
    if (errors.length > 0) writeJsonLine(errors)
    return
  }
  writeJsonLine({
    jsonrpc: '2.0',
    id: rpcId,
    error: { code: -32000, message },
  })
}

async function postToCanai(url, bodyText, { includeSession = true, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  const authToken = discoverMcpToken()
  if (authToken) headers.Authorization = `Bearer ${authToken}`
  if (includeSession && sessionId) headers['Mcp-Session-Id'] = sessionId
  if (negotiatedProtocolVersion) headers['MCP-Protocol-Version'] = negotiatedProtocolVersion
  const response = await requestLocalHttp(url, {
    method: 'POST',
    headers,
    body: bodyText,
    timeoutMs,
  })
  const nextSid = response.headers.get('mcp-session-id')
  if (nextSid) sessionId = nextSid
  const nextProto = response.headers.get('mcp-protocol-version')
  if (nextProto) negotiatedProtocolVersion = nextProto
  return response
}

async function reinitializeSession(staleSessionId = null) {
  if (reinitPromise) return reinitPromise
  if (staleSessionId && sessionId && sessionId !== staleSessionId) return
  reinitPromise = (async () => {
    sessionId = null
    negotiatedProtocolVersion = null
    endpointUrl = resolveMcpEndpoint()
    if (!lastInitializeBody) return
    let initResp
    let initErr = null
    try {
      initResp = await postToCanai(endpointUrl, lastInitializeBody, {
        includeSession: false,
        timeoutMs: INIT_TIMEOUT_MS,
      })
    } catch (err) {
      initErr = err
    }
    if (initErr || (!initResp.ok && initResp.status !== 403)) {
      const replacement = await discoverReplacementEndpoint(endpointUrl)
      if (replacement && replacement !== endpointUrl) {
        endpointUrl = replacement
        initResp = await postToCanai(endpointUrl, lastInitializeBody, {
          includeSession: false,
          timeoutMs: INIT_TIMEOUT_MS,
        })
        initErr = null
      }
    }
    if (initErr) throw initErr
    if (!initResp.ok) {
      throw new Error(`Re-initialize failed (${initResp.status})`)
    }
    const initText = await initResp.text()
    if (initText.trim()) {
      try {
        const initJson = JSON.parse(initText)
        if (typeof initJson?.result?.protocolVersion === 'string') {
          negotiatedProtocolVersion = initJson.result.protocolVersion
        }
      } catch {
        // Ignore parse error if init returned SSE or non-JSON
      }
    }
    await postToCanai(
      endpointUrl,
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      { includeSession: true, timeoutMs: REINIT_TIMEOUT_MS },
    ).catch(() => undefined)
  })().finally(() => {
    reinitPromise = null
  })
  return reinitPromise
}

async function emitResponsePayload(response, parsed, rpcId, expectsResponse) {
  if (response.status === 202) return
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const text = await response.text()
  if (!text.trim()) return

  if (contentType.includes('text/event-stream')) {
    const blocks = text.split(/\r?\n\r?\n/u)
    for (const block of blocks) {
      const dataLines = []
      for (const rawLine of block.split(/\r?\n/u)) {
        if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart())
        }
      }
      const payload = dataLines.join('\n').trim()
      if (!payload) continue
      try {
        const json = JSON.parse(payload)
        if (typeof json?.result?.protocolVersion === 'string') {
          negotiatedProtocolVersion = json.result.protocolVersion
        }
        if (expectsResponse) {
          writeJsonLine(json)
        } else if (json && typeof json === 'object' && !Array.isArray(json) && 'error' in json) {
          process.stderr.write(`[canai-mcp] notification error: ${JSON.stringify(json.error)}\n`)
        }
      } catch {
        // Ignore malformed SSE event payload
      }
    }
    return
  }

  try {
    const json = JSON.parse(text)
    if (typeof json?.result?.protocolVersion === 'string') {
      negotiatedProtocolVersion = json.result.protocolVersion
    }
    if (expectsResponse) {
      writeJsonLine(json)
    } else if (json && typeof json === 'object' && !Array.isArray(json) && 'error' in json) {
      process.stderr.write(`[canai-mcp] notification error: ${JSON.stringify(json.error)}\n`)
    }
  } catch {
    if (expectsResponse) {
      const message = response.status === 404
        ? `CanAI MCP endpoint returned HTTP 404 at ${endpointUrl} (another app or an older CanAI build may be using this port; check Settings → MCP)`
        : `Invalid response from CanAI at ${endpointUrl} (${response.status})`
      writeConnectionError(parsed, rpcId, true, message)
    }
  }
}

async function handleLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return

  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    writeJsonLine({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    })
    return
  }

  const isBatch = Array.isArray(parsed)
  const hasId = !isBatch && parsed && typeof parsed === 'object' && 'id' in parsed && parsed.id !== undefined
  const rpcId = hasId ? (parsed.id ?? null) : null
  const expectsResponse = isBatch
    ? parsed.some((m) => m && typeof m === 'object' && !Array.isArray(m) && 'id' in m && m.id !== undefined)
    : hasId
  const isInit = containsInitialize(parsed)
  const requestTimeoutMs = isInit ? INIT_TIMEOUT_MS : REQUEST_TIMEOUT_MS
  if (isInit) {
    endpointUrl = resolveMcpEndpoint()
    lastInitializeBody = extractInitializePayload(parsed, trimmed)
    sessionId = null
    negotiatedProtocolVersion = null
  } else {
    await initChain.catch(() => undefined)
    if (reinitPromise) await reinitPromise.catch(() => undefined)
    if (!sessionId && lastInitializeBody) {
      try {
        await reinitializeSession()
      } catch (reinitErr) {
        writeConnectionError(
          parsed,
          rpcId,
          expectsResponse,
          `Cannot connect to CanAI MCP server at ${endpointUrl}. Make sure CanAI is running (${reinitErr instanceof Error ? reinitErr.message : String(reinitErr)}).`,
        )
        return
      }
    }
  }

  let response
  let sentSessionId = null
  try {
    sentSessionId = !isInit ? sessionId : null
    response = await postToCanai(endpointUrl, trimmed, {
      includeSession: !isInit,
      timeoutMs: requestTimeoutMs,
    })
  } catch (firstErr) {
    // Re-discover runtime port once when CanAI restarted on a new port (safe/idempotent requests only)
    const replacement = await discoverReplacementEndpoint(endpointUrl)
    const endpointChanged = Boolean(replacement && replacement !== endpointUrl)
    if (endpointChanged) {
      endpointUrl = replacement
      sessionId = null
      negotiatedProtocolVersion = null
    }
    if (endpointChanged && isSafeToRetryOnReconnect(parsed)) {
      try {
        if (!isInit && lastInitializeBody) {
          await reinitializeSession()
        }
        sentSessionId = !isInit ? sessionId : null
        response = await postToCanai(endpointUrl, trimmed, {
          includeSession: !isInit,
          timeoutMs: requestTimeoutMs,
        })
      } catch (secondErr) {
        writeConnectionError(
          parsed,
          rpcId,
          expectsResponse,
          `Cannot connect to CanAI MCP server at ${endpointUrl}. Make sure CanAI is running (${secondErr instanceof Error ? secondErr.message : String(secondErr)}).`,
        )
        return
      }
    } else {
      writeConnectionError(
        parsed,
        rpcId,
        expectsResponse,
        `Cannot connect to CanAI MCP server at ${endpointUrl}. Make sure CanAI is running (${firstErr instanceof Error ? firstErr.message : String(firstErr)}).`,
      )
      return
    }
  }

  if (isInit && !response.ok && response.status !== 403) {
    const replacement = await discoverReplacementEndpoint(endpointUrl)
    if (replacement && replacement !== endpointUrl) {
      endpointUrl = replacement
      sessionId = null
      negotiatedProtocolVersion = null
      try {
        response = await postToCanai(endpointUrl, trimmed, {
          includeSession: false,
          timeoutMs: requestTimeoutMs,
        })
      } catch (retryErr) {
        writeConnectionError(
          parsed,
          rpcId,
          expectsResponse,
          `Cannot connect to CanAI MCP server at ${endpointUrl}. Make sure CanAI is running (${retryErr instanceof Error ? retryErr.message : String(retryErr)}).`,
        )
        return
      }
    }
  } else if (response.status === 404 && sentSessionId && !isInit) {
    try {
      await reinitializeSession(sentSessionId)
      response = await postToCanai(endpointUrl, trimmed, { includeSession: true })
    } catch (retryErr) {
      writeConnectionError(
        parsed,
        rpcId,
        expectsResponse,
        `Cannot connect to CanAI MCP server at ${endpointUrl}. Make sure CanAI is running (${retryErr instanceof Error ? retryErr.message : String(retryErr)}).`,
      )
      return
    }
  } else if (!isInit && !response.ok && response.status !== 403) {
    const replacement = await discoverReplacementEndpoint(endpointUrl)
    if (replacement && replacement !== endpointUrl) {
      endpointUrl = replacement
      sessionId = null
      negotiatedProtocolVersion = null
      if (isSafeToRetryOnReconnect(parsed)) {
        try {
          if (lastInitializeBody) {
            await reinitializeSession()
          }
          response = await postToCanai(endpointUrl, trimmed, { includeSession: true })
        } catch (retryErr) {
          writeConnectionError(
            parsed,
            rpcId,
            expectsResponse,
            `Cannot connect to CanAI MCP server at ${endpointUrl}. Make sure CanAI is running (${retryErr instanceof Error ? retryErr.message : String(retryErr)}).`,
          )
          return
        }
      } else {
        writeConnectionError(
          parsed,
          rpcId,
          expectsResponse,
          `CanAI MCP endpoint moved to ${endpointUrl}; please retry the request.`,
        )
        return
      }
    }
  }

  await emitResponsePayload(response, parsed, rpcId, expectsResponse)
}

let initActive = false

function drainQueue() {
  if (initActive) return
  while (inFlight < MAX_IN_FLIGHT && pendingQueue.length > 0) {
    const line = pendingQueue[0]
    let parsedMeta = null
    try {
      parsedMeta = JSON.parse(line)
    } catch {
      // handled inside handleLine
    }
    const isInit = parsedMeta ? containsInitialize(parsedMeta) : false
    if (isInit && inFlight > 0) return
    pendingQueue.shift()
    inFlight += 1
    if (isInit) initActive = true
    const run = () => handleLine(line)
    const promise = isInit
      ? (initChain = initChain.then(run, run))
      : run()
    void promise
      .catch((err) => {
        process.stderr.write(`[canai-mcp] ${err instanceof Error ? err.message : String(err)}\n`)
      })
      .finally(() => {
        inFlight -= 1
        if (isInit) initActive = false
        drainQueue()
        maybeFinishOnClose()
      })
    if (isInit) return
  }
}

let stdinClosed = false
function maybeFinishOnClose() {
  if (!stdinClosed || inFlight > 0 || pendingQueue.length > 0) return
  void closeRemoteSession().finally(() => {
    process.exitCode = 0
  })
}

async function closeRemoteSession() {
  const sid = sessionId
  if (!sid) return
  sessionId = null
  const headers = {
    'Mcp-Session-Id': sid,
    Connection: 'close',
  }
  const authToken = discoverMcpToken()
  if (authToken) headers.Authorization = `Bearer ${authToken}`
  await requestLocalHttp(endpointUrl, {
    method: 'DELETE',
    headers,
    timeoutMs: 1000,
  }).catch(() => undefined)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void closeRemoteSession().finally(() => process.exit(0))
  })
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  if (!line.trim()) return
  pendingQueue.push(line)
  drainQueue()
})

rl.on('close', () => {
  stdinClosed = true
  maybeFinishOnClose()
})
