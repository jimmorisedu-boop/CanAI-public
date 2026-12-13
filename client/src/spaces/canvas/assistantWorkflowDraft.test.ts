import assert from 'node:assert/strict'
import test from 'node:test'
import type { OpenMacroDraftAction } from '../../../../packages/prompt-chat/actions.js'
import type { CatalogModel } from '../../types'
import { buildStudioWorkflowGraph } from './assistantWorkflowDraft.js'
import { validateGraph } from '../nodes/graphDiagnostics.js'

const catalog: CatalogModel[] = [
  { id: 'gpt-image', name: 'GPT Image', kind: 'image', endpoint: 'fal-ai/gpt-image', defaults: {}, params: [] },
  { id: 'kling-v2', name: 'Kling Video', kind: 'video', endpoint: 'fal-ai/kling', defaults: {}, params: [] },
  { id: 'gemini', name: 'Gemini', kind: 'text', endpoint: 'openrouter/router', defaults: {}, params: [] },
]

test('buildStudioWorkflowGraph produces a runnable, error-free node graph from assistant steps', () => {
  const action: OpenMacroDraftAction = {
    kind: 'open-macro-draft',
    title: 'Build hero pipeline',
    name: 'Hero -> Video',
    scope: 'canvas',
    steps: [
      { kind: 'image', prompt: 'Studio hero shot on matte backdrop' },
      { kind: 'video', prompt: 'Slow camera push-in with subtle specular gleam' },
    ],
  }
  const graph = buildStudioWorkflowGraph(action, catalog)
  assert.equal(graph.nodes.length, 4)
  assert.equal(graph.edges.length, 3)

  const diagnostics = validateGraph(graph.nodes, graph.edges)
  assert.equal(diagnostics.filter((item) => item.severity === 'error').length, 0)
})
