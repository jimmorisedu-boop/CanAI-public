import type { CatalogDefaults, CatalogModel, GenRef, ProjectSource, ServerStatus } from '../../types'
import { askConfirm } from '../../ui/confirmBus'
import { sameGenerationTarget, type GenerationTarget } from '../../../../packages/assistant-generation/contract.js'
import type { Translate } from '../../i18n/context.js'
import type { ActionDockMode } from './ActionDock'
import { createGenerationLaunch } from './generationLaunches'
import { shouldAskLocalCostConfirmation } from './generationEstimate'
import { assistantAggregateEstimatedCost, planAssistantCanvasLaunch, refsForAssistantPrompt } from './assistantCanvasLaunch'
import type { AssistantCanvasPrompt } from './promptChatTypes'
import type { CanvasStore } from './konva/canvasStore'
import { toGenRefs, type SelectionRef } from './konva/selection'
import type { GenerationPreparation, useGeneration } from './useGeneration'

type GenerationHooks = ReturnType<typeof useGeneration>

export interface AssistantCanvasDispatchDeps {
  getMode: () => ActionDockMode
  ready: boolean
  generationAvailable: boolean
  generationReady: boolean
  projectId: string
  projectSource: ProjectSource
  models: CatalogModel[]
  defaults?: CatalogDefaults
  modelId: string | null
  params: Record<string, unknown>
  store: CanvasStore
  serverStatus: ServerStatus | null
  confirmCostAboveUsd: number
  boardMemoryEnabled: boolean
  prepare: GenerationHooks['prepare']
  approvePreparedGenerationQuotes: GenerationHooks['approvePreparedGenerationQuotes']
  start: GenerationHooks['start']
  focusOnPendingSlots: (slotIds: string[]) => void
  setLocalError: (error: string | null) => void
  t: Translate
}

export interface AssistantCanvasDispatchRequest {
  promptsToRun: AssistantCanvasPrompt[]
  requestedKind?: 'image' | 'video'
  sourceRefs?: SelectionRef[]
  requestBoardMemoryEnabled?: boolean
  requestedTarget?: GenerationTarget
  onSlotsPlaced?: (slotIds: string[]) => void
}

