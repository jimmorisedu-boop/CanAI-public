import assert from 'node:assert/strict'
import test from 'node:test'
import { appendApprovedPortraitRef, approvePortrait, findConversationApprovedPortrait, findPortraitLaunchOnBoard, portraitGateState, promptWithApprovedPortrait, rememberPortraitLaunch, type PortraitLaunchRecord } from './portraitApproval.js'
import type { CanvasItem, Placeholder } from './konva/types.js'

function store(items: CanvasItem[] = [], pending: Placeholder[] = []) {
  return {
    getItem: (id: string) => items.find(item => item.id === id),
    getItems: () => items,
    getPending: () => pending,
  } as never
}

function launch(suffix: string): PortraitLaunchRecord {
  return {
    version: 1,
    projectId: `portrait-test-project-${suffix}`,
    conversationId: 'conversation-1',
    messageId: 'message-1',
    actionIndex: 0,
    slotId: `slot-${suffix}`,
    launchId: `launch-${suffix}`,
    variantIndex: 1,
    createdAt: 1,
  }
}

function item(record: PortraitLaunchRecord, over: Partial<CanvasItem> = {}): CanvasItem {
  return {
    id: record.slotId,
    kind: 'image',
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    src: `/media/${record.slotId}.png`,
    sourceJobId: `job-${record.slotId}`,
    sourceLaunch: {
      launchId: record.launchId,
      variantIndex: record.variantIndex,
      variantCount: 1,
      projectId: record.projectId,
      modelName: 'Portrait model',
      promptPreview: 'portrait',
      createdAt: record.createdAt,
    },
    ...over,
  }
}

test('portrait refs append after the card refs and remain idempotent', () => {
  const refs = [
    { shapeId: 'product', kind: 'image' as const, label: 'Product', src: '/media/product.png' },
    { shapeId: 'hands', kind: 'image' as const, label: 'Hands', src: '/media/hands.png' },
  ]
  const portrait = { shapeId: 'portrait', kind: 'image' as const, label: 'Approved portrait', src: '/media/portrait.png' }
  assert.deepEqual(appendApprovedPortraitRef(refs, portrait).map(ref => ref.shapeId), ['product', 'hands', 'portrait'])
  assert.deepEqual(appendApprovedPortraitRef([...refs, portrait], portrait).map(ref => ref.shapeId), ['product', 'hands', 'portrait'])
  assert.match(promptWithApprovedPortrait('Keep @1 for the product.', [...refs, portrait]), /Keep @1 for the product/u)
  assert.match(promptWithApprovedPortrait('Keep @1 for the product.', [...refs, portrait], portrait), /Use @3 as the exact approved portrait/u)
  assert.match(promptWithApprovedPortrait('Keep @1 for the product.', [portrait, refs[0]!], portrait), /Use @1 as the exact approved portrait/u)
})

test('approval follows the exact slot/launch result and is idempotent', () => {
  const launchRecord = launch(`exact-${Date.now()}`)
  rememberPortraitLaunch(launchRecord)
  const result = item(launchRecord)
  const board = store([result])
  assert.equal(portraitGateState({ ...launchRecord, store: board }).kind, 'ready')
  const first = approvePortrait({ ...launchRecord, store: board })
  const second = approvePortrait({ ...launchRecord, store: board })
  assert.ok(first)
  assert.deepEqual(second, first)
  assert.equal(portraitGateState({ ...launchRecord, store: board }).kind, 'approved')
})

test('removed/replaced results fail closed instead of authorizing another card', () => {
  const launchRecord = launch(`removed-${Date.now()}`)
  rememberPortraitLaunch(launchRecord)
  const result = item(launchRecord)
  const board = store([result])
  assert.ok(approvePortrait({ ...launchRecord, store: board }))
  assert.equal(portraitGateState({ ...launchRecord, store: store([]) }).kind, 'orphaned')
  const replaced = item(launchRecord, { src: '/media/replaced.png', assetRevision: 2 })
  assert.equal(portraitGateState({ ...launchRecord, store: store([replaced]) }).kind, 'ready')
  const sameUrlRevised = item(launchRecord, { assetId: 'asset-v1', assetRevision: 1, assetChecksum: 'a'.repeat(64) })
  assert.ok(approvePortrait({ ...launchRecord, store: store([sameUrlRevised]) }))
  const checksumChanged = { ...sameUrlRevised, assetRevision: 2, assetChecksum: 'b'.repeat(64) }
  assert.equal(portraitGateState({ ...launchRecord, store: store([checksumChanged]) }).kind, 'ready')
  const refreshed = approvePortrait({ ...launchRecord, store: store([checksumChanged]) })
  assert.equal(refreshed?.assetRevision, 2)
  assert.equal(refreshed?.assetChecksum, 'b'.repeat(64))
})

