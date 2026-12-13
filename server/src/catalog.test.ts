import assert from 'node:assert/strict'
import test from 'node:test'
import { CATALOG, DEFAULT_MODEL, inferKind, normalizeEndpoint } from './catalog.js'
import { validateModelRefs } from './modelRefLimits.js'
import { mediaLaunchUsd } from '../../packages/model-catalog/mediaCost.js'

test('normalizeEndpoint accepts endpoint ids and official fal.ai model links', () => {
  assert.equal(normalizeEndpoint('fal-ai/flux/dev'), 'fal-ai/flux/dev')
  assert.equal(normalizeEndpoint('https://fal.ai/models/fal-ai/flux/dev'), 'fal-ai/flux/dev')
  assert.equal(
    normalizeEndpoint('https://fal.ai/models/example?endpoint=fal-ai/flux/dev'),
    'fal-ai/flux/dev',
  )
})

test('normalizeEndpoint never returns an arbitrary URL', () => {
  assert.equal(normalizeEndpoint('https://evilfal.ai/capture'), '')
  assert.equal(
    normalizeEndpoint('https://fal.ai/models/example?endpoint=https://evilfal.ai/capture'),
    '',
  )
  assert.equal(normalizeEndpoint('http://fal.ai/models/fal-ai/flux/dev'), '')
  assert.equal(normalizeEndpoint('fal-ai'), '')
})

test('video edit endpoints are classified as video before generic edit', () => {
  assert.equal(inferKind('xai/grok-imagine-video/edit-video'), 'video')
  assert.equal(inferKind('owner/video-edit'), 'video')
  assert.equal(inferKind('fal-ai/flux/dev/image-edit'), 'image')
})

test('fal OpenRouter endpoints are classified as text', () => {
  assert.equal(inferKind('openrouter/router'), 'text')
  assert.equal(inferKind('openrouter/router/vision'), 'text')
})

test('SeedVR Seamless публикует полный контракт upscale без фиктивного промпта', () => {
  const model = CATALOG.find((item) => item.id === 'seedvr-seamless-upscale')
  assert.ok(model)
  assert.equal(model.kind, 'other')
  assert.equal(model.endpoint, 'fal-ai/seedvr/upscale/image/seamless')
  assert.equal(model.refs, true)
  assert.equal(model.maxImageRefs, 1)
  assert.equal(model.minImageRefs, 1)
  assert.equal(model.maxTotalRefs, 1)
  assert.equal(model.promptInputField, null)
  assert.equal(model.seedOutput, true)
  assert.deepEqual(model.defaults, { sync_mode: false })
  assert.deepEqual(model.params?.map((param) => param.name), [
    'upscale_mode',
    'upscale_factor',
    'target_resolution',
    'seed',
    'noise_scale',
    'enable_safety_checker',
    'output_format',
  ])
  assert.deepEqual(
    model.params?.find((param) => param.name === 'target_resolution')?.options,
    [
      { value: '720p', label: '1K' },
      { value: '1080p', label: '2K' },
      { value: '2160p', label: '4K' },
    ],
  )
  // ⚠️ fal берёт $0.0025 за мегапиксель РЕЗУЛЬТАТА (прайс 20.10.2026).
  // Прежняя таблица по «Target resolution» не годилась для режима «×2» по
  // умолчанию и у крупной картинки занижала цену в десятки раз; размер
  // результата теперь считает оценка цены по входу (falPrices.test.ts).
  // `usd` — запас для оценок, не знающих входа: результат 4K 16:9.
  assert.deepEqual(model.pricing, {
    unit: 'image',
    usd: 0.020736,
    perOutputMegapixel: 0.0025,
  })
})

test('SeedVR Seamless отклоняет запуск без обязательной картинки до платного вызова', () => {
  assert.match(
    validateModelRefs('seedvr-seamless-upscale', 'other', []) ?? '',
    /requires an image/i,
  )
})

