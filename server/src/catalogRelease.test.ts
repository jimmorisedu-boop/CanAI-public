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
    const params = { aspect_ratio: 'auto', resolution: '2K', quality: 'medium', reasoning_effort: 'max', background: 'transparent', output_format: 'webp', output_compression: 85 }
    assert.equal(validateModelParams(id, 'image', refs, params), true)
    const input = prepareImageParams(model, params, refs)
    assert.deepEqual(input.image_size, { width: 1152, height: 2048 })
    assert.equal(input.quality, 'medium')
    assert.equal(input.reasoning_effort, 'max')
    assert.equal(input.output_compression, 85)
    assert.equal(validateModelParams(id, 'image', refs, { quality: 'max' }), false)
    assert.equal(validateModelParams(id, 'image', refs, { reasoning_effort: 'auto' }), false)
    assert.equal(validateModelParams(id, 'image', refs, { output_format: 'png', output_compression: 85 }), false)
    assert.equal(toCanonParams(params).reasoning, 'max')
    assert.equal(mediaLaunchUsd(model, params, 1), variant === 'flare' ? 0.1076 : 0.1088)
    assert.match(model.pricingNote!, /Historical average/)
    // The update must not silently retarget previously saved 2.5 requests.
    assert.equal(resolveModel(`gpt-image-2.5-${variant}`, 'image', true).endpoint, `openai/gpt-image-2.5/${variant}/edit`)
  })
}
