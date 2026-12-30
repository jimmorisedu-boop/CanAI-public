import assert from 'node:assert/strict'
import http from 'node:http'
import test, { type TestContext } from 'node:test'
import express from 'express'
import { retryJournalFileOperation } from './atomicFileOperation.js'
import { registerCanvasDeliveryListener } from './projectRoutes.js'
import { assistantRouter } from './assistantRoutes.js'
import { workflowRouter } from './workflowRoutes.js'
import { createMediaToolsRouter } from './mediaToolsRoutes.js'
import { createSystemRoutes } from './routesSystem.js'

async function serveApp(t: TestContext, app: express.Express): Promise<string> {
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

test('retryJournalFileOperation retries transient EBUSY locks and succeeds', async () => {
  let attempts = 0
  await retryJournalFileOperation(async () => {
    attempts += 1
    if (attempts < 3) {
      const error = new Error('busy') as NodeJS.ErrnoException
      error.code = 'EBUSY'
      throw error
    }
  })
  assert.equal(attempts, 3)
})

test('registerCanvasDeliveryListener registers and unregisters listeners without agents runtime', () => {
  const unregister = registerCanvasDeliveryListener(async () => {})
  assert.equal(typeof unregister, 'function')
  unregister()
})

test('Ajv2020 requireObjectBody rejects non-object JSON bodies across active write routes', async (t) => {
  const app = express()
  app.use(express.json({ strict: false }))
  app.use('/api', assistantRouter)
  app.use('/api', workflowRouter)
  app.use('/api', createMediaToolsRouter({
    locate: async () => {},
    getState: () => ({ state: 'missing' }),
    download: async () => '',
  } as any))
  app.use('/api', createSystemRoutes({
    getLifecycle: () => null,
    getLifecycleShutdown: () => null,
    getDesktopUpdates: () => null,
  }))
  const baseUrl = await serveApp(t, app)

  const endpoints = [
    ['POST', '/api/assistants'],
    ['POST', '/api/assistants/import'],
    ['POST', '/api/assistants/active'],
    ['POST', '/api/workflow-draft'],
    ['POST', '/api/macros'],
    ['POST', '/api/macros/order'],
    ['POST', '/api/media/mux-audio'],
    ['POST', '/api/media/extract-audio'],
    ['POST', '/api/media/probe-video'],
    ['POST', '/api/desktop-updates/prepare'],
    ['POST', '/api/desktop-updates/apply'],
    ['PATCH', '/api/onboarding'],
  ] as const

  for (const [method, url] of endpoints) {
    for (const payload of ['[]', '42']) {
      const response = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: payload,
      })
      assert.equal(response.status, 400, `${method} ${url} with ${payload} should return 400`)
      const body = await response.json() as { code?: string }
      assert.equal(body.code, 'INVALID_BODY', `${method} ${url} with ${payload} should return INVALID_BODY`)
    }
  }
})
