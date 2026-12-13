import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentTaskJournal } from './journal.js'
import type { AgentTaskRecord } from './types.js'
import { continueWorkspaceTask, type WorkspaceContinuationHost, type WorkspaceTaskContinuationInput } from './workspace-host-continuation.js'
import { continuationConsumption, continuationPinOf, continuationResidue, lineageConsumption } from './workspace-budget.js'

function task(overrides: Partial<AgentTaskRecord> = {}): AgentTaskRecord {
  return {
    taskId: 'task-a', requestId: 'request-a', requestHash: 'hash', packageId: 'canai.workspace-assistant', packageVersion: '1', packageSha: 'sha', protocolVersion: '1.0',
    projectRef: { source: 'local', id: 'board-a' }, ownerId: 'owner', controllerId: 'owner', taskType: 'workspace-chat', instruction: 'x', input: { conversationId: 'chat-a' }, inputs: [], workspaceId: 'workspace-a', workspacePath: 'task-a', state: 'succeeded', revision: 1, eventCursor: 0,
    workspaceBinding: {
      projectId: 'board-a', root: 'C:/project', bindingId: 'binding-a', continuation: {
        version: 1, lineageId: 'lineage-a', rootTaskId: 'task-a', projectId: 'board-a', conversationId: 'chat-a', modelId: 'model-a', catalogRevision: 1, bindingId: 'binding-a', capabilityFingerprint: 'cap-a', approvedCalls: 8, approvedCostMicros: 10_000,
        turns: [{ turnId: 'turn-a', requestId: 'request-a', requestFingerprint: 'a'.repeat(64), createdAt: 1 }],
      },
    } as AgentTaskRecord['workspaceBinding'],
    llmBudget: { grantId: 'grant-a', connectionId: 'local-fal', currency: 'USD', maxCostMicros: 10_000, reservedMicros: 0, chargedMicros: 2_000, overshootMicros: 0, calls: 2, maxCalls: 8, status: 'active', modelId: 'model-a', catalogRevision: 1, pricing: { inputPerMillion: 1, outputPerMillion: 1, checkedAt: 'now' } },
    llmOperations: [], generationOperations: [], mediaRenderOperations: [], receipts: [], reviews: [], decisions: [], artifacts: [], canvasItems: [], pendingCanvasItems: [], currentMessageAcks: {}, operationIntents: {}, controlReceipts: {}, decisionReceipts: {}, createdAt: 1, updatedAt: 1,
    ...overrides,
  }
}

function continuationFixture() {
  let saved = task({
    output: { reply: 'old answer' },
    checkpoint: { checkpointId: 'old', executionId: 'old', state: { turnId: 'turn-a' } } as unknown as AgentTaskRecord['checkpoint'],
    currentExecutionId: 'execution-old',
    currentMessageAcks: { old: 1 },
  })
  let lock = Promise.resolve()
  const journal = {
    withTaskLock: async <T>(_taskId: string, operation: () => Promise<T>): Promise<T> => {
      const previous = lock
      let release!: () => void
      lock = new Promise<void>((resolve) => { release = resolve })
      await previous
      try { return await operation() } finally { release() }
    },
    mutate: async (_taskId: string, updater: (entry: AgentTaskRecord) => void | Promise<void>) => {
      const next = structuredClone(saved)
      await updater(next)
      saved = next
      return structuredClone(saved)
    },
  } as unknown as AgentTaskJournal
  const host: WorkspaceContinuationHost = {
    journal,
    now: () => 2,
    require: async () => structuredClone(saved),
  }
  const input = (overrides: Partial<WorkspaceTaskContinuationInput> = {}): WorkspaceTaskContinuationInput => ({
    taskId: 'task-a', requestId: 'request-b', requestFingerprint: 'b'.repeat(64), turnId: 'turn-b', lineageId: 'lineage-a',
    instruction: 'follow up', responseMessageId: 'message-b', maxIterations: 4, maxCostMicros: 4_000,
    expectedModelId: 'model-a', expectedCatalogRevision: 1, expectedBindingId: 'binding-a', ...overrides,
  })
  return { host, input, current: () => structuredClone(saved), setCurrent: (next: AgentTaskRecord) => { saved = structuredClone(next) } }
}

test('continuation residue releases unused allowance and keeps durable charges', () => {
  const first = task()
  const pin = continuationPinOf(first)!
  assert.deepEqual(continuationConsumption(first), { calls: 2, costMicros: 2_000, uncertain: false })
  assert.deepEqual(continuationResidue([first], pin), { remainingCalls: 6, remainingCostMicros: 8_000, uncertain: false })
  const second = task({ taskId: 'task-b', requestId: 'request-b', llmBudget: { ...first.llmBudget!, calls: 1, chargedMicros: 3_000 }, workspaceBinding: { ...first.workspaceBinding!, continuation: { ...pin, turns: [] } } as AgentTaskRecord['workspaceBinding'] })
  const aggregate = lineageConsumption([first, second], pin.lineageId)
  assert.equal(aggregate.calls, 3)
  assert.equal(aggregate.costMicros, 5_000)
})

