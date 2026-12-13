import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractBoardMemory } from './boardMemory.js'
import type { Job } from './jobs.js'
import {
  estimatePromptChatTurn,
  finalizeCompactionJob,
  finalizePromptChatJob,
  prepareWorkspacePromptChatInstruction,
  prepareCompactionJob,
  preparePromptChatJob,
  schedulePromptChatCompaction,
} from './promptChatDelivery.js'
import { CHAT_PREPARATION } from './promptChatPreparation.js'
import { PromptChatRepository } from './promptChatStorage.js'
import type { PromptChatContextV1 } from './promptChatTypes.js'
import { parseAssistantActions } from '../../packages/prompt-chat/actions.js'
import type { OriginalAsset, OriginalSelection } from '../../packages/project-context/originals.js'
import type { ProjectContext } from '../../packages/project-context/retrieval.js'

async function fixture(t: test.TestContext) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-delivery-'))
  t.after(() => fs.rm(rootDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  await repo.createOrReuseEmpty('p1', 'claude')
  await repo.appendMessages('p1', 'c1', [
    {
      id: 'prior-u1',
      role: 'user',
      text: 'PRIOR_DIALOGUE_SENTINEL',
      createdAt: 0,
    },
    {
      id: 'prior-a1',
      role: 'assistant',
      text: '',
      createdAt: 0.5,
      status: 'done',
      reply: 'PRIOR_DIALOGUE_REPLY_SENTINEL',
    },
    {
      id: 'u1',
      role: 'user',
      text: 'Составь промпт',
      createdAt: 1,
      attachments: [{
        shapeId: 'shape-1',
        kind: 'image',
        label: 'Референс',
        src: '/media/ref.png',
      }],
    },
    {
      id: 'a1',
      role: 'assistant',
      text: '',
      createdAt: 2,
      status: 'queued',
      jobId: 'job-1',
      requestMessageId: 'u1',
      modelId: 'claude',
    },
  ])
  await repo.patchMeta('p1', 'c1', { activeJobIds: ['job-1'] })
  const job: Job = {
    id: 'job-1',
    kind: 'text',
    prompt: 'Составь промпт',
    refs: [],
    model: 'claude',
    params: {},
    status: 'done',
    result: {
      text: JSON.stringify({
        reply: 'Готово',
        prompts: [{ title: 'Постер', prompt: 'Красный постер' }],
        referenceNotes: ['Цвет взят из референса'],
      }),
    },
    createdAt: 2,
    finishedAt: 3,
    target: {
      kind: 'prompt-chat',
      projectId: 'p1',
      conversationId: 'c1',
      requestMessageId: 'u1',
      responseMessageId: 'a1',
      requestId: 'send-1',
    },
  }
  return { repo, job, rootDir }
}

test('file task finalization preserves the report and safe reply suggestions without creating paid generation suggestions', async t => {
  const { repo, job } = await fixture(t)
  job.workspaceAgentTaskId = 'file-report-task'
  job.result = {
    text: JSON.stringify({ reply: '1. **Files:**\nRenamed the file and moved the folder without changing any original bytes.\n\n2. **Checks:**\nTests and build passed successfully, and the report is ready for review.', prompts: [{ title: 'Unexpected', prompt: 'This is a file report, never a media prompt.' }], actions: [{ kind: 'reply', title: 'Unexpected', text: 'Use this prompt', mode: 'draft' }] }),
    actions: [{ kind: 'reply', title: 'Unexpected', text: 'Use this prompt', mode: 'draft' }],
  }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.match(result!.reply!, /Renamed the file/u)
  assert.deepEqual(result!.prompts, [])
  assert.deepEqual(result!.actions ?? [], [{ kind: 'reply', title: 'Unexpected', text: 'Use this prompt', mode: 'draft' }])
  assert.equal(result!.workspaceAgent, true)
})

test('finalization keeps portrait-gated action sets and suppresses parallel unstructured prompts', async t => {
  const { repo, job } = await fixture(t)
  job.result = {
    text: JSON.stringify({
      reply: 'Prepare the casting portrait, then the dependent shot.',
      prompts: [{ title: 'Unstructured duplicate', prompt: 'This must wait for portrait approval.' }],
      actions: [
        {
          kind: 'prepare-generation', title: 'Character casting portrait', mediaKind: 'image',
          prompt: 'One realistic single portrait of the fictional heroine.', references: [],
        },
        {
          kind: 'prepare-generation', title: 'Heroine keyframe', mediaKind: 'image',
          prompt: 'The same heroine reaches toward the camera; preserve her face and hands.', references: [],
        },
      ],
    }),
  }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.deepEqual(result!.prompts, [])
  assert.equal(result!.actions?.length, 2)
})

test('finalization preserves ordinary single prompts without a portrait workflow', async t => {
  const { repo, job } = await fixture(t)
  job.result = {
    text: JSON.stringify({
      reply: 'One prompt.',
      prompts: [{ title: 'Ordinary prompt', prompt: 'A single unrelated image.' }],
    }),
  }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.deepEqual(result!.prompts, [{ title: 'Ordinary prompt', prompt: 'A single unrelated image.' }])
})

test('finalization attaches the verified original only to product cards and the parser preserves the wire', async t => {
  const { repo, job } = await fixture(t)
  const asset: OriginalAsset = {
    path: 'image12.png', kind: 'image', checksum: 'a'.repeat(64), bytes: 42, label: 'Image 12',
    source: {
      presentationPath: 'Пэкшоты.pptx', presentationChecksum: 'b'.repeat(64), sourcePath: 'Пэкшоты.pptx', sourceChecksum: 'a'.repeat(64),
      archiveEntry: 'ppt/media/image12.png', slideNumbers: [2], labels: ['Image 12'],
    }, sku: 'SY 130',
  }
  const selection: OriginalSelection = { version: 1, status: 'selected', query: 'SY 130 packshot', candidates: [asset], selected: asset }
  if (!job.target || job.target.kind !== 'prompt-chat') throw new Error('prompt-chat target missing')
  job.target.preparation = {
    version: 1, prompt: 'prepared', refs: [], modelId: 'claude', estimatedInputTokens: 1, sources: [], contextHash: 'c'.repeat(64), originalSelection: selection,
  }
  job.result = { text: JSON.stringify({ reply: 'Prepared.', actions: [
    { kind: 'prepare-generation', title: 'Product packshot', mediaKind: 'image', prompt: 'A clean product packshot of the SY 130 package.', references: [] },
    { kind: 'prepare-generation', title: 'Heroine', mediaKind: 'image', prompt: 'A fictional heroine in a neutral studio, no product.', references: [] },
  ] }) }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.equal(result?.actions?.length, 2)
  const product = result?.actions?.[0]
  const heroine = result?.actions?.[1]
  assert.equal(product?.kind, 'prepare-generation')
  if (product?.kind !== 'prepare-generation') throw new Error('product action missing')
  assert.equal(product.original?.status, 'selected')
  assert.ok(product.references.some(reference => 'path' in reference && reference.path === asset.path))
  assert.equal(heroine?.kind, 'prepare-generation')
  if (heroine?.kind !== 'prepare-generation') throw new Error('heroine action missing')
  assert.equal(heroine.original, undefined)
  const reparsed = parseAssistantActions(result?.actions)
  assert.equal(reparsed.length, 2)
  assert.equal(reparsed[0]?.kind, 'prepare-generation')
  if (reparsed[0]?.kind !== 'prepare-generation') throw new Error('parsed product action missing')
  assert.equal(reparsed[0].original?.status, 'selected')
  assert.ok(reparsed[0].references.some(reference => 'path' in reference && reference.path === asset.path))
})

test('ambiguous product cards retain a visible choice and cannot carry guessed folder refs', async t => {
  const { repo, job } = await fixture(t)
  const asset = (pathName: string, checksum: string): OriginalAsset => ({
    path: pathName, kind: 'image', checksum, bytes: 42, label: pathName,
    source: { presentationPath: 'Пэкшоты.pptx', presentationChecksum: 'b'.repeat(64), sourcePath: 'Пэкшоты.pptx', sourceChecksum: checksum, archiveEntry: `ppt/media/${pathName}`, slideNumbers: [2] },
  })
  const candidates = [asset('image12.png', 'a'.repeat(64)), asset('image13.png', 'c'.repeat(64))]
  const selection: OriginalSelection = { version: 1, status: 'ambiguous', query: 'SY 130', candidates, question: 'Choose one exact package.' }
  if (!job.target || job.target.kind !== 'prompt-chat') throw new Error('prompt-chat target missing')
  job.target.preparation = {
    version: 1, prompt: 'prepared', refs: [], modelId: 'claude', estimatedInputTokens: 1, sources: [], contextHash: 'd'.repeat(64), originalSelection: selection,
  }
  job.result = { text: JSON.stringify({ reply: 'Choose a package.', actions: [
    { kind: 'prepare-generation', title: 'Product', mediaKind: 'image', prompt: 'Product packshot', references: [{ path: 'image12.png', kind: 'image', role: 'package' }] },
  ] }) }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  const action = result?.actions?.[0]
  assert.equal(action?.kind, 'prepare-generation')
  if (action?.kind !== 'prepare-generation') throw new Error('product action missing')
  assert.equal(action.original?.status, 'ambiguous')
  assert.equal(action.references.length, 0)
  const reparsed = parseAssistantActions(result?.actions)
  assert.equal(reparsed[0]?.kind, 'prepare-generation')
  if (reparsed[0]?.kind !== 'prepare-generation') throw new Error('parsed product action missing')
  assert.equal(reparsed[0].original?.status, 'ambiguous')
  assert.equal(reparsed[0].references.length, 0)
})

test('short approval reuses only the latest same-folder original and stays free of media review', async t => {
  const { repo } = await fixture(t)
  const checksum = 'a'.repeat(64)
  const asset: OriginalAsset = {
    path: 'Пэкшоты.pptx/slides-2/image12.png', kind: 'image', checksum, bytes: 1, label: 'image12.png', sku: 'SY 130',
    source: { presentationPath: 'Пэкшоты.pptx', presentationChecksum: 'b'.repeat(64), sourcePath: 'Пэкшоты.pptx', sourceChecksum: 'b'.repeat(64), archiveEntry: 'ppt/media/image12.png', slideNumbers: [2] },
  }
  const selection: OriginalSelection = { version: 1, status: 'selected', query: 'SY 130', candidates: [asset], selected: asset }
  const prior = await repo.findMessage('p1', 'c1', 'u1')
  const proposal = await repo.findMessage('p1', 'c1', 'a1')
  if (!prior || !proposal) throw new Error('fixture messages missing')
  await repo.replaceMessage('p1', 'c1', { ...prior, text: 'Сделай ролик по ТЗ из презентации' })
  await repo.replaceMessage('p1', 'c1', { ...proposal, status: 'done', originalSelection: selection })
  const folderContext: ProjectContext = {
    text: '', sources: [], folderMedia: [{ path: asset.path, kind: 'image', bytes: 1, checksum, ref: `private-folder-media:${checksum}`, provenance: {
      type: 'pptx-embedded', presentationPath: asset.source.presentationPath, presentationChecksum: asset.source.presentationChecksum,
      sourcePath: asset.source.sourcePath, sourceChecksum: asset.source.sourceChecksum, archiveEntry: asset.source.archiveEntry, slideNumbers: [2],
    } }], folderTotalFiles: 1, folderUnprocessedFiles: 0,
  }
  const estimate = await estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'делаем', [], true, async () => null, {
    enabled: true, projectLoader: async () => folderContext, profileLoader: async () => null,
  })
  assert.equal(estimate.requiresConfirmation, false)
  assert.equal(estimate[CHAT_PREPARATION]?.originalSelection?.selected?.path, asset.path)

  // A later unrelated assistant turn terminates the reuse window; do not walk
  // back to an older choice and accidentally reattach a stale product.
  await repo.appendMessages('p1', 'c1', [{ id: 'a2', role: 'assistant', text: 'Unrelated answer', createdAt: 3, status: 'done' }])
  const stale = await estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'делаем', [], true, async () => null, {
    enabled: true, projectLoader: async () => folderContext, profileLoader: async () => null,
  })
  assert.equal(stale[CHAT_PREPARATION]?.originalSelection, undefined)
  assert.equal(stale.requiresConfirmation, true)
})

