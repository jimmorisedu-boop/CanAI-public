#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const serverDir = path.resolve(scriptDir, '..')

const MAX_IN_FLIGHT = 16
const REQUEST_TIMEOUT_MS = 180_000
const REINIT_TIMEOUT_MS = 15_000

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
  'canvas_list_boards',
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

function discoverRuntimePort() {
  const dataRoot = process.env.CANAI_DATA_DIR?.trim()
    ? path.resolve(process.env.CANAI_DATA_DIR.trim())
    : path.join(serverDir, 'data')
  const controlFile = path.join(dataRoot, 'runtime-control.json')
  try {
    const raw = JSON.parse(fs.readFileSync(controlFile, 'utf8'))
    if (raw && typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0) {
      return raw.port
    }
  } catch {
    // Fall back to default port when runtime-control.json is absent
  }
  return Number(process.env.PORT || 8787)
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
  if (includeSession && sessionId) headers['Mcp-Session-Id'] = sessionId
  if (negotiatedProtocolVersion) headers['MCP-Protocol-Version'] = negotiatedProtocolVersion
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: bodyText,
    signal: AbortSignal.timeout(timeoutMs),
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
    const initResp = await postToCanai(endpointUrl, lastInitializeBody, {
      includeSession: false,
      timeoutMs: REINIT_TIMEOUT_MS,
    })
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
      writeConnectionError(parsed, rpcId, true, `Invalid response from CanAI (${response.status})`)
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
  if (isInit) {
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
    response = await postToCanai(endpointUrl, trimmed, { includeSession: !isInit })
  } catch (firstErr) {
    // Re-discover runtime port once when CanAI restarted on a new port (safe/idempotent requests only)
    const refreshed = resolveMcpEndpoint()
    const endpointChanged = refreshed !== endpointUrl
    if (endpointChanged) {
      endpointUrl = refreshed
      sessionId = null
      negotiatedProtocolVersion = null
    }
    if (endpointChanged && isSafeToRetryOnReconnect(parsed)) {
      try {
        if (!isInit && lastInitializeBody) {
          await reinitializeSession()
        }
        sentSessionId = !isInit ? sessionId : null
        response = await postToCanai(endpointUrl, trimmed, { includeSession: !isInit })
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

  if (response.status === 404 && sentSessionId && !isInit) {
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
  await fetch(endpointUrl, {
    method: 'DELETE',
    headers: {
      'Mcp-Session-Id': sid,
      Connection: 'close',
    },
    signal: AbortSignal.timeout(1000),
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
