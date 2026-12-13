import { planDockLaunch, type DockLaunchPlan, type DockLaunchState } from './actionDockLaunch'
import { resolveModelForAssistantGeneration } from './boardMemory'
import { baseModelOf, isAutoModelId, selectableModelId, selectSmartModel, smartRefsFor } from './smartModelSelection'
import type { CanvasItem } from './konva/types'
import { generationTarget, type GenerationTarget } from '../../../../packages/assistant-generation/contract.js'
import { materializeModelParams } from './modelParamContract'
import type { CatalogModel } from '../../types'
import { applyOutputDimensions, type ActionModelRefusal } from './assistantActionModel'
import { requestedVideoSettings } from './requestedVideoSettings'
import type { AssistantPlanExecutionContext } from './assistantAsk'
import type { Translate } from '../../i18n'
import type { AssistantCanvasPrompt } from './promptChatTypes'
import type { SelectionRef } from './konva/selection'

export function planRevisionDraft(context: AssistantPlanExecutionContext, models: readonly CatalogModel[]) {
  const target = context.generationTarget
  const pickerId = selectableModelId(models, target?.modelId)
  return {
    text: context.originalText,
    refs: context.refs.map(ref => ({ ...ref })),
    model: target && pickerId ? { kind: target.kind, pickerId, params: { ...target.params } } : undefined,
  }
}

type PlanVideoSettings =
  | { target: GenerationTarget | undefined; pickerModelId: null }
  | { target: GenerationTarget; pickerModelId: string }
  | { refusal: ActionModelRefusal }

export function planSettingsError(refusal: ActionModelRefusal, t: Translate): string {
  return t('Cannot run this plan with the saved model ({0}). Revise the plan or prepare a new one with another model.', { 0: t(refusal.text, refusal.values) })
}

/** Apply only the output settings explicitly supplied by the author of the plan. */
export function resolvePlanVideoSettings(
  target: GenerationTarget | undefined, models: readonly CatalogModel[], text: string,
): PlanVideoSettings {
  if (target?.kind !== 'video') return { target, pickerModelId: null }
  const settings = requestedVideoSettings(text)
  if (!Object.keys(settings).length) return { target, pickerModelId: null }
  const model = models.find(candidate => candidate.id === target.modelId && candidate.kind === 'video')
  if (!model) return { refusal: { text: 'The prepared model is unavailable. Ask Assistant to review the prompt for another model.' } }
  const overrides: GenerationTarget['params'] = {}
  const refusal = applyOutputDimensions({ ...settings, mediaKind: 'video' }, model, overrides)
  if (refusal) return { refusal }
  if (settings.audio !== undefined) {
    const audio = model.params.find(spec => spec.name === 'generate_audio' && spec.widget === 'boolean')
    if (!audio) return { refusal: { text: 'This model has no audio switch' } }
    overrides[audio.name] = settings.audio
  }
  const params = { ...target.params, ...overrides }
  for (const spec of model.params) {
    if (spec.name in overrides && spec.activeWhen && !spec.activeWhen.values.includes(String(params[spec.activeWhen.name]))) {
      return { refusal: { text: 'Settings do not fit' } }
    }
  }
  return { target: { ...target, params }, pickerModelId: baseModelOf(models, model).id }
}

