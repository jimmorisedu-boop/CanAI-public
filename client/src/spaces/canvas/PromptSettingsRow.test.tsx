import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CatalogModel, ParamSpec } from '../../types'
import { PromptSettingsRow } from './PromptSettingsRow'
import { promptParamPresentation } from './promptParamPresentation'
import { ParamControls } from '../../ui/ParamControls'
import { changeParameter } from '../../../../packages/model-catalog/parameterRules'
import { LanguageProvider } from '../../i18n/context.js'
import { LANGUAGE_STORAGE_KEY, createLanguageStore } from '../../i18n/language.js'
import { paramOptionLabel } from '../../ui/paramPresentation'

const promptCss = readFileSync(new URL('../../styles/prompt-bar.css', import.meta.url), 'utf8')

/** Тело правила с РОВНО таким селектором (без соседей через запятую). */
function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = promptCss.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1]
  assert.ok(body, `в prompt-bar.css нет правила ${selector}`)
  return body
}

const models: CatalogModel[] = [
  {
    id: 'image-base',
    name: 'Базовая модель',
    kind: 'image',
    refs: false,
    pairId: 'image-edit',
    params: [],
  },
  {
    id: 'image-edit',
    name: 'Модель по референсу',
    kind: 'image',
    refs: true,
    params: [],
  },
]

const panel: ParamSpec[] = [
  {
    name: 'aspect_ratio',
    label: 'Формат',
    widget: 'select',
    default: '1:1',
    options: [{ value: '1:1', label: '1:1' }],
  },
]

const h3Models: CatalogModel[] = [
  {
    id: 'minimax-h3',
    name: 'MiniMax H3 Max',
    kind: 'video',
    refs: false,
    params: [],
  },
]

const h3Panel: ParamSpec[] = [
  { name: 'resolution', label: 'Разрешение', widget: 'select', default: '768P', options: [{ value: '768P', label: '768P' }] },
  { name: 'duration', label: 'Длительность, сек', widget: 'slider', default: 5, min: 5, max: 15, step: 1 },
  { name: 'prompt_expansion_mode', label: 'Дополнять промпт', widget: 'select', default: 'balanced', options: [{ value: 'balanced', label: 'Сред.' }] },
  { name: 'enable_safety_checker', label: 'Фильтр безопасности', widget: 'boolean', default: true },
  { name: 'seed', label: 'Seed', widget: 'seed', default: -1 },
]

function render(
  layout: 'inline' | 'stacked' = 'inline',
  legacyEffectiveModel = false,
): string {
  // Передаём прежний prop намеренно: до удаления подсказки именно отличающийся
  // effModel включал её. Нынешний компонент игнорирует лишний compatibility-prop.
  const legacyProps = legacyEffectiveModel ? { effModel: models[1] } : {}
  return renderToStaticMarkup(
    <PromptSettingsRow
      models={models}
      kind="image"
      modelId="image-base"
      onModelChange={() => {}}
      count={1}
      onCountChange={() => {}}
      panel={panel}
      params={{ aspect_ratio: '1:1' }}
      onParamsChange={() => {}}
      hasMediaRefs
      imageReferenceCount={1}
      layout={layout}
      {...legacyProps}
    />,
  )
}

test('строка настроек не показывает пояснение об автоматической ref-модели', () => {
  const html = render('inline', true)

  assert.doesNotMatch(html, /gen-eff-hint/)
  assert.doesNotMatch(html, /включена/)
})

test('dock auto is an explicit choice and shows the resolved base model without price', () => {
  const html = renderToStaticMarkup(
    <PromptSettingsRow
      models={models}
      kind="image"
      modelId="__canai_auto_model__"
      onModelChange={() => {}}
      count={1}
      onCountChange={() => {}}
      panel={panel}
      params={{ aspect_ratio: '1:1' }}
      onParamsChange={() => {}}
      hasMediaRefs
      imageReferenceCount={1}
      autoEnabled
      autoModelName={models[1].name}
      modelTitle="Модель по референсу (вариант) · $0.123"
    />,
  )

  assert.match(html, /<option value="__canai_auto_model__" selected="">Auto · Модель по референсу<\/option>/u)
  assert.match(html, /title="Модель по референсу \(вариант\) · \$0\.123"/u)
  assert.doesNotMatch(html, /сохранённый выбор/u)
})