test('file task finalization keeps only bounded reply actions from durable output', async t => {
  const { repo, job } = await fixture(t)
  job.workspaceAgentTaskId = 'file-report-actions'
  job.result = {
    text: JSON.stringify({ reply: 'The report is complete.', actions: [
      { kind: 'reply', title: 'Verify', text: 'Verify `report.md` and confirm the final wording.', mode: 'send' },
      { kind: 'prepare-generation', title: 'Generate', mediaKind: 'image', prompt: 'A report cover', references: [] },
      { kind: 'reply', title: 'Bad', text: '' },
    ] }),
    actions: [
      { kind: 'reply', title: 'Verify', text: 'Verify `report.md` and confirm the final wording.', mode: 'send' },
      { kind: 'prepare-generation', title: 'Generate', mediaKind: 'image', prompt: 'A report cover', references: [] },
      { kind: 'reply', title: 'Bad', text: '' },
    ],
  }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.deepEqual(result!.actions, [{ kind: 'reply', title: 'Verify', text: 'Verify `report.md` and confirm the final wording.', mode: 'send' }])
})

test('file task finalization drops stale response actions without durable final actions', async t => {
  const { repo, job } = await fixture(t)
  const response = (await repo.findMessage('p1', 'c1', 'a1'))!
  await repo.replaceMessage('p1', 'c1', {
    ...response,
    actions: [{ kind: 'reply', title: 'Old', text: 'Use the previous result.', mode: 'send' }],
  })
  job.workspaceAgentTaskId = 'file-report-no-durable-actions'
  job.result = { text: JSON.stringify({
    reply: 'The file report is complete.',
    actions: [{ kind: 'reply', title: 'From prose', text: 'This must not be promoted.' }],
  }) }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.equal(result!.actions, undefined)
})

