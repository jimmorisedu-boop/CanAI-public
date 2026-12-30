import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-http-'))
const prevDataDir = process.env.CANAI_DATA_DIR
const prevEnvFile = process.env.CANAI_ENV_FILE
const prevMock = process.env.CANAI_MOCK
process.env.CANAI_DATA_DIR = dataDir
process.env.CANAI_ENV_FILE = path.join(dataDir, 'missing.env')
process.env.CANAI_MOCK = '1'

const [
  { ensureProjects },
  { jobs },
  { projectRouter },
  { closeBoardEventStreams },
  { createSettingsRoutes },
  { createMcpHttpService },
] = await Promise.all([
  import('../projects.js'),
  import('../jobs.js'),
  import('../projectRoutes.js'),
  import('../projectEvents.js'),
  import('../routesSettings.js'),
  import('./httpRouter.js'),
])

await ensureProjects()

async function startServer() {
  let boundPort = 0
  const mcpService = createMcpHttpService({
    allowViteDev: false,
    port: () => boundPort,
    isShuttingDown: () => false,
  })
  const app = express()
  app.use('/mcp', mcpService.mcpRouter)
  app.use('/api/mcp', express.json({ limit: '1mb' }), mcpService.adminRouter)
  app.use('/api', express.json({ limit: '1mb' }), createSettingsRoutes({ onMcpDisabled: () => mcpService.disable() }))
  app.use('/api', projectRouter)

  const server = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  boundPort = addr.port
  return { server, base: `http://127.0.0.1:${boundPort}`, mcpService }
}

