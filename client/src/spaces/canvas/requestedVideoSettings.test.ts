import assert from 'node:assert/strict'
import test from 'node:test'
import { requestedVideoSettings } from './requestedVideoSettings.js'

test('извлекает явные настройки из русской просьбы об одном видео', () => {
  assert.deepEqual(
    requestedVideoSettings('Составь план одного видео «Распускание». Длительность 5 секунд, 16:9, без звука. Цветок медленно раскрывается. Первый кадр @1, последний @2.'),
    { durationSeconds: 5, aspectRatio: '16:9', audio: false },
  )
})

test('извлекает те же настройки из английской формулировки', () => {
  assert.deepEqual(
    requestedVideoSettings('Create a plan for one video "Unfolding". Duration 5 seconds, 16:9, no sound. A flower slowly opens. First frame @1, last @2.'),
    { durationSeconds: 5, aspectRatio: '16:9', audio: false },
  )
})

test('понимает распространённые явные варианты длительности, формата и аудио', () => {
  assert.deepEqual(
    requestedVideoSettings('Make a 7-second video for 9:16 with audio on.'),
    { durationSeconds: 7, aspectRatio: '9:16', audio: true },
  )
  assert.deepEqual(
    requestedVideoSettings('Сделай видео на 8 секунд, соотношение сторон 1:1, со звуком.'),
    { durationSeconds: 8, aspectRatio: '1:1', audio: true },
  )
})

test('принимает короткую строку настроек без слова duration', () => {
  assert.deepEqual(
    requestedVideoSettings('5 секунд, 16:9, без звука'),
    { durationSeconds: 5, aspectRatio: '16:9', audio: false },
  )
})

test('кадры, из которых собирают ролик, не считаются таймингом сцены', () => {
  assert.deepEqual(
    requestedVideoSettings('Сделай видео из двух кадров на 5 секунд, 16:9, без звука'),
    { durationSeconds: 5, aspectRatio: '16:9', audio: false },
  )
})

test('не переносит общий хронометраж монтажного плана на несколько клипов', () => {
  assert.deepEqual(
    requestedVideoSettings('Составь план ролика, длительность 20 секунд. Сгенерируй 4 отдельных клипа для монтажа.'),
    {},
  )
  assert.deepEqual(
    requestedVideoSettings('Create a storyboard with a total duration of 20 seconds. Generate four separate clips for editing.'),
    {},
  )
})

test('различает один клип, общий хронометраж и длительность каждого клипа', () => {
  assert.deepEqual(requestedVideoSettings('Generate one clip. Duration 5 seconds.'), { durationSeconds: 5 })
  assert.deepEqual(requestedVideoSettings('Собери 4 клипа. Общая длительность 20 секунд. Каждый клип длительностью 5 секунд.'), { durationSeconds: 5 })
  assert.deepEqual(requestedVideoSettings('Aspect ratio 19.5:9. Duration 5.5 seconds.'), { durationSeconds: 5.5, aspectRatio: '19.5:9' })
})

test('не принимает тайминги кадров и сцен за общую длительность', () => {
  assert.deepEqual(requestedVideoSettings('0–5 sec: flower opens. Then 5–8 sec: it closes.'), {})
  assert.deepEqual(requestedVideoSettings('Scene 1 lasts 5 seconds; scene 2 lasts 6 seconds.'), {})
  assert.deepEqual(requestedVideoSettings('First frame at 00:05; use the reference background.'), {})
})

test('отбрасывает конфликтующие и альтернативные длительности', () => {
  assert.deepEqual(requestedVideoSettings('Duration 5 seconds or 8 seconds, 16:9.'), { aspectRatio: '16:9' })
  assert.deepEqual(requestedVideoSettings('Make a 5–8 second video in 16:9.'), { aspectRatio: '16:9' })
  assert.deepEqual(requestedVideoSettings('Duration is not 5 seconds; ratio is 16:9.'), { aspectRatio: '16:9' })
  assert.deepEqual(requestedVideoSettings('не 5 секунд, 16:9, без звука'), { aspectRatio: '16:9', audio: false })
  assert.deepEqual(requestedVideoSettings('от 4 до 8 секунд, 16:9, без звука'), { aspectRatio: '16:9', audio: false })
  assert.deepEqual(requestedVideoSettings('до 5 секунд, 16:9, без звука'), { aspectRatio: '16:9', audio: false })
})

test('отбрасывает конфликтующие и отрицательные значения формата', () => {
  assert.deepEqual(requestedVideoSettings('Use 16:9 or 9:16.'), {})
  assert.deepEqual(requestedVideoSettings('Do not use 16:9; use a reference background instead.'), {})
  assert.deepEqual(requestedVideoSettings('Aspect ratio 00:05.'), {})
})

test('различает общую аудиодорожку и музыку или звуковые эффекты', () => {
  assert.deepEqual(requestedVideoSettings('No music, only a silent visual animation.'), {})
  assert.deepEqual(requestedVideoSettings('No sound effects; keep the audio track.'), {})
  assert.deepEqual(requestedVideoSettings('Video duration 5 seconds, audio: off.'), { durationSeconds: 5, audio: false })
  assert.deepEqual(requestedVideoSettings('Audio on, but without sound.'), {})
})
