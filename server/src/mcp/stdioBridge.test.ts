import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import express from 'express'

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-stdio-'))
const prevDataDir = process.env.CANAI_DATA_DIR
const prevEnvFile = process.env.CANAI_ENV_FILE
const prevMock = process.env.CANAI_MOCK
process.env.CANAI_DATA_DIR = dataDir
process.env.CANAI_ENV_FILE = path.join(dataDir, 'missing.env')
process.env.CANAI_MOCK = '1'

const [{ ensureProjects }, { createMcpHttpService }] = await Promise.all([
  import('../projects.js'),
  import('./httpRouter.js'),
])

await ensureProjects()

const bridgePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'canai-mcp.mjs')

test('stdio bridge re-initializes on subsequent read call after 404 plus failed re-init', async (t) => {
  let initCalls = 0
  let failSecondInit = true
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
      if (body.method === 'notifications/initialized') {
        res.statusCode = 202
        res.end()
        return
      }
      if (body.method === 'initialize') {
        initCalls += 1
        if (initCalls === 2 && failSecondInit) {
          res.statusCode = 500
          res.end('restarting')
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Mcp-Session-Id', initCalls === 1 ? 'sid-stale' : 'sid-fresh')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } },
        }))
        return
      }
      const sid = req.headers['mcp-session-id']
      if (sid === 'sid-stale') {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'Session not found' }))
        return
      }
      if (sid !== 'sid-fresh') {
        res.statusCode = 400
        res.end(JSON.stringify({ error: 'Missing Mcp-Session-Id' }))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: 'recovered-after-reinit' }] },
      }))
    })
  })
  await new Promise<void>((resolve, reject) => {
    mockServer.once('error', reject)
    mockServer.listen(0, '127.0.0.1', resolve)
  })
  const addr = mockServer.address()
  assert.ok(addr && typeof addr !== 'string')
  t.after(async () => {
    mockServer.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => mockServer.close((err) => (err ? reject(err) : resolve())))
  })

  const child = spawn(process.execPath, [bridgePath, '--url', `http://127.0.0.1:${addr.port}/mcp`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (!child.killed) child.kill()
  })

  const lines: string[] = []
  const waiters: Array<() => void> = []
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    lines.push(line)
    while (waiters.length > 0) waiters.shift()!()
  })
  const next = async (): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 5000
    while (lines.length === 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out waiting for stdio bridge output')
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), remaining)),
      ])
    }
    return JSON.parse(lines.shift()!) as Record<string, unknown>
  }

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  const initReply = await next()
  assert.equal(initReply.id, 1)

  // Session expired (404) and immediate re-init fails with 500 -> returns -32000 error and clears sessionId
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } })}\n`)
  const failedCall = await next()
  assert.equal(failedCall.id, 2)
  assert.ok(failedCall.error)

  // Subsequent canvas_status must re-initialize before sending instead of sending without Mcp-Session-Id
  failSecondInit = false
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } })}\n`)
  const recovered = await next()
  assert.equal(recovered.id, 3)
  assert.equal((recovered.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text, 'recovered-after-reinit')

  // Safe read tools canvas_get_guide and canvas_list_versions also recover on stale session
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'canvas_get_guide', arguments: { topic: 'core' } } })}\n`)
  const guideOut = await next()
  assert.equal(guideOut.id, 4)
  assert.equal((guideOut.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text, 'recovered-after-reinit')

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'canvas_list_versions', arguments: {} } })}\n`)
  const versionsOut = await next()
  assert.equal(versionsOut.id, 5)
  assert.equal((versionsOut.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text, 'recovered-after-reinit')

  child.stdin.end()
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve))
  rl.close()
  assert.equal(code, 0)
})

