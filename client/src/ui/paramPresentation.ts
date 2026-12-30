import type { JobKind, ParamSpec } from '../types'
import { t } from '../i18n/translate.js'

// Display only: preserve the provider's keys, values and dependency rules.
export function paramPresentationKey(spec: ParamSpec): string {
  const name = spec.name.replace(/^custom__/, '')
  if (name === 'model' && spec.options?.length === 2
    && spec.options.some(option => option.value === 'berry') && spec.options.some(option => option.value === 'jam')) return 'quality_mode'
  return ({ aspect: 'aspect_ratio', size: 'resolution', negative: 'negative_prompt', format: 'output_format', reasoning: 'reasoning_effort' } as Record<string, string>)[name] ?? name
}

const labels: Record<string, string> = {
  aspect_ratio: 'Format', resolution: 'Size', image_size: 'Size', duration: 'Length',
  quality: 'Quality', quality_mode: 'Quality / speed', reasoning_level: 'Reasoning', reasoning_effort: 'Reasoning',
  generate_audio: 'Audio', negative_prompt: 'Negative prompt',
}

export function paramDisplayLabel(spec: ParamSpec): string {
  return labels[paramPresentationKey(spec)] ?? spec.label
}

export function negativePromptPlaceholder(kind?: JobKind): string {
  if (kind === 'image') return 'What to exclude from the image'
  if (kind === 'video') return 'What to exclude from the video'
  if (kind === 'audio') return 'What to exclude from the audio'
  return 'What to exclude'
}

// fal's ImageSizePreset contract: fal-ai/fal, toolkit/image/image.py.
// These dimensions apply to named presets, never to an arbitrary 1K/2K mode.
const imageSizes: Record<string, [string, number, number]> = {
  square_hd: ['1:1', 1024, 1024], square: ['1:1', 512, 512],
  portrait_4_3: ['3:4', 768, 1024], portrait_16_9: ['9:16', 576, 1024],
  landscape_4_3: ['4:3', 1024, 768], landscape_16_9: ['16:9', 1024, 576],
}
const geometry = new Set(['aspect_ratio', 'resolution', 'image_size'])
function gcd(a: number, b: number): number { return b ? gcd(b, a % b) : a }

export function paramOptionLabel(spec: ParamSpec, option: { value: string; label: string }): string {
  const key = paramPresentationKey(spec)
  const value = option.value
  if (geometry.has(key)) {
    const preset = imageSizes[value]
    if (preset) return `${preset[0]} · ${preset[1]}×${preset[2]}`
    if (/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(value)) return value
    const size = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/iu.exec(value)
    if (size) {
      const width = Number(size[1]), height = Number(size[2]), divisor = gcd(width, height)
      if (width > 0 && height > 0) return `${width / divisor <= 32 && height / divisor <= 32 ? `${width / divisor}:${height / divisor} · ` : ''}${width}×${height}`
    }
  }
  if (key === 'quality_mode') return value === 'berry' ? 'Quality' : value === 'jam' ? 'Speed' : option.label
  if (key === 'reasoning_level' || key === 'quality') return ({ low: 'Low', medium: 'Medium', high: 'High', ultra: 'Ultra', hd: 'HD', standard: 'Standard' } as Record<string, string>)[value] ?? option.label
  if (key === 'duration' && /^\d+(?:\.\d+)?$/u.test(value)) return t('{0} sec', { 0: value })
  if (value === 'auto' && /^auto$/iu.test(option.label)) return 'Auto'
  return option.label
}