test('актуальный LLM-каталог общий для помощника и нод', () => {
  const textModels = CATALOG
    .filter((model) => model.kind === 'text')
    .map((model) => ({
      id: model.id,
      name: model.name,
      endpoint: model.endpoint,
      model: model.defaults?.model,
      reasoning: model.defaults?.reasoning,
      params: model.params?.map((param) => param.name),
    }))

  assert.deepEqual(textModels, [
    {
      id: 'gemini',
      name: 'Gemini 3.8 Flash',
      endpoint: 'openrouter/router',
      model: 'google/gemini-3.8-flash',
      reasoning: true,
      params: ['system_prompt', 'temperature', 'max_tokens'],
    },
    {
      id: 'chatgpt',
      name: 'GPT-6 Sol',
      endpoint: 'openrouter/router',
      model: 'openai/gpt-6-sol',
      reasoning: undefined,
      params: ['system_prompt', 'max_tokens'],
    },
    {
      id: 'claude',
      name: 'Claude Opus 5.5',
      endpoint: 'openrouter/router',
      model: 'anthropic/claude-opus-5.5',
      reasoning: true,
      params: ['system_prompt', 'temperature', 'max_tokens'],
    },
    {
      id: 'grok-chat',
      name: 'Grok 4.7',
      endpoint: 'openrouter/router',
      model: 'x-ai/grok-4.7',
      reasoning: undefined,
      params: ['system_prompt', 'temperature', 'max_tokens'],
    },
    {
      id: 'qwen',
      name: 'Qwen 3.8 Max',
      endpoint: 'openrouter/router',
      model: 'qwen/qwen3.8-max-0902',
      reasoning: undefined,
      params: ['system_prompt', 'temperature', 'max_tokens'],
    },
    {
      id: 'deepseek',
      name: 'DeepSeek V4.1 Flash',
      endpoint: 'openrouter/router',
      model: 'deepseek/deepseek-v4.1-flash',
      reasoning: true,
      params: ['system_prompt', 'temperature', 'max_tokens'],
    },
    {
      id: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol',
      endpoint: 'openrouter/router',
      model: 'openai/gpt-5.6-sol',
      reasoning: undefined,
      params: ['system_prompt', 'max_tokens'],
    },
  ])
  assert.equal(DEFAULT_MODEL.text.id, 'gemini')
})

test('LLM-каталог объявляет реальные media-входы и блокирует невозможные наборы до запуска', () => {
  const capabilities = Object.fromEntries(
    CATALOG.filter((model) => model.kind === 'text')
      .map((model) => [model.id, model.inputModalities]),
  )
  assert.deepEqual(capabilities, {
    gemini: ['text', 'image', 'video', 'audio'],
    chatgpt: ['text', 'image'],
    claude: ['text', 'image'],
    'grok-chat': ['text', 'image'],
    qwen: ['text', 'image', 'video'],
    deepseek: ['text', 'image'],
    'gpt-5.6-sol': ['text', 'image'],
  })
  assert.equal(
    validateModelRefs('qwen', 'text', [{ kind: 'video', src: '/media/clip.mp4' }]),
    null,
  )
  assert.match(
    validateModelRefs('qwen', 'text', [{ kind: 'audio', src: '/media/voice.mp3' }]) ?? '',
    /does not accept audio/i,
  )
  assert.match(
    validateModelRefs('gemini', 'text', [
      { kind: 'image', src: '/media/frame.png' },
      { kind: 'video', src: '/media/clip.mp4' },
    ]) ?? '',
    /only one media type/i,
  )
})

test('Qwen содержит токенные цены и окно контекста для фоновой памяти', () => {
  const qwen = CATALOG.find((model) => model.id === 'qwen')!

  assert.deepEqual(qwen.textPricing, {
    inputPerMillion: 0.03,
    outputPerMillion: 0.13,
    cachedInputPerMillion: 0.006,
    checkedAt: '2026-10-06',
  })
  assert.equal(qwen.contextWindowTokens, 1_000_000)
})

test('все image-пропорции подписаны числами или словом Авто', () => {
  for (const model of CATALOG.filter((item) => item.kind === 'image')) {
    const aspect = model.params?.find((param) => param.name === 'aspect_ratio')
    if (!aspect) continue
    assert.equal(aspect.label, 'Aspect ratio', model.id)
    for (const option of aspect.options ?? []) {
      assert.ok(
        option.label === 'Auto' || /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(option.label),
        `${model.id}: ${option.label}`,
      )
    }
  }
})