test('MCP Streamable HTTP router, Origin/toggle guards, admin API, and live board SSE', async (t) => {
  const { server, base, mcpService } = await startServer()
  const abortControllers: AbortController[] = []

  t.after(async () => {
    for (const ac of abortControllers) ac.abort()
    for (const job of jobs.all()) jobs.remove(job.id)
    await jobs.persistNow().catch(() => undefined)
    server.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  })

  // 1. Initialize + session header
  const initRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'HTTP Test' } },
    }),
  })
  assert.equal(initRes.status, 200)
  const sid = initRes.headers.get('mcp-session-id')
  assert.ok(sid && sid.length > 8)

  // 2. Notification returns 202
  const notifRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  assert.equal(notifRes.status, 202)

  // 3. Batch JSON-RPC request works
  const batchRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } },
    ]),
  })
  assert.equal(batchRes.status, 200)
  const batchJson = await batchRes.json() as Array<{ id: number; result?: unknown }>
  assert.equal(batchJson.length, 2)
  assert.equal(batchJson[0]!.id, 2)
  assert.equal(batchJson[1]!.id, 3)

  // 4. Unknown session returns 404 on normal calls and batches, but standalone initialize recovers with a fresh session
  const expiredRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'does-not-exist' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
  })
  assert.equal(expiredRes.status, 404)

  const staleBatchInitRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'does-not-exist' },
    body: JSON.stringify([
      {
        jsonrpc: '2.0',
        id: 401,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'Stale Batch' } },
      },
    ]),
  })
  assert.equal(staleBatchInitRes.status, 404)

  const staleInitRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': 'does-not-exist',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 402,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Recovered Client' } },
    }),
  })
  assert.equal(staleInitRes.status, 200)
  const recoveredSid = staleInitRes.headers.get('mcp-session-id')
  assert.ok(recoveredSid && recoveredSid !== 'does-not-exist')
  const recoveredPing = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': recoveredSid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 403, method: 'ping' }),
  })
  assert.equal(recoveredPing.status, 200)
  await fetch(`${base}/mcp`, { method: 'DELETE', headers: { 'Mcp-Session-Id': recoveredSid } })

  // 5. Foreign Origin returns 403
  const badOriginRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
  })
  assert.equal(badOriginRes.status, 403)

  // 6. GET /mcp requires text/event-stream (405 otherwise, 200 with Accept)
  const get405 = await fetch(`${base}/mcp`, { headers: { Accept: 'application/json' } })
  assert.equal(get405.status, 405)
  const getAc = new AbortController()
  abortControllers.push(getAc)
  const getSse = await fetch(`${base}/mcp`, {
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sid },
    signal: getAc.signal,
  })
  assert.equal(getSse.status, 200)
  assert.match(getSse.headers.get('content-type') ?? '', /text\/event-stream/u)
  getAc.abort()

  // 7. Create a board via MCP and verify live SSE events arrive on GET /api/projects/:id/events
  const createBoardRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'canvas_create_board', arguments: { name: 'Live SSE Board' } },
    }),
  })
  const createBoardJson = await createBoardRes.json() as {
    result: { content: Array<{ text: string }>; structuredContent?: unknown }
  }
  assert.equal(createBoardJson.result.structuredContent, undefined)
  const boardId = (JSON.parse(createBoardJson.result.content[0]!.text) as { boardId: string }).boardId

  const sseAc = new AbortController()
  abortControllers.push(sseAc)
  const sseRes = await fetch(`${base}/api/projects/${boardId}/events`, { signal: sseAc.signal })
  assert.equal(sseRes.status, 200)
  assert.ok(sseRes.body)

  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  let sseText = ''
  async function waitForPattern(pattern: RegExp, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (pattern.test(sseText)) return
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`Timeout waiting for ${pattern}`)), 1000)),
      ])
      if (next.done) break
      sseText += decoder.decode(next.value, { stream: true })
    }
    assert.match(sseText, pattern)
  }

  await waitForPattern(/event: ready/u)

  const addTextRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'canvas_add_text', arguments: { boardId, text: 'SSE Sync Check' } },
    }),
  })
  const addTextJson = await addTextRes.json() as {
    result: { content: Array<{ text: string }>; structuredContent?: unknown }
  }
  assert.equal(addTextJson.result.structuredContent, undefined)
  const addedItemId = (JSON.parse(addTextJson.result.content[0]!.text) as { item: { id: string } }).item.id

  await waitForPattern(/event: board\.updated[\s\S]*"writer":"mcp"/u)

  await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'canvas_focus_viewport', arguments: { boardId, mode: 'reveal', itemIds: [addedItemId] } },
    }),
  })
  await waitForPattern(/event: board\.viewport[\s\S]*"kind":"reveal"/u)

  // mode="camera" emits board.viewport with revision and suppresses redundant board.updated
  const sseLenBeforeCamera = sseText.length
  await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 81,
      method: 'tools/call',
      params: { name: 'canvas_focus_viewport', arguments: { boardId, mode: 'camera', camera: { x: 42, y: 84, scale: 1.25 } } },
    }),
  })
  await waitForPattern(/event: board\.viewport[\s\S]*"kind":"camera"[\s\S]*"revision":/u)
  const cameraChunk = sseText.slice(sseLenBeforeCamera)
  assert.doesNotMatch(cameraChunk, /event: board\.updated/u)
  sseAc.abort()

  // 8. Admin endpoints and mcpEnabled=false guard
  const statusRes = await fetch(`${base}/api/mcp/status`)
  assert.equal(statusRes.status, 200)
  const statusJson = await statusRes.json() as {
    enabled: boolean
    allowGeneration: boolean
    skillPath?: string
    toolCount: number
    activeSessions: Array<{ id: string }>
  }
  assert.equal(statusJson.enabled, true)
  assert.equal(statusJson.allowGeneration, false)
  assert.match(statusJson.skillPath ?? '', /SKILL\.md$/u)
  assert.ok(statusJson.toolCount >= 25)
  assert.ok(statusJson.activeSessions.some((s) => s.id === sid))

  const disableRes = await fetch(`${base}/api/mcp/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, allowGeneration: false }),
  })
  assert.equal(disableRes.status, 200)

  const rejectedRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
  })
  assert.equal(rejectedRes.status, 403)

  await fetch(`${base}/api/mcp/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, allowGeneration: true }),
  })

  // 9. DELETE closes session and next call with old ID returns 404
  const delRes = await fetch(`${base}/mcp`, {
    method: 'DELETE',
    headers: { 'Mcp-Session-Id': sid },
  })
  assert.equal(delRes.status, 204)

  const afterDel = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
  })
  assert.equal(afterDel.status, 404)

  // 10. Protocol & HTTP validation checks
  const malformedRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-valid-json',
  })
  assert.equal(malformedRes.status, 400)
  const malformedJson = await malformedRes.json() as { error?: { code?: number } }
  assert.equal(malformedJson.error?.code, -32700)

  const noSessionRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
  })
  assert.equal(noSessionRes.status, 400)

  const getNoSessionRes = await fetch(`${base}/mcp`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
  })
  assert.equal(getNoSessionRes.status, 400)

  const getUnknownSessionRes = await fetch(`${base}/mcp`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': 'unknown-session-id' },
  })
  assert.equal(getUnknownSessionRes.status, 404)

  const badProtoRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '1999-01-01' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' }),
  })
  assert.equal(badProtoRes.status, 400)

  // 2025-06-18 rejects JSON-RPC batch arrays
  const init20250618 = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Strict 06-18' } },
    }),
  })
  assert.equal(init20250618.status, 200)
  const sidStrict = init20250618.headers.get('mcp-session-id')!
  assert.ok(sidStrict)

  const batchOnStrict = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidStrict },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 14, method: 'ping' }]),
  })
  assert.equal(batchOnStrict.status, 400)

  // 11. PATCH enabled=false closes active GET /mcp SSE stream and clears sessions
  const mcpSseAc = new AbortController()
  abortControllers.push(mcpSseAc)
  const mcpSseRes = await fetch(`${base}/mcp`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sidStrict },
    signal: mcpSseAc.signal,
  })
  assert.equal(mcpSseRes.status, 200)
  const mcpReader = mcpSseRes.body!.getReader()
  const firstChunk = await mcpReader.read()
  assert.equal(firstChunk.done, false)

  const toggleOff = await fetch(`${base}/api/mcp/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  })
  assert.equal(toggleOff.status, 200)
  const eofChunk = await Promise.race([
    mcpReader.read(),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('MCP SSE stream did not close after disable')), 1500)),
  ])
  assert.equal(eofChunk.done, true)
  assert.equal(mcpService.activeSessions().length, 0)

  await fetch(`${base}/api/mcp/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, allowGeneration: true }),
  })
})

