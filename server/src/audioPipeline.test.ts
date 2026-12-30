import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { buildAudioInput } from './fal.js'
import { resolveModel } from './catalog.js'

const dir = path.dirname(fileURLToPath(import.meta.url))
const source = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8')

// ⚠️ Оба сторожа ниже закрывают дефекты, найденные прогоном 20.08.2026: звук
// не запускался (промпт уходил не в то поле) и не доезжал (файл отвергался
// после оплаты). Обе поломки были невидимы в типах — только вживую.

test('промпт звуковой модели уходит в ЕЁ поле, а не в prompt', () => {
  const sfx = resolveModel('eleven-sfx', 'audio', false)
  const input = buildAudioInput(sfx, 'короткий щелчок', [], { duration_seconds: 4 })
  assert.equal(input.text, 'короткий щелчок')
  assert.equal(input.prompt, undefined)
  assert.equal(input.duration_seconds, 4)

  const lyria = resolveModel('lyria', 'audio', false)
  const music = buildAudioInput(lyria, 'calm piano', [], {})
  assert.equal(music.prompt, 'calm piano')

  const lyria3 = resolveModel('lyria-3-pro', 'audio', false)
  const music3 = buildAudioInput(lyria3, 'indie sitcom theme', [], {})
  assert.equal(music3.prompt, 'indie sitcom theme')
})

test('звуковые эффекты идут на v2: прежний адрес fal объявил устаревшим', () => {
  // 20.10.2026 fal пометил fal-ai/elevenlabs/sound-effects «deprecated and no
  // longer supported». У v2 та же схема (промпт в text), поэтому id и ручки
  // прежние — сохранённые макросы ничего не замечают.
  const sfx = resolveModel('eleven-sfx', 'audio', false)
  assert.equal(sfx.endpoint, 'fal-ai/elevenlabs/sound-effects/v2')
  assert.equal(sfx.promptInput, 'text')
})

test('дорожка-референс подставляется в поле модели', () => {
  const separate = resolveModel('sam-audio-separate', 'audio', true)
  const input = buildAudioInput(separate, 'голос', ['https://fal/audio.mp3'], { output_format: 'mp3' })
  assert.equal(input.audio_url, 'https://fal/audio.mp3')
  assert.equal(input.output_format, 'mp3')
})

test('Seed Audio 1.5 и Mirelo SFX 2.1 собирают правильный payload и парсят оба формата ответа', async () => {
  const { parseGeneratedResult } = await import('./fal.js')
  const { validateModelRefs } = await import('./modelRefLimits.js')

  const seed = resolveModel('seed-audio-1-5', 'audio', true, false, true)
  const seedAudio = buildAudioInput(seed, 'Привет', ['https://fal/v1.mp3'], seed.defaults)
  assert.deepEqual(seedAudio.audio_urls, ['https://fal/v1.mp3'])
  assert.equal(seedAudio.video_url, undefined)
  const seedImg = buildAudioInput(seed, 'Атмосфера кадра', [], seed.defaults, [], ['https://fal/frame.png'])
  assert.equal(seedImg.image_url, 'https://fal/frame.png')

  const mirelo = resolveModel('mirelo-sfx-2-1', 'audio', false, true)
  const mireloEmpty = buildAudioInput(mirelo, '', [], { ...mirelo.defaults, negative_prompt: '' }, ['https://fal/clip.mp4'])
  assert.equal(mireloEmpty.video_url, 'https://fal/clip.mp4')
  assert.equal(mireloEmpty.text_prompt, undefined)
  assert.equal(mireloEmpty.negative_prompt, undefined)
  assert.equal(mireloEmpty.num_samples, 1)
  assert.equal(mireloEmpty.duration, 600)

  const seedVideo = resolveModel('seed-audio-1-5-video', 'audio', false, true, true)
  const seedVideoInput = buildAudioInput(seedVideo, 'Реплика', ['https://fal/ref.mp3'], seedVideo.defaults, ['https://fal/clip.mp4'])
  assert.equal(seedVideoInput.video_url, 'https://fal/clip.mp4')
  assert.deepEqual(seedVideoInput.audio_urls, ['https://fal/ref.mp3'])

  assert.deepEqual(parseGeneratedResult(seed, { audio: { url: 'https://fal/out.mp3', content_type: 'audio/mpeg' } }), {
    url: 'https://fal/out.mp3', width: 0, height: 0, mime: 'audio/mpeg',
  })
  assert.deepEqual(parseGeneratedResult(mirelo, { audio: [{ url: 'https://fal/sfx.wav', content_type: 'audio/wav' }] }), {
    url: 'https://fal/sfx.wav', width: 0, height: 0, mime: 'audio/wav',
  })

  assert.match(validateModelRefs('mirelo-sfx-2-1', 'audio', []) ?? '', /video reference/i)
  assert.match(validateModelRefs('seed-audio-1-5-video', 'audio', []) ?? '', /video reference/i)
  assert.match(validateModelRefs('seed-audio-1-5', 'audio', [
    { kind: 'image', src: '/media/a.png' },
    { kind: 'audio', src: '/media/a.mp3' },
  ]) ?? '', /one media type/i)
  assert.equal(validateModelRefs('mirelo-sfx-2-1', 'audio', [{ kind: 'video', src: '/media/a.mp4' }]), null)
  assert.equal(validateModelRefs('seed-audio-1-5-video', 'audio', [
    { kind: 'video', src: '/media/a.mp4' },
    { kind: 'audio', src: '/media/a.mp3' },
  ]), null)

  const lyria35 = resolveModel('lyria-3-5', 'audio', false)
  assert.equal(lyria35.endpoint, 'google/lyria-3.5')
  const lyria35Text = buildAudioInput(lyria35, 'Cozy guitar intro', [], lyria35.defaults)
  assert.equal(lyria35Text.prompt, 'Cozy guitar intro')
  assert.equal(lyria35Text.enable_safety_checker, true)
  assert.equal(lyria35Text.image_url, undefined)
  const lyria35WithImg = resolveModel('lyria-3-5', 'audio', true)
  const lyria35ImgInput = buildAudioInput(lyria35WithImg, 'Match mood', [], lyria35WithImg.defaults, [], ['https://fal/cover.png'])
  assert.equal(lyria35ImgInput.image_url, 'https://fal/cover.png')
  assert.deepEqual(parseGeneratedResult(lyria35, { audio: { url: 'https://fal/song.mp3', content_type: 'audio/mpeg' } }), {
    url: 'https://fal/song.mp3', width: 0, height: 0, mime: 'audio/mpeg',
  })
  assert.equal(validateModelRefs('lyria-3-5', 'audio', []), null)
  assert.equal(validateModelRefs('lyria-3-5', 'audio', [{ kind: 'image', src: '/media/a.png' }]), null)
  assert.match(validateModelRefs('lyria-3-5', 'audio', [
    { kind: 'image', src: '/media/a.png' },
    { kind: 'image', src: '/media/b.png' },
  ]) ?? '', /no more than 1 image/i)
  assert.match(validateModelRefs('lyria-3-5', 'audio', [{ kind: 'video', src: '/media/a.mp4' }]) ?? '', /does not accept video/i)
  assert.match(validateModelRefs('lyria-3-5', 'audio', [{ kind: 'audio', src: '/media/a.mp3' }]) ?? '', /does not accept audio/i)
})

