import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { ortAssetBase } from './ortAssetBase'

test('ORT URL follows the Vite base path for local and cloud tablet pages', () => {
  assert.equal(ortAssetBase('/'), '/ort/')
  assert.equal(ortAssetBase('/tablet/'), '/tablet/ort/')
  assert.equal(ortAssetBase('/tablet'), '/tablet/ort/')
})

test('runtime and health probe use the configured Vite base path', () => {
  const runtime = readFileSync(new URL('./faceSimilarity.ts', import.meta.url), 'utf8')
  const healthProbe = readFileSync(new URL('./FaceSimilarityChip.tsx', import.meta.url), 'utf8')
  assert.match(runtime, /ort\.env\.wasm\.wasmPaths\s*=\s*ortAssetBase\(import\.meta\.env\?\.BASE_URL\s*\?\?\s*['"]\/['"]\)/u)
  assert.match(healthProbe, /fetch\(`\$\{ortAssetBase\(import\.meta\.env\?\.BASE_URL\s*\?\?\s*['"]\/['"]\)\}ort-wasm-simd-threaded\.wasm`/u)
})
