import type { CatalogModel } from './catalog.js'
export interface IncomingRef { kind: string; src?: string; width?: number; height?: number }

const GPT_IDS = new Set([
  'chatgpt-image-2',
  'chatgpt-image-2-edit',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-flare-edit',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-sunburst-edit',
  'gpt-image-2.6-flare',
  'gpt-image-2.6-flare-edit',
  'gpt-image-2.6-sunburst',
  'gpt-image-2.6-sunburst-edit',
])
const SEEDREAM_IDS = new Set(['seedream-5-pro', 'seedream-5-pro-edit'])
const SEEDREAM_55_IDS = new Set(['seedream-5-5', 'seedream-5-5-edit'])
const NANO_IDS = new Set([
  'nano-banana',
  'nano-banana-edit',
  'nano-banana-2.1',
  'nano-banana-2.1-edit',
  'nano-banana-3',
  'nano-banana-3-edit',
  'nano-banana-pro',
  'nano-banana-pro-edit',
])
const KREA_IDS = new Set(['krea-v3-edit'])
const FLUX2_IDS = new Set(['flux-2-pro-edit', 'flux-2-max-edit'])
const MUSE_IDS = new Set(['muse-image-2-edit'])
const FLUX2_MAX_PIXELS = 4_000_000
const FLUX2_4MP_PRESETS: Record<string, { width: number; height: number }> = {
  '1:1': { width: 2000, height: 2000 },
  '4:3': { width: 2304, height: 1728 },
  '3:4': { width: 1728, height: 2304 },
  '16:9': { width: 2560, height: 1440 },
  '9:16': { width: 1440, height: 2560 },
}
const KREA_IMAGE_SIZE_OPTIONS = new Set([
  'auto',
  'square_hd',
  'square',
  'portrait_4_3',
  'portrait_16_9',
  'landscape_4_3',
  'landscape_16_9',
])
const KREA_ASPECT_TO_IMAGE_SIZE: Record<string, string> = {
  '1:1': 'square',
  '3:4': 'portrait_4_3',
  '9:16': 'portrait_16_9',
  '4:3': 'landscape_4_3',
  '16:9': 'landscape_16_9',
}

const ASPECT_TO_IMAGE_SIZE: Record<string, string> = {
  '1:1': 'square_hd',
  '3:4': 'portrait_4_3',
  '9:16': 'portrait_16_9',
  '4:3': 'landscape_4_3',
  '16:9': 'landscape_16_9',
}

const GPT_MAX_EDGE = 3840
const GPT_MAX_PIXELS = 8_294_400
const KREA_MAX_PIXELS = 4_220_160

export function findEffectiveCatalogPreset(
  catalog: CatalogModel[],
  endpoint: string,
  requestedId?: string,
): CatalogModel | undefined {
  return (requestedId ? catalog.find((item) => item.id === requestedId && item.endpoint === endpoint) : undefined)
    ?? catalog.find((item) => item.endpoint === endpoint)
    ?? catalog.find((item) => item.id === requestedId)
}

export function usesImageParamAdapter(preset: CatalogModel): boolean {
  return GPT_IDS.has(preset.id)
    || SEEDREAM_IDS.has(preset.id)
    || SEEDREAM_55_IDS.has(preset.id)
    || NANO_IDS.has(preset.id)
    || KREA_IDS.has(preset.id)
    || FLUX2_IDS.has(preset.id)
    || MUSE_IDS.has(preset.id)
}

function specDefault(preset: CatalogModel, name: string): unknown {
  return preset.params?.find((param) => param.name === name)?.default
}

function selected(
  preset: CatalogModel,
  input: Record<string, unknown>,
  name: string,
): unknown {
  return input[name] ?? specDefault(preset, name)
}

function legacyImageSize(input: Record<string, unknown>): boolean {
  return input.image_size !== undefined
    && input.aspect_ratio === undefined
    && input.resolution === undefined
}

function parseAspect(value: string): number {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(value)
  if (!match) throw new Error(`Unsupported aspect ratio: ${value}`)
  const width = Number(match[1])
  const height = Number(match[2])
  if (!(width > 0 && height > 0)) {
    throw new Error(`Unsupported aspect ratio: ${value}`)
  }
  return width / height
}

function fitSeedream1K(aspectValue: string): { width: number; height: number } {
  // Named preset'ы Seedream могут вернуть 2K. Явный размер сохраняет пропорцию
  // и площадь от 1024² до 1536² (тариф 1K), обе стороны кратны 16.
  const [widthRatio, heightRatio] = aspectValue.split(':').map(Number)
  const scale = Math.ceil(1024 / Math.sqrt(widthRatio! * heightRatio!) / 16) * 16
  return { width: widthRatio! * scale, height: heightRatio! * scale }
}