test('closeBoardEventStreams and mcpService.closeAllSse allow prompt server.close()', async (t) => {
  const { server, base, mcpService } = await startServer()
  let closedCleanly = false
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  t.after(async () => {
    ac1.abort()
    ac2.abort()
    if (!closedCleanly) {
      closeBoardEventStreams('all')
      mcpService.closeAllSse()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  const initRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Shutdown SSE Test' } },
    }),
  })
  const sid = initRes.headers.get('mcp-session-id')!
  assert.ok(sid)

  const createBoardRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'canvas_create_board', arguments: { name: 'Shutdown Board' } },
    }),
  })
  const boardId = ((await createBoardRes.json()) as {
    result: { structuredContent: { boardId: string } }
  }).result.structuredContent.boardId

  const boardSse = await fetch(`${base}/api/projects/${encodeURIComponent(boardId)}/events`, {
    headers: { Accept: 'text/event-stream' },
    signal: ac1.signal,
  })
  assert.equal(boardSse.status, 200)
  const boardReader = boardSse.body!.getReader()
  assert.equal((await boardReader.read()).done, false)

  const mcpSse = await fetch(`${base}/mcp`, {
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sid },
    signal: ac2.signal,
  })
  assert.equal(mcpSse.status, 200)
  const mcpReader = mcpSse.body!.getReader()
  assert.equal((await mcpReader.read()).done, false)

  closeBoardEventStreams('all')
  mcpService.closeAllSse()

  const closeStart = Date.now()
  await Promise.race([
    new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('server.close deadlocked with SSE streams')), 1500)),
  ])
  closedCleanly = true
  assert.ok(Date.now() - closeStart < 1500)
  void boardReader.cancel().catch(() => undefined)
  void mcpReader.cancel().catch(() => undefined)
})

