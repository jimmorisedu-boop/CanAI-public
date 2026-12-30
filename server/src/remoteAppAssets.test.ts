import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const sourceUrl = new URL('./remoteApp.ts', import.meta.url)

test('LAN tablet serves shared ORT assets and keeps the legacy fallback', async () => {
  const source = await readFile(sourceUrl, 'utf8')
  const sharedMount = "app.use('/ort', express.static(path.join(CLIENT_DIST, 'ort')"
  const legacyMount = "app.use('/ort', express.static(path.join(TABLET_DIST, 'ort')"

  assert.ok(source.includes(sharedMount), 'shared client/dist/ort mount is required')
  assert.ok(source.includes(legacyMount), 'legacy tablet/ort mount must remain')
  assert.ok(source.indexOf(sharedMount) < source.indexOf(legacyMount), 'shared assets must be checked first')
  assert.match(source, /app\.get\('\/tablet\.webmanifest',[\s\S]*?sendFile\(path\.join\(TABLET_DIST, 'tablet\.webmanifest'\)\)/u)
  assert.ok(source.indexOf("app.get(['/favicon.svg']") < source.indexOf("app.get('*'"), 'explicit assets must precede the SPA fallback')
})