function fitSeedream2K(aspectValue: string): { width: number; height: number } {
  const aspect = parseAspect(aspectValue)
  const maxPixels = 2048 * 2048
  let height = Math.floor(Math.sqrt(maxPixels / aspect) / 16) * 16
  let width = Math.floor((height * aspect) / 16) * 16
  while (width * height > maxPixels) {
    if (width >= height) width -= 16
    else height -= 16
  }
  return { width, height }
}

function firstRefAspect(refs: IncomingRef[]): number | null {
  for (const ref of refs) {
    // Источник истины — САМ ФАЙЛ, а не размеры, присланные клиентом: у объекта
    // на холсте это может быть размер карточки, а не кадра (старые доски без
    // naturalWidth), и тогда портретный референс выдавал себя за квадрат.
    const w = ref.width
    const h = ref.height
    if (
      (ref.kind === 'image' || ref.kind === 'video')
      && typeof w === 'number'
      && typeof h === 'number'
      && Number.isFinite(w)
      && Number.isFinite(h)
      && w > 0
      && h > 0
    ) {
      return w / h
    }
  }
  return null
}

function closestPresetAspect(preset: CatalogModel, aspect: number): string | null {
  const options = preset.params?.find((param) => param.name === 'aspect_ratio')?.options
  if (!options) return null

  let closest: string | null = null
  let closestDistance = Number.POSITIVE_INFINITY
  for (const option of options) {
    if (option.value === 'auto') continue
    const distance = Math.abs(parseAspect(option.value) - aspect)
    if (distance < closestDistance) {
      closest = option.value
      closestDistance = distance
    }
  }
  return closest
}

function closestGptAspectKey(aspect: number): string {
  let closest = '4:3'
  let closestDistance = Number.POSITIVE_INFINITY
  for (const candidate of Object.keys(ASPECT_TO_IMAGE_SIZE)) {
    const distance = Math.abs(parseAspect(candidate) - aspect)
    if (distance < closestDistance) {
      closest = candidate
      closestDistance = distance
    }
  }
  return closest
}

function fitGptCustomSize(
  aspect: number,
  targetLongEdge: 1024 | 2048 | 3840,
): { width: number; height: number } {
  if (!Number.isFinite(aspect) || aspect < 1 / 3 || aspect > 3) {
    throw new Error(`Unsupported GPT Image 2 aspect ratio: ${aspect}`)
  }

  let width: number
  let height: number
  if (aspect >= 1) {
    width = targetLongEdge
    height = Math.max(16, Math.round((targetLongEdge / aspect) / 16) * 16)
  } else {
    height = targetLongEdge
    width = Math.max(16, Math.round((targetLongEdge * aspect) / 16) * 16)
  }

  const edgeScale = Math.min(1, GPT_MAX_EDGE / Math.max(width, height))
  const pixelScale = Math.min(1, Math.sqrt(GPT_MAX_PIXELS / (width * height)))
  const scale = Math.min(edgeScale, pixelScale)
  if (scale < 1) {
    width = Math.max(16, Math.floor((width * scale) / 16) * 16)
    height = Math.max(16, Math.floor((height * scale) / 16) * 16)
  }

  return { width, height }
}

/**
 * Кадр, который GPT Image уходит в fal: имя пресета, 'auto' или явный размер.
 * Одно правило на запрос и на цену (`gptImagePricing.ts`): цена считается по
 * этому же кадру, а не по строкам таблицы fal.
 */
export function gptImageSize(
  aspectValue: string,
  resolutionValue: string,
  refAspect: number | null,
): string | { width: number; height: number } {
  const resolution = resolutionValue.toUpperCase()
  if (!['AUTO', '1K', '2K', '4K'].includes(resolution)) {
    throw new Error(`Unsupported GPT Image 2 resolution: ${resolutionValue}`)
  }

  if (aspectValue === 'auto' && (resolution === 'AUTO' || resolution === '1K')) {
    // «Авто» отдаём модели КАК ЕСТЬ: по её схеме image_size='auto' означает
    // «вывести размер из входных картинок». Это точнее нашего округления к
    // ближайшему пресету, которое на портретном референсе могло дать квадрат.
    return 'auto'
  }
  const aspect = aspectValue === 'auto'
    ? refAspect ?? 4 / 3
    : parseAspect(aspectValue)

  if (resolution === 'AUTO' || resolution === '1K') {
    // 1K — только официальные preset'ы; неизвестная пропорция не должна
    // молча превращаться в квадрат через custom size (тест: 7:5 → throw)
    const named = ASPECT_TO_IMAGE_SIZE[aspectValue]
    if (!named) throw new Error(`Unsupported GPT Image 2 aspect ratio: ${aspectValue}`)
    return named
  }
  // 2K/4K требуют явного размера, поэтому «авто» здесь считаем по референсу
  return fitGptCustomSize(aspect, resolution === '2K' ? 2048 : 3840)
}