test('на узкой панели параметры переносятся и остаются видимыми без горизонтального скролла', () => {
  const html = render()
  const row = cssRule('.gen-controls-secondary.is-inline')

  assert.match(html, /class="gen-controls-secondary is-inline"/)
  assert.match(row, /flex-wrap:\s*wrap/)
  assert.match(row, /width:\s*100%/)
  assert.match(row, /min-width:\s*0/)
  assert.doesNotMatch(row, /overflow-x:/)
  assert.match(html, /class="param-controls compact labelled"/)
  assert.match(html, /<span class="param-label">Format<\/span>/)
  assert.match(html, /aria-label="Format"/)
})

// Жалоба 02.10.2026 со снимком: под рядом настроек GPT Image 2.5 появилась
// полоса прокрутки. Ряд был на 19 px шире панели — каждая «пилюля» растянута
// по самому длинному пункту своего списка, а не по выбранному значению.
test('у обычной строки нет полосы прокрутки, а пилюли облегают выбранное значение', () => {
  assert.doesNotMatch(cssRule('.gen-controls-secondary.is-inline'), /overflow-x:\s*auto/)
  assert.match(
    promptCss,
    /\.gen-controls-secondary\.is-inline \.gen-select,\s*\.gen-controls-secondary\.is-inline \.param-controls\.compact select\.param-input\s*\{[^}]*field-sizing:\s*content/,
  )
  // Список моделей — единственный, кому есть куда сжаться: он уступает место
  // раньше, чем строка начнёт уезжать за край.
  const model = cssRule('.gen-controls-secondary.is-inline .gen-select')
  assert.match(model, /flex:\s*0 1 auto/)
  assert.match(model, /min-width:\s*\d+px/)
})