test('an admitted scenario handoff keeps its runnable prompts and pinned video model', async t => {
  const { repo, job } = await fixture(t)
  const generationTarget = { kind: 'video' as const, modelId: 'scenario-video', params: { duration: 5 } }
  const prompts = [{ title: 'Opening shot', prompt: 'A single continuous shot of the scripted scene.' }]
  job.workspaceAgentTaskId = 'scenario-task'
  job.result = { text: 'Prepared the scenario for generation.', scenarioGeneration: { version: 1, kind: 'video', generationTarget, prompts } }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.equal(result!.workspaceAgent, true)
  assert.deepEqual(result!.prompts, prompts)
  assert.deepEqual(result!.generationTarget, generationTarget)
  assert.deepEqual(result!.scenarioGeneration, job.result.scenarioGeneration)
})

test('scenario metadata in model prose cannot turn a file report into generation', async t => {
  const { repo, job } = await fixture(t)
  const scenarioGeneration = { version: 1, kind: 'video', generationTarget: { kind: 'video', modelId: 'scenario-video', params: {} }, prompts: [{ title: 'Untrusted', prompt: 'Do not run a file report.' }] }
  job.workspaceAgentTaskId = 'file-task'
  job.result = { text: JSON.stringify({ reply: 'File report.', prompts: scenarioGeneration.prompts, scenarioGeneration }) }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.deepEqual(result!.prompts, [])
  assert.equal(result!.scenarioGeneration, undefined)
})

test('a scenario handoff cannot replace a different pinned generation target', async t => {
  const { repo, job } = await fixture(t)
  const response = (await repo.findMessage('p1', 'c1', 'a1'))!
  await repo.replaceMessage('p1', 'c1', { ...response, generationTarget: { kind: 'video', modelId: 'chosen-video', params: {} } })
  job.workspaceAgentTaskId = 'scenario-task'
  job.result = { text: 'Prepared.', scenarioGeneration: { version: 1, kind: 'video', generationTarget: { kind: 'video', modelId: 'other-video', params: {} }, prompts: [{ title: 'Scene', prompt: 'A scripted scene.' }] } }
  await finalizePromptChatJob(repo, job)
  const result = await repo.findMessage('p1', 'c1', 'a1')
  assert.deepEqual(result!.prompts, [])
  assert.equal(result!.scenarioGeneration, undefined)
  assert.equal(result!.generationTarget?.modelId, 'chosen-video')
})

test('готовит длинный prompt и референсы только во время запуска', async (t) => {
  const { repo, job } = await fixture(t)
  const prepared = await preparePromptChatJob(repo, job)
  assert.match(prepared.prompt, /Составь промпт/)
  assert.match(prepared.prompt, /only JSON/u)
  assert.match(prepared.prompt, /recommended next step/u)
  assert.deepEqual(prepared.refs, [{ kind: 'image', src: '/media/ref.png' }])
  assert.ok(prepared.estimatedInputTokens > 0)
  assert.equal(job.prompt, 'Составь промпт')
  assert.deepEqual(job.refs, [])
})

test('workspace instruction carries final reply-action and draft wording guidance', async t => {
  const { repo } = await fixture(t)
  const instruction = await prepareWorkspacePromptChatInstruction(repo, {
    projectId: 'p1', conversationId: 'c1', requestMessageId: 'u1', modelId: 'claude',
  }, async () => ({ systemPrompt: '', modelId: 'claude' }))
  assert.match(instruction, /recommended next step/u)
  assert.match(instruction, /file-report tasks, actions must be kind reply only/u)
  assert.match(instruction, /text-only answer or read\/check task has no draft/u)
})

