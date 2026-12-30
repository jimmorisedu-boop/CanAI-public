import type { GenRef, ProjectSource, ServerStatus } from '../../types'
import { askConfirm } from '../../ui/confirmBus'
import {
  trackFailedGeneration,
  type GenerationRetryDescriptor,
} from './generationRegistry'
import { createGenerationLaunch, launchGenerationVariants } from './generationLaunches'
import { shouldAskLocalCostConfirmation } from './generationEstimate'
import { acceptsImageReference } from './genOptions'
import type { GenerationComposerRequest } from './generationComposerBus'
import type { ActionDockMode } from './ActionDock'
import {
  dockAttemptConsentInput,
  planDockLaunch,
  type DockLaunchState,
} from './actionDockLaunch'
import type { UseDockHelperRunsResult } from './useDockHelperRuns'
import {
  dockHelperEligibility,
  helperInstruction,
  helperSampleRefs,
  preparedPromptProblem,
  applyPreparedPrompt,
  helperLaunchConfirmation,
} from './dockHelper'
import { executeDockHelperRun } from './dockHelperRun'
import { canvasActionTransport } from './canvasActionTransport'
import type { AssistantSelectionInfo } from './AssistantPresets'
import type { CanvasStore } from './konva/canvasStore'
import { isGifReference, toGenRefs, type SelectionRef } from './konva/selection'
import { exportImageWithSketch } from './konva/sketchExport'
import type { GenerationPreparation, useGeneration } from './useGeneration'

type GenerationHooks = ReturnType<typeof useGeneration>

export interface PromptBarSubmitDeps {
  getMode: () => ActionDockMode
  getCurrentProjectId: () => string
  ready: boolean
  generationAvailable: boolean
  generationReady: boolean
  projectId: string
  projectSource: ProjectSource
  kind: 'image' | 'video' | 'audio'
  dockState: DockLaunchState
  composerRefs: SelectionRef[]
  prompt: string
  params: Record<string, unknown>
  sketchTarget: string | null
  modelRefusal: string | null
  serverStatus: ServerStatus | null
  confirmCostAboveUsd: number
  compact: boolean
  selectedAssistant: AssistantSelectionInfo
  helperEligibility: ReturnType<typeof dockHelperEligibility>
  helperEstimate: number
  helperRuns: UseDockHelperRunsResult
  store: CanvasStore
  prepare: GenerationHooks['prepare']
  approvePreparedGenerationQuotes: GenerationHooks['approvePreparedGenerationQuotes']
  start: GenerationHooks['start']
  setLocalError: (error: string | null) => void
  setDismissedModelRefusal: (refusal: string | null) => void
  setCompactSettingsOpen: (open: boolean) => void
}

