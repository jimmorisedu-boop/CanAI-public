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