test('план ролика по брифу получает стадии производства и роли референсов в чате и при работе с папкой', async t => {
  const { repo, job } = await fixture(t)
  const text = 'По брифу «Актибио» распланируй ролик с тремя матч-катами. Сейчас нужен только анализ.'
  await repo.replaceMessage('p1', 'c1', { id: 'u1', role: 'user', text, assistantMode: 'plan', createdAt: 1 })
  const chat = await preparePromptChatJob(repo, job)
  const folder = await prepareWorkspacePromptChatInstruction(repo, {
    projectId: 'p1', conversationId: 'c1', requestMessageId: 'u1', modelId: 'claude',
  }, async () => null)

  for (const instruction of [chat.prompt, folder]) {
    assert.ok(instruction.includes(text))
    assert.match(instruction, /reusable assets[^\n]*keyframes for each shot[^\n]*animation/u)
    assert.match(instruction, /Treat illustrative slides as references/u)
    assert.match(instruction, /single clip from provided first\/last frames can go straight to clip preparation/u)
    assert.match(instruction, /For analysis-only requests, finish the analysis and describe the next stage in words/u)
    assert.match(instruction, /COLLABORATION MODE: PLAN/u)
  }
})

test('передаёт локальный audio reference и в свежую подготовку, и после восстановления job', async t => {
  const { repo, job } = await fixture(t)
  const request = await repo.findMessage('p1', 'c1', 'u1')
  assert.ok(request)
  const audio = { shapeId: 'audio-1', kind: 'audio' as const, label: 'Voice', src: '/media/voice.mp3' }
  await repo.replaceMessage('p1', 'c1', { ...request, attachments: [...(request.attachments ?? []), audio] })

  const direct = await preparePromptChatJob(repo, job)
  assert.deepEqual(direct.refs, [
    { kind: 'image', src: '/media/ref.png' },
    { kind: 'audio', src: '/media/voice.mp3' },
  ])

  const estimate = await estimatePromptChatTurn(
    repo,
    'p1',
    'c1',
    'claude',
    'Составь промпт по голосу',
    [audio],
    true,
    async () => null,
    { enabled: true, profileLoader: async () => null, projectLoader: async () => ({ text: '', sources: [] }) },
  )
  const frozen = estimate[CHAT_PREPARATION]
  assert.ok(frozen)
  assert.deepEqual(frozen!.refs, [{ kind: 'audio', src: '/media/voice.mp3' }])
  const chatTarget = job.target as Extract<NonNullable<Job['target']>, { kind: 'prompt-chat' }>
  const restored = await preparePromptChatJob(repo, {
    ...job,
    target: { ...chatTarget, preparation: structuredClone(frozen) },
  }, async () => { throw new Error('frozen preparation must not reread context') })
  assert.deepEqual(restored.refs, [{ kind: 'audio', src: '/media/voice.mp3' }])
})

test('выключенная память не читает статистику доски, но сохраняет историю и референсы', async (t) => {
  const { repo, job } = await fixture(t)
  const context: PromptChatContextV1 = {
    version: 1,
    revision: 1,
    summary: {
      goal: 'SUMMARY_MEMORY_SENTINEL',
      facts: [],
      decisions: [],
      constraints: [],
      preferences: [],
      referenceNotes: [],
      openQuestions: [],
      chronology: 'SUMMARY_CHRONOLOGY_SENTINEL',
    },
    summaryThroughMessageId: null,
    checkpoints: [],
    compaction: { status: 'idle' },
  }
  await repo.replaceContext('p1', 'c1', 0, context)
  const boardMemory = extractBoardMemory([{
    kind: 'image',
    modelId: 'claude',
    prompt: 'BOARD_MEMORY_SENTINEL',
    w: 100,
    h: 100,
  }])
  const loaderCalls: string[] = []
  const loader = async (projectId: string) => {
    loaderCalls.push(projectId)
    return boardMemory
  }

  const enabled = await preparePromptChatJob(repo, job, loader)
  assert.match(enabled.prompt, /BOARD_MEMORY_SENTINEL/u)
  assert.match(enabled.prompt, /Составь промпт/u)

  await repo.setBoardMemoryEnabled('p1', false)
  await repo.setBoardMemoryEnabled('p1', true)
  const frozenOff: Job = {
    ...job,
    target: {
      kind: 'prompt-chat',
      projectId: 'p1',
      conversationId: 'c1',
      requestMessageId: 'u1',
      responseMessageId: 'a1',
      requestId: 'send-1',
      boardMemoryEnabled: false,
    },
  }
  const disabled = await preparePromptChatJob(repo, frozenOff, loader)
  assert.doesNotMatch(disabled.prompt, /BOARD_MEMORY_SENTINEL/u)
  assert.match(disabled.prompt, /Составь промпт/u)
  assert.match(disabled.prompt, /PRIOR_DIALOGUE_SENTINEL/u)
  assert.match(disabled.prompt, /SUMMARY_MEMORY_SENTINEL/u)
  assert.match(disabled.prompt, /SUMMARY_CHRONOLOGY_SENTINEL/u)
  assert.deepEqual(disabled.refs, [{ kind: 'image', src: '/media/ref.png' }])
  assert.deepEqual(loaderCalls, ['p1'], 'выключенный job не вызывает загрузчик статистики после re-enable')

  const enabledEstimate = await estimatePromptChatTurn(
    repo, 'p1', 'c1', 'claude', 'Новый вопрос', [], true, loader,
  )
  const disabledEstimate = await estimatePromptChatTurn(
    repo, 'p1', 'c1', 'claude', 'Новый вопрос', [], false, loader,
  )
  assert.ok(enabledEstimate.inputTokens > disabledEstimate.inputTokens)
  assert.ok((enabledEstimate.costUsd ?? 0) >= (disabledEstimate.costUsd ?? 0))
  assert.equal(enabledEstimate.boardMemoryEnabled, true)
  assert.equal(disabledEstimate.boardMemoryEnabled, false)
  assert.deepEqual(loaderCalls, ['p1', 'p1'], 'estimate выключенного режима также не читает статистику')
})

test('доставляет готовый ответ идемпотентно в исходный диалог', async (t) => {
  const { repo, job } = await fixture(t)
  await finalizePromptChatJob(repo, job)
  assert.equal((await repo.findMessage('p1', 'c1', 'a1'))?.status, 'done')
  assert.equal((await repo.findMessage('p1', 'c1', 'a1'))?.reply, 'Готово')
  assert.deepEqual((await repo.findMessage('p1', 'c1', 'a1'))?.referenceNotes, ['Цвет взят из референса'])

  await finalizePromptChatJob(repo, job)
  assert.equal((await repo.loadAll('p1', 'c1')).filter((message) => message.id === 'a1').length, 1)
  assert.deepEqual((await repo.loadMeta('p1', 'c1')).activeJobIds, [])
})