export async function executePromptBarSubmit(
  deps: PromptBarSubmitDeps,
  override?: GenerationComposerRequest,
): Promise<void> {
  if (deps.getMode() !== 'make') return
  if (!deps.ready) return
  if (!deps.generationAvailable) {
    deps.setLocalError(deps.projectSource === 'cloud'
      ? "Generation is not available: connect to the team server in the settings."
      : "Generation is not available: add the fal.ai key in the settings.")
    return
  }
  if (!deps.generationReady) {
    deps.setLocalError("Generation is not available: wait for the model catalog or click “Repeat”.")
    return
  }

  // Freeze both text and refs before any frame extraction, upload, quote or
  // generation request. A new selection while the request is preparing must
  // never alter the paid request that the user just admitted.
  // Без подсказки помощника уходит ровно то, что показано чипами: по тем же
  // референсам построены предпросмотр, цена и согласие.
  const launchState: DockLaunchState = {
    ...deps.dockState,
    refs: (override?.refs ?? deps.composerRefs).map((ref) => ({ ...ref })),
    prompt: override?.prompt ?? deps.prompt,
    params: structuredClone(deps.params),
    sketchTarget: override ? null : deps.sketchTarget,
  }
  const activeSketchTarget = launchState.sketchTarget
  const launchPlan = planDockLaunch(launchState)
  const batch = launchPlan.batch
  if (batch.admission.error) {
    if (!override && batch.admission.error === deps.modelRefusal) {
      // Отказ подбора модели уже стоит под полем и уйдёт сам, когда набор
      // изменится. Закреплять его копией незачем — только вернуть на глаза.
      deps.setLocalError(null)
      deps.setDismissedModelRefusal(null)
    } else {
      deps.setLocalError(batch.admission.error)
    }
    return
  }
  if (batch.requests.length === 0 || batch.requests.some((request) => !request.plan.text && !request.plan.model?.promptOptional)) return
  if (batch.requests.some((request) => (
    request.plan.refsToSend.some(isGifReference) && !acceptsImageReference(request.plan.model)
  ))) {
    deps.setLocalError("This model does not accept GIF images. Select a model with a reference picture or remove the GIF.")
    return
  }
  deps.setLocalError(null)

  const estimatedCost = batch.totalCost
  const firstPlan = batch.requests[0]?.plan
  const helperActive = Boolean(deps.helperEligibility.eligible && deps.selectedAssistant.id)
  const helperCost = helperActive && estimatedCost !== null ? estimatedCost + deps.helperEstimate : deps.helperEstimate
  const helperConf = helperActive && estimatedCost !== null && deps.selectedAssistant.id
    ? helperLaunchConfirmation(
        firstPlan?.model?.name ?? "default",
        deps.selectedAssistant.name || "Assistant",
        deps.helperEstimate,
        estimatedCost,
        batch.jobs,
      )
    : null
  const costToCheck = helperActive ? helperCost : estimatedCost
  // Дешёвое уходит молча — вопрос перед каждым запуском мешал бы сериям.
  // Для «Изменить каждое» здесь одна aggregate-проверка до создания всех
  // рядов; отмена не оставляет призрачных карточек.
  if (costToCheck !== null && shouldAskLocalCostConfirmation(
    deps.projectSource, Boolean(deps.serverStatus?.falConfigured), costToCheck, deps.confirmCostAboveUsd,
  )) {
    if (deps.compact) deps.setCompactSettingsOpen(true)
    const rows: Array<[string, string]> = helperConf
      ? helperConf.rows
      : [
          ["Model", firstPlan?.model?.name ?? "default"],
          ["Tasks", `${batch.jobs}`],
        ]
    const title = helperConf ? helperConf.title : `Run for $${costToCheck.toFixed(2)}?`
    const confirmLabel = helperConf ? helperConf.confirmLabel : `Run for $${costToCheck.toFixed(2)}`
    const ok = await askConfirm({
      title,
      rows,
      confirmLabel,
    })
    if (!ok) {
      deps.setLocalError("Run cancelled.")
      return
    }
    if (deps.getMode() !== 'make') return
  }

  let effectiveBatch = batch
  if (helperActive && deps.selectedAssistant.id) {
    const runId = `prep_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const controller = new AbortController()
    deps.helperRuns.registerRun(runId, controller, deps.selectedAssistant.name || "Assistant")

    const sampleRefs = helperSampleRefs(deps.composerRefs, launchPlan.mode)
    let sampleGenRefs: GenRef[] = []
    try {
      sampleGenRefs = await toGenRefs(sampleRefs, 'image')
    } catch (err) {
      deps.helperRuns.unregisterRun(runId)
      deps.setLocalError(err instanceof Error ? err.message : "Failed to prepare references.")
      return
    }
    const instruction = helperInstruction(
      launchState.prompt,
      launchState.refs.filter((r) => r.kind === 'text'),
    )
    const imageGenRefs = sampleGenRefs.filter((r): r is { kind: 'image'; src: string; assetId?: string; width?: number; height?: number; role?: string } => r.kind === 'image')

    const runResult = await executeDockHelperRun({
      projectRef: { source: deps.projectSource, id: deps.projectId },
      prompt: instruction,
      refs: imageGenRefs,
      assistantId: deps.selectedAssistant.id,
      profileVersionId: deps.selectedAssistant.versionId ?? undefined,
      idempotencyKey: runId,
      transport: canvasActionTransport,
      signal: controller.signal,
      isCurrentScope: () => deps.getMode() === 'make' && deps.getCurrentProjectId() === deps.projectId,
      askConfirm: async (confirmParams) => {
        return askConfirm({
          title: confirmParams.title,
          rows: confirmParams.rows,
          confirmLabel: confirmParams.confirmLabel,
        })
      },
      expectedEstimateUsd: deps.helperEstimate,
    })

    deps.helperRuns.unregisterRun(runId)

    if (runResult.status === 'cancelled') {
      deps.setLocalError("Run cancelled.")
      return
    }
    if (runResult.status === 'stale') {
      return
    }
    if (runResult.status === 'error') {
      deps.setLocalError(`The assistant did not prepare the request - nothing was launched: ${runResult.error}`)
      return
    }

    const problem = preparedPromptProblem(runResult.prompt, launchPlan.mode, sampleRefs.length)
    if (problem) {
      deps.setLocalError(`The assistant did not prepare the request - nothing was launched: ${problem}`)
      return
    }

    effectiveBatch = applyPreparedPrompt(batch, runResult.prompt)
  }

  type PendingBatch = {
    request: (typeof effectiveBatch.requests)[number]
    launch: ReturnType<typeof createGenerationLaunch>
    slots: string[]
    genRefs?: Awaited<ReturnType<typeof toGenRefs>>
    retry?: GenerationRetryDescriptor
  }
  const pendingBatches: PendingBatch[] = []
  try {
    // Every placeholder is committed synchronously before the first async
    // media conversion or cloud preflight. If the selection changes now,
    // these rows still belong to the frozen request below.
    for (const request of effectiveBatch.requests) {
      const plan = request.plan
      const n = plan.jobs
      const launch = createGenerationLaunch({
        variantCount: n,
        projectId: deps.projectId,
        promptPreview: plan.text.trim().slice(0, 120),
        modelId: plan.model?.id,
        modelName: plan.model?.name ?? "Generation",
        estimatedTotalCostUsd: request.estimatedCost ?? undefined,
        createdAt: Date.now(),
      })
      const slots = deps.store.addPendingRow(n, {
        kind: deps.kind,
        label: plan.model?.name ?? "Generation",
        anchorIds: plan.anchorIds.length > 0 ? plan.anchorIds : undefined,
        aspect: plan.aspect,
        prompt: plan.text,
        // На карточке и объекте — модель ИЗ СПИСКА: по ней строка сведений,
        // подписи сравнения и возврат модели в док двойным кликом. Номер
        // варианта («…-edit») в списке выбрать нельзя. В запрос, котировку и
        // описание повтора ниже идёт сама запускаемая модель.
        modelId: (request.baseModel ?? plan.model)?.id ?? undefined,
        referenceIds: request.refs.map((ref) => ref.shapeId),
        usedReferences: false,
        launch,
      })
      pendingBatches.push({ request, launch, slots })
    }

    await Promise.all(pendingBatches.map(async (entry) => {
      const plan = entry.request.plan
      const genRefs = activeSketchTarget
        ? [{
            kind: 'image' as const,
            src: await exportImageWithSketch(
              deps.store,
              activeSketchTarget,
              deps.store.getItem(activeSketchTarget)?.src ?? '',
            ),
          }]
        : await toGenRefs(plan.refsToSend, deps.kind)
      entry.genRefs = genRefs
      const genParams = Object.keys(plan.params).length ? plan.params : undefined
      const retry: GenerationRetryDescriptor = {
        kind: deps.kind,
        prompt: plan.text,
        refs: structuredClone(genRefs),
        model: plan.model?.id ?? undefined,
        params: genParams ? structuredClone(genParams) : undefined,
        projectRef: { source: deps.projectSource, id: deps.projectId },
      }
      entry.retry = retry
      for (const slotId of entry.slots) {
        deps.store.updatePending(slotId, {
          usedReferences: genRefs.length > 0,
          retry,
        }, { system: true })
      }
    }))
    if (deps.getMode() !== 'make') {
      for (const entry of pendingBatches) {
        for (const slotId of entry.slots) deps.store.failPendingById(slotId, "Run cancelled.")
      }
      return
    }

    const results = await Promise.all(pendingBatches.map(async (entry) => {
      const plan = entry.request.plan
      const genRefs = entry.genRefs ?? []
      const genParams = Object.keys(plan.params).length ? plan.params : undefined
      const retry = entry.retry ?? {
        kind: deps.kind,
        prompt: plan.text,
        refs: structuredClone(genRefs),
        model: plan.model?.id ?? undefined,
        params: genParams ? structuredClone(genParams) : undefined,
        projectRef: { source: deps.projectSource, id: deps.projectId },
      }
      return launchGenerationVariants({
        slots: entry.slots,
        launch: entry.launch,
        ...(deps.projectSource === 'cloud' ? {
          prepare: (variant, slotId) => deps.prepare(
            deps.kind,
            plan.text,
            genRefs,
            plan.model?.id ?? undefined,
            genParams,
            slotId,
            dockAttemptConsentInput({
              projectRef: launchState.projectRef,
              kind: deps.kind,
              mode: launchPlan.mode,
              request: entry.request,
              genRefs,
              mediaTransferConsent: true,
            }),
          ),
          approve: deps.approvePreparedGenerationQuotes,
        } : {}),
        start: (variant, slotId, prepared) => deps.start(
          deps.kind,
          plan.text,
          genRefs,
          plan.model?.id ?? undefined,
          genParams,
          variant,
          slotId,
          prepared as GenerationPreparation | undefined,
        ),
        recordFailure: (variant, message) => trackFailedGeneration(
          { kind: 'canvas', projectId: deps.projectId },
          deps.kind,
          retry,
          variant,
          message,
        ),
        bindJob: (slotId, jobId) => deps.store.setPendingJob(slotId, jobId),
        failSlot: (slotId, message) => deps.store.failPendingById(slotId, message),
        failLaunch: (slotId, jobId, message) => deps.store.updatePending(
          slotId,
          { jobId, status: 'error', error: message },
          { system: true },
        ),
        fallbackError: "Failed to start generation",
      })
    }))
    const failedCount = results.reduce((sum, result) => sum + result.failedCount, 0)
    if (failedCount > 0) {
      if (deps.compact && !deps.generationAvailable) deps.setCompactSettingsOpen(true)
      deps.setLocalError(`Tasks did not start: ${failedCount} from ${batch.jobs}`)
    }
  } catch (err) {
    for (const entry of pendingBatches) {
      if (!entry.genRefs) {
        for (const slotId of entry.slots) deps.store.failPendingById(slotId, err instanceof Error ? err.message : "Failed to prepare generation")
      }
    }
    if (deps.compact && !deps.generationAvailable) deps.setCompactSettingsOpen(true)
    deps.setLocalError(err instanceof Error ? err.message : "Failed to start generation")
  }
}
