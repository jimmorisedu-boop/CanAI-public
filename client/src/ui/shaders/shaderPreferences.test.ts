import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_SHADER_PREFERENCES,
  festivePalette,
  getShaderPreferences,
  parseShaderPreferences,
  resetShaderPreferencesForTest,
  shouldRenderShaders,
  subscribeShaderPreferences,
  surfaceOpacity,
  toggleShaderPreferences,
} from './shaderPreferences'

test('parseShaderPreferences returns defaults for missing or malformed storage', () => {
  assert.deepEqual(parseShaderPreferences(null), DEFAULT_SHADER_PREFERENCES)
  assert.deepEqual(parseShaderPreferences('not-json'), DEFAULT_SHADER_PREFERENCES)
  assert.deepEqual(
    parseShaderPreferences(JSON.stringify({ enabled: 'nope' })),
    { enabled: true },
  )
  assert.deepEqual(
    parseShaderPreferences(JSON.stringify({ enabled: false })),
    { enabled: false },
  )
})

test('toggleShaderPreferences flips state and notifies subscribers', () => {
  resetShaderPreferencesForTest()
  let calls = 0
  const unsubscribe = subscribeShaderPreferences(() => {
    calls += 1
  })
  try {
    assert.deepEqual(getShaderPreferences(), { enabled: true })
    toggleShaderPreferences()
    assert.equal(calls, 1)
    assert.deepEqual(getShaderPreferences(), { enabled: false })
    toggleShaderPreferences()
    assert.equal(calls, 2)
    assert.deepEqual(getShaderPreferences(), { enabled: true })
  } finally {
    unsubscribe()
    resetShaderPreferencesForTest()
  }
})

test('shouldRenderShaders requires master flag, enabled flag, WebGPU, and no reduced motion', () => {
  assert.equal(shouldRenderShaders({ enabled: true }, { webGpu: true, reducedMotion: false }, true), true)
  assert.equal(shouldRenderShaders({ enabled: true }, { webGpu: true, reducedMotion: false }, false), false)
  assert.equal(shouldRenderShaders({ enabled: false }, { webGpu: true, reducedMotion: false }, true), false)
  assert.equal(shouldRenderShaders({ enabled: true }, { webGpu: false, reducedMotion: false }, true), false)
  assert.equal(shouldRenderShaders({ enabled: true }, { webGpu: true, reducedMotion: true }, true), false)
})

test('festivePalette returns distinct valid hex palettes for dark and light', () => {
  const dark = festivePalette('dark')
  const light = festivePalette('light')
  assert.notEqual(dark.night, light.night)
  assert.notEqual(dark.gold, light.gold)
  for (const palette of [dark, light]) {
    for (const color of Object.values(palette)) {
      assert.match(color, /^#[0-9a-f]{6}$/i)
    }
  }
})

test('surfaceOpacity stays within [0.05, 0.95] and intensifies when active', () => {
  for (const surface of ['gallery', 'canvas', 'prompt-accent', 'loading'] as const) {
    for (const theme of ['dark', 'light'] as const) {
      const calm = surfaceOpacity(surface, theme, false)
      const active = surfaceOpacity(surface, theme, true)
      assert.ok(calm >= 0.05 && calm <= 0.95)
      assert.ok(active >= calm && active <= 0.95)
    }
  }
  assert.ok(surfaceOpacity('canvas', 'dark', true) > surfaceOpacity('canvas', 'dark', false))
  assert.ok(surfaceOpacity('prompt-accent', 'dark', true) > surfaceOpacity('prompt-accent', 'dark', false))
})