test('доставляет ошибку и снимает активный job', async (t) => {
  const { repo, job } = await fixture(t)
  job.status = 'error'
  job.result = undefined
  job.error = 'потеряна связь с fal'
  await finalizePromptChatJob(repo, job)
  assert.match((await repo.findMessage('p1', 'c1', 'a1'))?.error ?? '', /связь/)
  assert.equal((await repo.findMessage('p1', 'c1', 'a1'))?.status, 'error')
  assert.deepEqual((await repo.loadMeta('p1', 'c1')).activeJobIds, [])
})

test('готовит и применяет внутренний job пересжатия', async (t) => {
  const { repo } = await fixture(t)
  const memory = {
    goal: 'Постер',
    facts: ['Цвет — красный'],
    decisions: [],
    constraints: [],
    preferences: [],
    referenceNotes: [],
    openQuestions: [],
    chronology: 'Выбрали цвет.',
  }
  const job: Job = {
    id: 'compact-1',
    kind: 'text',
    prompt: 'Обновление памяти',
    refs: [],
    model: 'qwen',
    params: {},
    status: 'done',
    result: { text: JSON.stringify(memory) },
    createdAt: 10,
    finishedAt: 11,
    internal: true,
    target: {
      kind: 'prompt-chat-compaction',
      projectId: 'p1',
      conversationId: 'c1',
      fromMessageId: null,
      throughMessageId: 'a1',
      contextRevision: 0,
    },
  }
  const prepared = await prepareCompactionJob(repo, job)
  assert.match(prepared.prompt, /Составь промпт/)
  assert.deepEqual(prepared.refs, [])
  await finalizeCompactionJob(repo, job)
  assert.deepEqual((await repo.loadContext('p1', 'c1')).summary, memory)
})

test('планирует дешёвое пересжатие и фиксирует job в context.json', async (t) => {
  const { repo, job } = await fixture(t)
  await finalizePromptChatJob(repo, job)
  await repo.appendMessages('p1', 'c1', Array.from({ length: 18 }, (_, index) => ({
    id: `extra-${index}`,
    role: 'user' as const,
    text: `Сообщение ${index}`,
    createdAt: 20 + index,
  })))
  let descriptor: { id: string; target: Job['target'] } | null = null
  const scheduled = await schedulePromptChatCompaction(repo, job, {
    confirmCostAboveUsd: 1,
    reserveId: () => 'compact-1',
    createJob: async (value) => {
      descriptor = value
    },
  })
  assert.equal(scheduled, 'queued')
  const createdDescriptor = descriptor as { id: string; target: Job['target'] } | null
  assert.equal(createdDescriptor?.id, 'compact-1')
  assert.equal(createdDescriptor?.target?.kind, 'prompt-chat-compaction')
  assert.equal((await repo.loadContext('p1', 'c1')).compaction.jobId, 'compact-1')
})

test('memory uses the admitted chat model instead of forcing Qwen and bypassing provider privacy compatibility', async t => {
  const {repo,job}=await fixture(t)
  job.model='gemini'
  let selected=''
  await schedulePromptChatCompaction(repo,job,{force:true,confirmCostAboveUsd:1,reserveId:()=> 'memory-compatible',createJob:async descriptor=>{selected=descriptor.model}})
  assert.equal(selected,'gemini')
})

test('manual memory retry still requires confirmation above the cost threshold',async t=>{
  const {repo,job}=await fixture(t)
  let created=0
  const status=await schedulePromptChatCompaction(repo,job,{force:true,confirmCostAboveUsd:0,reserveId:()=> 'memory-expensive',createJob:async()=>{created++}})
  assert.equal(status,'confirmation-required');assert.equal(created,0)
  const price=(await repo.loadContext('p1','c1')).compaction.estimatedCostUsd!
  assert.equal(await schedulePromptChatCompaction(repo,job,{force:true,confirmCostAboveUsd:0,confirmedCostUsd:price,confirmedModelId:'gemini',reserveId:()=> 'wrong-model',createJob:async()=>{created++}}),'confirmation-required')
  assert.equal(created,0)
  assert.equal(await schedulePromptChatCompaction(repo,job,{force:true,confirmCostAboveUsd:0,confirmedCostUsd:price,confirmedModelId:job.model,reserveId:()=> 'approved-memory',createJob:async descriptor=>{created++;assert.equal(descriptor.modelSnapshot.id,job.model)}}),'queued')
  assert.equal(created,1)
})

test('paid memory checkpoint delivery is idempotent after repository restart',async t=>{
  const {repo,rootDir}=await fixture(t)
  const summary={goal:'Saved memory',facts:['Keep first and third materials'],decisions:[],constraints:[],preferences:[],referenceNotes:[],openQuestions:[],chronology:'Prepared one draft.'}
  const job:Job={id:'memory-paid',kind:'text',prompt:'Updating chat memory',refs:[],model:'gemini',status:'done',createdAt:10,finishedAt:11,result:{text:JSON.stringify(summary)},target:{kind:'prompt-chat-compaction',projectId:'p1',conversationId:'c1',fromMessageId:null,throughMessageId:'a1',contextRevision:0}}
  await finalizeCompactionJob(repo,job)
  const before=await repo.loadContext('p1','c1')
  const file=path.join(rootDir,'p1','conversations','c1','context.json'),mtime=(await fs.stat(file)).mtimeMs
  const restored=new PromptChatRepository({rootDir,now:()=>100,id:()=> 'c1'})
  await finalizeCompactionJob(restored,structuredClone(job))
  assert.deepEqual(await restored.loadContext('p1','c1'),before)
  assert.equal((await fs.stat(file)).mtimeMs,mtime,'Completed memory must not be rewritten')
})

