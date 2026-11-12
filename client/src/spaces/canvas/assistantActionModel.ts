import type { CatalogModel } from '../../types'
import type { PrepareGenerationAction } from '../../../../packages/prompt-chat/actions.js'
import type { GenerationTarget } from '../../../../packages/assistant-generation/contract.js'

const equalAspect = (left: string, right: string) => {
  const a = left.split(':').map(Number), b = right.split(':').map(Number)
  return a.length === 2 && b.length === 2 && a.every(n => n > 0) && b.every(n => n > 0) && Math.abs(a[0] * b[1] - b[0] * a[1]) < 0.0001
}
const sizeAspects: Record<string, string> = { square: '1:1', square_hd: '1:1', landscape_4_3: '4:3', landscape_16_9: '16:9', portrait_4_3: '3:4', portrait_16_9: '9:16' }
/** Why a model cannot run this card, as an interface phrase with its values. */
export interface ActionModelRefusal { text: string; values?: Record<string, string | number> }
const SETTINGS_REFUSAL: ActionModelRefusal = { text: 'Settings do not fit' }
type ActionEvaluation = { target: GenerationTarget } | { refusal: ActionModelRefusal }
/** Build only declared settings for an explicitly visible model choice. No fallback at launch. */
function evaluateAction(action: PrepareGenerationAction, model: CatalogModel, prior?: GenerationTarget): ActionEvaluation {
  if (model.kind !== action.mediaKind) return { refusal: SETTINGS_REFUSAL }
  const counts = { image: 0, video: 0, audio: 0 }
  for (const ref of action.references) counts[ref.kind]++
  if (counts.image && !model.refs) return { refusal: { text: 'No image references' } }
  if (counts.video && !model.videoInputField) return { refusal: { text: 'No video references' } }
  if (counts.audio && !model.audioInputField) return { refusal: { text: 'No audio references' } }
  const fewest = Math.max(model.minImageRefs ?? 0, model.minVideoRefs ?? 0, model.minAudioRefs ?? 0)
  if (counts.image < (model.minImageRefs ?? 0) || counts.video < (model.minVideoRefs ?? 0) || counts.audio < (model.minAudioRefs ?? 0))
    return { refusal: { text: 'At least {0} references', values: { 0: fewest } } }
  // A model that takes pictures but names no limit is not assumed to take one: its server checks.
  if (model.maxImageRefs !== undefined && counts.image > model.maxImageRefs) return { refusal: { text: 'Up to {0} image references', values: { 0: model.maxImageRefs } } }
  if (counts.video > (model.maxVideoRefs ?? 1)) return { refusal: { text: 'Up to {0} video references', values: { 0: model.maxVideoRefs ?? 1 } } }
  if (counts.audio > (model.maxAudioRefs ?? 1)) return { refusal: { text: 'Up to {0} audio references', values: { 0: model.maxAudioRefs ?? 1 } } }
  if (action.references.length > (model.maxTotalRefs ?? 16)) return { refusal: { text: 'Up to {0} references', values: { 0: model.maxTotalRefs ?? 16 } } }
  // Independent reference roles cannot silently become first/last frames.
  if (model.endImageInputField && counts.image > 1) return { refusal: { text: 'Up to {0} image references', values: { 0: 1 } } }
  const retainingSettings = prior?.modelId === model.id
  if (retainingSettings && Object.keys(prior.params).some(name => name !== 'num_images' && !model.params.some(spec => spec.name === name))) return { refusal: SETTINGS_REFUSAL }
  const params: GenerationTarget['params'] = {}
  for (const spec of model.params ?? []) {
    if (spec.name === 'num_images') continue
    const value = prior?.modelId === model.id ? prior.params[spec.name] ?? spec.default : spec.default
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') params[spec.name] = value
  }
  for (const [name, value] of Object.entries(action.settings ?? {})) {
    if (!model.params.some(spec => spec.name === name) || name === 'num_images') return { refusal: SETTINGS_REFUSAL }
    params[name] = value
  }
  if (action.aspectRatio) {
    const spec = model.params.find(spec => ['aspect_ratio', 'aspect', 'image_size'].includes(spec.name) && spec.options?.length)
    const option = spec?.options?.find(option => equalAspect(sizeAspects[option.value] ?? option.value, action.aspectRatio!))
    if (!spec || !option) return { refusal: { text: 'No {0} format', values: { 0: action.aspectRatio } } }
    params[spec.name] = option.value
  }
  if (action.durationSeconds !== undefined) {
    const spec = model.params.find(spec => ['duration', 'duration_seconds'].includes(spec.name))
    if (!spec || action.mediaKind !== 'video') return { refusal: { text: 'No {0} sec duration', values: { 0: action.durationSeconds } } }
    if (spec.options?.length) {
      const option = spec.options.find(option => Number(option.value) === action.durationSeconds)
      if (!option) return { refusal: { text: 'No {0} sec duration', values: { 0: action.durationSeconds } } }
      params[spec.name] = option.value
    } else {
      const value = action.durationSeconds
      if (value < (spec.min ?? 0) || value > (spec.max ?? Infinity)
        || spec.step && Math.abs((value - (spec.min ?? 0)) / spec.step - Math.round((value - (spec.min ?? 0)) / spec.step)) > 0.0001) return { refusal: { text: 'No {0} sec duration', values: { 0: action.durationSeconds } } }
      params[spec.name] = value
    }
  }
  for (const spec of model.params) if (spec.activeWhen && !spec.activeWhen.values.includes(String(params[spec.activeWhen.name]))) {
    if (action.settings?.[spec.name] !== undefined) return { refusal: SETTINGS_REFUSAL }
    delete params[spec.name]
  }
  for (const spec of model.params) {
    const value = params[spec.name]
    if (value === undefined) continue
    if (spec.options?.length && !spec.options.some(option => option.value === String(value))
      && !(spec.autoWithRefs && action.references.length && value === 'auto')) return { refusal: SETTINGS_REFUSAL }
    if (spec.widget === 'boolean' && typeof value !== 'boolean') return { refusal: SETTINGS_REFUSAL }
    if (['number', 'slider', 'seed'].includes(spec.widget) && (typeof value !== 'number' || !Number.isFinite(value)
      || value < (spec.min ?? -Infinity) || value > (spec.max ?? Infinity)
      || spec.step && Math.abs((value - (spec.min ?? 0)) / spec.step - Math.round((value - (spec.min ?? 0)) / spec.step)) > 0.0001)) return { refusal: SETTINGS_REFUSAL }
  }
  return { target: { kind: action.mediaKind, modelId: model.id, params } }
}
export function assistantActionTarget(action: PrepareGenerationAction, model: CatalogModel, prior?: GenerationTarget): GenerationTarget | null {
  const result = evaluateAction(action, model, prior)
  return 'target' in result ? result.target : null
}
export interface ActionModelChoice { model: CatalogModel; preferred: boolean; target: GenerationTarget | null; refusal: ActionModelRefusal | null }
/** Every model of this kind, with the reason when it cannot run the card: a model that
 * silently disappears from the list reads as a missing model. Available ones come first. */
