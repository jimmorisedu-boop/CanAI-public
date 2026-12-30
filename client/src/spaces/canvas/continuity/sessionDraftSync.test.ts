// @ts-expect-error Тест запускается через tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import test from 'node:test'
import { api } from '../../../api'
import type { SessionDraft } from '../../../types'
import {
  flushSessionDraft,
  resetSessionDraftMemory,
  scheduleSessionDraftSave,
} from './sessionDraftSync'

test('смена доски не теряет черновик, который cleanup уже поставил на flush', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalSave = api.saveSessionDraft
  const calls: Array<{ projectId: string; draft: SessionDraft }> = []
  const draft: SessionDraft = { prompt: 'старый промпт', kind: 'image' }

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
  })
  api.saveSessionDraft = async (projectId, savedDraft) => {
    calls.push({ projectId, draft: savedDraft })
    return { ok: true, draft: savedDraft }
  }

  try {
    resetSessionDraftMemory()
    scheduleSessionDraftSave('old-board', draft, 'local')
    // Точная последовательность двух React effects при смене projectId:
    // cleanup очередит flush, следующий effect сразу очищает память новой доски.
    const flushing = flushSessionDraft()
    resetSessionDraftMemory()
    await flushing
    assert.deepEqual(calls, [{ projectId: 'old-board', draft }])
  } finally {
    api.saveSessionDraft = originalSave
    resetSessionDraftMemory()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('смена формата сразу сохраняет последний черновик вместе с референсами до закрытия вкладки', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalSave = api.saveSessionDraft
  const calls: SessionDraft[] = []
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis),
  } })
  api.saveSessionDraft = async (_project, draft) => { calls.push(draft); return { ok: true } }
  try {
    resetSessionDraftMemory()
    for (const name of ['aspect_ratio', 'aspect']) {
      const old: SessionDraft = { kind: 'video', prompt: 'Бег → магазин', params: { [name]: 'auto' } }
      const latest: SessionDraft = { ...old, params: { [name]: '16:9', duration: '5', generate_audio: false },
        manualRefs: [{ id: 'run', kind: 'image', src: '/media/run.png' }, { id: 'mall', kind: 'image', src: '/media/mall.png' }] }
      scheduleSessionDraftSave('aktibio', old, 'local', old)
      scheduleSessionDraftSave('aktibio', latest, 'local', old)
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.deepEqual(calls.splice(0), [latest])
    }
    const imageBase: SessionDraft = { kind: 'image', modelId: 'flux', prompt: 'hero' }
    const videoNext: SessionDraft = { kind: 'video', modelId: 'seedance-2', prompt: 'hero', params: { duration: '10' } }
    scheduleSessionDraftSave('aktibio', videoNext, 'local', imageBase)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(calls.splice(0), [videoNext])
  } finally {
    api.saveSessionDraft = originalSave
    resetSessionDraftMemory()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('первый черновик со звуком (без previous) сохраняется сразу без ожидания debounce', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalSave = api.saveSessionDraft
  const calls: SessionDraft[] = []
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    setTimeout: () => { throw new Error('debounce timer should not be used for initial audio draft') },
    clearTimeout: () => undefined,
  } })
  api.saveSessionDraft = async (_project, draft) => { calls.push(draft); return { ok: true } }
  try {
    resetSessionDraftMemory()
    const audioDraft: SessionDraft = { kind: 'audio', prompt: 'SFX test', selection: ['vid-1'] }
    scheduleSessionDraftSave('audio-board', audioDraft, 'local', null)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(calls, [audioDraft])
  } finally {
    api.saveSessionDraft = originalSave
    resetSessionDraftMemory()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