test('memory page exposes pending status and a failed saved response can be delivered without another provider request',async t=>{
  const {repo,job}=await fixture(t)
  await schedulePromptChatCompaction(repo,job,{force:true,confirmCostAboveUsd:1,reserveId:()=> 'memory-saved',createJob:async()=>{}})
  const context=await repo.loadContext('p1','c1')
  assert.equal((await repo.loadPage('p1','c1',{limit:50})).memoryUpdate?.status,'queued')
  const paid:Job={id:'memory-saved',kind:'text',prompt:'Memory',refs:[],model:job.model,status:'done',createdAt:1,finishedAt:2,result:{text:'Invalid saved JSON'},target:{kind:'prompt-chat-compaction',projectId:'p1',conversationId:'c1',fromMessageId:null,throughMessageId:'a1',contextRevision:context.revision}}
  await assert.rejects(finalizeCompactionJob(repo,paid),/only JSON/u)
  assert.equal((await repo.loadPage('p1','c1',{limit:50})).memoryUpdate?.jobId,paid.id)
  paid.result={text:JSON.stringify({goal:'Recovered saved result',facts:[],decisions:[],constraints:[],preferences:[],referenceNotes:[],openQuestions:[],chronology:''})}
  await finalizeCompactionJob(repo,paid)
  assert.equal((await repo.loadContext('p1','c1')).summary?.goal,'Recovered saved result')
  assert.equal((await repo.loadPage('p1','c1',{limit:50})).memoryUpdate?.status,'idle')
})

test('inherits confirmed packaging across turns when fresh packaging query is ambiguous, unless a conflicting SKU is named', async t => {
  const { repo } = await fixture(t)
  const makeAsset = (pathName: string, checksum: string, sku: string, slide: number): OriginalAsset => ({
    path: pathName, kind: 'image', checksum, bytes: 100, label: sku, sku,
    source: { presentationPath: 'Актибио/Пэкшоты.pptx', presentationChecksum: 'a'.repeat(64),
      sourcePath: 'Актибио/Пэкшоты.pptx', sourceChecksum: 'a'.repeat(64),
      archiveEntry: `ppt/media/${pathName.split('/').at(-1)}`, slideNumbers: [slide], labels: [sku] },
    hints: [`Упаковка ${sku}`],
  })
  const dy260 = makeAsset('Актибио/Пэкшоты.pptx/slides-2/image12.png', '1'.repeat(64), 'DY 260', 2)
  const sy130 = makeAsset('Актибио/Пэкшоты.pptx/slides-3/image13.png', '2'.repeat(64), 'SY 130', 3)
  const folderMedia = [dy260, sy130].map(asset => ({
    path: asset.path, kind: 'image' as const, checksum: asset.checksum, bytes: asset.bytes,
    ref: `private-folder-media:${asset.checksum}`,
    provenance: {
      type: 'pptx-embedded' as const, presentationPath: asset.source.presentationPath,
      presentationChecksum: asset.source.presentationChecksum, archiveEntry: asset.source.archiveEntry,
      slideNumbers: asset.source.slideNumbers, labels: asset.source.labels, hints: asset.hints,
    },
  }))
  await repo.appendMessages('p1', 'c1', [{
    id: 'a-selected', role: 'assistant', text: '', createdAt: 5, status: 'done',
    reply: 'Берём DY 260.',
    originalSelection: { version: 1, status: 'selected', query: 'DY 260', candidates: [dy260], selected: dy260 },
  }])
  const options = {
    enabled: true, profileLoader: async () => null,
    projectLoader: async () => ({ text: 'Бриф Актибио', sources: [], folderMedia }),
  }

  const followUp = await estimatePromptChatTurn(repo, 'p1', 'c1', 'gemini', 'Теперь подготовь видео 16:9 с упаковкой', [], true, async () => null, options)
  assert.equal(followUp[CHAT_PREPARATION]?.originalSelection?.status, 'selected')
  assert.equal(followUp[CHAT_PREPARATION]?.originalSelection?.selected?.path, dy260.path)

  const switched = await estimatePromptChatTurn(repo, 'p1', 'c1', 'gemini', 'Теперь покажи упаковку SY 130', [], true, async () => null, options)
  assert.equal(switched[CHAT_PREPARATION]?.originalSelection?.status, 'selected')
  assert.equal(switched[CHAT_PREPARATION]?.originalSelection?.selected?.path, sy130.path)
})

