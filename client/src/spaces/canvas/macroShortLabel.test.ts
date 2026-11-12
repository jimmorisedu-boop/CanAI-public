import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantPresetLabel, macroShortLabel } from './macroShortLabel'

test('square macro slot shows at most five letters without a number', () => {
  assert.equal(macroShortLabel('Кожа лица'), 'Кожа')
  assert.equal(macroShortLabel('Нарезка видео'), 'Нарез')
  assert.equal(macroShortLabel('  рефайн   фото  '), 'рефай')
  assert.equal(macroShortLabel('Лицо'), 'Лицо')
})

test('technical default and symbol-only names keep a readable letter fallback', () => {
  assert.equal(macroShortLabel('Макрос 5'), 'Макро')
  assert.equal(macroShortLabel('123 ✨'), 'Macro')
})

test('assistant preset label preserves distinct multi-word titles instead of truncating to 5 letters', () => {
  assert.equal(assistantPresetLabel('Папка кастинга'), 'Папка кастинга')
  assert.equal(assistantPresetLabel('Папка сценария'), 'Папка сценария')
  assert.equal(assistantPresetLabel('Очень длинное имя профиля помощника'), 'Очень длинное имя…')
})
