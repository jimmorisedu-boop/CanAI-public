import assert from 'node:assert/strict'
import test from 'node:test'
import { isAllowedLocalOrigin } from './localOrigin.js'

test('allows loopback server origin and Vite dev ports when dev origins are enabled', () => {
  assert.equal(isAllowedLocalOrigin('http://127.0.0.1:8790', 8790, false), true)
  assert.equal(isAllowedLocalOrigin('http://localhost:8790', 8790, false), true)
  assert.equal(isAllowedLocalOrigin('http://[::1]:8790', 8790, false), true)

  assert.equal(isAllowedLocalOrigin('http://127.0.0.1:5173', 8790, true), true)
  assert.equal(isAllowedLocalOrigin('http://localhost:5174', 8790, true), true)
  assert.equal(isAllowedLocalOrigin('http://127.0.0.1:5173', 8790, false), false)
})

test('rejects non-loopback hosts, HTTPS schemes, invalid URLs, and arbitrary ports', () => {
  assert.equal(isAllowedLocalOrigin('https://127.0.0.1:5173', 8790, true), false)
  assert.equal(isAllowedLocalOrigin('http://192.168.1.5:5173', 8790, true), false)
  assert.equal(isAllowedLocalOrigin('http://evil.example:8790', 8790, true), false)
  assert.equal(isAllowedLocalOrigin('http://127.0.0.1:9999', 8790, true), false)
  assert.equal(isAllowedLocalOrigin('not-a-url', 8790, true), false)
})