test('stdio bridge updates runtime-control port when a write tool encounters a dead endpoint', async (t) => {
  const caseDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-port-switch-'))
  t.after(async () => {
    await fs.rm(caseDataDir, { recursive: true, force: true })
  })

  const makeMockServer = (sid: string, seenIds: number[]) =>
    http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c as Buffer))
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.statusCode = 204
          res.end()
          return
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
        if (typeof body.id === 'number') seenIds.push(body.id)
        if (body.method === 'notifications/initialized') {
          res.statusCode = 202
          res.end()
          return
        }
        if (body.method === 'initialize') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Mcp-Session-Id', sid)
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } },
          }))
          return
        }
        if (req.headers['mcp-session-id'] !== sid) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'Wrong session' }))
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: `ok-${sid}` }] },
        }))
      })
    })

  const seenA: number[] = []
  const seenB: number[] = []
  const serverA = makeMockServer('sid-a', seenA)
  const serverB = makeMockServer('sid-b', seenB)
  await new Promise<void>((resolve, reject) => {
    serverA.once('error', reject)
    serverA.listen(0, '127.0.0.1', resolve)
  })
  await new Promise<void>((resolve, reject) => {
    serverB.once('error', reject)
    serverB.listen(0, '127.0.0.1', resolve)
  })
  const addrA = serverA.address()
  const addrB = serverB.address()
  assert.ok(addrA && typeof addrA !== 'string')
  assert.ok(addrB && typeof addrB !== 'string')

  t.after(async () => {
    serverA.closeAllConnections?.()
    serverB.closeAllConnections?.()
    await Promise.all([
      new Promise<void>((resolve) => serverA.close(() => resolve())),
      new Promise<void>((resolve) => serverB.close(() => resolve())),
    ])
  })

  await fs.writeFile(path.join(caseDataDir, 'runtime-control.json'), JSON.stringify({ port: addrA.port }))

  const child = spawn(process.execPath, [bridgePath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CANAI_DATA_DIR: caseDataDir },
  })
  t.after(() => {
    if (!child.killed) child.kill()
  })

  const lines: string[] = []
  const waiters: Array<() => void> = []
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    lines.push(line)
    while (waiters.length > 0) waiters.shift()!()
  })
  const next = async (): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 5000
    while (lines.length === 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out waiting for stdio bridge output')
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), remaining)),
      ])
    }
    return JSON.parse(lines.shift()!) as Record<string, unknown>
  }

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  assert.equal((await next()).id, 1)

  // CanAI restarted on serverB before a write tool runs
  await fs.writeFile(path.join(caseDataDir, 'runtime-control.json'), JSON.stringify({ port: addrB.port }))
  serverA.closeAllConnections?.()
  await new Promise<void>((resolve) => serverA.close(() => resolve()))

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'canvas_add_text', arguments: { text: 'first' } } })}\n`)
  const writeErr = await next()
  assert.equal(writeErr.id, 2)
  assert.ok(writeErr.error, 'write tool must not automatically retry on reconnect')
  assert.equal(seenB.includes(2), false)

  // Next write tool connects directly to serverB without needing an intermediate read tool
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'canvas_add_text', arguments: { text: 'second' } } })}\n`)
  const writeOk = await next()
  assert.equal(writeOk.id, 3)
  assert.equal((writeOk.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text, 'ok-sid-b')

  child.stdin.end()
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve))
  rl.close()
  assert.equal(code, 0)
})