test('GPT Image 2 публикует пропорции, разрешение и quality отдельными полями', () => {
  const base = CATALOG.find((item) => item.id === 'chatgpt-image-2')!
  const edit = CATALOG.find((item) => item.id === 'chatgpt-image-2-edit')!
  assert.deepEqual(base.params?.map((param) => param.name), [
    'aspect_ratio',
    'resolution',
    'quality',
    'num_images',
  ])
  assert.equal(base.params?.[0]?.default, '4:3')
  assert.equal(edit.params?.[0]?.default, 'auto')
  // «Авто» у разрешения убрано как сбивающее с толку (значение зависит от
  // пропорций и незаметно для пользователя): выбор только 1K/2K/4K
  assert.deepEqual(
    base.params
      ?.find((param) => param.name === 'resolution')
      ?.options
      ?.map((option) => option.value),
    ['1K', '2K', '4K'],
  )
  assert.equal(
    base.pricing?.byParams?.names.join('|'),
    'aspect_ratio|resolution|quality',
  )
  // Цена — по кадру, который уходит в fal (gptImagePricing.ts), а не по строкам
  // таблицы fal: 9:16 1K — пресет 608×1088, 2K — 1152×2048, 4K — 2160×3840.
  // Прежние 0.165/0.222/0.401 были строками 1024×1536, 2560×1440 и 3840×2160.
  assert.equal(base.pricing?.byParams?.usd['9:16|1K|high'], 0.1035)
  assert.equal(base.pricing?.byParams?.usd['9:16|2K|high'], 0.1695)
  assert.equal(base.pricing?.byParams?.usd['9:16|4K|high'], 0.40026)
  // У правки в клетке одна входная картинка ($0.013); «авто» без размера —
  // кадр 1440², самый крупный, что «авто» выдавало.
  assert.equal(edit.pricing?.byParams?.usd['auto|auto|high'], 0.29458)
  assert.equal(edit.pricing?.byParams?.usd['9:16|4K|high'], 0.41326)
})

test('Seedream публикует пропорции и разрешение отдельными полями', () => {
  const model = CATALOG.find((item) => item.id === 'seedream-5-pro')!
  assert.deepEqual(model.params?.map((param) => param.name), [
    'aspect_ratio',
    'resolution',
    'num_images',
    'enable_safety_checker',
  ])
  assert.equal(model.params?.find((param) => param.name === 'aspect_ratio')?.default, 'auto')
  assert.equal(model.params?.find((param) => param.name === 'resolution')?.default, '2K')
  assert.deepEqual(model.pricing?.byParam, {
    name: 'resolution',
    usd: { '1K': 0.0675, '2K': 0.135 },
  })
})

test('актуальные Grok HQ и Video 1.5 используют короткие имена и точные контракты fal', () => {
  const image = CATALOG.find((item) => item.id === 'grok-image-hq')!
  const edit = CATALOG.find((item) => item.id === 'grok-image-hq-edit')!
  const video = CATALOG.find((item) => item.id === 'grok-video-1-5')!

  assert.equal(image.name, 'Grok Image HQ')
  assert.equal(image.endpoint, 'xai/grok-imagine-image/quality/text-to-image')
  assert.equal(image.pairId, edit.id)
  assert.equal(edit.name, 'Grok Image HQ Edit')
  assert.equal(edit.endpoint, 'xai/grok-imagine-image/quality/edit')
  assert.equal(edit.maxImageRefs, 3)
  assert.equal(edit.pricing?.perReferenceUsd, 0.01)

  assert.equal(video.name, 'Grok Video 1.5')
  assert.equal(video.endpoint, 'xai/grok-imagine-video/v1.5/image-to-video')
  assert.equal(video.maxImageRefs, 1)
  assert.deepEqual(
    video.params?.find((param) => param.name === 'resolution')?.options?.map((option) => option.value),
    ['480p', '720p', '1080p'],
  )
  assert.deepEqual(video.pricing?.byParam?.usd, {
    '480p': 0.08,
    '720p': 0.14,
    '1080p': 0.25,
  })
})