function prepareGpt(
  preset: CatalogModel,
  input: Record<string, unknown>,
  refs: IncomingRef[],
): Record<string, unknown> {
  if (legacyImageSize(input)) return { ...input }
  const aspectValue = String(selected(preset, input, 'aspect_ratio'))
  const resolutionValue = String(selected(preset, input, 'resolution'))
  const refAspect = aspectValue === 'auto' ? firstRefAspect(refs) : null
  const imageSize = gptImageSize(aspectValue, resolutionValue, refAspect)

  const output: Record<string, unknown> = { ...input, image_size: imageSize }
  delete output.aspect_ratio
  delete output.resolution
  return output
}

function prepareSeedream(
  preset: CatalogModel,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (legacyImageSize(input)) return { ...input }
  const aspect = String(selected(preset, input, 'aspect_ratio'))
  const resolution = String(selected(preset, input, 'resolution')).toUpperCase()
  if (resolution !== '1K' && resolution !== '2K') {
    throw new Error(`Unsupported Seedream resolution: ${resolution}`)
  }
  const namedSize = aspect === 'auto'
    ? `auto_${resolution}`
    : ASPECT_TO_IMAGE_SIZE[aspect]
  if (!namedSize) {
    throw new Error(`Unsupported Seedream aspect ratio: ${aspect}`)
  }
  const output: Record<string, unknown> = {
    ...input,
    image_size: aspect === 'auto'
      ? namedSize
      : resolution === '2K' ? fitSeedream2K(aspect) : fitSeedream1K(aspect),
  }
  delete output.aspect_ratio
  delete output.resolution
  return output
}

const SEEDREAM_55_TIERS: Record<'1K' | '2K' | '4K', { target: number; min: number; max: number }> = {
  '1K': { target: 1_048_576, min: 921_600, max: 2_601_123 },
  '2K': { target: 4_194_304, min: 2_601_124, max: 4_624_220 },
  '4K': { target: 8_294_400, min: 4_624_221, max: 8_294_400 },
}

function fitSeedream55Pixels(ratio: number, tier: '1K' | '2K' | '4K'): { width: number; height: number } {
  const { target, min, max } = SEEDREAM_55_TIERS[tier]
  let height = Math.max(16, Math.round(Math.sqrt(target / ratio) / 16) * 16)
  let width = Math.max(16, Math.round((height * ratio) / 16) * 16)
  while (width * height > max) {
    if (width >= height && width > 16) width -= 16
    else if (height > 16) height -= 16
    else break
  }
  while (width * height < min) {
    const nextWidth = width + 16
    const nextHeight = height + 16
    if (width <= height && nextWidth * height <= max) width = nextWidth
    else if (width * nextHeight <= max) height = nextHeight
    else if (nextWidth * height <= max) width = nextWidth
    else break
  }
  return { width, height }
}

function prepareSeedream55(
  preset: CatalogModel,
  input: Record<string, unknown>,
  refs: IncomingRef[],
): Record<string, unknown> {
  const outputFormat = String(selected(preset, input, 'output_format') ?? 'png')
  if (outputFormat !== 'png' && outputFormat !== 'jpeg') {
    throw new Error(`Unsupported Seedream 5.5 output format: ${outputFormat}`)
  }
  const background = selected(preset, input, 'background')
  if (background === 'transparent' && outputFormat !== 'png') {
    throw new Error('Transparent background is only supported for PNG output format')
  }
  if (legacyImageSize(input)) return { ...input }
  const aspect = String(selected(preset, input, 'aspect_ratio'))
  const resolution = String(selected(preset, input, 'resolution')).toUpperCase()
  if (resolution !== '1K' && resolution !== '2K' && resolution !== '4K') {
    throw new Error(`Unsupported Seedream 5.5 resolution: ${resolution}`)
  }
  if (aspect !== 'auto' && !ASPECT_TO_IMAGE_SIZE[aspect]) {
    throw new Error(`Unsupported Seedream 5.5 aspect ratio: ${aspect}`)
  }
  let imageSize: string | { width: number; height: number }
  if (resolution === '1K') {
    imageSize = aspect === 'auto' ? 'auto_1K' : fitSeedream55Pixels(parseAspect(aspect), '1K')
  } else if (resolution === '2K') {
    imageSize = aspect === 'auto' ? 'auto_2K' : fitSeedream55Pixels(parseAspect(aspect), '2K')
  } else {
    const ratio = aspect === 'auto' ? (firstRefAspect(refs) ?? 1) : parseAspect(aspect)
    imageSize = fitSeedream55Pixels(ratio, '4K')
  }
  const output: Record<string, unknown> = {
    ...input,
    image_size: imageSize,
  }
  delete output.aspect_ratio
  delete output.resolution
  return output
}

