// @ts-nocheck
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { CanvasStore } from './canvasStore'
import { mediaKind } from './clipboardMedia'
import { layoutMediaGrid } from './mediaGridLayout'
import { AUDIO_ITEM_HEIGHT, AUDIO_ITEM_WIDTH } from './audioMeta'

// Импорт стоит на браузерных декодерах (<img>, <video>), поэтому настоящий
// модуль исполняется в песочнице с подставленными Image и video: правило
// «нечитаемый файл на доску не ложится» — про поведение, и подтвердить его
// можно только прогоном.
function sandbox(readable: string[], hanging: string[] = []) {
  const uploaded: string[] = []
  const revoked: string[] = []
  const cleaned: string[] = []
  // Операции загрузки: «Повторить» в панели загрузок зовёт ту же операцию снова.
  const operations = []
  // Какой файл сейчас меряют: measure зовёт createObjectURL и следом создаёт
  // элемент, между этими двумя строками ничего не вклинивается.
  let current = ''
  const pending: string[] = []
  function element() {
    const fileName = current
    const ok = readable.includes(fileName)
    const hang = hanging.includes(fileName)
    return {
      naturalWidth: 640, naturalHeight: 480, videoWidth: 640, videoHeight: 480,
      onload: null, onerror: null, onloadedmetadata: null,
      pause() {},
      removeAttribute(attr: string) { if (attr === 'src') cleaned.push(fileName) },
      load() {},
      set src(_value) {
        if (hang) return
        queueMicrotask(() => (ok ? (this.onload ?? this.onloadedmetadata)?.() : this.onerror?.()))
      },
    }
  }
  let nextTimerId = 1
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  const globals = {
    URL: {
      createObjectURL: () => { current = pending.shift() ?? ''; return 'blob:' + current },
      revokeObjectURL: (url: string) => { revoked.push(url) },
    },
    queueMicrotask,
    setTimeout: (fn: () => void, ms?: number) => {
      const id = nextTimerId++
      timers.set(id, setTimeout(() => { timers.delete(id); fn() }, ms))
      return id
    },
    clearTimeout: (id: number) => {
      const handle = timers.get(id)
      if (handle !== undefined) {
        timers.delete(id)
        clearTimeout(handle)
      }
    },
    Image: function Image() { return element() },
    document: { createElement: () => element() },
  }
  const source = fs.readFileSync(new URL('./importMedia.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, {
    fileName: 'importMedia.ts',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const mocks = {
    '../../../api': { api: {
      uploadFile: async (file) => { uploaded.push(file.name); return { url: '/media/' + file.name, mime: file.type } },
      audioPeaks: async () => ({ peaks: [] }),
    } },
    '../importQueue': { startImport: (_file, run) => { operations.push(run); return run(new AbortController().signal, () => {}) } },
    './clipboardMedia': { mediaKind },
    './mediaGridLayout': { layoutMediaGrid },
    './audioMeta': { AUDIO_ITEM_HEIGHT, AUDIO_ITEM_WIDTH },
  }
  const exports = {}
  vm.runInNewContext(code, { exports, require: name => mocks[name] ?? {}, ...globals }, { filename: 'importMedia.ts' })
  return {
    uploaded,
    revoked,
    cleaned,
    measure(file, isImage, timeoutMs = 15_000) {
      pending.push(file.name)
      return exports.measure(file, isImage, timeoutMs)
    },
    measureAudio(file, timeoutMs = 15_000) {
      pending.push(file.name)
      return exports.measureAudio(file, timeoutMs)
    },
    retry(index) {
      return operations[index](new AbortController().signal, () => {})
    },
    importFiles(store, files, uploader) {
      pending.length = 0
      pending.push(...files.map(file => file.name))
      return exports.importFilesAt(store, files, { x: 0, y: 0 }, {}, undefined, undefined, uploader)
    },
  }
}

const board = store => store.getItems().map(item => item.name)

test('битый файл не ложится на доску и объясняет себя по имени', async () => {
  const box = sandbox([])
  const store = new CanvasStore()
  await assert.rejects(
    () => box.importFiles(store, [{ name: 'заметка.png', type: 'image/png', size: 12 }]),
    error => error.message.includes('«заметка.png»') && error.message.includes('could not be opened'),
  )
  assert.deepEqual(board(store), [], 'пустой карточке на доске не место')
  assert.deepEqual(box.uploaded, [], 'и на сервер такой файл не уезжает')
})

test('целые файлы партии доезжают, битый называется отдельно', async () => {
  const box = sandbox(['кадр.png'])
  const store = new CanvasStore()
  await assert.rejects(
    () => box.importFiles(store, [
      { name: 'кадр.png', type: 'image/png', size: 10 },
      { name: 'мусор.jpg', type: 'image/jpeg', size: 10 },
    ]),
    error => error.message.includes('«мусор.jpg»'),
  )
  assert.deepEqual(board(store), ['кадр.png'])
  const [placed] = store.getItems()
  assert.equal(Math.round((placed.w / placed.h) * 100), 133, 'пропорции берутся у прочитанного кадра, а не у запасных 1024×768')
  assert.deepEqual(box.uploaded, ['кадр.png'])
})


test('12 локальных картинок сохраняют порядок и отменяются одним шагом', async () => {
  const names = Array.from({ length: 12 }, (_, index) => `локальная-${index + 1}.png`)
  const finish = new Map()
  const box = sandbox(names)
  const uploader = file => new Promise(resolve => {
    finish.set(file.name, () => resolve({ src: `/media/${file.name}`, mime: 'image/png' }))
  })
  const store = new CanvasStore()
  store.placeText('до импорта', { x: -1000, y: 0 })
  const importing = box.importFiles(store, names.map(name => ({ name, type: 'image/png', size: 12 })), uploader)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(finish.size, names.length)
  store.placeText('параллельная правка', { x: -800, y: 0 })
  for (const name of [...names].reverse()) finish.get(name)()
  await importing

  assert.deepEqual(board(store).filter(name => name?.startsWith('локальная-')), names,
    'порядок выбора не зависит от порядка ответов')
  store.undo()
  assert.deepEqual(store.getItems().filter(item => item.kind === 'text').map(item => item.text), ['до импорта', 'параллельная правка'],
    'один undo убирает всю партию и сохраняет независимую правку')
  store.redo()
  assert.deepEqual(board(store).filter(name => name?.startsWith('локальная-')), names,
    'один redo возвращает всю партию в исходном порядке')
})

test('measure и measureAudio завершаются по таймауту и освобождают media-ресурсы', async () => {
  const box = sandbox([], ['зависло.mp4', 'зависло.wav'])
  const videoRes = await box.measure({ name: 'зависло.mp4', type: 'video/mp4', size: 10 }, false, 15)
  assert.equal(videoRes.w, 1024)
  assert.equal(videoRes.h, 768)
  assert.equal(videoRes.readable, false)
  const audioRes = await box.measureAudio({ name: 'зависло.wav', type: 'audio/wav', size: 10 }, 15)
  assert.equal(audioRes, undefined)
  assert.deepEqual(box.revoked, ['blob:зависло.mp4', 'blob:зависло.wav'])
  assert.deepEqual(box.cleaned, ['зависло.mp4', 'зависло.wav'])
})
