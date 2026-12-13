import assert from 'node:assert/strict'
import test from 'node:test'
import { registerAssistantInvokeHandler, requestAssistantInvoke, type AssistantInvokeRequest } from './assistantInvokeBus.js'
import type { SelectionRef } from './konva/selection.js'

test('requestAssistantInvoke forwards requests and clones selection refs defensively', () => {
  const seen: AssistantInvokeRequest[] = []
  const dispose = registerAssistantInvokeHandler((request) => { seen.push(request) })
  try {
    const refs: SelectionRef[] = [{ shapeId: 'item_1', kind: 'image', label: 'Hero.png', src: '/media/hero.png' }]
    assert.equal(
      requestAssistantInvoke({ text: 'Check this shot', refs, assistantMode: 'plan', autoSend: true }),
      true,
    )
    refs[0]!.label = 'mutated'
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.text, 'Check this shot')
    assert.equal(seen[0]?.assistantMode, 'plan')
    assert.equal(seen[0]?.autoSend, true)
    assert.equal(seen[0]?.refs?.[0]?.label, 'Hero.png')
  } finally {
    dispose()
  }
  assert.equal(requestAssistantInvoke({ text: 'After cleanup' }), false)
})