test('Seedance 2.5 публикует отдельные t2v/i2v/reference-контракты fal', () => {
  const text = CATALOG.find((item) => item.id === 'seedance-2-5')!
  const i2v = CATALOG.find((item) => item.id === 'seedance-2-5-i2v')!
  const refs = CATALOG.find((item) => item.id === 'seedance-2-5-refs')!

  assert.equal(text.endpoint, 'bytedance/seedance-2.5/text-to-video')
  assert.equal(text.pairId, i2v.id)
  assert.equal(text.videoPairId, refs.id)
  assert.deepEqual(text.params?.map((param) => param.name), [
    'resolution', 'duration', 'aspect_ratio', 'generate_audio', 'bitrate_mode', 'codec',
  ])
  assert.deepEqual(text.params?.find((param) => param.name === 'resolution')?.options?.map((option) => option.value), ['480p', '720p', '1080p'])
  assert.deepEqual(text.params?.find((param) => param.name === 'duration')?.options?.map((option) => option.value), [
    'auto', ...Array.from({ length: 27 }, (_, index) => String(index + 4)),
  ])

  assert.equal(i2v.endpoint, 'bytedance/seedance-2.5/image-to-video')
  assert.equal(i2v.maxImageRefs, 2)
  assert.equal(i2v.maxTotalRefs, 2)
  assert.equal(i2v.endImageInputField, 'end_image_url')
  assert.equal(i2v.params?.some((param) => param.name === 'aspect_ratio'), false, 'i2v schema fixes aspect_ratio to auto')

  assert.equal(refs.endpoint, 'bytedance/seedance-2.5/reference-to-video')
  assert.equal(refs.videoInputField, 'video_urls')
  assert.equal(refs.audioInputField, 'audio_urls')
  assert.equal(refs.maxImageRefs, 30)
  assert.equal(refs.maxVideoRefs, 10)
  assert.equal(refs.maxAudioRefs, 10)
  assert.equal(refs.maxTotalRefs, 50)
  assert.equal(refs.audioRequiresVisualRef, undefined)
  assert.equal(refs.params?.find((param) => param.name === 'task')?.default, 'reference')
  assert.deepEqual(refs.pricing?.byParam?.usd, { '480p': 0.2205, '720p': 0.473, '1080p': 1.164 })
  assert.equal(refs.pricing?.defaultDuration, 30)
  assert.match(refs.pricingNote ?? '', /token|aspect ratio|input video duration/i)

  // `auto` is intentionally quoted at the documented 30-second ceiling;
  // an explicit duration uses the selected token-rate tier instead.
  assert.equal(mediaLaunchUsd(refs, { resolution: '720p', duration: '8' }), 3.784)
  assert.equal(mediaLaunchUsd(refs, { resolution: '480p', duration: 'auto' }), 6.615)
})

test('Seedance 2.5 reference limits reject only the schema boundaries', () => {
  const image = (index: number) => ({ kind: 'image' as const, src: `/media/image-${index}.png` })
  const video = (index: number) => ({ kind: 'video' as const, src: `/media/video-${index}.mp4` })
  const audio = (index: number) => ({ kind: 'audio' as const, src: `/media/audio-${index}.mp3` })

  assert.equal(validateModelRefs('seedance-2-5-refs', 'video', [
    ...Array.from({ length: 30 }, (_, index) => image(index)),
    ...Array.from({ length: 10 }, (_, index) => video(index)),
    ...Array.from({ length: 10 }, (_, index) => audio(index)),
  ]), null)
  assert.match(validateModelRefs('seedance-2-5-refs', 'video', [
    ...Array.from({ length: 31 }, (_, index) => image(index)),
  ]) ?? '', /no more than 30 image/i)
  assert.match(validateModelRefs('seedance-2-5-refs', 'video', [
    ...Array.from({ length: 30 }, (_, index) => image(index)),
    ...Array.from({ length: 10 }, (_, index) => video(index)),
    ...Array.from({ length: 11 }, (_, index) => audio(index)),
  ]) ?? '', /no more than 10$/i)
})