test('stdio bridge forwards JSON-RPC requests cleanly and recovers after expired session', async (t) => {
  let boundPort = 0
  let service = createMcpHttpService({
    allowViteDev: false,
    port: () => boundPort,
    isShuttingDown: () => false,
  })
  const app = express()
  app.use('/mcp', express.json({ limit: '4mb' }), (req, res, next) => service.mcpRouter(req, res, next))

  const server = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  boundPort = addr.port

  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  })

  // Write runtime-control.json so bridge port auto-discovery also works cleanly
  await fs.writeFile(path.join(dataDir, 'runtime-control.json'), JSON.stringify({ port: boundPort }))

  const child = spawn(process.execPath, [bridgePath, '--url', `http://127.0.0.1:${boundPort}/mcp`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CANAI_DATA_DIR: dataDir },
  })
  t.after(() => {
    if (!child.killed) child.kill()
  })

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  const stdoutLines: string[] = []
  const waiters: Array<() => void> = []
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    stdoutLines.push(line)
    while (waiters.length > 0) waiters.shift()!()
  })

  async function nextLine(timeoutMs = 5000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs
    while (stdoutLines.length === 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for stdio bridge output; stderr=${stderr}`)
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), remaining)),
      ])
    }
    const raw = stdoutLines.shift()!
    return JSON.parse(raw) as Record<string, unknown>
  }

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'Stdio Test' } },
  })}\n`)
  const initReply = await nextLine()
  assert.equal(initReply.id, 1)
  assert.ok(initReply.result)

  // Notification produces zero stdout lines
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  const listReply = await nextLine()
  assert.equal(listReply.id, 2)
  assert.ok(((listReply.result as { tools: unknown[] }).tools).length >= 25)

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'canvas_status', arguments: {} },
  })}\n`)
  const statusReply = await nextLine()
  assert.equal(statusReply.id, 3)

  // Simulate server restart losing in-memory sessions -> bridge clears 404 session & retries automatically
  service = createMcpHttpService({
    allowViteDev: false,
    port: () => boundPort,
    isShuttingDown: () => false,
  })
  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'canvas_status', arguments: {} },
  })}\n`)
  const recoveredReply = await nextLine()
  assert.equal(recoveredReply.id, 4)
  assert.ok(recoveredReply.result && !recoveredReply.error)
  assert.equal(service.activeSessions()[0]?.clientName, 'Stdio Test')

  child.stdin.end()
  const exitCode = await new Promise<number | null>((resolve) => child.once('exit', resolve))
  rl.close()
  assert.equal(exitCode, 0, `Expected exit 0, stderr=${stderr}`)
  assert.equal(stderr.trim(), '')
})

