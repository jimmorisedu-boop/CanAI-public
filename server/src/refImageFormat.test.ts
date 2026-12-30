import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { imageRefForModel } from './refImageFormat.js'

test('GIF-референс уходит модели как PNG-кадр, а не исходная анимация', async () => {
  const gif = await sharp({
    create: { width: 4, height: 3, channels: 4, background: '#ef492e' },
  }).gif().toBuffer()
  const converted = await imageRefForModel(gif, 'image/gif')
  assert.equal(converted.mime, 'image/png')
  assert.equal((await sharp(converted.data).metadata()).format, 'png')
  assert.equal((await sharp(converted.data).metadata()).width, 4)
})

test('GIF распознаётся по сигнатуре даже при ошибочном MIME', async () => {
  const gif = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#ef492e' },
  }).gif().toBuffer()
  assert.equal((await imageRefForModel(gif, 'image/png')).mime, 'image/png')
  const invalid = Buffer.from('GIF89a-not-an-image')
  await assert.rejects(imageRefForModel(invalid, 'image/gif'))
})

test('обычные PNG-референсы не перекодируются', async () => {
  const png = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#ef492e' },
  }).png().toBuffer()
  const converted = await imageRefForModel(png, 'image/png')
  assert.strictEqual(converted.data, png)
  assert.equal(converted.mime, 'image/png')
})

test('уменьшает крупный референс под лимит мегапикселей с сохранением пропорций', async () => {
  const largeJpeg = await sharp({
    create: { width: 2672, height: 1504, channels: 3, background: '#224433' },
  }).jpeg().toBuffer()
  const converted = await imageRefForModel(largeJpeg, 'image/jpeg', { maxPixels: 990_000 })
  assert.equal(converted.mime, 'image/jpeg')
  const meta = await sharp(converted.data).metadata()
  assert.ok(meta.width && meta.height)
  assert.ok(meta.width * meta.height <= 990_000)
  assert.ok(Math.abs(meta.width / meta.height - 2672 / 1504) < 0.02)

  const withinLimit = await imageRefForModel(largeJpeg, 'image/jpeg', { maxPixels: 5_000_000 })
  assert.strictEqual(withinLimit.data, largeJpeg)
})

test('уменьшение PNG с альфа-каналом сохраняет image/png', async () => {
  const largePng = await sharp({
    create: { width: 2000, height: 2000, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 0.5 } },
  }).png().toBuffer()
  const converted = await imageRefForModel(largePng, 'image/png', { maxPixels: 990_000 })
  assert.equal(converted.mime, 'image/png')
  const meta = await sharp(converted.data).metadata()
  assert.ok(meta.width && meta.height)
  assert.ok(meta.width * meta.height <= 990_000)
  assert.equal(meta.format, 'png')
})