// Полосы нет, поэтому спрятанное за краем обязано выдавать себя иначе: за
// краем остаются параметры, которые уйдут в оплаченную генерацию.
test('параметры не обрезаются маской у края панели', () => {
  assert.doesNotMatch(promptCss, /\.gen-controls-secondary\.is-inline\[data-fade=/)
})

test('компактная строка остаётся вертикальной и не получает горизонтальную прокрутку', () => {
  const html = render('stacked')

  assert.match(html, /class="gen-controls-secondary is-stacked"/)
  assert.doesNotMatch(html, /is-inline/)
  assert.doesNotMatch(html, /flex-wrap:nowrap/)
})

test('MiniMax H3 показывает длительность коротким выпадающим списком', () => {
  const html = renderToStaticMarkup(
    <PromptSettingsRow
      models={h3Models}
      kind="video"
      modelId="minimax-h3"
      onModelChange={() => {}}
      count={1}
      onCountChange={() => {}}
      panel={h3Panel}
      params={{ duration: 5, prompt_expansion_mode: 'balanced', seed: -1 }}
      onParamsChange={() => {}}
      hasMediaRefs={false}
      imageReferenceCount={0}
    />,
  )

  assert.doesNotMatch(html, /type="range"/)
  assert.match(html, /class="param-controls compact labelled"/)
  assert.match(html, /aria-expanded="false"[^>]*title="Additional model parameters"/)
  assert.doesNotMatch(html, /data-param-name="seed"/)
  assert.doesNotMatch(html, /data-param-name="enable_safety_checker"/)
  assert.match(html, /<option value="5" selected="">5 sec<\/option>/)
  assert.match(html, /<option value="15">15 sec<\/option>/)
})

test('сетевой видеопараметр длительности выглядит как локальный список, но остаётся числом', () => {
  const html = renderToStaticMarkup(
    <PromptSettingsRow
      models={[{ id: 'cloud-video', name: 'Видео', kind: 'video', refs: false, params: [] }]}
      kind="video"
      modelId="cloud-video"
      onModelChange={() => {}}
      count={1}
      onCountChange={() => {}}
      panel={[{ name: 'duration', label: 'Длительность, с', widget: 'number', default: 5, min: 3, max: 10, step: 1 }]}
      params={{ duration: 5 }}
      onParamsChange={() => {}}
      hasMediaRefs={false}
      imageReferenceCount={0}
      projectSource="cloud"
    />,
  )
  assert.doesNotMatch(html, /type="number"/)
  assert.match(html, /<option value="5" selected="">5 sec<\/option>/)
  assert.match(html, /<option value="10">10 sec<\/option>/)
})

test('длинная шкала сетевой модели остаётся слайдером, а не сотней пунктов меню', () => {
  const html = renderToStaticMarkup(
    <PromptSettingsRow
      models={[{ id: 'cloud-video', name: 'Видео', kind: 'video', refs: false, params: [] }]}
      kind="video"
      modelId="cloud-video"
      onModelChange={() => {}}
      count={1}
      onCountChange={() => {}}
      panel={[{ name: 'duration', label: 'Длительность', widget: 'slider', default: 30, min: 1, max: 100, step: 1 }]}
      params={{ duration: 30 }}
      onParamsChange={() => {}}
      hasMediaRefs={false}
      imageReferenceCount={0}
      projectSource="cloud"
    />,
  )
  assert.match(html, /type="range"/)
  assert.doesNotMatch(html, /<option value="100">/)
})

test('локальная и сетевая длительности используют одинаковую форму без переименования API-поля', () => {
  const local: ParamSpec[] = [{ name: 'duration', label: 'Длительность, сек', widget: 'slider', default: 5, min: 3, max: 10, step: 1 }]
  const cloud: ParamSpec[] = [{ ...local[0], label: 'Duration', widget: 'number' }]
  assert.deepEqual(promptParamPresentation(local, { duration: 5 }), promptParamPresentation(cloud, { duration: 5 }))
  const custom = promptParamPresentation([{ ...cloud[0], name: 'custom__duration' }], { custom__duration: 7 })
  assert.deepEqual(custom.primaryNames, ['custom__duration'])
  assert.equal(custom.displayParams[0].name, 'custom__duration')
  const markup = (projectSource: 'local' | 'cloud', schema: ParamSpec[]) => renderToStaticMarkup(
    <PromptSettingsRow models={h3Models} kind="video" modelId="minimax-h3" onModelChange={() => {}}
      count={1} onCountChange={() => {}} panel={schema} params={{ duration: 5 }} onParamsChange={() => {}}
      hasMediaRefs={false} imageReferenceCount={0} projectSource={projectSource} />,
  )
  assert.equal(markup('local', local), markup('cloud', cloud))
})

test('редкие параметры остаются редактируемыми; раскрытие не теряет custom-поля или значения enum', () => {
  const specs: ParamSpec[] = [
    ...panel,
    { name: 'output_format', label: 'Формат файла', widget: 'select', default: 'png', options: [{ value: 'png', label: 'PNG' }, { value: 'webp', label: 'WebP' }] },
    { name: 'custom__mode', label: 'Режим', widget: 'select', default: 'auto', options: [{ value: 'auto', label: 'Авто' }, { value: '2', label: 'Второй' }] },
    { name: 'custom__description', label: 'Описание', widget: 'textarea', default: '' },
  ]
  const values = { output_format: 'webp', custom__mode: '2', custom__description: 'Сохранить персонажа' }
  const view = promptParamPresentation(specs, values)
  assert.deepEqual(view.primaryNames, ['aspect_ratio'])
  assert.deepEqual(view.secondaryNames, ['output_format', 'custom__mode', 'custom__description'])
  assert.equal(view.changedSecondary, 3)
  const html = renderToStaticMarkup(<ParamControls params={view.displayParams} visibleNames={view.secondaryNames} values={values} onChange={() => {}} />)
  assert.match(html, /value="webp" selected=""/)
  assert.match(html, /value="2" selected=""/)
  assert.match(html, /Сохранить персонажа/)
  assert.doesNotMatch(html, /data-param-name="aspect_ratio"/)
})

test('условные параметры в «Ещё» учитывают дефолты и изменения полей основного ряда', () => {
  const specs: ParamSpec[] = [
    { name: 'quality', label: 'Качество', widget: 'select', default: 'high', options: [{ value: 'high', label: 'Высокое' }, { value: 'low', label: 'Низкое' }] },
    { name: 'custom__detail', label: 'Детали', widget: 'number', default: 3, activeWhen: { name: 'quality', values: ['high'] } },
  ]
  const initial = promptParamPresentation(specs, {})
  assert.deepEqual(initial.secondaryNames, ['custom__detail'])
  const html = renderToStaticMarkup(<ParamControls params={initial.displayParams} visibleNames={initial.secondaryNames} values={{}} onChange={() => {}} />)
  assert.match(html, /data-param-name="custom__detail"/)
  const next = changeParameter(initial.displayParams, { custom__detail: 8 }, 'quality', 'low')
  assert.equal(next.custom__detail, undefined)
  assert.deepEqual(promptParamPresentation(specs, next).secondaryNames, [])
})

test('основные контролы идут в одном порядке независимо от порядка параметров каталога', () => {
  const specs: ParamSpec[] = [
    { name: 'duration', label: 'Длительность', widget: 'select', options: [{ value: 'auto', label: 'auto' }, { value: '5', label: '5' }] },
    { name: 'resolution', label: 'Разрешение', widget: 'select', options: [{ value: '720p', label: '720p' }] },
    ...panel,
  ]
  const renderParams = (source: ParamSpec[]) => {
    const view = promptParamPresentation(source, {})
    return renderToStaticMarkup(<ParamControls params={view.displayParams} visibleNames={view.primaryNames} values={{}} onChange={() => {}} compact compactLabels />)
  }
  const html = renderParams(specs)
  assert.equal(html, renderParams([...specs].reverse()))
  assert.match(html, /value="auto">Auto<\/option>/)
  assert.match(html, /value="5">5 sec<\/option>/)
})

// Жалоба 19.10.2026: «More» раскрывал форму «подпись + широкий список» в две
// колонки, и вёрстка промпт-бара слетала. Раскрытое — те же пилюли, что ряд.
test('раскрытые по More параметры рисуются теми же пилюлями, что и ряд над ними', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('./PromptSettingsRow.tsx', import.meta.url), 'utf8')
  const expanded = source.slice(source.indexOf('className="gen-params-expanded"'))
  const block = expanded.slice(0, expanded.indexOf('/>'))
  assert.match(block, /<ParamControls\s+compact\s+compactLabels/)
  // текстовые параметры — не пилюлей: в ней фраза не помещается, и терялся «Развернуть»
  assert.match(source, /visibleNames=\{secondaryPills\}/)
  const texts = source.slice(source.indexOf('secondaryTexts.length > 0 && ('))
  assert.doesNotMatch(texts.slice(0, texts.indexOf('/>')), /compact/)
  const css = readFileSync(new URL('../../styles/prompt-bar.css', import.meta.url), 'utf8')
  assert.doesNotMatch(css, /\.gen-params-expanded \.param-controls \{[^}]*display: grid/)
})