test('MCP DELETE /mcp, 2025-06-18 batch rejection, >4MB 413, and POST /api/settings disable', async (t) => {
  const { server, base, mcpService } = await startServer()
  const acA = new AbortController()
  const acB = new AbortController()
  t.after(async () => {
    acA.abort()
    acB.abort()
    await fetch(`${base}/api/mcp/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, allowGeneration: false }),
    }).catch(() => undefined)
    closeBoardEventStreams('all')
    mcpService.closeAllSse()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const initSession = async (name: string) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: name,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', clientInfo: { name } },
      }),
    })
    assert.equal(res.status, 200)
    const sid = res.headers.get('mcp-session-id')!
    assert.ok(sid)
    return sid
  }

  const sidA = await initSession('Session A')
  const sidB = await initSession('Session B')

  const sseA = await fetch(`${base}/mcp`, {
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sidA },
    signal: acA.signal,
  })
  assert.equal(sseA.status, 200)
  const readerA = sseA.body!.getReader()
  assert.equal((await readerA.read()).done, false)

  const sseB = await fetch(`${base}/mcp`, {
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sidB },
    signal: acB.signal,
  })
  assert.equal(sseB.status, 200)
  const readerB = sseB.body!.getReader()
  assert.equal((await readerB.read()).done, false)

  // DELETE /mcp closes only sidA's SSE stream, keeping sidB open
  const delRes = await fetch(`${base}/mcp`, {
    method: 'DELETE',
    headers: { 'Mcp-Session-Id': sidA },
  })
  assert.equal(delRes.status, 204)
  const closedA = await Promise.race([
    readerA.read(),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('sidA SSE stream stayed open after DELETE /mcp')), 1500)),
  ])
  assert.equal(closedA.done, true)
  assert.deepEqual(mcpService.activeSessions().map((s) => s.id), [sidB])

  const readerBPending = readerB.read()
  const stillOpenB = await Promise.race([
    readerBPending.then((chunk) => (chunk.done ? 'closed' : 'data')),
    new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 120)),
  ])
  assert.equal(stillOpenB, 'open')

  // Batch with protocolVersion 2025-06-18 without Mcp-Session-Id must fail before creating a session
  const batchInitRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Batch Init' } },
      },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ]),
  })
  assert.equal(batchInitRes.status, 400)
  assert.deepEqual(mcpService.activeSessions().map((s) => s.id), [sidB])

  // Payloads > 4MB return 413 JSON-RPC error
  const hugePayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 99,
    method: 'ping',
    params: { padding: 'x'.repeat(4 * 1024 * 1024 + 4096) },
  })
  const tooLargeRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sidB },
    body: hugePayload,
  })
  assert.equal(tooLargeRes.status, 413)
  const tooLargeJson = await tooLargeRes.json() as { jsonrpc?: string; id?: unknown; error?: { code?: number } }
  assert.equal(tooLargeJson.jsonrpc, '2.0')
  assert.equal(tooLargeJson.id, null)
  assert.equal(tooLargeJson.error?.code, -32600)

  // POST /api/settings with mcpEnabled: false triggers onMcpDisabled -> closes sidB SSE & clears sessions
  const disableViaSettings = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ externalEditorPath: null, mcpEnabled: false }),
  })
  assert.equal(disableViaSettings.status, 200)
  const closedB = await Promise.race([
    readerBPending,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('sidB SSE stream did not close on POST /api/settings')), 1500)),
  ])
  assert.equal(closedB.done, true)
  assert.equal(mcpService.activeSessions().length, 0)
})

test('MCP HTTP router enforces session idle TTL and validates initialize before creating sessions', async (t) => {
  const { saveSettings, loadSettings } = await import('../settings.js')
  const prevSettings = await loadSettings()
  await saveSettings({ ...prevSettings, mcpEnabled: true })

  let fakeNow = 1_000_000
  let boundPort = 0
  const ttlService = createMcpHttpService({
    allowViteDev: false,
    port: () => boundPort,
    isShuttingDown: () => false,
    sessionIdleTtlMs: 500,
    now: () => fakeNow,
  })
  const app = express()
  app.use('/mcp', ttlService.mcpRouter)
  app.use('/api/mcp', express.json({ limit: '1mb' }), ttlService.adminRouter)
  const server = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  boundPort = addr.port
  const base = `http://127.0.0.1:${boundPort}`

  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    await saveSettings(prevSettings)
  })

  // Malformed initialize requests must NOT register sessions or emit Mcp-Session-Id
  const badEnvelope = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'initialize' }),
  })
  assert.equal(badEnvelope.status, 200)
  assert.equal(badEnvelope.headers.get('mcp-session-id'), null)
  assert.equal(ttlService.activeSessions().length, 0)

  const notifInit = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize' }),
  })
  assert.equal(notifInit.status, 400)
  assert.equal(notifInit.headers.get('mcp-session-id'), null)
  assert.equal(ttlService.activeSessions().length, 0)

  // Valid initialize creates session; unknown future version defaults to 2025-06-18
  const okInit = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2099-01-01', clientInfo: { name: 'TTL Client' } },
    }),
  })
  assert.equal(okInit.status, 200)
  const sid = okInit.headers.get('mcp-session-id')
  assert.ok(sid)
  const okJson = await okInit.json() as { result?: { protocolVersion?: string } }
  assert.equal(okJson.result?.protocolVersion, '2025-06-18')
  assert.equal(ttlService.activeSessions().length, 1)

  // Advance clock past sessionIdleTtlMs -> status drops expired session and POST returns 404
  fakeNow += 600
  const statusJson = await (await fetch(`${base}/api/mcp/status`)).json() as { activeSessions: unknown[] }
  assert.equal(statusJson.activeSessions.length, 0)
  const expiredPost = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
  })
  assert.equal(expiredPost.status, 404)

  // DELETE /api/mcp/sessions clears sessions, closes active SSE streams, and verifies 2025-06-18 structuredContent vs 2024-11-05 omission
  const modernInit = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Modern Client' } },
    }),
  })
  const modernSid = modernInit.headers.get('mcp-session-id')!
  assert.ok(modernSid)
  const modernCall = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': modernSid, 'MCP-Protocol-Version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } }),
  })).json() as { result?: { structuredContent?: { boardCount?: number } } }
  assert.equal(typeof modernCall.result?.structuredContent?.boardCount, 'number')

  const modernSseAc = new AbortController()
  const modernSse = await fetch(`${base}/mcp`, {
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': modernSid },
    signal: modernSseAc.signal,
  })
  assert.equal(modernSse.status, 200)
  const modernReader = modernSse.body!.getReader()
  assert.equal((await modernReader.read()).done, false)

  const legacyInit = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', clientInfo: { name: 'Legacy Client' } },
    }),
  })
  const legacySid = legacyInit.headers.get('mcp-session-id')!
  const legacyCall = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': legacySid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } }),
  })).json() as { result?: { content: Array<{ text: string }>; structuredContent?: unknown } }
  assert.equal(legacyCall.result?.structuredContent, undefined)
  assert.equal(typeof JSON.parse(legacyCall.result!.content[0]!.text).boardCount, 'number')
  assert.equal(ttlService.activeSessions().length, 2)

  const clearRes = await fetch(`${base}/api/mcp/sessions`, { method: 'DELETE' })
  assert.equal(clearRes.status, 200)
  const clearJson = await clearRes.json() as { activeSessions: unknown[] }
  assert.deepEqual(clearJson.activeSessions, [])
  const closedModern = await Promise.race([
    modernReader.read(),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('SSE stream stayed open after DELETE /api/mcp/sessions')), 1500)),
  ])
  assert.equal(closedModern.done, true)
  modernSseAc.abort()
})

test.after(async () => {
  for (const job of jobs.all()) jobs.remove(job.id)
  await jobs.persistNow().catch(() => undefined)
  if (prevDataDir === undefined) delete process.env.CANAI_DATA_DIR
  else process.env.CANAI_DATA_DIR = prevDataDir
  if (prevEnvFile === undefined) delete process.env.CANAI_ENV_FILE
  else process.env.CANAI_ENV_FILE = prevEnvFile
  if (prevMock === undefined) delete process.env.CANAI_MOCK
  else process.env.CANAI_MOCK = prevMock
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
})