test('у звука есть своя ветка в generateByModel — иначе он уедет в видео-сборку', () => {
  const text = source('fal.ts')
  const dispatcher = text.slice(text.indexOf('export async function generateByModel'))
  assert.match(dispatcher, /model\.kind === 'audio'[\s\S]{0,200}buildAudioInput/)
  // видео-ветка идёт последней и подхватывает всё, для чего ветки нет
  assert.ok(
    dispatcher.indexOf("model.kind === 'audio'") < dispatcher.indexOf('buildVideoInput('),
    'ветка звука должна стоять ДО видео-сборки',
  )
})

test('приёмник скачанных файлов пропускает звук наравне с картинкой и видео', () => {
  const text = source('safeRemote.ts')
  const guard = text.slice(text.indexOf('const mime = responseMime(response)'), text.indexOf('const total = contentLength'))
  assert.match(guard, /audio\//)
  for (const kind of ['image/', 'video/', 'audio/']) {
    assert.ok(guard.includes(`startsWith('${kind}')`), `в проверке нет ${kind}`)
  }
})

test('простыня поставщика обрезается до человеческой фразы', async () => {
  const { trimProviderNoise } = await import('./fal.js')
  const real = "Sound effect generation failed: headers: {'date': 'Thu, 20 Aug 2026 19:03:50 GMT', 'server': 'uvicorn', 'content-length': '243'}"
  assert.equal(trimProviderNoise(real), 'Sound effect generation failed')
  assert.equal(trimProviderNoise('Unsupported language detected. Please use English.'), 'Unsupported language detected. Please use English.')
  assert.equal(trimProviderNoise('Traceback (most recent call last): ...'), 'Traceback (most recent call last): ...'.slice(0, 300))
})

test('mediaOps отвергает плейлисты (#EXTM3U / ffconcat) и подменённые контейнеры до запуска FFmpeg', async (t) => {
  const fsPromises = await import('node:fs/promises')
  const osMod = await import('node:os')
  const dir = await fsPromises.mkdtemp(path.join(osMod.tmpdir(), 'canai-mediaops-guard-'))
  t.after(() => fsPromises.rm(dir, { recursive: true, force: true }).catch(() => undefined))
  const { assertSafeMediaFile } = await import('./mediaOps.js')

  const playlist = path.join(dir, 'fake.mp4')
  await fsPromises.writeFile(playlist, '#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:8787/api/settings\n')
  await assert.rejects(() => assertSafeMediaFile(playlist), /Playlists/)

  const concat = path.join(dir, 'fake.webm')
  await fsPromises.writeFile(concat, 'ffconcat version 1.0\nfile http://127.0.0.1:8787/api/status\n')
  await assert.rejects(() => assertSafeMediaFile(concat), /Playlists/)

  const wrongContainer = path.join(dir, 'not-mp4.mp4')
  await fsPromises.writeFile(wrongContainer, '<html>not video</html>')
  await assert.rejects(() => assertSafeMediaFile(wrongContainer), /format/)

  const validMp4 = path.join(dir, 'ok.mp4')
  await fsPromises.writeFile(validMp4, Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]))
  await assertSafeMediaFile(validMp4)
})