test('size menus show aspect ratios and exact preset pixels without changing API values', () => {
  const presets = [
    ['square_hd', '1:1 · 1024×1024'], ['square', '1:1 · 512×512'],
    ['portrait_4_3', '3:4 · 768×1024'], ['portrait_16_9', '9:16 · 576×1024'],
    ['landscape_4_3', '4:3 · 1024×768'], ['landscape_16_9', '16:9 · 1024×576'],
  ]
  for (const name of ['image_size', 'custom__image_size', 'size']) {
    const spec: ParamSpec = { name, label: 'Size', widget: 'select', options: presets.map(([value]) => ({ value, label: value })) }
    const view = promptParamPresentation([spec], { [name]: 'landscape_16_9' })
    const html = renderToStaticMarkup(<ParamControls params={view.displayParams} values={{ [name]: 'landscape_16_9' }} onChange={() => {}} />)
    for (const [value, label] of presets) {
      assert.ok(html.includes(`value="${value}"${value === 'landscape_16_9' ? ' selected=""' : ''}>${label}</option>`))
    }
    assert.deepEqual(changeParameter(view.displayParams, {}, name, 'portrait_4_3'), { [name]: 'portrait_4_3' })
    assert.deepEqual(spec.options?.map(option => option.label), presets.map(([value]) => value))
  }
})

test('size presentation does not guess dimensions for automatic or model-specific resolution modes', () => {
  const spec: ParamSpec = { name: 'resolution', label: 'Resolution', widget: 'select' }
  for (const value of ['auto', '1K', '2K', '4K', '720p']) assert.equal(paramOptionLabel(spec, { value, label: value }), value === 'auto' ? 'Auto' : value)
  assert.equal(paramOptionLabel(spec, { value: '1536x1024', label: '1536x1024' }), '3:2 · 1536×1024')
  assert.equal(paramOptionLabel({ ...spec, name: 'aspect' }, { value: '16:9', label: 'landscape_16_9' }), '16:9')
  assert.equal(paramOptionLabel({ ...spec, name: 'custom__style' }, { value: 'square', label: 'Square brush' }), 'Square brush')
})