test('unknown provider outcomes remain reserved and block optimistic residue use', () => {
  const value = task({ llmBudget: { ...task().llmBudget!, reservedMicros: 4_000 }, llmOperations: [{ operationId: 'op', requestId: 'r', argumentsHash: 'h', receiptId: 'receipt', status: 'uncertain', modelId: 'model-a', catalogRevision: 1, reservedMicros: 4_000, createdAt: 1, updatedAt: 1 }] })
  const pin = continuationPinOf(value)!
  assert.equal(continuationConsumption(value).uncertain, true)
  assert.equal(continuationResidue([value], pin).remainingCostMicros, 4_000)
})

test('same task continuation resets execution state, preserves receipts, and replays idempotently', async () => {
  const fixture = continuationFixture()
  const queued = await continueWorkspaceTask(fixture.host, fixture.input())
  assert.equal(queued.state, 'queued')
  assert.equal(queued.instruction, 'follow up')
  assert.equal(queued.input.workspaceTurnId, 'turn-b')
  assert.equal(queued.output, undefined)
  assert.equal(queued.checkpoint, undefined)
  assert.equal(queued.currentExecutionId, undefined)
  assert.deepEqual(queued.currentMessageAcks, {})
  assert.equal(queued.receipts.length, 0)
  assert.equal(continuationPinOf(queued)!.turns!.length, 2)
  const replay = await continueWorkspaceTask(fixture.host, fixture.input())
  assert.equal(replay.revision, queued.revision)
  assert.equal(continuationPinOf(replay)!.turns!.length, 2)
})

test('folder-image continuation replaces the approved selection and clears it on a plain follow-up', async () => {
  const fixture = continuationFixture()
  const oldImage = { path: 'old.jpg', name: 'old.jpg', bytes: 10, mime: 'image/jpeg' }
  const nextImage = { path: 'next.jpg', name: 'next.jpg', bytes: 11, mime: 'image/jpeg' }
  fixture.setCurrent(task({
    input: { conversationId: 'chat-a', workspaceFolderImages: [oldImage], workspaceFolderImageConsent: true },
    llmBudget: { ...task().llmBudget!, mediaTransferConsent: true, artifactRefs: [{ artifactId: 'old', revision: 1, checksum: 'a'.repeat(64) }] },
  }))
  const replaced = await continueWorkspaceTask(fixture.host, fixture.input({ workspaceFolderImages: [nextImage], workspaceFolderImageConsent: true }))
  assert.deepEqual(replaced.input.workspaceFolderImages, [nextImage])
  assert.equal(replaced.input.workspaceFolderImageConsent, true)
  assert.deepEqual(replaced.llmBudget?.artifactRefs, [])
  assert.equal(replaced.llmBudget?.mediaTransferConsent, true)
  fixture.setCurrent({ ...replaced, state: 'succeeded' })
  const plain = await continueWorkspaceTask(fixture.host, fixture.input({ requestId: 'request-c', turnId: 'turn-c' }))
  assert.equal(plain.input.workspaceFolderImages, undefined)
  assert.equal(plain.input.workspaceFolderImageConsent, undefined)
  assert.deepEqual(plain.llmBudget?.artifactRefs, [])
  assert.equal(plain.llmBudget?.mediaTransferConsent, undefined)
})

test('continuation renewal extends the same durable ceiling only after residue exhaustion', async () => {
  const fixture = continuationFixture()
  const exhausted = task({
    llmBudget: { ...task().llmBudget!, calls: 8, chargedMicros: 10_000, status: 'exhausted' },
  })
  // Keep the fixture's journal task identity while replacing its durable state.
  fixture.setCurrent({ ...exhausted, taskId: 'task-a', workspaceBinding: fixture.current().workspaceBinding })
  const first = await continueWorkspaceTask(fixture.host, fixture.input({ maxIterations: 1, maxCostMicros: 1_000, renewal: { additionalCalls: 1, additionalCostMicros: 1_000 } }))
  assert.equal(first.llmBudget!.maxCalls, 9)
  assert.equal(first.llmBudget!.maxCostMicros, 11_000)
  assert.equal(continuationPinOf(first)!.approvedCalls, 9)
  assert.equal(continuationPinOf(first)!.approvedCostMicros, 11_000)
})

test('concurrent different continuation requests admit at most one turn', async () => {
  const fixture = continuationFixture()
  const [left, right] = await Promise.allSettled([
    continueWorkspaceTask(fixture.host, fixture.input({ requestId: 'request-left', turnId: 'turn-left', requestFingerprint: 'c'.repeat(64) })),
    continueWorkspaceTask(fixture.host, fixture.input({ requestId: 'request-right', turnId: 'turn-right', requestFingerprint: 'd'.repeat(64) })),
  ])
  assert.equal([left, right].filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal([left, right].filter((result) => result.status === 'rejected').length, 1)
  assert.equal(continuationPinOf(fixture.current())!.turns!.length, 2)
})

