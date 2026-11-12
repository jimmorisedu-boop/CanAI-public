import type { CatalogModel, ParamSpec } from './catalog.js'

// fal OpenAPI and historical_api_price, checked 2026-11-05.
// Quality and reasoning are distinct; no 2.5 token multiplier is assumed.
const GPT_26_PARAMS: ParamSpec[] = [
  { name: 'quality', label: 'Quality', widget: 'select', default: 'high', options: [
    { value: 'auto', label: 'Auto' }, { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' },
  ] },
  { name: 'reasoning_effort', label: 'Reasoning', widget: 'select', default: 'high', options: [
    { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' }, { value: 'xhigh', label: 'Very high' },
    { value: 'max', label: 'Maximum' },
  ] },
  { name: 'background', label: 'Background', widget: 'select', default: 'auto', options: [
    { value: 'auto', label: 'Auto' }, { value: 'opaque', label: 'Opaque' }, { value: 'transparent', label: 'Transparent' },
  ] },
  { name: 'output_format', label: 'File format', widget: 'select', default: 'png', options: [
    { value: 'png', label: 'PNG' }, { value: 'jpeg', label: 'JPEG' }, { value: 'webp', label: 'WebP' },
  ] },
  { name: 'output_compression', label: 'JPEG/WebP quality', widget: 'slider', min: 0, max: 100, step: 1, activeWhen: { name: 'output_format', values: ['jpeg', 'webp'] } },
  { name: 'num_images', label: 'Images', widget: 'slider', default: 1, min: 1, max: 4, step: 1 },
]

export function gpt26EditModels(aspect: ParamSpec, resolution: ParamSpec): CatalogModel[] {
  return ['flare', 'sunburst'].map((variant) => ({
    id: `gpt-image-2.6-${variant}-edit`,
    name: `GPT Image 2.6 ${variant === 'flare' ? 'Flare' : 'Sunburst'} — by reference`,
    kind: 'image', endpoint: `openai/gpt-image-2.6/${variant}/edit`,
    minExecutorVersion: 3,
    refs: true, minImageRefs: 1, maxImageRefs: 16, maxTotalRefs: 16,
    defaults: { output_format: 'png' },
    params: [aspect, resolution, ...GPT_26_PARAMS],
    pricing: { unit: 'call', usd: variant === 'flare' ? 0.1076 : 0.1088 },
    pricingNote: 'Historical average per request from fal, checked 2026-11-05. Actual token usage is charged; image size, quality, reasoning, prompt and references can change the cost.',
  }))
}