const kreaPanel: ParamSpec[] = [
  { name: 'custom__image_size', label: 'Image Size', widget: 'select', default: 'auto', options: ['auto', 'landscape_16_9'].map(value => ({ value, label: value })) },
  { name: 'custom__model', label: 'Model', widget: 'select', default: 'berry', options: ['berry', 'jam'].map(value => ({ value, label: value })) },
  { name: 'custom__reasoning_level', label: 'Reasoning Level', widget: 'select', default: 'high', options: ['low', 'medium', 'high', 'ultra'].map(value => ({ value, label: value })) },
  { name: 'negative', label: 'Negative Prompt', widget: 'textarea', default: '' },
]

test('Krea quality/speed and reasoning are visible before More; requests retain provider values', () => {
  const html = renderToStaticMarkup(<PromptSettingsRow models={models} kind="image" modelId="image-base" onModelChange={() => {}}
    count={1} onCountChange={() => {}} panel={kreaPanel} params={{}} onParamsChange={() => {}}
    hasMediaRefs={false} imageReferenceCount={0} />)
  assert.match(html, /aria-label="Quality \/ speed"/)
  assert.match(html, /value="berry" selected="">Quality<\/option>/)
  assert.match(html, /value="jam">Speed<\/option>/)
  assert.match(html, /aria-label="Reasoning"/)
  assert.match(html, /value="high" selected="">High<\/option>/)
  assert.doesNotMatch(html, /data-param-name="negative"/)
  const view = promptParamPresentation(kreaPanel, {})
  assert.deepEqual(view.primaryNames, ['custom__image_size', 'custom__model', 'custom__reasoning_level'])
  assert.deepEqual(changeParameter(view.displayParams, {}, 'custom__model', 'jam'), { custom__model: 'jam' })
  assert.match(promptParamPresentation(kreaPanel, { custom__model: 'jam' }).modeHint!, /only used in Quality/)
  assert.match(promptParamPresentation(kreaPanel, { custom__reasoning_level: 'ultra' }).modeHint!, /Size and Negative prompt are ignored/)
})

test('supported quality stays in the main controls; absent quality is never invented', () => {
  const quality: ParamSpec = { name: 'quality', label: 'Output quality', widget: 'select', default: 'high', options: [{ value: 'high', label: 'high' }] }
  const view = promptParamPresentation([quality, ...h3Panel, ...panel, { ...h3Panel[0], name: 'image_size' }], {})
  assert.ok(view.primaryNames.includes('quality'))
  assert.equal(view.displayParams.find(spec => spec.name === 'quality')?.options?.[0].label, 'High')
  assert.equal(promptParamPresentation(h3Panel, {}).displayParams.some(spec => spec.name === 'quality'), false)
})

test('negative prompt starts as one labelled row with a placeholder and an expand action', () => {
  for (const name of ['negative', 'negative_prompt', 'custom__negative_prompt']) {
    const spec: ParamSpec = { name, label: 'Negative Prompt', widget: 'textarea', default: '' }
    const html = renderToStaticMarkup(<ParamControls params={[spec]} values={{}} onChange={() => {}} />)
    assert.match(html, /is-compact/)
    assert.match(html, /aria-label="Negative prompt" rows="1" placeholder="What to exclude"/)
    assert.match(html, /aria-label="Expand Negative prompt"/)
  }
  const html = renderToStaticMarkup(<ParamControls params={[{ name: 'system_prompt', label: 'System', widget: 'textarea' }]} values={{}} onChange={() => {}} />)
  assert.match(html, /rows="3"/)
  assert.doesNotMatch(html, /is-compact|What to exclude/)
})

