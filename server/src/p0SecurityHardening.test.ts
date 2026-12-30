import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'
import { ensureMcpAuthToken, verifyMcpBearerHeader } from './mcp/authToken.js'
import { createMcpHttpService } from './mcp/httpRouter.js'
import { createRemoteApp } from './remoteApp.js'
import { createSettingsRoutes } from './routesSettings.js'
import { config } from './config.js'
import { saveSettings } from './settings.js'

async function startServer(app: express.Express): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  assert(address && typeof address === 'object')
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

test('remoteApp rejects unauthenticated API bodies before parsing and caps login payload at 16kb', async () => {
  const app = createRemoteApp()
  const srv = await startServer(app)
  try {
    const bigPayload = JSON.stringify({ pin: '1'.repeat(32_000) })
    const loginRes = await fetch(`${srv.url}/api/remote/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigPayload,
    })
    assert.equal(loginRes.status, 413)

    const unauthRes = await fetch(`${srv.url}/api/project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ huge: 'x'.repeat(20_000) }),
    })
    assert.equal(unauthRes.status, 401)
  } finally {
    await srv.close()
  }
})

test('MCP HTTP router enforces Bearer auth token when configured', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-auth-'))
  const originalSettingsFile = config.settingsFile
  const originalConfig = config as { settingsFile: string }
  const settingsPath = path.join(tmpDir, 'settings.json')
  originalConfig.settingsFile = settingsPath
  await saveSettings({
    externalEditorPath: null,
    optimiseLargeImages: false,
    confirmCostAboveUsd: 1,
    assistantModelId: 'gemini',
    assistantSystemPrompt: '',
    shareLanAccess: false,
    faceThreshold: 0.36,
    extractorCookiesMode: 'none',
    extractorCookiesFile: null,
    tabletDailyGenerationLimit: 0,
    tabletApproveDailyLimit: 0,
    mcpEnabled: true,
    mcpAllowGeneration: false,
  })
  const tokenPath = path.join(tmpDir, 'mcp-token')
  const token = await ensureMcpAuthToken(tokenPath)
  assert.equal(verifyMcpBearerHeader(`Bearer ${token}`, token), true)
  assert.equal(verifyMcpBearerHeader(`Bearer wrong-token`, token), false)
  assert.equal(verifyMcpBearerHeader(undefined, token), false)

  const mcp = createMcpHttpService({
    mediaImportManager: {} as never,
    voiceNoteService: {} as never,
    isShuttingDown: () => false,
    authToken: token,
    port: () => 0,
  })
  const app = express()
  app.use('/mcp', mcp.mcpRouter)
  const srv = await startServer(app)
  try {
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    })
    const missing = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: initBody,
    })
    assert.equal(missing.status, 401)

    const wrong = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' },
      body: initBody,
    })
    assert.equal(wrong.status, 401)

    const ok = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: initBody,
    })
    assert.equal(ok.status, 200)
  } finally {
    mcp.closeAllSse()
    await srv.close()
    originalConfig.settingsFile = originalSettingsFile
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('POST /api/settings partial update preserves externalEditorPath when omitted', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-settings-partial-'))
  const originalConfig = config as { settingsFile: string }
  const originalSettingsFile = config.settingsFile
  originalConfig.settingsFile = path.join(tmpDir, 'settings.json')
  try {
    await saveSettings({
      externalEditorPath: 'C:\\Tools\\Editor.exe',
      optimiseLargeImages: false,
      confirmCostAboveUsd: 1,
      assistantModelId: 'gemini',
      assistantSystemPrompt: '',
      shareLanAccess: false,
      faceThreshold: 0.36,
      extractorCookiesMode: 'none',
      extractorCookiesFile: null,
      tabletDailyGenerationLimit: 0,
      tabletApproveDailyLimit: 0,
      mcpEnabled: true,
      mcpAllowGeneration: false,
    })
    const app = express()
    app.use(express.json())
    app.use('/api', createSettingsRoutes())
    const srv = await startServer(app)
    try {
      const postRes = await fetch(`${srv.url}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmCostAboveUsd: 2.5 }),
      })
      assert.equal(postRes.status, 200)

      const getRes = await fetch(`${srv.url}/api/settings`)
      assert.equal(getRes.status, 200)
      const body = await getRes.json() as { externalEditorPath: string | null; confirmCostAboveUsd: number }
      assert.equal(body.externalEditorPath, 'C:\\Tools\\Editor.exe')
      assert.equal(body.confirmCostAboveUsd, 2.5)
    } finally {
      await srv.close()
    }
  } finally {
    originalConfig.settingsFile = originalSettingsFile
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
