import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LanguageProvider } from '../i18n/context.js'
import { CanvasStore } from '../spaces/canvas/konva/canvasStore'
import type { CatalogModel } from '../types'
import {
  copyTabletText,
  runTabletGenerationAction,
  runTabletInspectAction,
  TabletAssistantMessage,
} from './TabletAssistant'

const MODELS: CatalogModel[] = [
  {
    id: 'img-fast',
    name: 'Fast Image',
    kind: 'image',
    refs: true,
    params: [{ name: 'aspect_ratio', label: 'Aspect ratio', widget: 'select', options: [{ label: '16:9', value: '16:9' }] }],
  },
]

function renderNode(node: React.ReactElement): string {
  return renderToStaticMarkup(<LanguageProvider>{node}</LanguageProvider>)
}

test('copyTabletText reports error notification when copy returns false', async () => {
  const events: Array<{ kind: string; message: string }> = []
  const okFalse = await copyTabletText('hello', 'Copied', 'Could not copy', {
    copy: async () => false,
    report: (notice) => { events.push({ kind: notice.kind ?? 'info', message: notice.message }) },
  })
  assert.equal(okFalse, false)
  assert.deepEqual(events, [{ kind: 'error', message: 'Could not copy' }])

  events.length = 0
  const okTrue = await copyTabletText('hello', 'Copied', 'Could not copy', {
    copy: async () => true,
    report: (notice) => { events.push({ kind: notice.kind ?? 'info', message: notice.message }) },
  })
  assert.equal(okTrue, true)
  assert.deepEqual(events, [{ kind: 'success', message: 'Copied' }])
})

test('TabletAssistantMessage renders prepare-generation, inspect-board, and reply actions in act mode', () => {
  const store = new CanvasStore()
  const html = renderNode(
    <TabletAssistantMessage
      projectId="p1"
      models={MODELS}
      store={store}
      fallbackRefs={[]}
      onUsePrompt={() => {}}
      onRetry={() => {}}
      message={{
        id: 'm-act',
        role: 'assistant',
        text: '',
        reply: 'Here is a prepared shot.',
        status: 'done',
        createdAt: 100,
        assistantMode: 'act',
        actions: [
          {
            kind: 'prepare-generation',
            title: 'Studio Hero Shot',
            mediaKind: 'image',
            prompt: 'Clean daylight hero bottle on stone table',
            aspectRatio: '16:9',
            references: [],
          },
          {
            kind: 'inspect-board',
            title: 'Inspect bottle card',
            question: 'What color is the bottle label?',
            references: [],
          },
          {
            kind: 'reply',
            title: 'Adjust angle',
            text: 'Try a lower camera angle',
            mode: 'draft',
          },
        ],
      }}
    />,
  )
  assert.match(html, /Studio Hero Shot/u)
  assert.match(html, /Clean daylight hero bottle on stone table/u)
  assert.match(html, />Use prompt</u)
  assert.match(html, />Inspect bottle card</u)
  assert.match(html, />Adjust angle</u)
  assert.doesNotMatch(html, />To prompt</u)
})

test('TabletAssistantMessage renders streamingReply, progressSteps, truncated, cancelled, and error retry controls', () => {
  const store = new CanvasStore()

  const workingHtml = renderNode(
    <TabletAssistantMessage
      projectId="p1"
      models={MODELS}
      store={store}
      fallbackRefs={[]}
      onUsePrompt={() => {}}
      onRetry={() => {}}
      message={{
        id: 'm-work',
        role: 'assistant',
        text: '',
        status: 'running',
        progressText: 'Writing response…',
        streamingReply: 'Drafting partial',
        progressSteps: [
          { label: 'Preparing board context…', status: 'done', startedAt: 10 },
          { label: 'Writing response…', status: 'active', startedAt: 20 },
        ],
        createdAt: 100,
      }}
    />,
  )
  assert.match(workingHtml, /Drafting partial/u)
  assert.match(workingHtml, /Preparing board context…/u)
  assert.match(workingHtml, /Writing response…/u)

  const truncatedHtml = renderNode(
    <TabletAssistantMessage
      projectId="p1"
      models={MODELS}
      store={store}
      fallbackRefs={[]}
      onUsePrompt={() => {}}
      onRetry={() => {}}
      message={{
        id: 'm-trunc',
        role: 'assistant',
        text: '',
        reply: 'Partial output',
        status: 'done',
        truncated: true,
        createdAt: 100,
      }}
    />,
  )
  assert.match(truncatedHtml, /response length limit/u)
  assert.match(truncatedHtml, /Retry/u)

  const stoppingHtml = renderNode(
    <TabletAssistantMessage
      projectId="p1"
      models={MODELS}
      store={store}
      fallbackRefs={[]}
      onUsePrompt={() => {}}
      onRetry={() => {}}
      message={{
        id: 'm-stopping',
        role: 'assistant',
        text: '',
        status: 'cancelled',
        error: 'Stopping…',
        progressText: 'Stopping…',
        createdAt: 100,
      }}
    />,
  )
  assert.match(stoppingHtml, /Stopping…/u)
  assert.match(stoppingHtml, /disabled=""/u)

  const cancelledHtml = renderNode(
    <TabletAssistantMessage
      projectId="p1"
      models={MODELS}
      store={store}
      fallbackRefs={[]}
      onUsePrompt={() => {}}
      onRetry={() => {}}
      message={{
        id: 'm-cancelled',
        role: 'assistant',
        text: '',
        status: 'cancelled',
        error: 'Cancelled',
        createdAt: 100,
      }}
    />,
  )
  assert.match(cancelledHtml, /Stopped/u)
  assert.doesNotMatch(cancelledHtml, /disabled=""/u)

  const errorHtml = renderNode(
    <TabletAssistantMessage
      projectId="p1"
      models={MODELS}
      store={store}
      fallbackRefs={[]}
      onUsePrompt={() => {}}
      onRetry={() => {}}
      message={{
        id: 'm-error',
        role: 'assistant',
        text: '',
        status: 'error',
        error: 'Provider timeout',
        createdAt: 100,
      }}
    />,
  )
  assert.match(errorHtml, /Provider timeout/u)
  assert.match(errorHtml, /Retry/u)
})