test('stdio bridge discovers runtime port from CANAI_DATA_DIR, handles batch arrays, and avoids head-of-line blocking', async (t) => {
  const discoverDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-stdio-discover-'))
  t.after(async () => {
    await fs.rm(discoverDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
  })

  // 1. Auto-discovery via runtime-control.json (no --url) + batch array forwarding on 2025-03-26
  let boundPort = 0
  const service = createMcpHttpService({
    allowViteDev: false,
    port: () => boundPort,
    isShuttingDown: () => false,
  })
  const app = express()
  app.use('/mcp', express.json({ limit: '4mb' }), service.mcpRouter)
  const server = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  boundPort = addr.port
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  })

  await fs.writeFile(path.join(discoverDataDir, 'runtime-control.json'), JSON.stringify({ port: boundPort }))
  const child1 = spawn(process.execPath, [bridgePath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CANAI_DATA_DIR: discoverDataDir },
  })
  t.after(() => {
    if (!child1.killed) child1.kill()
  })

  let stderr1 = ''
  child1.stderr.setEncoding('utf8')
  child1.stderr.on('data', (chunk) => {
    stderr1 += chunk
  })
  const lines1: string[] = []
  const waiters1: Array<() => void> = []
  const rl1 = readline.createInterface({ input: child1.stdout })
  rl1.on('line', (line) => {
    lines1.push(line)
    while (waiters1.length > 0) waiters1.shift()!()
  })
  const next1 = async (timeoutMs = 5000): Promise<unknown> => {
    const deadline = Date.now() + timeoutMs
    while (lines1.length === 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for bridge output; stderr=${stderr1}`)
      await Promise.race([
        new Promise<void>((resolve) => waiters1.push(resolve)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), remaining)),
      ])
    }
    return JSON.parse(lines1.shift()!) as unknown
  }

  child1.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'Discovery Test' } },
  })}\n`)
  const init1 = await next1() as Record<string, unknown>
  assert.equal(init1.id, 1)
  child1.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

  child1.stdin.write(`${JSON.stringify([
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } },
  ])}\n`)
  const batchReply = await next1() as Array<Record<string, unknown>>
  assert.ok(Array.isArray(batchReply) && batchReply.length === 2)
  assert.equal(batchReply[0]?.id, 2)
  assert.equal(batchReply[1]?.id, 3)

  child1.stdin.end()
  const code1 = await new Promise<number | null>((resolve) => child1.once('exit', resolve))
  rl1.close()
  assert.equal(code1, 0, `stderr=${stderr1}`)

  // 2. Concurrent execution: fast ping overtaking slow delayed tools/call
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
      if (body.method === 'notifications/initialized') {
        res.statusCode = 202
        res.end()
        return
      }
      const sendJson = (payload: unknown) => {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Mcp-Session-Id', 'mock-sid')
        res.end(JSON.stringify(payload))
      }
      if (body.method === 'initialize') {
        sendJson({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } } })
        return
      }
      if (body.method === 'tools/call') {
        setTimeout(() => {
          sendJson({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'slow-done' }] } })
        }, 250)
        return
      }
      sendJson({ jsonrpc: '2.0', id: body.id, result: {} })
    })
  })
  await new Promise<void>((resolve, reject) => {
    mockServer.once('error', reject)
    mockServer.listen(0, '127.0.0.1', resolve)
  })
  const mockAddr = mockServer.address()
  assert.ok(mockAddr && typeof mockAddr !== 'string')
  t.after(async () => {
    mockServer.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => mockServer.close((err) => (err ? reject(err) : resolve())))
  })

  const child2 = spawn(process.execPath, [bridgePath, '--url', `http://127.0.0.1:${mockAddr.port}/mcp`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (!child2.killed) child2.kill()
  })
  const lines2: string[] = []
  const waiters2: Array<() => void> = []
  const rl2 = readline.createInterface({ input: child2.stdout })
  rl2.on('line', (line) => {
    lines2.push(line)
    while (waiters2.length > 0) waiters2.shift()!()
  })
  const next2 = async (timeoutMs = 5000): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs
    while (lines2.length === 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out waiting for concurrent bridge output')
      await Promise.race([
        new Promise<void>((resolve) => waiters2.push(resolve)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), remaining)),
      ])
    }
    return JSON.parse(lines2.shift()!) as Record<string, unknown>
  }

  child2.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Concurrent Test' } },
  })}\n`)
  const init2 = await next2()
  assert.equal(init2.id, 1)

  child2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } })}\n`)
  child2.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' })}\n`)

  const first = await next2()
  const second = await next2()
  assert.equal(first.id, 11, 'fast ping should reply before delayed tools/call')
  assert.equal(second.id, 10)

  child2.stdin.end()
  const code2 = await new Promise<number | null>((resolve) => child2.once('exit', resolve))
  rl2.close()
  assert.equal(code2, 0)

  // 3. Serialize initialize while slow in-flight requests drain and queue subsequent requests until initialized
  const events3: string[] = []
  let activeCalls3 = 0
  const mockServer3 = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
      if (body.method === 'notifications/initialized') {
        res.statusCode = 202
        res.end()
        return
      }
      const sendJson = (payload: unknown) => {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Mcp-Session-Id', 'mock-sid-3')
        res.end(JSON.stringify(payload))
      }
      if (body.method === 'initialize') {
        events3.push(`init-start:active=${activeCalls3}`)
        setTimeout(() => {
          events3.push('init-end')
          sendJson({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock3', version: '1' } } })
        }, 60)
        return
      }
      if (body.method === 'tools/call') {
        activeCalls3 += 1
        events3.push('call-start')
        setTimeout(() => {
          activeCalls3 -= 1
          events3.push('call-end')
          sendJson({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'slow-call-done' }] } })
        }, 220)
        return
      }
      events3.push(`other:${String(body.method)}`)
      sendJson({ jsonrpc: '2.0', id: body.id, result: {} })
    })
  })
  await new Promise<void>((resolve, reject) => {
    mockServer3.once('error', reject)
    mockServer3.listen(0, '127.0.0.1', resolve)
  })
  const mockAddr3 = mockServer3.address()
  assert.ok(mockAddr3 && typeof mockAddr3 !== 'string')
  t.after(async () => {
    mockServer3.closeAllConnections?.()
    await new Promise<void>((resolve, reject) => mockServer3.close((err) => (err ? reject(err) : resolve())))
  })

  const child3 = spawn(process.execPath, [bridgePath, '--url', `http://127.0.0.1:${mockAddr3.port}/mcp`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (!child3.killed) child3.kill()
  })
  const lines3: string[] = []
  const waiters3: Array<() => void> = []
  const rl3 = readline.createInterface({ input: child3.stdout })
  rl3.on('line', (line) => {
    lines3.push(line)
    while (waiters3.length > 0) waiters3.shift()!()
  })
  const next3 = async (timeoutMs = 5000): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs
    while (lines3.length === 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out waiting for serialized init bridge output')
      await Promise.race([
        new Promise<void>((resolve) => waiters3.push(resolve)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), remaining)),
      ])
    }
    return JSON.parse(lines3.shift()!) as Record<string, unknown>
  }

  child3.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Init Serial Test' } },
  })}\n`)
  assert.equal((await next3()).id, 1)

  events3.length = 0
  child3.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } })}\n`)
  await new Promise((resolve) => setTimeout(resolve, 30))
  child3.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 21,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Init Serial Test 2' } },
  })}\n`)
  child3.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' })}\n`)

  const replies3 = [await next3(), await next3(), await next3()]
  assert.deepEqual(replies3.map((r) => r.id), [20, 21, 22])
  assert.deepEqual(events3, ['call-start', 'call-end', 'init-start:active=0', 'init-end', 'other:ping'])

  child3.stdin.end()
  const code3 = await new Promise<number | null>((resolve) => child3.once('exit', resolve))
  rl3.close()
  assert.equal(code3, 0)
})

