import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantShelf } from './AssistantShelf'
import { CanvasStore } from './konva/canvasStore'
import { promptChatStore } from './promptChatStore'
import type { PromptChatMessage } from './promptChatTypes'

function renderReport(id: string, marker: Partial<PromptChatMessage>) {
  const snapshot = promptChatStore.getSnapshot(id)
  snapshot.loadState = 'ready'; snapshot.activeId = 'conversation'
  snapshot.active = { meta: { version: 2, revision: 1, id: 'conversation', projectId: id, title: 'Report', selectedModelId: 'gemini', createdAt: 1, updatedAt: 1, draft: { text: '', attachments: [], selectionStart: 0, selectionEnd: 0 }, activeJobIds: [] }, messages: [{ id: 'report', role: 'assistant', text: '', createdAt: 1, status: 'done', reply: 'Files saved.\n\n```js\nconsole.log("check passed")\n```', prompts: [{ title: 'Files', prompt: 'Files saved, tests passed.' }, { title: 'Checks', prompt: 'Build complete.' }], ...marker }], before: null, contextHealth: 'ready' }
  return renderToStaticMarkup(<AssistantShelf projectId={id} store={new CanvasStore()} models={[]} height={400} onGenerateOnCanvas={async () => []} />)
}
test('saved file reports never expose generation controls, including legacy cached suggestions', () => {
  for (const [index, marker] of [{ workspaceAgent: true }, { agentTaskId: 'durable-task' }, { workspaceTask: { taskId: 'durable-task', state: 'succeeded' } as never }].entries()) {
    const html = renderReport('workspace-report-'+index, marker)
    assert.match(html, /Files saved/u); assert.match(html, /check passed/u)
    assert.equal(/Generate all|Generate on canvas|Prepared 2 variants|Use prompt/u.test(html), false, 'file reports must have no media generation controls')
    assert.match(html, /Copy/u)
  }
})
test('ordinary requested prompts retain their generation controls', () => {
  assert.match(renderReport('ordinary-prompts', {}), /Generate all/u)
})