test('runTabletGenerationAction enforces confirmed original, missing board refs, and avoids fallbackRefs on empty references', () => {
  const store = new CanvasStore()
  const notifications: Array<{ kind: string; message: string }> = []
  const usedCalls: Array<{ prompt: string; refs?: unknown[] }> = []

  // 1. Empty references passes [] instead of unrelated active selection / fallbackRefs
  store.loadDoc({
    version: 1,
    items: [{ id: 'unrelated-item', kind: 'image', src: '/media/unrelated.png', x: 0, y: 0, w: 100, h: 100 }],
    camera: { x: 0, y: 0, scale: 1 },
  })
  store.setSelection(['unrelated-item'])
  const emptyOk = runTabletGenerationAction({
    action: { kind: 'prepare-generation', title: 'Fresh shot', mediaKind: 'image', prompt: 'Clean studio desk', references: [] },
    store,
    onUsePrompt: (prompt, _target, refs) => usedCalls.push({ prompt, refs }),
    t: (k) => k,
    report: (event) => notifications.push(event),
  })
  assert.equal(emptyOk, true)
  assert.equal(usedCalls.length, 1)
  assert.deepEqual(usedCalls[0], { prompt: 'Clean studio desk', refs: [] })

  // 2. Missing board reference notifies error and skips onUsePrompt
  const missingOk = runTabletGenerationAction({
    action: {
      kind: 'prepare-generation',
      title: 'Ref shot',
      mediaKind: 'image',
      prompt: 'Edit card',
      references: [{ source: 'board', itemId: 'deleted-card', role: 'edit', kind: 'image' }],
    },
    store,
    onUsePrompt: (prompt, _target, refs) => usedCalls.push({ prompt, refs }),
    t: (k) => k,
    report: (event) => notifications.push(event),
  })
  assert.equal(missingOk, false)
  assert.equal(usedCalls.length, 1)
  assert.deepEqual(notifications.at(-1), { kind: 'error', message: 'Referenced items are no longer on the board.' })

  // 3. Unconfirmed ambiguous original blocks Use prompt and notifies error
  const ambiguousOk = runTabletGenerationAction({
    action: {
      kind: 'prepare-generation',
      title: 'Product shot',
      mediaKind: 'image',
      prompt: 'Place cup on table',
      references: [],
      original: { status: 'ambiguous', candidates: [] },
    },
    store,
    onUsePrompt: (prompt, _target, refs) => usedCalls.push({ prompt, refs }),
    t: (k) => k,
    report: (event) => notifications.push(event),
  })
  assert.equal(ambiguousOk, false)
  assert.equal(usedCalls.length, 1)
  assert.deepEqual(notifications.at(-1), {
    kind: 'error',
    message: 'A confirmed product original is required before this card can run.',
  })
})

test('TabletAssistantMessage renders Needs approved portrait badge and runTabletInspectAction blocks missing board refs', () => {
  const store = new CanvasStore()
  const html = renderNode(
    <TabletAssistantMessage
      projectId="p1"
      models={MODELS}
      store={store}
      fallbackRefs={[]}
      onUsePrompt={() => {}}
      onRetry={() => {}}
      message={{
        id: 'm-character',
        role: 'assistant',
        text: 'Prepared hero portrait and scene shot.',
        status: 'done',
        createdAt: 100,
        actions: [
          {
            kind: 'prepare-generation',
            title: 'Hero Portrait',
            mediaKind: 'image',
            prompt: 'Close-up studio portrait',
            references: [],
            characterStage: 'portrait',
          },
          {
            kind: 'prepare-generation',
            title: 'Street Shot',
            mediaKind: 'image',
            prompt: 'Hero walking in rain',
            references: [],
            characterStage: 'uses-portrait',
          },
        ],
      }}
    />,
  )
  assert.match(html, /Needs approved portrait/u)

  const notifications: Array<{ kind: string; message: string }> = []
  let sends = 0
  const inspectOk = runTabletInspectAction({
    projectId: 'p1',
    action: {
      kind: 'inspect-board',
      title: 'Inspect ref',
      question: 'Check lighting',
      references: [{ source: 'board', itemId: 'gone-item', role: 'inspect', kind: 'image' }],
    },
    store,
    t: (k) => k,
    report: (event) => notifications.push(event),
    send: async () => { sends += 1 },
  })
  assert.equal(inspectOk, false)
  assert.equal(sends, 0)
  assert.deepEqual(notifications, [{ kind: 'error', message: 'Referenced items are no longer on the board.' }])
})