test('stdio bridge logs HTTP JSON-RPC errors on notifications to stderr instead of stdout', async (t) => {
  const errServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) {
        res.statusCode = 204
        res.end()
        return
      }
      const body = JSON.parse(raw) as { id?: unknown; method?: string }
      if (body.method === 'initialize') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Mcp-Session-Id', 'sid-notif-test')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } },
        }))
        return
      }
      if (body.id === undefined) {
        // Non-conforming server replies with JSON-RPC error even though request was a notification
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Bad notification' } }))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }))
    })
  })
  await new Promise<void>((resolve, reject) => {
    errServer.once('error', reject)
    errServer.listen(0, '127.0.0.1', resolve)
  })
  const addr = errServer.address()
  assert.ok(addr && typeof addr !== 'string')
  t.after(async () => {
    errServer.closeAllConnections?.()
    await new Promise<void>((resolve) => errServer.close(() => resolve()))
  })

  const child = spawn(process.execPath, [bridgePath, '--url', `http://127.0.0.1:${addr.port}/mcp`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (!child.killed) child.kill()
  })

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })

  const outLines: string[] = []
  const waiters: Array<() => void> = []
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    outLines.push(line)
    while (waiters.length > 0) waiters.shift()!()
  })
  const nextOut = async (): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 4000
    while (outLines.length === 0) {
      const rem = deadline - Date.now()
      if (rem <= 0) throw new Error('Timed out waiting for stdio output')
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), rem)),
      ])
    }
    return JSON.parse(outLines.shift()!) as Record<string, unknown>
  }

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  assert.equal((await nextOut()).id, 1)

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`)

  const second = await nextOut()
  assert.equal(second.id, 2)

  child.stdin.end()
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve))
  rl.close()
  assert.equal(code, 0)
  assert.equal(outLines.length, 0)
  assert.match(stderr, /Bad notification/u)
})

test('stdio bridge refreshes runtime-control on initialize, switches away from foreign 405, and probes fallback ports', async (t) => {
  const spawnBridge = (env: Record<string, string | undefined>) => {
    const child = spawn(process.execPath, [bridgePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    })
    t.after(() => {
      if (!child.killed) child.kill()
    })
    const outLines: string[] = []
    const waiters: Array<() => void> = []
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      outLines.push(line)
      while (waiters.length > 0) waiters.shift()!()
    })
    const next = async (timeoutMs = 5000): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs
      while (outLines.length === 0) {
        const rem = deadline - Date.now()
        if (rem <= 0) throw new Error('Timed out waiting for stdio bridge output')
        await Promise.race([
          new Promise<void>((resolve) => waiters.push(resolve)),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), rem)),
        ])
      }
      return JSON.parse(outLines.shift()!) as Record<string, unknown>
    }
    const close = async () => {
      child.stdin.end()
      const code = await new Promise<number | null>((resolve) => child.once('exit', resolve))
      rl.close()
      assert.equal(code, 0)
    }
    return { child, next, close }
  }

  const startMock = async (handler: http.RequestListener) => {
    const server = http.createServer(handler)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    t.after(async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    return { server, port: addr.port }
  }

  // Case 1: runtime-control.json written after bridge spawn while PORT returns HTML 404
  const foreignDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-late-control-'))
  t.after(async () => {
    await fs.rm(foreignDir, { recursive: true, force: true })
  })
  const foreign404 = await startMock((_req, res) => {
    res.statusCode = 404
    res.setHeader('Content-Type', 'text/html')
    res.end('<html>404 Not Found</html>')
  })
  const canaiMain = await startMock((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      if (req.method === 'GET' && req.url === '/api/status') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ falConfigured: true, mockMode: false }))
        return
      }
      if (req.method === 'GET' && req.url === '/api/mcp/status') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ enabled: true }))
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
      if (body.method === 'notifications/initialized') {
        res.statusCode = 202
        res.end()
        return
      }
      if (body.method === 'initialize') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Mcp-Session-Id', 'sid-main')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'canai-main', version: '1' } },
        }))
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: 'ok-main' }] },
      }))
    })
  })

  const bridge1 = spawnBridge({
    CANAI_DATA_DIR: foreignDir,
    PORT: String(foreign404.port),
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  await fs.writeFile(path.join(foreignDir, 'runtime-control.json'), JSON.stringify({ port: canaiMain.port }))
  bridge1.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  const initRes1 = await bridge1.next()
  assert.equal(initRes1.id, 1)
  assert.equal((initRes1.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'canai-main')
  await bridge1.close()

  // Case 2: foreign server returning 405 occupies old port while runtime-control.json moves to server B
  const switchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-foreign-405-'))
  t.after(async () => {
    await fs.rm(switchDir, { recursive: true, force: true })
  })
  let serveForeign405 = false
  const serverAOr405 = await startMock((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (serveForeign405) {
        res.statusCode = 405
        res.end('Method Not Allowed')
        return
      }
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
      if (body.method === 'notifications/initialized') {
        res.statusCode = 202
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Mcp-Session-Id', 'sid-a-405')
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'server-a', version: '1' } },
      }))
    })
  })
  const serverB = await startMock((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.statusCode = 204
        res.end()
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
      if (body.method === 'notifications/initialized') {
        res.statusCode = 202
        res.end()
        return
      }
      if (body.method === 'initialize') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Mcp-Session-Id', 'sid-b-405')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'server-b', version: '1' } },
        }))
        return
      }
      assert.equal(req.headers['mcp-session-id'], 'sid-b-405')
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: 'switched-from-405' }] },
      }))
    })
  })
  await fs.writeFile(path.join(switchDir, 'runtime-control.json'), JSON.stringify({ port: serverAOr405.port }))
  const bridge2 = spawnBridge({ CANAI_DATA_DIR: switchDir })
  bridge2.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  assert.equal((await bridge2.next()).id, 1)

  serveForeign405 = true
  await fs.writeFile(path.join(switchDir, 'runtime-control.json'), JSON.stringify({ port: serverB.port }))
  bridge2.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'canvas_status', arguments: {} } })}\n`)
  const switchedRes = await bridge2.next()
  assert.equal(switchedRes.id, 2)
  assert.equal((switchedRes.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text, 'switched-from-405')
  await bridge2.close()

  // Case 3: runtime-control.json absent, PORT returns HTML 404 -> fallback probe finds live CanAI port
  const probeEmptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-probe-'))
  t.after(async () => {
    await fs.rm(probeEmptyDir, { recursive: true, force: true })
  })
  const bridge3 = spawnBridge({
    CANAI_DATA_DIR: probeEmptyDir,
    PORT: String(foreign404.port),
    CANAI_MCP_PROBE_PORTS: `${foreign404.port},${canaiMain.port}`,
  })
  bridge3.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  const probeInit = await bridge3.next()
  assert.equal(probeInit.id, 1)
  assert.equal((probeInit.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'canai-main')
  await bridge3.close()
})