test('does not inject packaging onto board-referenced video cards and estimates realistic bounded media review cost', async t => {
  const { repo, job } = await fixture(t)
  const dy260: OriginalAsset = {
    path: 'Актибио/Пэкшоты.pptx/slides-2/image12.png', kind: 'image', checksum: '1'.repeat(64), bytes: 100, label: 'DY 260', sku: 'DY 260',
    source: { presentationPath: 'Актибио/Пэкшоты.pptx', presentationChecksum: 'a'.repeat(64),
      sourcePath: 'Актибио/Пэкшоты.pptx', sourceChecksum: 'a'.repeat(64),
      archiveEntry: 'ppt/media/image12.png', slideNumbers: [2], labels: ['DY 260'] },
  }
  const target = job.target as Extract<NonNullable<Job['target']>, { kind: 'prompt-chat' }>
  job.target = {
    ...target,
    preparation: {
      version: 1, modelId: 'gemini', prompt: 'Prompt', refs: [], estimatedInputTokens: 100, sources: [], contextHash: 'b'.repeat(64),
      originalSelection: { version: 1, status: 'selected', query: 'DY 260', candidates: [dy260], selected: dy260 },
    },
  }
  job.result = {
    text: JSON.stringify({
      reply: 'Карточки готовы',
      actions: [
        { kind: 'prepare-generation', title: 'Анимация кадра', mediaKind: 'video', prompt: 'Animate the product shot from board frame',
          references: [{ source: 'board', itemId: 'board-frame-1', kind: 'image', role: 'first frame from board' }] },
        { kind: 'prepare-generation', title: 'Кадр продукта', mediaKind: 'image', prompt: 'Product packshot on marble table', references: [] },
      ],
    }),
  }
  await finalizePromptChatJob(repo, job)
  const saved = await repo.findMessage('p1', 'c1', 'a1')
  const videoAction = saved?.actions?.find(action => action.kind === 'prepare-generation' && action.mediaKind === 'video')
  const imageAction = saved?.actions?.find(action => action.kind === 'prepare-generation' && action.mediaKind === 'image')
  assert.ok(videoAction && videoAction.kind === 'prepare-generation')
  assert.deepEqual(videoAction.references, [{ source: 'board', itemId: 'board-frame-1', kind: 'image', role: 'first frame from board' }])
  assert.ok(imageAction && imageAction.kind === 'prepare-generation')
  assert.ok(imageAction.references.some(ref => 'path' in ref && ref.path === dy260.path))

  const mediaFiles = [
    { path: 'Бриф.pptx', kind: 'text' as const, checksum: 't'.repeat(64), bytes: 1024, ref: `private-folder-media:${'t'.repeat(64)}`, textLength: 60_000 },
    ...Array.from({ length: 10 }, (_, idx) => ({
      path: `Пэкшоты.pptx/slides-${idx + 1}/image${idx + 1}.png`, kind: 'image' as const,
      checksum: `${idx}`.repeat(64).slice(0, 64), bytes: 100_000, ref: `private-folder-media:${`${idx}`.repeat(64).slice(0, 64)}`,
    })),
    { path: 'Референс.mp4', kind: 'video' as const, checksum: 'v'.repeat(64), bytes: 20_000_000, ref: `private-folder-media:${'v'.repeat(64)}` },
  ]
  const estimate = await estimatePromptChatTurn(repo, 'p1', 'c1', 'gemini', 'Изучи всё в папке', [], true, async () => null, {
    enabled: true, profileLoader: async () => null, projectLoader: async () => ({ text: '', sources: [], folderMedia: mediaFiles }),
  })
  assert.equal(estimate.requiresConfirmation, true)
  assert.ok(estimate.costUsd !== null && estimate.costUsd < 2, `expected bounded review cost < $2, got ${estimate.costUsd}`)
})

test('general question in PPTX folder does not trigger paid full-folder media review', async t => {
  const { repo } = await fixture(t)
  const mediaFiles = [
    ...Array.from({ length: 10 }, (_, idx) => ({
      path: `Пэкшоты.pptx/slides-${idx + 1}/image${idx + 1}.png`, kind: 'image' as const,
      checksum: `${idx}`.repeat(64).slice(0, 64), bytes: 100_000, ref: `private-folder-media:${`${idx}`.repeat(64).slice(0, 64)}`,
      provenance: {
        type: 'pptx-embedded' as const,
        presentationPath: 'Пэкшоты.pptx', presentationChecksum: 'p'.repeat(64),
        archiveEntry: `ppt/media/image${idx + 1}.png`, slideNumbers: [idx + 1],
      },
    })),
    { path: 'Референс.mp4', kind: 'video' as const, checksum: 'v'.repeat(64), bytes: 20_000_000, ref: `private-folder-media:${'v'.repeat(64)}` },
  ]
  const estimate = await estimatePromptChatTurn(
    repo, 'p1', 'c1', 'gemini', 'Как добавить сюда русскую озвучку и музыку?', [], true, async () => null,
    { enabled: true, profileLoader: async () => null, projectLoader: async () => ({ text: '', sources: [], folderMedia: mediaFiles }) },
  )
  assert.equal(estimate.requiresConfirmation, false)
  assert.equal(estimate.mediaReview, undefined)
})

test('folderContextEnabled=false strips folder context and media review even on explicit folder scan request', async t => {
  const { repo } = await fixture(t)
  let seenIncludeFolder: boolean | undefined
  const mediaFiles = [
    { path: 'Пэкшоты.pptx/slides-1/image2.png', kind: 'image' as const, checksum: '2'.repeat(64), bytes: 100_000, ref: `private-folder-media:${'2'.repeat(64)}` },
    { path: 'Референс.mp4', kind: 'video' as const, checksum: 'v'.repeat(64), bytes: 20_000_000, ref: `private-folder-media:${'v'.repeat(64)}` },
  ]
  const estimate = await estimatePromptChatTurn(
    repo, 'p1', 'c1', 'gemini', 'Изучи всё в папке', [], true, async () => null,
    {
      enabled: true,
      folderContextEnabled: false,
      profileLoader: async () => null,
      projectLoader: async (_repoRoot, _projectId, _question, _policy, options) => {
        seenIncludeFolder = options?.includeFolder
        return { text: options?.includeFolder === false ? '' : 'Folder dump', sources: [], folderMedia: mediaFiles }
      },
    },
  )
  assert.equal(seenIncludeFolder, false)
  assert.equal(estimate.requiresConfirmation, false)
  assert.equal(estimate.mediaReview, undefined)
})

test('explicit re-read folder request in PPTX folder still asks for paid media review confirmation', async t => {
  const { repo } = await fixture(t)
  const mediaFiles = [
    ...Array.from({ length: 10 }, (_, idx) => ({
      path: `Пэкшоты.pptx/slides-${idx + 1}/image${idx + 1}.png`, kind: 'image' as const,
      checksum: `${idx}`.repeat(64).slice(0, 64), bytes: 100_000, ref: `private-folder-media:${`${idx}`.repeat(64).slice(0, 64)}`,
      provenance: {
        type: 'pptx-embedded' as const,
        presentationPath: 'Пэкшоты.pptx', presentationChecksum: 'p'.repeat(64),
        archiveEntry: `ppt/media/image${idx + 1}.png`, slideNumbers: [idx + 1],
      },
    })),
    { path: 'Референс.mp4', kind: 'video' as const, checksum: 'v'.repeat(64), bytes: 20_000_000, ref: `private-folder-media:${'v'.repeat(64)}` },
  ]
  const estimate = await estimatePromptChatTurn(
    repo, 'p1', 'c1', 'gemini', 'Перечитай папку заново', [], true, async () => null,
    { enabled: true, folderContextEnabled: true, profileLoader: async () => null, projectLoader: async () => ({ text: '', sources: [], folderMedia: mediaFiles }) },
  )
  assert.equal(estimate.requiresConfirmation, true)
  assert.ok(estimate.mediaReview)
})

