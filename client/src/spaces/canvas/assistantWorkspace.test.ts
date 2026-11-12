import assert from 'node:assert/strict'
import test from 'node:test'
import { workspaceAgentAvailable } from './useAssistantWorkspace'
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
