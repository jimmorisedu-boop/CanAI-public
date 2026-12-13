import test from 'node:test'
import assert from 'node:assert/strict'
import { CATALOG, resolveModel } from './catalog.js'
import { prepareImageParams } from './imageParams.js'
import { validateModelParams } from './modelParams.js'
import { toCanonParams } from '../../packages/model-catalog/canonBridge.js'
import { mediaLaunchUsd } from '../../packages/model-catalog/mediaCost.js'

for (const variant of ['flare', 'sunburst']) {
test(`${variant} preserves quality, format and background in both operations`, () => {
    const id = `gpt-image-2.5-${variant}`
    for (const edit of [false, true]) {
      const resolved = resolveModel(id, 'image', edit)
      const model = CATALOG.find(m => m.endpoint === resolved.endpoint)!
      assert.ok(model)
      assert.equal(resolved.endpoint, `openai/gpt-image-2.5/${variant}/${edit ? 'edit' : 'text-to-image'}`)
      assert.ok(model.params?.find(p => p.name === 'quality')?.options?.some(o => o.value === 'max'))
      const input = prepareImageParams(model, { aspect_ratio: '16:9', resolution: '4K', quality: 'max', output_format: 'webp', background: 'transparent' }, [])
      assert.deepEqual(input.image_size, { width: 3840, height: 2160 })
      assert.equal(input.quality, 'max')
      assert.equal(input.output_format, 'webp')
      assert.equal(input.background, 'transparent')
      if (edit) assert.equal(model.maxImageRefs, 16)
    }
})
}

test('GPT Image 2.5 quality values keep provider ids with English labels', () => {
  const model = CATALOG.find(item => item.id === 'gpt-image-2.5-flare')!
  assert.deepEqual(
    model.params?.find(param => param.name === 'quality')?.options,
    [
      { value: 'auto', label: 'Auto' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Very high' },
      { value: 'max', label: 'Maximum' },
    ],
  )
})

for (const variant of ['flare', 'sunburst']) {
  test(`GPT Image 2.6 ${variant} sends rendering quality and reasoning independently`, () => {
    const id = `gpt-image-2.6-${variant}-edit`
    const model = CATALOG.find(item => item.id === id)!
    const refs = [{ kind: 'image' as const, src: '/media/ref.png', width: 900, height: 1600 }]
    assert.equal(resolveModel(id, 'image', true).endpoint, `openai/gpt-image-2.6/${variant}/edit`)
    assert.equal(model.minImageRefs, 1)
    assert.equal(model.maxImageRefs, 16)
    assert.deepEqual(model.params?.find(param => param.name === 'quality')?.options?.map(option => option.value), ['auto', 'low', 'medium', 'high'])
    assert.deepEqual(model.params?.find(param => param.name === 'reasoning_effort')?.options?.map(option => option.value), ['low', 'medium', 'high'])
    for (const reasoning of ['low', 'medium', 'high']) {
      assert.equal(validateModelParams(id, 'image', refs, { reasoning_effort: reasoning }), true)
      assert.equal(prepareImageParams(model, { reasoning_effort: reasoning }, refs).reasoning_effort, reasoning)
    }
    for (const reasoning of ['auto', 'xhigh', 'max']) {
      assert.equal(validateModelParams(id, 'image', refs, { reasoning_effort: reasoning }), false)
    }
    const params = { aspect_ratio: 'auto', resolution: '2K', quality: 'medium', reasoning_effort: 'high', background: 'transparent', output_format: 'webp', output_compression: 85 }
    assert.equal(validateModelParams(id, 'image', refs, params), true)
    const input = prepareImageParams(model, params, refs)
    assert.deepEqual(input.image_size, { width: 1152, height: 2048 })
    assert.equal(input.quality, 'medium')
    assert.equal(input.reasoning_effort, 'high')
    assert.equal(input.output_compression, 85)
    assert.equal(validateModelParams(id, 'image', refs, { quality: 'max' }), false)
    assert.equal(validateModelParams(id, 'image', refs, { reasoning_effort: 'auto' }), false)
    assert.equal(validateModelParams(id, 'image', refs, { output_format: 'png', output_compression: 85 }), false)
    assert.equal(toCanonParams(params).reasoning, 'high')
    assert.equal(mediaLaunchUsd(model, params, 1), variant === 'flare' ? 0.1076 : 0.1088)
    assert.match(model.pricingNote!, /Historical average/)
    // The update must not silently retarget previously saved 2.5 requests.
    assert.equal(resolveModel(`gpt-image-2.5-${variant}`, 'image', true).endpoint, `openai/gpt-image-2.5/${variant}/edit`)
  })
}

for (const variant of ['flare', 'sunburst']) {
  test(`GPT Image 2.6 ${variant} has a text-to-image base paired with its edit model`, () => {
    const id = `gpt-image-2.6-${variant}`
    const model = CATALOG.find(item => item.id === id)!
    assert.ok(model)
    assert.equal(model.pairId, `${id}-edit`)
    assert.equal(resolveModel(id, 'image', false).endpoint, `openai/gpt-image-2.6/${variant}/text-to-image`)
    assert.equal(model.pricing?.unit, 'call')
    assert.equal(model.pricing?.usd, variant === 'flare' ? 0.0541 : 0.1003)
    assert.match(model.pricingNote ?? '', /Historical average per request.*2026-11-17/u)
    assert.deepEqual(
      model.params?.find(param => param.name === 'quality')?.options?.map(option => option.value),
      ['auto', 'low', 'medium', 'high'],
    )
    assert.deepEqual(
      model.params?.find(param => param.name === 'reasoning_effort')?.options?.map(option => option.value),
      ['low', 'medium', 'high'],
    )
    const params = {
      aspect_ratio: '16:9', resolution: '4K', quality: 'high', reasoning_effort: 'medium',
      background: 'transparent', output_format: 'webp', output_compression: 85,
    }
    assert.equal(validateModelParams(id, 'image', [], params), true)
    const input = prepareImageParams(model, params, [])
    assert.deepEqual(input.image_size, { width: 3840, height: 2160 })
    assert.equal(input.quality, 'high')
    assert.equal(input.reasoning_effort, 'medium')
    assert.equal(input.background, 'transparent')
    assert.equal(input.output_format, 'webp')
    assert.equal(input.output_compression, 85)
    // A base selection with references resolves to the paired edit endpoint;
    // zero references remain on the text-to-image endpoint above.
    assert.equal(resolveModel(id, 'image', true).endpoint, `openai/gpt-image-2.6/${variant}/edit`)
  })
}