/** Resolve exactly as the later Assistant launch, including Auto and board-memory preferences. */
export function targetForAssistant(state: Parameters<typeof planAssistantCanvasLaunch>[0], requiredKind?: 'video') {
  const manual = state.models.find(model => model.id === state.modelId)
  if (requiredKind && (manual ? manual.kind !== requiredKind : state.kind !== requiredKind)) {
    // The image dock's picker and parameters apply to images. Resolve a model
    // for the expressly requested video without changing that dock preference.
    state = { ...state, kind: requiredKind, modelId: null, params: {} }
  } else if (manual && (manual.kind === 'image' || manual.kind === 'video')) state = { ...state, kind: manual.kind }
  const launch = planAssistantCanvasLaunch(state)
  const model = launch.batch.requests[0]?.plan.model ?? launch.selection.panelModel
  if (!model) throw Error(launch.selection.error || 'Choose a generation model before preparing a media prompt.')
  const params = launch.batch.requests[0]?.plan.params ?? materializeModelParams(model, state.params, { hasMediaRefs: state.refs.some(ref => ref.kind !== 'text') })
  const target = generationTarget({ kind: state.kind, modelId: model.id, params })
  if (!requiredKind) return target
  const resolved = resolvePlanVideoSettings(target, state.models, state.prompt)
  // Planning can still explore a brief whose duration exceeds one clip.
  // Run this plan validates the saved request before preparing a generation.
  return 'target' in resolved ? resolved.target : target
}

/**
 * Assistant answers are a batch even though each prompt becomes one server
 * job.  Keep the same all-or-nothing cost estimate used by the dock: an
 * unknown request price must not be presented as a precise aggregate.
 */
export function assistantAggregateEstimatedCost(
  launches: readonly { batch: { totalCost: number | null } }[],
): number | null {
  const costs = launches.map((launch) => launch.batch.totalCost)
  if (!costs.every((cost) => typeof cost === 'number' && Number.isFinite(cost) && cost >= 0)) return null
  const total = (costs as number[]).reduce((sum, cost) => sum + cost, 0)
  return Math.round(total * 1_000_000) / 1_000_000
}

/** Freeze the references for one assistant card without flattening cards into
 * a shared list.  `undefined` preserves legacy message-level refs; an empty
 * array is an intentional no-reference card. */
export function refsForAssistantPrompt(
  prompt: Pick<AssistantCanvasPrompt, 'refs'>,
  fallback: readonly SelectionRef[],
): SelectionRef[] {
  return (prompt.refs === undefined ? fallback : prompt.refs).map(ref => ({ ...ref }))
}

/** The assistant uses the same reference and model contract as the prompt dock. */
export function planAssistantCanvasLaunch(
  state: Omit<DockLaunchState, 'kind'> & {
    kind: 'image' | 'video'
    items: readonly CanvasItem[]
    /** Explicitly frozen per-request preference; omitted keeps legacy ON behavior. */
    boardMemoryEnabled?: boolean
  },
): DockLaunchPlan {
  const autoSelection = isAutoModelId(state.modelId)
  const explicitModel = autoSelection
    ? undefined
    : state.models.find(model => model.id === state.modelId && model.kind === state.kind)
  const memoryModel = autoSelection && state.boardMemoryEnabled !== false
    ? resolveModelForAssistantGeneration(state.items, state.models, state.kind)
    : undefined
  const memorySelection = memoryModel
    ? selectSmartModel({
        models: state.models,
        defaults: state.defaults,
        kind: state.kind,
        modelId: memoryModel.id,
        refs: smartRefsFor(state.kind, state.refs.map(ref => ({ kind: ref.kind }))),
      })
    : null
  const rememberedModelId = memorySelection?.error ? state.modelId : memoryModel?.id
  return planDockLaunch({
    ...state,
    // A stale/manual id must reach the shared selector and produce its clear
    // catalog/kind error.  Falling back to Auto here would silently run a
    // different model after a catalog refresh.
    modelId: explicitModel?.id ?? (autoSelection ? (rememberedModelId ?? null) : state.modelId),
    // Keep the effective/manual values from the dock.  The launch planner
    // materializes only fields supported by the resolved model and fills the
    // rest from its schema defaults; clearing the values here made an
    // assistant launch silently reset a user's compact controls whenever Auto
    // or board-memory selection was involved.
    params: structuredClone(state.params),
    refs: state.refs.map(ref => ({ ...ref })),
    batchMode: 'together',
    count: 1,
    sketchTarget: null,
    textPreparation: undefined,
  })
}
