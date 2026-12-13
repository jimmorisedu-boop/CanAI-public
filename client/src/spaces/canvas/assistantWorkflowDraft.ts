import type { OpenMacroDraftAction } from '../../../../packages/prompt-chat/actions'
import type { CatalogModel } from '../../types'
import { defaultNodeModelId } from '../nodes/nodeModel'
import type { CanaiEdge, CanaiNode, GraphSnapshot, NodeKind } from '../nodes/types'

function resolveStepModelId(kind: NodeKind, explicit: string | undefined, models: readonly CatalogModel[]): string | undefined {
  if (explicit && models.some((item) => item.id === explicit)) return explicit
  if (kind === 'text' || kind === 'image' || kind === 'video' || kind === 'audio') {
    return defaultNodeModelId([...models], kind) ?? undefined
  }
  return undefined
}

export function buildStudioWorkflowGraph(
  action: OpenMacroDraftAction,
  models: readonly CatalogModel[],
): GraphSnapshot {
  const nodes: CanaiNode[] = []
  const edges: CanaiEdge[] = []

  const inputId = 'node-input'
  nodes.push({
    id: inputId,
    type: 'canaiNode',
    position: { x: 40, y: 120 },
    data: {
      kind: 'input',
      prompt: '',
      status: 'idle',
    },
  })

  let lastVisualId: { id: string; kind: 'image' | 'video' } | null = null
  let lastTextId: string | null = null
  const consumedTextIds = new Set<string>()
  let edgeSeq = 1
  const pushEdge = (source: string, sourceHandle: string, target: string, targetHandle: string) => {
    edges.push({
      id: `edge-${edgeSeq++}`,
      source,
      sourceHandle,
      target,
      targetHandle,
    })
  }

  for (let index = 0; index < action.steps.length; index += 1) {
    const step = action.steps[index]!
    const id = `node-step-${index + 1}`
    const kind: NodeKind = step.kind
    const model = resolveStepModelId(kind, step.modelId, models)
    nodes.push({
      id,
      type: 'canaiNode',
      position: { x: 40 + (index + 1) * 340, y: 120 },
      data: {
        kind,
        prompt: step.prompt,
        ...(model ? { model } : {}),
        status: 'idle',
      },
    })

    if (kind === 'text') {
      if (lastTextId) {
        pushEdge(lastTextId, 'out', id, 'ctx')
        consumedTextIds.add(lastTextId)
      } else pushEdge(inputId, 'text', id, 'ctx')
      lastTextId = id
    } else if (kind === 'note') {
      lastTextId = id
    } else if (kind === 'image') {
      if (lastTextId) {
        pushEdge(lastTextId, 'out', id, 'prompt')
        consumedTextIds.add(lastTextId)
      }
      if (lastVisualId?.kind === 'image') pushEdge(lastVisualId.id, 'out', id, 'ref1')
      else pushEdge(inputId, 'images', id, 'ref1')
      lastVisualId = { id, kind: 'image' }
    } else if (kind === 'video') {
      if (lastTextId) {
        pushEdge(lastTextId, 'out', id, 'prompt')
        consumedTextIds.add(lastTextId)
      }
      if (lastVisualId?.kind === 'image') pushEdge(lastVisualId.id, 'out', id, 'frame1')
      else pushEdge(inputId, 'images', id, 'frame1')
      lastVisualId = { id, kind: 'video' }
    } else if (kind === 'audio') {
      if (lastTextId) {
        pushEdge(lastTextId, 'out', id, 'prompt')
        consumedTextIds.add(lastTextId)
      }
      pushEdge(inputId, 'audio', id, 'audio1')
    }
  }

  const outputId = 'node-output'
  nodes.push({
    id: outputId,
    type: 'canaiNode',
    position: { x: 40 + (action.steps.length + 1) * 340, y: 120 },
    data: {
      kind: 'output',
      prompt: '',
      status: 'idle',
    },
  })

  if (lastVisualId) {
    pushEdge(lastVisualId.id, 'out', outputId, lastVisualId.kind === 'video' ? 'in-video' : 'in-image')
    if (lastTextId && !consumedTextIds.has(lastTextId)) {
      pushEdge(lastTextId, 'out', outputId, 'in-text')
    }
  } else if (lastTextId) {
    pushEdge(lastTextId, 'out', outputId, 'in-text')
  } else {
    pushEdge(inputId, 'images', outputId, 'in-image')
  }

  return { nodes, edges }
}