test('applyModeAndEffortRules emits both PLAN and DEPTH directives in job, workspace, and estimate', async t => {
  const { repo } = await fixture(t)
  await repo.appendMessages('p1', 'c1', [
    { id: 'u-plan-high', role: 'user', text: 'Plan deep analysis', createdAt: 10, assistantMode: 'plan', effort: 'high' },
    { id: 'u-plan-low', role: 'user', text: 'Plan quick outline', createdAt: 11, assistantMode: 'plan', effort: 'low' },
  ])

  const preparedHigh = await preparePromptChatJob(repo, {
    id: 'job-plan-high',
    kind: 'text',
    status: 'queued',
    model: 'claude',
    prompt: '',
    createdAt: 10,
    target: { kind: 'prompt-chat', projectId: 'p1', conversationId: 'c1', requestMessageId: 'u-plan-high', responseMessageId: 'a-plan-high' },
  } as Job)
  assert.match(preparedHigh.prompt, /\[COLLABORATION MODE: PLAN — READ-ONLY\]/u)
  assert.match(preparedHigh.prompt, /\[DEPTH PREFERENCE: DEEP\]/u)

  const preparedLow = await preparePromptChatJob(repo, {
    id: 'job-plan-low',
    kind: 'text',
    status: 'queued',
    model: 'claude',
    prompt: '',
    createdAt: 11,
    target: { kind: 'prompt-chat', projectId: 'p1', conversationId: 'c1', requestMessageId: 'u-plan-low', responseMessageId: 'a-plan-low' },
  } as Job)
  assert.match(preparedLow.prompt, /\[COLLABORATION MODE: PLAN — READ-ONLY\]/u)
  assert.match(preparedLow.prompt, /\[DEPTH PREFERENCE: FAST\]/u)

  const wsHigh = await prepareWorkspacePromptChatInstruction(repo, {
    projectId: 'p1', conversationId: 'c1', requestMessageId: 'u-plan-high', modelId: 'claude',
  }, async () => null)
  assert.match(wsHigh, /\[COLLABORATION MODE: PLAN — READ-ONLY\]/u)
  assert.match(wsHigh, /\[DEPTH PREFERENCE: DEEP\]/u)

  const est = await estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'Plan deep', [], false, async () => null, {
    enabled: true,
    assistantMode: 'plan',
    effort: 'high',
    profileLoader: async () => null,
    projectLoader: async () => ({ text: '', sources: [] }),
  })
  assert.match(est[CHAT_PREPARATION]?.prompt ?? '', /\[COLLABORATION MODE: PLAN — READ-ONLY\]/u)
  assert.match(est[CHAT_PREPARATION]?.prompt ?? '', /\[DEPTH PREFERENCE: DEEP\]/u)
})

test('estimatePromptChatTurn loads active profile when projectContextEnabled is false', async t => {
  const { repo } = await fixture(t)
  let calls = 0
  const est = await estimatePromptChatTurn(repo, 'p1', 'c1', 'gemini', 'Quick question', [], false, async () => null, {
    enabled: false,
    profileLoader: async () => {
      calls += 1
      return { id: 'prof-1', name: 'Studio', modelId: 'claude', systemPrompt: 'Stay concise.' }
    },
  })
  assert.equal(calls, 1)
  assert.equal(est.modelId, 'claude')
})

test('estimatePromptChatTurn prices image tokens and throws attachment-specific error on context overflow', async t => {
  const { repo } = await fixture(t)
  const opts = { enabled: false, profileLoader: async () => null }
  const est0 = await estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'Check images', [], false, async () => null, opts)
  const est2 = await estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'Check images', [
    { shapeId: 's1', kind: 'image', label: 'Image 1', src: '/media/1.png', width: 100, height: 100 },
    { shapeId: 's2', kind: 'image', label: 'Image 2', src: '/media/2.png', width: 100, height: 100 },
  ], false, async () => null, opts)
  assert.ok((est2.costUsd ?? 0) > (est0.costUsd ?? 0))

  const tooManyImages = Array.from({ length: 70 }, (_, idx) => ({
    shapeId: `img-${idx}`,
    kind: 'image' as const,
    label: `Image ${idx}`,
    src: '/media/1.png',
    width: 100,
    height: 100,
  }))
  await assert.rejects(
    () => estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'Too many', tooManyImages, false, async () => null, opts),
    /Attached images exceed the selected model context/u,
  )
})

test('preparePromptChatJob includes params.system_prompt in estimatedInputTokens and estimatePromptChatTurn prices video/audio attachments', async t => {
  const { repo, job } = await fixture(t)
  const basePrepared = await preparePromptChatJob(repo, job)
  const withSysPrepared = await preparePromptChatJob(repo, {
    ...job,
    params: { ...job.params, system_prompt: 'Studio director instructions. '.repeat(20) },
  })
  assert.ok(withSysPrepared.estimatedInputTokens > basePrepared.estimatedInputTokens)

  const opts = { enabled: false, profileLoader: async () => null }
  const estBase = await estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'Analyze media', [], false, async () => null, opts)
  const estVideoAudio = await estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'Analyze media', [
    { shapeId: 'v1', kind: 'video', label: 'Clip', src: '/media/clip.mp4', width: 100, height: 100 },
    { shapeId: 'a1', kind: 'audio', label: 'VO', src: '/media/vo.mp3', width: 100, height: 40 },
  ], false, async () => null, opts)
  assert.ok((estVideoAudio.costUsd ?? 0) > (estBase.costUsd ?? 0))

  const tooManyVideos = Array.from({ length: 40 }, (_, idx) => ({
    shapeId: `vid-${idx}`,
    kind: 'video' as const,
    label: `Clip ${idx}`,
    src: '/media/clip.mp4',
    width: 100,
    height: 100,
  }))
  await assert.rejects(
    () => estimatePromptChatTurn(repo, 'p1', 'c1', 'claude', 'Too many clips', tooManyVideos, false, async () => null, opts),
    /Attached media exceeds the selected model context/u,
  )
})