export async function dispatchAssistantCanvasGeneration(
  deps: AssistantCanvasDispatchDeps,
  request: AssistantCanvasDispatchRequest,
): Promise<string[]> {
  const {
    promptsToRun,
    requestedKind,
    sourceRefs = [],
    requestBoardMemoryEnabled,
    requestedTarget,
    onSlotsPlaced,
  } = request

  if (!deps.ready) return []
  deps.setLocalError(null)
  if (!deps.generationAvailable) {
    deps.setLocalError(deps.projectSource === 'cloud'
      ? "Generation is not available: connect to the team server in the settings."
      : "Generation is not available: add the fal.ai key in the settings.")
    return []
  }
  if (!deps.generationReady) {
    deps.setLocalError("Generation is not available: wait for the model catalog or click “Repeat”.")
    return []
  }
  if (promptsToRun.length === 0) return []
  const hasPerCardTargets = promptsToRun.some(prompt => prompt.generationTarget !== undefined)
  if (requestedTarget && requestedKind && requestedTarget.kind !== requestedKind && !hasPerCardTargets) {
    deps.setLocalError(deps.t('The model or settings changed. Ask Assistant to review this prompt again, or use Use prompt to restore its setup.'))
    return []
  }

  // 1. Определение типа медиа: видео или картинка
  const effKind: 'image' | 'video' = requestedTarget?.kind ?? requestedKind ?? (
    promptsToRun.some((p) => /видео|ролик|motion|video|клип|анимац/i.test(p.prompt)) ? 'video' : 'image'
  )

  // Источники берём из исходного сообщения, а не из нового выделения.
  const frozenRefs = sourceRefs.map(ref => ({ ...ref }))
  // The current board switch is an upper bound: disabling it now must stop
  // late/manual dispatches, while a response created with it disabled stays
  // disabled even if the user re-enables the board preference meanwhile.
  const useBoardMemory = deps.boardMemoryEnabled && requestBoardMemoryEnabled !== false
  const launchKinds = promptsToRun.map(item => item.generationTarget?.kind ?? effKind)
  const launches = promptsToRun.map((item, index) => {
    // An explicit per-card refs array (including an intentional empty array)
    // wins over the message-level refs.  Legacy suggestions omit `refs` and
    // retain the original shared-reference behaviour.
    const cardRefs = refsForAssistantPrompt(item, frozenRefs)
    const cardTarget = item.generationTarget
    return planAssistantCanvasLaunch({
      projectRef: { source: deps.projectSource, id: deps.projectId },
      kind: launchKinds[index]!,
      models: deps.models,
      defaults: deps.defaults,
      modelId: cardTarget?.modelId ?? deps.modelId,
      params: cardTarget ? { ...cardTarget.params } : deps.params,
      refs: cardRefs,
      prompt: item.prompt,
      count: 1,
      batchMode: 'together',
      sketchTarget: null,
      itemById: id => deps.store.getItem(id),
      items: deps.store.getItems(),
      boardMemoryEnabled: useBoardMemory,
    })
  })
  const invalid = launches.find(launch => launch.batch.admission.error || !launch.batch.requests[0])
  if (launches.some((launch, index) => {
    const expected = promptsToRun[index]?.generationTarget ?? requestedTarget
    return expected !== undefined && !sameGenerationTarget(expected, {
      kind: launchKinds[index]!,
      modelId: launch.batch.requests[0]?.plan.model?.id ?? '',
      params: launch.batch.requests[0]?.plan.params ?? {},
    })
  })) {
    deps.setLocalError(deps.t('The model or settings changed. Ask Assistant to review this prompt again, or use Use prompt to restore its setup.'))
    return []
  }
  if (invalid) {
    deps.setLocalError(invalid.batch.admission.error || "Failed to prepare generation from helper response")
    return []
  }

  // Freeze launch metadata and convert every reference before opening a
  // consent dialog or sending a quote.  The selection/model/params may
  // change while an async preflight is running, but these entries remain the
  // exact requests that the user is about to approve.
  const entries = launches.map((launchPlan, index) => {
    const plan = launchPlan.batch.requests[0]!.plan
    const portraitAction = promptsToRun[index]?.portraitAction
    const launch = createGenerationLaunch({
      variantCount: 1,
      projectId: deps.projectId,
      promptPreview: plan.text.trim().slice(0, 120),
      modelId: plan.model?.id,
      modelName: plan.model?.name ?? "Generation",
      estimatedTotalCostUsd: launchPlan.batch.totalCost ?? undefined,
      createdAt: Date.now(),
      ...(portraitAction?.stage === 'portrait'
        ? {
            portraitOrigin: {
              conversationId: portraitAction.conversationId,
              messageId: portraitAction.messageId,
              actionIndex: portraitAction.actionIndex,
            },
          }
        : {}),
    })
    return {
      launchPlan,
      plan,
      kind: launchKinds[index]!,
      launch,
      // `prepare` needs a canvas target to quote a cloud request.  This id
      // is only a preflight address; the paid submit below uses the real
      // placeholder id and the same immutable quote/idempotency options.
      preflightSlotId: `assistant-preflight-${launch.launchId}`,
    }
  })

  let frozenEntries: Array<(typeof entries)[number] & { genRefs: GenRef[]; prepared?: GenerationPreparation }>
  try {
    frozenEntries = await Promise.all(entries.map(async (entry) => ({
      ...entry,
      genRefs: await toGenRefs(entry.plan.refsToSend, entry.kind),
    })))
  } catch (err) {
    deps.setLocalError(err instanceof Error ? err.message : "Failed to prepare references for generation")
    return []
  }

  // Local fal jobs have no server quote.  Reuse the dock's threshold and
  // one aggregate dialog so ten individually cheap prompts cannot bypass a
  // confirmation required for their combined amount.
  const estimatedTotal = assistantAggregateEstimatedCost(launches)
  if (estimatedTotal !== null && shouldAskLocalCostConfirmation(
    deps.projectSource,
    Boolean(deps.serverStatus?.falConfigured),
    estimatedTotal,
    deps.confirmCostAboveUsd,
  )) {
    const firstPlan = entries[0]?.plan
    const ok = await askConfirm({
      title: `Run for $${estimatedTotal.toFixed(2)}?`,
      rows: [
        ["Model", firstPlan?.model?.name ?? "default"],
        ["Tasks", `${entries.length}`],
      ],
      confirmLabel: `Run for $${estimatedTotal.toFixed(2)}`,
    })
    if (!ok) {
      deps.setLocalError("Run cancelled.")
      return []
    }
    if (deps.getMode() !== 'discuss') return []
  }

  // Cloud quotes are all fetched before any placeholder or paid submit is
  // created.  A single approval covers the exact batch; a missing quote or
  // one rejected preflight aborts the whole response, never a partial set.
  if (deps.projectSource === 'cloud') {
    const preflight = await Promise.allSettled(frozenEntries.map((entry) => (
      deps.prepare(
        entry.kind,
        entry.plan.text,
        entry.genRefs,
        entry.plan.model?.id,
        Object.keys(entry.plan.params).length ? entry.plan.params : undefined,
        entry.preflightSlotId,
      )
    )))
    const failed = preflight.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) {
      deps.setLocalError(failed.reason instanceof Error ? failed.reason.message : "Failed to get generation quote")
      return []
    }
    const prepared = preflight.map((result) => (result as PromiseFulfilledResult<GenerationPreparation>).value)
    if (prepared.some((value) => !value.quote)) {
      deps.setLocalError("Could not get full quote for all options - nothing running.")
      return []
    }
    frozenEntries = frozenEntries.map((entry, index) => ({ ...entry, prepared: prepared[index] }))
    const approved = await deps.approvePreparedGenerationQuotes(frozenEntries.map((entry) => ({
      variant: { ...entry.launch, variantIndex: 1 },
      slotId: entry.preflightSlotId,
      value: entry.prepared!,
    })))
    if (!approved) {
      deps.setLocalError("Run cancelled.")
      return []
    }
    if (deps.getMode() !== 'discuss') return []
  }

  // 3. Создание карточек ожидающих генераций на канвасе.  Keep the
  // already-created ids if a later UI operation fails: AssistantShelf uses
  // a non-empty result to keep its one-dispatch claim.  Releasing that claim
  // after a partial placement would let a second click pay for duplicates.
  const placedSlotIds: string[] = []
  try {
    for (const entry of frozenEntries) {
      const { plan, launch } = entry
      const slots = deps.store.addPendingRow(1, {
        kind: entry.kind,
        label: plan.model?.name ?? "Generation",
        anchorIds: plan.anchorIds.length ? plan.anchorIds : undefined,
        aspect: plan.aspect,
        prompt: plan.text,
        modelId: plan.model?.id,
        launch,
      })

      const slotId = slots[0]
      if (slotId) {
        placedSlotIds.push(slotId)

        // Запуск задачи в фоне
        void (async () => {
          try {
            const jobId = await deps.start(
              entry.kind,
              plan.text,
              entry.genRefs,
              plan.model?.id,
              Object.keys(plan.params).length ? plan.params : undefined,
              { ...launch, variantIndex: 1 },
              slotId,
              entry.prepared,
            )
            deps.store.setPendingJob(slotId, jobId)
          } catch (err) {
            deps.store.failPendingById(slotId, err instanceof Error ? err.message : "Generation error")
          }
        })()
      }
    }

    // 4. Плавный перенос камеры к месту, где начались генерации
    if (placedSlotIds.length > 0) {
      // Let staged Assistant cards bind their exact portrait launch before a
      // very fast demo/local job can replace a pending row with its result.
      onSlotsPlaced?.([...placedSlotIds])
      deps.focusOnPendingSlots(placedSlotIds)
    }
  } catch (err) {
    deps.setLocalError(err instanceof Error ? err.message : "Failed to place generation on canvas")
  }

  return placedSlotIds
}
