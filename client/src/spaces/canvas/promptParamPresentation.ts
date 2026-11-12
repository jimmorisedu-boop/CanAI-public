import type { ParamSpec } from '../../types'
import { parameterActive } from '../../../../packages/model-catalog/parameterRules'
import { paramDisplayLabel, paramOptionLabel, paramPresentationKey } from '../../ui/paramPresentation'

const primaryKeys = ['aspect_ratio', 'resolution', 'image_size', 'quality', 'quality_mode', 'reasoning_level', 'reasoning_effort', 'duration', 'generate_audio']
const secondaryKeys = new Set(['seed', 'output_format', 'enable_safety_checker', 'system_prompt'])

/** Only presentation changes. API names, enum values and conditions stay intact. */
export function promptParamPresentation(params: ParamSpec[], values: Record<string, unknown>) {
  const displayParams = params.map(spec => {
    const key = paramPresentationKey(spec)
    const shortDuration = key === 'duration' && (spec.widget === 'number' || spec.widget === 'slider')
      && Number.isInteger(spec.min) && Number.isInteger(spec.max) && (spec.step ?? 1) === 1
      && spec.max! >= spec.min! && spec.max! - spec.min! <= 20
    return {
      ...spec,
      label: paramDisplayLabel(spec),
      ...(shortDuration ? { widget: 'slider' as const } : {}),
      ...(spec.options && primaryKeys.includes(key) ? {
        options: spec.options.map(option => ({
          ...option,
          label: paramOptionLabel(spec, option),
        })),
      } : {}),
    }
  })
  const active = displayParams.filter(spec => parameterActive(spec, displayParams, values))
  const important = primaryKeys.flatMap(key => active.filter(spec => paramPresentationKey(spec) === key))
  const candidates = important.length ? important : active.filter(spec => !secondaryKeys.has(paramPresentationKey(spec)) && spec.widget !== 'textarea')
  const primaryNames = candidates.slice(0, 4).map(spec => spec.name)
  const secondary = active.filter(spec => !primaryNames.includes(spec.name))
  const compactDurationNames = displayParams.filter(spec => paramPresentationKey(spec) === 'duration'
    && spec.widget === 'slider' && Number.isInteger(spec.min) && Number.isInteger(spec.max)
    && (spec.step ?? 1) === 1 && spec.max! - spec.min! <= 20).map(spec => spec.name)
  const changedSecondary = secondary.filter(spec => values[spec.name] !== undefined
    && String(values[spec.name]) !== String(spec.default)).length
  const qualityMode = active.find(spec => paramPresentationKey(spec) === 'quality_mode')
  const reasoning = active.find(spec => paramPresentationKey(spec) === 'reasoning_level')
  const chosen = (spec: ParamSpec | undefined) => spec ? values[spec.name] ?? spec.default : undefined
  const modeHint = qualityMode && chosen(reasoning) === 'ultra'
    ? 'Ultra uses 2K output; Size and Negative prompt are ignored.'
    : qualityMode && chosen(qualityMode) === 'jam' ? 'Negative prompt is only used in Quality mode.' : undefined
  return { displayParams, primaryNames, secondaryNames: secondary.map(spec => spec.name), compactDurationNames, changedSecondary, modeHint }
}