test('a cloud-published slot without local launch metadata still uses its exact job id', () => {
  const launchRecord = launch(`cloud-${Date.now()}`)
  rememberPortraitLaunch(launchRecord)
  const cloudItem = item(launchRecord, { sourceLaunch: undefined })
  const board = store([cloudItem])
  assert.equal(portraitGateState({ ...launchRecord, store: board }).kind, 'ready')
  assert.ok(approvePortrait({ ...launchRecord, store: board }))
  assert.equal(portraitGateState({ ...launchRecord, store: board }).kind, 'approved')
})

test('a pending portrait is not treated as approved', () => {
  const launchRecord = launch(`pending-${Date.now()}`)
  rememberPortraitLaunch(launchRecord)
  const pending = {
    id: launchRecord.slotId,
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    kind: 'image' as const,
    label: 'Portrait model',
    status: 'loading' as const,
    startedAt: 1,
    launch: { ...launchRecord, variantIndex: 1, variantCount: 1, projectId: launchRecord.projectId, modelName: 'Portrait', promptPreview: 'portrait', createdAt: 1 },
  }
  assert.equal(portraitGateState({ ...launchRecord, store: store([], [pending]) }).kind, 'pending')
})

test('a fresh board recovers an exact pending portrait origin without local storage', () => {
  const launchRecord = launch(`board-pending-${Date.now()}`)
  const routedRecord = { ...launchRecord, projectId: `local:${launchRecord.projectId}` }
  const origin = {
    conversationId: launchRecord.conversationId,
    messageId: launchRecord.messageId,
    actionIndex: launchRecord.actionIndex,
  }
  const pending = {
    id: launchRecord.slotId,
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    kind: 'image' as const,
    label: 'Portrait model',
    status: 'loading' as const,
    startedAt: 1,
    launch: {
      ...launchRecord,
      variantCount: 1,
      projectId: launchRecord.projectId,
      modelName: 'Portrait',
      promptPreview: 'portrait',
      createdAt: launchRecord.createdAt,
      portraitOrigin: origin,
    },
  }
  const board = store([], [pending])
  assert.deepEqual(findPortraitLaunchOnBoard({ ...routedRecord, store: board }), routedRecord)
  assert.equal(portraitGateState({ ...routedRecord, store: board }).kind, 'pending')
})

test('a fresh board trusts only an explicit exact approval stored on the result item', () => {
  const launchRecord = launch(`board-approved-${Date.now()}`)
  const routedRecord = { ...launchRecord, projectId: `local:${launchRecord.projectId}` }
  const origin = {
    conversationId: launchRecord.conversationId,
    messageId: launchRecord.messageId,
    actionIndex: launchRecord.actionIndex,
  }
  const result = item(launchRecord, {
    sourceLaunch: {
      ...item(launchRecord).sourceLaunch!,
      portraitOrigin: origin,
    },
  })
  const approval = {
    ...routedRecord,
    itemId: result.id,
    sourceJobId: result.sourceJobId!,
    src: result.src!,
    approvedAt: 2,
  }
  const board = store([{ ...result, portraitApproval: approval }])
  assert.equal(getPortraitLaunchFromBoardKind(board, routedRecord), 'approved')
})

function getPortraitLaunchFromBoardKind(board: ReturnType<typeof store>, record: PortraitLaunchRecord): string {
  return portraitGateState({ ...record, store: board }).kind
}

test('follow-up uses-portrait cards find a verified approved portrait from an earlier message in the same conversation', () => {
  const launchRecord = launch(`conv-reuse-${Date.now()}`)
  const routedProject = `local:${launchRecord.projectId}`
  const origin = {
    conversationId: launchRecord.conversationId,
    messageId: launchRecord.messageId,
    actionIndex: launchRecord.actionIndex,
  }
  const result = item(launchRecord, {
    sourceLaunch: {
      ...item(launchRecord).sourceLaunch!,
      portraitOrigin: origin,
    },
  })
  const approval = {
    ...launchRecord,
    projectId: routedProject,
    itemId: result.id,
    sourceJobId: result.sourceJobId!,
    src: result.src!,
    approvedAt: 10,
  }
  const board = store([{ ...result, portraitApproval: approval }])
  const found = findConversationApprovedPortrait({
    projectId: routedProject,
    conversationId: launchRecord.conversationId,
    store: board,
  })
  assert.equal(found?.shapeId, result.id)
  assert.equal(found?.src, result.src)
  assert.equal(findConversationApprovedPortrait({
    projectId: routedProject,
    conversationId: 'other-conversation',
    store: board,
  }), null)
  const unapproved = store([item(launchRecord)])
  assert.equal(findConversationApprovedPortrait({
    projectId: routedProject,
    conversationId: launchRecord.conversationId,
    store: unapproved,
  }), null)
})
