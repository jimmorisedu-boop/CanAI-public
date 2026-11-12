import test from 'node:test'
import assert from 'node:assert/strict'
import { packageRevisionSelections } from './workspace-package-targets.js'

test('package targets admit a shared portrait format and exclude preservation clauses',()=>{
  const value=packageRevisionSelections('Измени второй и третий материалы готового пакета 9:16. Первую и квадратные изображения сохрани. Генерация изображений не нужна.')
  assert.deepEqual(value.selections,[{materialIndex:1,formats:['9:16']},{materialIndex:2,formats:['9:16']}])
  assert.deepEqual(value.excluded,[{materialIndex:0,formats:[]},{materialIndex:-1,formats:['1:1']}])
})
test('package targets keep per-material formats and numeric lists',()=>{
  assert.deepEqual(packageRevisionSelections('Измени второй материал 9:16; третий материал 1:1.').selections,[{materialIndex:1,formats:['9:16']},{materialIndex:2,formats:['1:1']}])
  assert.deepEqual(packageRevisionSelections('Edit materials 2 and 3 in portrait. Keep first unchanged.').selections,[{materialIndex:1,formats:['9:16']},{materialIndex:2,formats:['9:16']}])
})
test('package targets support two formats and separate format clauses without admitting protected variants',()=>{
  assert.deepEqual(packageRevisionSelections('Измени второй материал пакета 1:1 и 9:16.').selections,[{materialIndex:1,formats:['1:1','9:16']}])
  assert.deepEqual(packageRevisionSelections('Измени второй и третий материалы пакета. Формат 9:16. Первую не трогай.').selections,[{materialIndex:1,formats:['9:16']},{materialIndex:2,formats:['9:16']}])
  assert.deepEqual(packageRevisionSelections('Измени вертикальный вариант пакета. Квадратные сохрани.').formats,['9:16'])
  assert.deepEqual(packageRevisionSelections('Измени вторую, третью картинки пакета 9:16. Первую не трогай.').selections,[{materialIndex:1,formats:['9:16']},{materialIndex:2,formats:['9:16']}])
  assert.deepEqual(packageRevisionSelections('Измени второй материал пакета 9:16, подпись «Пятничный кофе».').selections,[{materialIndex:1,formats:['9:16']}])
  assert.deepEqual(packageRevisionSelections('Измени второй материал пакета 9:16, подпись «Первое утро».').selections,[{materialIndex:1,formats:['9:16']}])
  const live=packageRevisionSelections('Измени второй и третий материалы готового пакета Публикации-16, только вертикальные варианты 9:16 и их подписи, одной задачей. Во втором материале сделай contain по центру: целое изображение с полями #f5dcc5; подпись точно «Пауза на кофе». В третьем материале сделай cover с позицией east; подпись точно «Утро с характером». Первую публикацию, все квадратные изображения, исходники, manual.md и ручную заметку сохрани. Генерация изображений не нужна.')
  assert.deepEqual([...new Set(live.selections.map(s=>s.materialIndex))],[1,2]);assert.ok(live.selections.every(s=>s.formats.join(',')==='9:16'))
  assert.ok(live.excluded.some(s=>s.materialIndex===0))
})