export function assistantActionChoices(action: PrepareGenerationAction, models: readonly CatalogModel[], prior?: GenerationTarget): ActionModelChoice[] {
  const seen = new Set<string>()
  return models.flatMap((model): ActionModelChoice[] => {
    const effective = action.references.length && model.pairId ? models.find(candidate => candidate.id === model.pairId) ?? model : model
    if (seen.has(effective.id) || effective.kind !== action.mediaKind) return []
    seen.add(effective.id)
    const isPrior = !!prior && (model.id === prior.modelId || effective.id === prior.modelId)
    // A card that fixes a result stays on that result's model; otherwise the prompt bar's choice leads.
    const named = action.modelId && models.some(candidate => candidate.id === action.modelId)
    const preferred = named ? model.id === action.modelId || effective.id === action.modelId : isPrior
    const result = evaluateAction(action, effective, isPrior ? { ...prior!, modelId: effective.id } : prior)
    return [{ model: effective, preferred, ...('target' in result ? { target: result.target, refusal: null } : { target: null, refusal: result.refusal }) }]
  }).sort((a, b) => Number(!!b.target) - Number(!!a.target) || Number(b.preferred) - Number(a.preferred))
}
export function assistantActionModels(action: PrepareGenerationAction, models: readonly CatalogModel[], prior?: GenerationTarget) {
  return assistantActionChoices(action, models, prior).flatMap(choice => choice.target ? [{ model: choice.model, target: choice.target, preferred: choice.preferred }] : [])
}
const ratioValue = (value: string) => { const [a, b] = value.split(':').map(Number); return a! / b! }
/** Formats any model of this kind offers, widest first, plus the one the card asked for. */
export function assistantActionFormats(action: PrepareGenerationAction, models: readonly CatalogModel[]): string[] {
  const found = new Set<string>(action.aspectRatio ? [action.aspectRatio] : [])
  for (const model of models) {
    if (model.kind !== action.mediaKind) continue
    const spec = model.params.find(spec => ['aspect_ratio', 'aspect', 'image_size'].includes(spec.name) && spec.options?.length)
    for (const option of spec?.options ?? []) {
      const value = sizeAspects[option.value] ?? option.value
      if (/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(value)) found.add(value)
    }
  }
  return [...found].sort((a, b) => ratioValue(b) - ratioValue(a))
}
/** The card with another format. The prompt names the format in words too, so that number
 * follows; anything else it says about the shape is left for the person to read. */
export function withActionFormat(action: PrepareGenerationAction, format: string): PrepareGenerationAction {
  const { aspectRatio: previous, ...rest } = action
  if (!format) return rest
  if (!previous || previous === format) return { ...rest, aspectRatio: format }
  const named = new RegExp(`(?<![\\d:.])${previous.replace(/\./gu, '\\.')}(?![\\d:])`, 'gu')
  return { ...rest, aspectRatio: format, prompt: action.prompt.replace(named, format) }
}
