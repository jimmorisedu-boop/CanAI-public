import assert from 'node:assert/strict'
import test from 'node:test'
import {
  loadDisabledWorkspaceProjects,
  saveDisabledWorkspaceProjects,
  usesFileAgentForMessage,
  workspaceAgentAvailable,
} from './useAssistantWorkspace'
import type { PromptChatMessage } from './promptChatTypes'

test('connected boards prepare visual briefs and their original choices in the same canvas conversation', () => {
  const brief = 'Сделай ролик «Актибио» по ТЗ из презентаций в папке проекта.'
  const last: PromptChatMessage = { id: 'answer', role: 'assistant', text: '', status: 'done', createdAt: 1,
    originalSelection: { version: 1, status: 'ambiguous', query: brief, candidates: [] } }
  assert.equal(usesFileAgentForMessage(true, 'local', true, brief, []), false)
  assert.equal(usesFileAgentForMessage(true, 'local', true, 'делаем', [last]), false)
  assert.equal(usesFileAgentForMessage(true, 'local', true, 'Возьми Пэкшоты.pptx/slides-2/image12.png', [last]), false)
  assert.equal(usesFileAgentForMessage(true, 'local', true, brief + ' Сохрани шот-лист в файл.', [last]), true)
  assert.equal(usesFileAgentForMessage(true, 'local', true, 'Create shots.md in the folder and run checks.', []), true)
  assert.equal(usesFileAgentForMessage(true, 'local', true, 'Напиши сценарий ролика по брифу и раскадровку.', []), false)
  assert.equal(usesFileAgentForMessage(true, 'local', true, 'Сделай полный разбор презентаций и видео.', [last]), false)
  assert.equal(usesFileAgentForMessage(true, 'local', false, brief, []), true)
  assert.equal(usesFileAgentForMessage(true, 'cloud', true, brief, []), false)
  assert.equal(usesFileAgentForMessage(true, 'cloud', true, 'изучи папку и пойми что от нас просят', []), false)
  assert.equal(usesFileAgentForMessage(true, 'cloud', true, brief + ' Сохрани шот-лист в файл.', [last]), true)
  assert.equal(usesFileAgentForMessage(true, 'cloud', false, brief, []), true)
  assert.equal(usesFileAgentForMessage(true, 'local', true, 'делаем', []), false)
  const agentTurn: PromptChatMessage = { id: 'ws-1', role: 'assistant', text: '', status: 'done', createdAt: 2, workspaceAgent: true }
  assert.equal(usesFileAgentForMessage(true, 'local', true, 'давай', [agentTurn]), true)
  assert.equal(usesFileAgentForMessage(true, 'cloud', true, 'давай', [agentTurn]), true)
})

test('folder toggle disabled state persists in localStorage across reloads', t => {
  const storage = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })

  assert.equal(loadDisabledWorkspaceProjects().size, 0)
  saveDisabledWorkspaceProjects(new Set(['project-a']))
  const loaded = loadDisabledWorkspaceProjects()
  assert.equal(loaded.has('project-a'), true)
  assert.equal(loaded.has('project-b'), false)
})
import { askAssistant, attachmentFromSelection } from './assistantAsk'
import { promptChatStore } from './promptChatStore'

test('long text card keeps complete content while its attachment label stays within the chat limit', () => {
  const text = 'Content paragraph. '.repeat(160)
  const attachment = attachmentFromSelection({ shapeId: 'long-card', kind: 'text', label: text, text })
  assert.equal(attachment.label.length, 500)
  assert.equal(attachment.text, text)
  assert.equal(attachment.shapeId, 'long-card')
})

test('workspace agent requires confirmed local capability and a ready connected device folder', () => {
  const folder = { supported: true, connected: true, status: 'ready' as const }
  assert.equal(workspaceAgentAvailable('local', true, folder), true)
  assert.equal(workspaceAgentAvailable('cloud', true, folder), false)
  assert.equal(workspaceAgentAvailable('local', false, folder), false)
  assert.equal(workspaceAgentAvailable('local', true, null), false)
  assert.equal(workspaceAgentAvailable('local', true, { ...folder, supported: false }), false)
  assert.equal(workspaceAgentAvailable('local', true, { ...folder, connected: false }), false)
  assert.equal(workspaceAgentAvailable('local', true, { ...folder, status: 'missing' }), false)
  assert.equal(workspaceAgentAvailable('local', true, { ...folder, status: 'error', fileToolsReady: true }), true)
  assert.equal(workspaceAgentAvailable('local', true, { ...folder, fileToolsReady: false }), false)
})

test('file tasks send frozen original video and audio references without frame conversion or implicit board inputs', async t => {
  t.mock.method(promptChatStore, 'getSnapshot', () => ({ activeId: 'stage7-chat', active: { messages: [] } }))
  let sent: unknown[] = []
  t.mock.method(promptChatStore, 'sendToConversation', async (...args: unknown[]) => { sent = args })
  const refs = [{ shapeId: 'video-1', kind: 'video' as const, label: 'clip', src: '/media/private.mp4' }, { shapeId: 'audio-1', kind: 'audio' as const, label: 'sound', src: '/media/private.wav' }]
  await askAssistant('local:stage7', 'Process these', refs, undefined, () => [{ id: 'unattached' } as any], true)
  refs[0]!.src = '/media/changed.mp4'
  assert.equal(sent[1], 'stage7-chat')
  assert.deepEqual((sent[3] as any[]).map(row => [row.shapeId, row.src]), [['video-1', '/media/private.mp4'], ['audio-1', '/media/private.wav']])
  assert.equal(sent[6], true)
})