test('на канвасе у звука одна модель — разделение дорожки', () => {
  // Решение пользователя 19.08.2026: чип «Звук» перестал быть генерацией и
  // стал разделением. Музыка и озвучка НЕ удалены — они скрыты с канваса и
  // остаются доступны в нодах, поэтому проверяем и то, и другое.
  const audio = CATALOG.filter((model) => model.kind === 'audio')
  const onCanvas = audio.filter((model) => !model.canvasHidden)
  assert.deepEqual(onCanvas.map((model) => model.id), ['sam-audio-separate'])
  for (const id of ['lyria', 'eleven-tts', 'eleven-sfx']) {
    assert.ok(audio.some((model) => model.id === id), `${id} должна остаться для нод`)
  }
  assert.equal(DEFAULT_MODEL.audio.id, 'sam-audio-separate')
})

test('разделение дорожки требует звук и берёт его одним полем', () => {
  // Модель достаёт из дорожки то, что описано промптом, поэтому без аудио
  // запускать нечего — иначе деньги спишутся впустую.
  const model = CATALOG.find((item) => item.id === 'sam-audio-separate')!
  assert.equal(model.minAudioRefs, 1)
  assert.equal(model.audioInputField, 'audio_url')
  assert.equal(model.maxTotalRefs, 1)
})

test('bundled catalog includes Nano Banana 2.1, Krea V3 Edit, H3 Max Reference to Video, and GPT-5.6 Sol', () => {
  const nano21 = CATALOG.find((item) => item.id === 'nano-banana-2.1')!
  const nano21Edit = CATALOG.find((item) => item.id === 'nano-banana-2.1-edit')!
  assert.equal(nano21.endpoint, 'google/nano-banana-2.1')
  assert.equal(nano21.pairId, 'nano-banana-2.1-edit')
  assert.equal(nano21Edit.endpoint, 'google/nano-banana-2.1/edit')
  assert.equal(nano21Edit.imageInputField, 'image_urls')
  assert.equal(nano21Edit.maxImageRefs, 14)

  const krea = CATALOG.find((item) => item.id === 'krea-v3-edit')!
  assert.equal(krea.endpoint, 'krea/v3/edit')
  assert.equal(krea.minImageRefs, 1)
  assert.equal(krea.maxImageRefs, 8)
  assert.deepEqual(
    krea.params?.find((p) => p.name === 'reasoning_level')?.options?.map((o) => o.value),
    ['medium', 'high', 'ultra'],
  )

  const h3 = CATALOG.find((item) => item.id === 'minimax-h3')!
  assert.equal(h3.videoPairId, undefined, 'H3 Max standalone T2V/I2V model must not auto-pair video refs')
  const h3Refs = CATALOG.find((item) => item.id === 'minimax-h3-refs')!
  assert.equal(h3Refs.endpoint, 'minimax/h3-max/reference-to-video')
  assert.equal(h3Refs.imageInputField, 'reference_image_urls')
  assert.equal(h3Refs.videoInputField, 'reference_video_urls')
  assert.equal(h3Refs.audioInputField, 'reference_audio_urls')
  assert.equal(h3Refs.minImageRefs, 1)
  assert.equal(h3Refs.maxImageRefs, 9)
  assert.equal(h3Refs.maxVideoRefs, 3)
  assert.equal(h3Refs.maxAudioRefs, 3)

  const gpt56 = CATALOG.find((item) => item.id === 'gpt-5.6-sol')!
  assert.equal(gpt56.defaults?.model, 'openai/gpt-5.6-sol')
  assert.equal(gpt56.contextWindowTokens, 1_050_000)
})