test('a quoted prompt in a folder answer gets a text transfer without paid controls', () => {
  const html = renderReport('folder-prose-prompt', { workspaceAgent: true,
    reply: 'Подготовил текст.\n\nПромпт: «Вертикальный клип.\nМягкий свет.»\n\nРекомендую проверить длительность.' })
  assert.equal((html.match(/>\s*Use prompt<\/button>/gu) ?? []).length, 1)
  assert.match(html, /Insert into the Prompt tab without generating/u)
  assert.match(html, /<p>Вертикальный клип\.\nМягкий свет\.<\/p>/u)
  assert.match(html, /chat-paragraph">Рекомендую проверить длительность\./u)
  assert.doesNotMatch(html, /Generate all|Generate on canvas|Files saved, tests passed/u)
})

test('multiple explicit prompt blocks have separate transfer controls, never automatic generation', () => {
  const html = renderReport('two-prose-prompts', { prompts: [],
    reply: '```prompt\nFirst image\n```\n\n```prompt\nSecond image\n```' })
  assert.equal((html.match(/Insert into the Prompt tab without generating/gu) ?? []).length, 2)
  assert.doesNotMatch(html, /Generate all|Generate on canvas/u)
})

test('structured prompts are not duplicated by their prose copy', () => {
  const html = renderReport('duplicate-prose-prompt', { prompts: [{ title: 'Portrait', prompt: 'A portrait.' }], reply: 'Prompt: «A portrait.»' })
  assert.equal((html.match(/Insert into the Prompt tab without generating/gu) ?? []).length, 1)
  assert.equal((html.match(/A portrait\./gu) ?? []).length, 1)
})

test('unfinished prose and unrelated code never become prompt-transfer controls', () => {
  for (const [index, marker] of [{ status: 'running', reply: '```prompt\nUnfinished draft\n```' },
    { reply: '```markdown\n# Report\nFiles saved\n```\n\n```js\nconsole.log(1)\n```' }].entries()) {
    const html = renderReport('unfinished-prose-'+index, { ...marker, prompts: [] } as Partial<PromptChatMessage>)
    assert.doesNotMatch(html, /Use prompt/u)
  }
})

test('an explicit validated scenario handoff exposes generation controls beside its file activity', () => {
  const generationTarget = { kind: 'video' as const, modelId: 'scenario-video', params: { duration: 5 } }
  const scenarioGeneration = { version: 1 as const, kind: 'video' as const, generationTarget, prompts: [{ title: 'Scene', prompt: 'A continuous shot from the scenario.' }] }
  const html = renderReport('scenario-generation', { workspaceAgent: true, agentTaskId: 'scenario-task', generationTarget, scenarioGeneration, prompts: scenarioGeneration.prompts })
  assert.match(html, /Generate on canvas/u)
  assert.match(html, /A continuous shot from the scenario/u)
})

test('file reports keep validated reply choices but never render side-effect action cards', () => {
  const html = renderReport('report-replies', {
    workspaceAgent: true,
    workspaceOperations: [{ operationId: 'read', tool: 'workspace.read_text', status: 'done', path: 'brief.md' }],
    actions: [
      { kind: 'reply' as const, title: 'Review remaining files', text: 'Please review the remaining files.', mode: 'send' as const },
      {
        kind: 'prepare-generation' as const,
        title: 'Prepare generation',
        prompt: 'A generated image',
        mediaKind: 'image' as const,
        references: [],
      },
    ],
  })
  assert.match(html, /Review remaining files/u)
  assert.doesNotMatch(html, /Prepare generation/u)
  assert.match(html, /role="group" aria-label="Choose the next step"/u)
  assert.ok(html.indexOf('Review remaining files') < html.indexOf('class="assistant-file-activity"'), 'next replies precede technical details')
  assert.match(html, /role="log" aria-label="Conversation" tabindex="0"/u)
})

test('assistant markdown keeps identifiers, code, bounded emphasis, safe links, and line breaks readable', () => {
  const html = renderReport('markdown-readable', {
    workspaceAgent: true,
    reply: 'Filename prompts_source.md stays plain. Identifier foo__bar_ stays plain.\n\n**Bold** and **bold *nested*** and **bold `a**b` code**.\n\n`a_b**c` stays code; unmatched *marker and **other.\n\n*text \\* still italic*\n\n[Docs](https://example.com/docs) [Unsafe](javascript:alert(1))\nFirst line\nSecond line',
  })
  assert.match(html, /prompts_source\.md stays plain/u)
  assert.doesNotMatch(html, /<em>source<\/em>/u)
  assert.match(html, /<strong>Bold<\/strong>/u)
  assert.match(html, /<strong>bold <em>nested<\/em><\/strong>/u)
  assert.match(html, /<strong>bold <code class="chat-inline-code">a\*\*b<\/code> code<\/strong>/u)
  assert.match(html, /<code class="chat-inline-code">a_b\*\*c<\/code>/u)
  assert.match(html, /\*marker/u)
  assert.doesNotMatch(html, /<em>bar<\/em>/u)
  assert.match(html, /<em>text \* still italic<\/em>/u)
  assert.match(html, /<a href="https:\/\/example\.com\/docs"/u)
  assert.doesNotMatch(html, /href="javascript:/u)
  assert.match(html, /\[Unsafe\]\(javascript:alert\(1\)\)/u)
  assert.match(html, /First line\nSecond line/u)
})

test('a one-letter Russian word starts a paragraph, not an unordered list', () => {
  const html = renderReport('russian-paragraph', { workspaceAgent: true, reply: 'Я подготовил ответ.\n\nВ следующем шаге проверим результат.\n\n- Первый пункт\n• Второй пункт\n* Третий пункт' })
  assert.match(html, /<p class="chat-paragraph">Я подготовил ответ\.<\/p>/u)
  assert.match(html, /<p class="chat-paragraph">В следующем шаге проверим результат\.<\/p>/u)
  assert.match(html, /<li>Первый пункт<\/li><li>Второй пункт<\/li><li>Третий пункт<\/li>/u)
})