test('PromptSettingsRow hides ref-only video models when empty and limits to video-capable models when video selected', () => {
  const videoCatalog: CatalogModel[] = [
    { id: 'minimax-h3', name: 'MiniMax H3', kind: 'video', refs: false, pairId: 'minimax-h3-i2v', params: [] },
    { id: 'minimax-h3-i2v', name: 'MiniMax H3 I2V', kind: 'video', refs: true, maxImageRefs: 2, params: [] },
    { id: 'minimax-h3-refs', name: 'H3 Max Reference to Video', kind: 'video', refs: true, minImageRefs: 1, maxImageRefs: 9, videoRefs: true, maxVideoRefs: 3, params: [] },
    { id: 'happy-wan-reference', name: 'Happy Wan Reference', kind: 'video', refs: false, pairId: 'happy-wan-reference-refs', videoPairId: 'happy-wan-reference-refs', minTotalRefs: 1, params: [] },
    { id: 'happy-wan-reference-refs', name: 'Happy Wan Reference — by reference', kind: 'video', refs: true, videoRefs: true, maxImageRefs: 50, maxVideoRefs: 10, params: [] },
    { id: 'seedance-2-5', name: 'ByteDance Seedance 2.5', kind: 'video', refs: false, pairId: 'seedance-2-5-i2v', videoPairId: 'seedance-2-5-refs', params: [] },
    { id: 'seedance-2-5-i2v', name: 'ByteDance Seedance 2.5 — i2v', kind: 'video', refs: true, maxImageRefs: 2, params: [] },
    { id: 'seedance-2-5-refs', name: 'ByteDance Seedance 2.5 — refs', kind: 'video', refs: true, videoRefs: true, maxImageRefs: 30, maxVideoRefs: 10, params: [] },
  ]
  const renderFor = (refs: Array<{ kind: 'image' | 'video' }>) => renderToStaticMarkup(
    <PromptSettingsRow
      models={videoCatalog}
      kind="video"
      modelId="__canai_auto_model__"
      onModelChange={() => {}}
      count={1}
      onCountChange={() => {}}
      panel={[]}
      params={{}}
      onParamsChange={() => {}}
      hasMediaRefs={refs.length > 0}
      imageReferenceCount={refs.filter((r) => r.kind === 'image').length}
      refs={refs}
      autoEnabled
    />,
  )

  const emptyHtml = renderFor([])
  assert.match(emptyHtml, /MiniMax H3/)
  assert.match(emptyHtml, /ByteDance Seedance 2\.5/)
  assert.doesNotMatch(emptyHtml, /H3 Max Reference to Video/)
  assert.doesNotMatch(emptyHtml, /Happy Wan Reference/)

  const imageHtml = renderFor([{ kind: 'image' }])
  assert.match(imageHtml, /H3 Max Reference to Video/)
  assert.match(imageHtml, /Happy Wan Reference/)

  const videoHtml = renderFor([{ kind: 'video' }])
  assert.match(videoHtml, /Happy Wan Reference/)
  assert.match(videoHtml, /ByteDance Seedance 2\.5/)
  assert.doesNotMatch(videoHtml, /MiniMax H3/)
  assert.doesNotMatch(videoHtml, /H3 Max Reference to Video/)
})

test('negative prompt placeholder matches generation kind in EN and RU, including compact mode', () => {
  const ruStore = createLanguageStore({
    getItem(key) { return key === LANGUAGE_STORAGE_KEY ? 'ru' : null },
    setItem() {},
  })
  const negative: ParamSpec = { name: 'negative_prompt', label: 'Negative prompt', widget: 'textarea', default: '' }
  const system: ParamSpec = { name: 'system_prompt', label: 'System prompt', widget: 'textarea', default: '' }
  const cases: Array<{ kind: 'image' | 'video' | 'audio' | 'other' | undefined; en: string; ru: string }> = [
    { kind: 'audio', en: 'What to exclude from the audio', ru: 'Что исключить из аудио' },
    { kind: 'video', en: 'What to exclude from the video', ru: 'Что исключить из видео' },
    { kind: 'image', en: 'What to exclude from the image', ru: 'Что исключить из изображения' },
    { kind: 'other', en: 'What to exclude', ru: 'Что исключить' },
    { kind: undefined, en: 'What to exclude', ru: 'Что исключить' },
  ]
  for (const entry of cases) {
    for (const compact of [false, true]) {
      const enHtml = renderToStaticMarkup(
        <ParamControls kind={entry.kind} compact={compact} params={[negative, system]} values={{}} onChange={() => {}} />,
      )
      const ruHtml = renderToStaticMarkup(
        <LanguageProvider store={ruStore}>
          <ParamControls kind={entry.kind} compact={compact} params={[negative, system]} values={{}} onChange={() => {}} />
        </LanguageProvider>,
      )
      assert.ok(enHtml.includes(`placeholder="${entry.en}"`), `EN kind=${entry.kind} compact=${compact}`)
      assert.ok(ruHtml.includes(`placeholder="${entry.ru}"`), `RU kind=${entry.kind} compact=${compact}`)
      if (entry.kind === 'audio') {
        assert.doesNotMatch(ruHtml, /изображен/i)
      }
      assert.doesNotMatch(enHtml, /aria-label="System prompt"[^>]*placeholder=/)
      assert.doesNotMatch(ruHtml, /aria-label="System prompt"[^>]*placeholder=/)
    }
  }
})