function prepareNano(
  preset: CatalogModel,
  input: Record<string, unknown>,
  refs: IncomingRef[],
): Record<string, unknown> {
  const background = selected(preset, input, 'background')
  const outputFormat = String(selected(preset, input, 'output_format') ?? 'png')
  if (background === 'transparent' && outputFormat !== 'png') {
    throw new Error('Transparent background is only supported for PNG output format')
  }
  if (input.aspect_ratio !== 'auto') return { ...input }
  const refAspect = firstRefAspect(refs)
  const aspectRatio = refAspect === null ? null : closestPresetAspect(preset, refAspect)
  return aspectRatio ? { ...input, aspect_ratio: aspectRatio } : { ...input }
}

function roundKreaDimension(value: number): number {
  const rounded = Math.ceil(value / 16) * 16
  if (!Number.isSafeInteger(rounded)) throw new Error('Custom Krea image_size is too large')
  return Math.max(16, rounded)
}

function fitKreaCustomSize(widthValue: unknown, heightValue: unknown): { width: number; height: number } {
  if (
    typeof widthValue !== 'number'
    || typeof heightValue !== 'number'
    || !Number.isFinite(widthValue)
    || !Number.isFinite(heightValue)
    || widthValue <= 0
    || heightValue <= 0
  ) {
    throw new Error('Unsupported custom Krea image_size: positive width and height are required')
  }

  let width = roundKreaDimension(widthValue)
  let height = roundKreaDimension(heightValue)
  if (width * height <= KREA_MAX_PIXELS) return { width, height }

  const scale = Math.sqrt(KREA_MAX_PIXELS / (width * height))
  width = Math.max(16, Math.floor((width * scale) / 16) * 16)
  height = Math.max(16, Math.floor((height * scale) / 16) * 16)
  while (width * height > KREA_MAX_PIXELS) {
    if (width >= height) width -= 16
    else height -= 16
  }
  return { width, height }
}

function fitKreaAspect(aspect: number, resolution: string): { width: number; height: number } {
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new Error(`Unsupported Krea aspect ratio: ${aspect}`)
  }
  const longEdge = resolution === '2K' ? 2048 : 1024
  const width = aspect >= 1 ? longEdge : Math.max(16, Math.round(longEdge * aspect))
  const height = aspect >= 1 ? Math.max(16, Math.round(longEdge / aspect)) : longEdge
  return fitKreaCustomSize(width, height)
}

function fitKreaAspectSize(aspectValue: string, resolution: string): { width: number; height: number } {
  return fitKreaAspect(parseAspect(aspectValue), resolution)
}

function prepareKrea(
  preset: CatalogModel,
  input: Record<string, unknown>,
  refs: IncomingRef[],
): Record<string, unknown> {
  const hasSyntheticSize = input.aspect_ratio !== undefined || input.resolution !== undefined
  if (hasSyntheticSize) {
    const aspect = String(selected(preset, input, 'aspect_ratio'))
    const resolution = String(selected(preset, input, 'resolution')).toUpperCase()
    if (resolution !== '1K' && resolution !== '2K') {
      throw new Error(`Unsupported Krea resolution: ${resolution}`)
    }
    const refAspect = firstRefAspect(refs)
    let imageSize: string | { width: number; height: number }
    if (aspect === 'auto') {
      imageSize = resolution === '1K' || refAspect !== null
        ? fitKreaAspect(refAspect ?? 1, resolution)
        : 'auto'
    } else if (KREA_ASPECT_TO_IMAGE_SIZE[aspect]) {
      imageSize = fitKreaAspectSize(aspect, resolution)
    } else {
      throw new Error(`Unsupported Krea aspect ratio: ${aspect}`)
    }
    const output: Record<string, unknown> = { ...input, image_size: imageSize }
    delete output.aspect_ratio
    delete output.resolution
    return output
  }

  const value = input.image_size ?? specDefault(preset, 'image_size')
  if (value === undefined) return { ...input }
  if (typeof value === 'string') {
    if (!KREA_IMAGE_SIZE_OPTIONS.has(value)) {
      throw new Error(`Unsupported Krea size: ${value}`)
    }
    return { ...input, image_size: value }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Unsupported custom Krea image_size')
  }
  const custom = value as Record<string, unknown>
  return { ...input, image_size: fitKreaCustomSize(custom.width, custom.height) }
}

