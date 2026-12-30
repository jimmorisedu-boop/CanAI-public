import assert from 'node:assert/strict'
import http from 'node:http'
import test, { type TestContext } from 'node:test'
import express from 'express'
import { safeServerError } from './apiError.js'
import { compileBodyValidator } from './requestValidation.js'
import { createSettingsRoutes } from './routesSettings.js'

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

test('safeServerError hides raw internal paths and returns structured error code', async (t) => {
  t.mock.method(console, 'log', () => {})
  const app = express()
  app.get('/boom', (_req, res) => {
    safeServerError(res, new Error("ENOENT: no such file or directory, open 'C:\\secret\\token'"), 'Could not complete operation', 'OP_FAILED', 'test')
  })
  const baseUrl = await serveApp(t, app)
  const response = await fetch(`${baseUrl}/boom`)
  assert.equal(response.status, 500)
  const body = await response.json() as { error?: string; code?: string }
  assert.equal(body.error, 'Could not complete operation')
  assert.equal(body.code, 'OP_FAILED')
  assert.equal(JSON.stringify(body).includes('secret'), false)
})

test('compileBodyValidator accepts valid objects and rejects arrays or wrong primitive types', () => {
  const validate = compileBodyValidator({
    type: 'object',
    properties: {
      name: { type: 'string' },
      limit: { type: 'integer' },
    },
    required: ['name'],
  })
  assert.deepEqual(validate({ name: 'Demo', limit: 5 }), { ok: true })
  assert.equal(validate(['not', 'an', 'object']).ok, false)
  assert.equal(validate({ name: 123 }).ok, false)
  assert.equal(validate({}).ok, false)
})

test('POST /api/settings rejects array and primitive JSON bodies with 400 INVALID_BODY', async (t) => {
  const app = express()
  app.use(express.json({ strict: false }))
  app.use('/api', createSettingsRoutes())
  const baseUrl = await serveApp(t, app)

  for (const payload of ['[]', '"hello"', '42', 'null']) {
    const response = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    })
    assert.equal(response.status, 400, `payload ${payload} should return 400`)
    const body = await response.json() as { error?: string; code?: string }
    assert.equal(body.code, 'INVALID_BODY')
    assert.equal(body.error, 'Invalid settings format')
  }
})