test('bundled catalog includes Seedream 5.5, Nano Banana 3, Happy Wan, Happy Wan Reference, and FLUX 3 Max', () => {
  const seedream55 = CATALOG.find((item) => item.id === 'seedream-5-5')!
  const seedream55Edit = CATALOG.find((item) => item.id === 'seedream-5-5-edit')!
  assert.equal(seedream55.endpoint, 'bytedance/seedream/v5.5/text-to-image')
  assert.equal(seedream55.pairId, 'seedream-5-5-edit')
  assert.equal(seedream55Edit.endpoint, 'bytedance/seedream/v5.5/edit')
  assert.equal(seedream55Edit.imageInputField, 'image_urls')
  assert.equal(seedream55Edit.maxImageRefs, 10)
  assert.equal(mediaLaunchUsd(seedream55, { resolution: '1K' }), 0.03)
  assert.equal(mediaLaunchUsd(seedream55, { resolution: '2K' }), 0.0525)
  assert.equal(mediaLaunchUsd(seedream55, { resolution: '4K' }), 0.1185)
  assert.equal(mediaLaunchUsd(seedream55Edit, { resolution: '2K' }, 2), 0.0765)

  const nano3 = CATALOG.find((item) => item.id === 'nano-banana-3')!
  const nano3Edit = CATALOG.find((item) => item.id === 'nano-banana-3-edit')!
  assert.equal(nano3.endpoint, 'google/nano-banana-3')
  assert.equal(nano3.pairId, 'nano-banana-3-edit')
  assert.equal(nano3Edit.endpoint, 'google/nano-banana-3/edit')
  assert.equal(nano3Edit.imageInputField, 'image_urls')
  assert.equal(nano3Edit.maxImageRefs, 14)
  assert.deepEqual(
    nano3.params?.find((param) => param.name === 'resolution')?.options?.map((option) => option.value),
    ['1K', '2K', '4K', '8K'],
  )
  assert.equal(mediaLaunchUsd(nano3, {}), null)

  const happyWan = CATALOG.find((item) => item.id === 'happy-wan')!
  const happyWanI2v = CATALOG.find((item) => item.id === 'happy-wan-i2v')!
  assert.equal(happyWan.endpoint, 'alibaba/happy-wan/text-to-video')
  assert.equal(happyWan.pairId, 'happy-wan-i2v')
  assert.equal(happyWan.videoPairId, undefined)
  assert.equal(happyWanI2v.endpoint, 'alibaba/happy-wan/image-to-video')
  assert.equal(happyWanI2v.imageInputField, 'start_image_url')
  assert.equal(happyWanI2v.endImageInputField, 'end_image_url')
  assert.equal(happyWanI2v.maxImageRefs, 2)
  assert.equal(mediaLaunchUsd(happyWan, { resolution: '720p', duration: 5 }), 0.5)
  assert.equal(mediaLaunchUsd(happyWan, { resolution: '1080p', duration: 5 }), 1)

  const happyWanRef = CATALOG.find((item) => item.id === 'happy-wan-reference')!
  const happyWanRefs = CATALOG.find((item) => item.id === 'happy-wan-reference-refs')!
  assert.equal(happyWanRef.endpoint, 'alibaba/happy-wan/text-to-video')
  assert.equal(happyWanRef.pairId, 'happy-wan-reference-refs')
  assert.equal(happyWanRef.videoPairId, 'happy-wan-reference-refs')
  assert.equal(happyWanRefs.endpoint, 'alibaba/happy-wan/reference-to-video')
  assert.equal(happyWanRefs.imageInputField, 'reference_image_urls')
  assert.equal(happyWanRefs.videoInputField, 'reference_video_urls')
  assert.equal(happyWanRefs.audioInputField, 'reference_audio_urls')
  assert.equal(happyWanRefs.maxImageRefs, 50)
  assert.equal(happyWanRefs.maxVideoRefs, 10)
  assert.equal(happyWanRefs.maxAudioRefs, 10)

  const flux3 = CATALOG.find((item) => item.id === 'flux-3-max')!
  const flux3I2v = CATALOG.find((item) => item.id === 'flux-3-max-i2v')!
  assert.equal(flux3.endpoint, 'blackforestlabs/flux-3-max/text-to-video')
  assert.equal(flux3.pairId, 'flux-3-max-i2v')
  assert.equal(flux3I2v.endpoint, 'blackforestlabs/flux-3-max/image-to-video')
  assert.equal(flux3I2v.imageInputField, 'image_url')
  assert.equal(flux3I2v.endImageInputField, 'end_image_url')
  assert.equal(flux3I2v.maxImageRefs, 2)
  assert.equal(mediaLaunchUsd(flux3, { resolution: '2K', duration: 5 }), 2)
})
