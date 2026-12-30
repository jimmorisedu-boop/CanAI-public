import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ortRuntime } from '../viteOrt'

const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wasmName = 'ort-wasm-simd-threaded.wasm'
const hashedWasm = 'assets/ort-wasm-simd-threaded-abc123.wasm'

test('ORT runtime keeps one stable wasm and removes Vite duplicate', () => {
  const plugin = ortRuntime()
  plugin.configResolved?.({ root: clientRoot, base: '/' } as never)

  const bundle = {
    [hashedWasm]: {
      type: 'asset' as const,
      fileName: hashedWasm,
      name: wasmName,
      source: Buffer.from('duplicate'),
    },
    'assets/other-model-abc123.wasm': {
      type: 'asset' as const,
      fileName: 'assets/other-model-abc123.wasm',
      name: 'other-model.wasm',
      source: Buffer.from('keep'),
    },
    'assets/runtime.js': {
      type: 'chunk' as const,
      fileName: 'assets/runtime.js',
      code: `const wasm = new URL("/assets/ort-wasm-simd-threaded-abc123.wasm", import.meta.url).href`,
    },
  }
  const emitted: Array<{ fileName: string; source: Uint8Array | string }> = []

  plugin.generateBundle?.call({
    emitFile: (asset: { fileName: string; source: Uint8Array | string }) => { emitted.push(asset) },
  } as never, {}, bundle as never)

  assert.equal(hashedWasm in bundle, false)
  assert.equal('assets/other-model-abc123.wasm' in bundle, true)
  assert.doesNotMatch(bundle['assets/runtime.js'].code, /\/assets\/ort-wasm-simd-threaded-/u)
  assert.match(bundle['assets/runtime.js'].code, /\/ort\/ort-wasm-simd-threaded\.wasm/u)
  const wasm = emitted.find((asset) => asset.fileName === `ort/${wasmName}`)
  assert.ok(wasm)
  assert.ok(wasm.source instanceof Buffer)
  assert.ok(wasm.source.byteLength > 1_000_000)
  assert.ok(emitted.some((asset) => asset.fileName === 'ort/ort-wasm-simd-threaded.mjs'))
})

test('LAN tablet reuses desktop runtime while cloud output keeps its own files', (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'canai-ort-output-'))
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))

  const lanRoot = path.join(temporary, 'lan')
  const lanTabletOrt = path.join(lanRoot, 'dist', 'tablet', 'ort')
  fs.mkdirSync(lanTabletOrt, { recursive: true })
  fs.writeFileSync(path.join(lanTabletOrt, wasmName), 'synthetic wasm')
  fs.writeFileSync(path.join(lanTabletOrt, 'ort-wasm-simd-threaded.mjs'), 'synthetic runtime')
  const lanPlugin = ortRuntime({ shareWithRoot: true })
  lanPlugin.configResolved?.({ root: lanRoot, base: '/' } as never)
  lanPlugin.writeBundle?.call({} as never, { dir: path.join(lanRoot, 'dist', 'tablet') } as never)
  assert.equal(fs.existsSync(path.join(lanTabletOrt, wasmName)), false)
  assert.equal(fs.readFileSync(path.join(lanRoot, 'dist', 'ort', wasmName), 'utf8'), 'synthetic wasm')
  assert.equal(fs.readFileSync(path.join(lanRoot, 'dist', 'ort', 'ort-wasm-simd-threaded.mjs'), 'utf8'), 'synthetic runtime')

  const cloudRoot = path.join(temporary, 'cloud')
  const cloudOrt = path.join(cloudRoot, 'dist-tablet-cloud', 'ort')
  fs.mkdirSync(cloudOrt, { recursive: true })
  fs.writeFileSync(path.join(cloudOrt, wasmName), 'cloud wasm')
  const cloudPlugin = ortRuntime()
  cloudPlugin.configResolved?.({ root: clientRoot, base: '/tablet/' } as never)
  const cloudChunk = {
    type: 'chunk' as const,
    fileName: 'assets/runtime.js',
    code: `const wasm = new URL("/tablet/assets/ort-wasm-simd-threaded-cloud123.wasm", import.meta.url).href`,
  }
  const cloudBundle = { 'assets/runtime.js': cloudChunk }
  const cloudEmitted: Array<{ fileName: string; source: Uint8Array | string }> = []
  cloudPlugin.generateBundle?.call({
    emitFile: (asset: { fileName: string; source: Uint8Array | string }) => { cloudEmitted.push(asset) },
  } as never, {}, cloudBundle as never)
  assert.doesNotMatch(cloudChunk.code, /\/tablet\/assets\/ort-wasm-simd-threaded-/u)
  assert.match(cloudChunk.code, /\/tablet\/ort\/ort-wasm-simd-threaded\.wasm/u)
  assert.ok(cloudEmitted.some((asset) => asset.fileName === `ort/${wasmName}`))
  cloudPlugin.writeBundle?.call({} as never, { dir: path.join(cloudRoot, 'dist-tablet-cloud') } as never)
  assert.equal(fs.readFileSync(path.join(cloudOrt, wasmName), 'utf8'), 'cloud wasm')
})