test('stdio bridge bypasses proxy env vars, fails fast on hanging initialize, and isolates fallback probe by CANAI_DATA_DIR', async (t) => {
  const spawnBridge = (args: string[], env: Record<string, string | undefined>) => {
    const child = spawn(process.execPath, [bridgePath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    })
    t.after(() => {
      if (!child.killed) child.kill()
    })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const outLines: string[] = []
    const waiters: Array<() => void> = []
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      outLines.push(line)
      while (waiters.length > 0) waiters.shift()!()
    })
    const next = async (timeoutMs = 5000): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs
      while (outLines.length === 0) {
        const rem = deadline - Date.now()
        if (rem <= 0) throw new Error(`Timed out waiting for stdio bridge output; stderr=${stderr}`)
        await Promise.race([
          new Promise<void>((resolve) => waiters.push(resolve)),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), rem)),
        ])
      }
      return JSON.parse(outLines.shift()!) as Record<string, unknown>
    }
    const close = async () => {
      child.stdin.end()
      const code = await new Promise<number | null>((resolve) => child.once('exit', resolve))
      rl.close()
      assert.equal(code, 0, `Expected exit 0, stderr=${stderr}`)
      return stderr
    }
    return { child, next, close }
  }

  const startMockCanai = async (serverName: string, reportedDataDir: string) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c as Buffer))
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.statusCode = 204
          res.end()
          return
        }
        if (req.method === 'GET' && req.url === '/api/status') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ falConfigured: true, mockMode: false }))
          return
        }
        if (req.method === 'GET' && req.url === '/api/mcp/status') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ enabled: true, dataDir: reportedDataDir }))
          return
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method?: string }
        if (body.method === 'notifications/initialized') {
          res.statusCode = 202
          res.end()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Mcp-Session-Id', `sid-${serverName}`)
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: serverName, version: '1' } },
        }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    t.after(async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    return { server, port: addr.port }
  }

  // 1. Direct loopback HTTP ignores HTTP_PROXY/HTTPS_PROXY + NODE_USE_ENV_PROXY=1
  const dir1 = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-direct-'))
  t.after(async () => {
    await fs.rm(dir1, { recursive: true, force: true })
  })
  const live1 = await startMockCanai('canai-direct', dir1)
  const bridgeProxy = spawnBridge(['--url', `http://127.0.0.1:${live1.port}/mcp`], {
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '',
    NODE_USE_ENV_PROXY: '1',
  })
  bridgeProxy.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  const directInit = await bridgeProxy.next()
  assert.equal(directInit.id, 0)
  assert.equal((directInit.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'canai-direct')
  const proxyStderr = await bridgeProxy.close()
  const nonBootstrapStderr = proxyStderr
    .replace(/^\(node:\d+\) \[UNDICI-EHPA\][\s\S]*?where the warning was created\)\r?\n?/gmu, '')
    .trim()
  assert.equal(nonBootstrapStderr, '')

  // 2. Hanging stale port fails fast on initialize and recovers onto live port
  const hangSockets = new Set<net.Socket>()
  const hangServer = net.createServer((socket) => {
    hangSockets.add(socket)
    socket.on('close', () => hangSockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    hangServer.once('error', reject)
    hangServer.listen(0, '127.0.0.1', resolve)
  })
  const hangAddr = hangServer.address()
  assert.ok(hangAddr && typeof hangAddr !== 'string')
  t.after(async () => {
    for (const s of hangSockets) s.destroy()
    await new Promise<void>((resolve) => hangServer.close(() => resolve()))
  })

  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-hang-'))
  t.after(async () => {
    await fs.rm(dir2, { recursive: true, force: true })
  })
  const live2 = await startMockCanai('canai-fast-recover', dir2)
  await fs.writeFile(path.join(dir2, 'runtime-control.json'), JSON.stringify({ port: hangAddr.port }))
  const startedAt = Date.now()
  const bridgeHang = spawnBridge([], {
    CANAI_DATA_DIR: dir2,
    CANAI_MCP_INIT_TIMEOUT_MS: '200',
    CANAI_MCP_PROBE_PORTS: `${hangAddr.port},${live2.port}`,
  })
  bridgeHang.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  const hangRecovered = await bridgeHang.next(3000)
  assert.ok(Date.now() - startedAt < 3000)
  assert.equal(hangRecovered.id, 1)
  assert.equal((hangRecovered.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'canai-fast-recover')
  await bridgeHang.close()

  // 3. Fallback probe matches CANAI_DATA_DIR and skips foreign CanAI instances
  const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-other-'))
  const myDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-mine-'))
  const deadPortServer = net.createServer()
  await new Promise<void>((resolve, reject) => {
    deadPortServer.once('error', reject)
    deadPortServer.listen(0, '127.0.0.1', resolve)
  })
  const deadAddr = deadPortServer.address()
  assert.ok(deadAddr && typeof deadAddr !== 'string')
  await new Promise<void>((resolve) => deadPortServer.close(() => resolve()))
  t.after(async () => {
    await Promise.all([
      fs.rm(otherDir, { recursive: true, force: true }),
      fs.rm(myDir, { recursive: true, force: true }),
    ])
  })

  const otherMock = await startMockCanai('other-canai', otherDir)
  const myMock = await startMockCanai('my-canai', myDir)
  await fs.writeFile(path.join(myDir, 'runtime-control.json'), JSON.stringify({ port: deadAddr.port }))
  const bridgeIsolated = spawnBridge([], {
    CANAI_DATA_DIR: myDir,
    CANAI_MCP_PROBE_PORTS: `${otherMock.port},${myMock.port}`,
  })
  bridgeIsolated.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
  const isolatedInit = await bridgeIsolated.next()
  assert.equal(isolatedInit.id, 1)
  assert.equal((isolatedInit.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'my-canai')
  await bridgeIsolated.close()
})

test.after(async () => {
  if (prevDataDir === undefined) delete process.env.CANAI_DATA_DIR
  else process.env.CANAI_DATA_DIR = prevDataDir
  if (prevEnvFile === undefined) delete process.env.CANAI_ENV_FILE
  else process.env.CANAI_ENV_FILE = prevEnvFile
  if (prevMock === undefined) delete process.env.CANAI_MOCK
  else process.env.CANAI_MOCK = prevMock
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
})