function fitFlux2MaxAspect(aspect: number): { width: number; height: number } {
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new Error(`Unsupported FLUX.2 aspect ratio: ${aspect}`)
  }
  if (Math.abs(aspect - 16 / 9) < 0.015) return { width: 2560, height: 1440 }
  if (Math.abs(aspect - 9 / 16) < 0.015) return { width: 1440, height: 2560 }
  let width = Math.max(16, Math.floor(Math.sqrt(FLUX2_MAX_PIXELS * aspect) / 16) * 16)
  let height = Math.max(16, Math.floor(Math.sqrt(FLUX2_MAX_PIXELS / aspect) / 16) * 16)
  while (width * height > FLUX2_MAX_PIXELS) {
    if (width >= height) width -= 16
    else height -= 16
  }
  return { width, height }
}

function prepareFlux2OrMuse(
  preset: CatalogModel,
  input: Record<string, unknown>,
  refs: IncomingRef[],
  allowAutoString: boolean,
): Record<string, unknown> {
  const hasSyntheticSize = input.aspect_ratio !== undefined || input.resolution !== undefined
  if (hasSyntheticSize) {
    const aspect = String(selected(preset, input, 'aspect_ratio'))
    const rawRes = String(selected(preset, input, 'resolution')).toUpperCase()
    const resolution = rawRes === '4MP' ? '4MP' : rawRes
    if (resolution !== '1K' && resolution !== '2K' && resolution !== '4MP') {
      throw new Error(`Unsupported FLUX.2 resolution: ${resolution}`)
    }
    const refAspect = firstRefAspect(refs)
    let imageSize: string | { width: number; height: number } | undefined
    if (aspect === 'auto') {
      if (resolution === '4MP') {
        imageSize = fitFlux2MaxAspect(refAspect ?? 1)
      } else if (resolution === '1K' || refAspect !== null) {
        imageSize = fitKreaAspect(refAspect ?? 1, resolution)
      } else {
        imageSize = allowAutoString ? 'auto' : undefined
      }
    } else if (KREA_ASPECT_TO_IMAGE_SIZE[aspect]) {
      imageSize = resolution === '4MP'
        ? (FLUX2_4MP_PRESETS[aspect] ?? fitFlux2MaxAspect(parseAspect(aspect)))
        : fitKreaAspectSize(aspect, resolution)
    } else {
      throw new Error(`Unsupported FLUX.2 aspect ratio: ${aspect}`)
    }
    const output: Record<string, unknown> = { ...input }
    delete output.aspect_ratio
    delete output.resolution
    if (imageSize !== undefined) output.image_size = imageSize
    else delete output.image_size
    return output
  }

  const out = prepareKrea(preset, input, refs)
  if (!allowAutoString && out.image_size === 'auto') {
    const clean = { ...out }
    delete clean.image_size
    return clean
  }
  return out
}

export function prepareImageParams(
  preset: CatalogModel,
  input: Record<string, unknown>,
  refs: IncomingRef[],
): Record<string, unknown> {
  if (GPT_IDS.has(preset.id)) return prepareGpt(preset, input, refs)
  if (SEEDREAM_IDS.has(preset.id)) return prepareSeedream(preset, input)
  if (SEEDREAM_55_IDS.has(preset.id)) return prepareSeedream55(preset, input, refs)
  if (NANO_IDS.has(preset.id)) return prepareNano(preset, input, refs)
  if (KREA_IDS.has(preset.id)) return prepareKrea(preset, input, refs)
  if (FLUX2_IDS.has(preset.id)) return prepareFlux2OrMuse(preset, input, refs, true)
  if (MUSE_IDS.has(preset.id)) return prepareFlux2OrMuse(preset, input, refs, false)
  return { ...input }
}
