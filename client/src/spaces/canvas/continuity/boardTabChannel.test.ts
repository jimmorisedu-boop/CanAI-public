// @ts-expect-error Тест запускается через tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import test from 'node:test'
import { BOARD_TAB_CHANNEL, openBoardTabChannel, type BoardTabHandlers, type TabChannelApi } from './boardTabChannel'

// Прямая речь между вкладками одного браузера — см. boardTabChannel.

type Listener = (event: { data: unknown }) => void

// Копия BroadcastChannel: все «вкладки» одного имени слышат друг друга,
// отправитель своего сообщения не получает.
function fakeBrowser() {
  const members = new Set<{ name: string; listeners: Set<Listener>; closed: boolean }>()
  const create = (name: string): TabChannelApi => {
    const tab = { name, listeners: new Set<Listener>(), closed: false }
    members.add(tab)
    return {
      // Настоящий канал после close() отправку бросает, а не молчит.
      postMessage: (data: unknown) => {
        if (tab.closed) throw new Error('InvalidStateError')
        for (const other of members) {
          if (other !== tab && !other.closed && other.name === name) {
            for (const listener of other.listeners) listener({ data })
          }
        }
      },
      close: () => { tab.closed = true; tab.listeners.clear() },
      addEventListener: (_type, listener: Listener) => { tab.listeners.add(listener) },
      removeEventListener: (_type, listener: Listener) => { tab.listeners.delete(listener) },
    }
  }
  return { create }
}

const silent: BoardTabHandlers = { onTake: () => assert.fail('эта вкладка ничего не должна услышать') }

test('вкладка слышит просьбу уступить свою доску и знает, кто просит', () => {
  const browser = fakeBrowser()
  const asked: string[] = []
  const working = openBoardTabChannel('доска', { onTake: (from) => asked.push(from) }, browser.create)
  const neighbour = openBoardTabChannel('доска', { onTake: () => assert.fail('просящий не получает свою просьбу') }, browser.create)
  assert.ok(working && neighbour)
  neighbour.requestTake('браузер~соседняя')
  assert.deepEqual(asked, ['браузер~соседняя'])
})

test('канал один на приложение, а передачи — у каждой доски свои', () => {
  const browser = fakeBrowser()
  const names: string[] = []
  const create = (name: string) => { names.push(name); return browser.create(name) }
  const seen: string[] = []
  openBoardTabChannel('первая', silent, create)
  const listening = openBoardTabChannel('вторая', { onTake: (from) => seen.push(from) }, create)
  const asking = openBoardTabChannel('вторая', silent, create)
  assert.deepEqual(names, [BOARD_TAB_CHANNEL, BOARD_TAB_CHANNEL, BOARD_TAB_CHANNEL])
  assert.ok(listening && asking)
  asking.requestTake('браузер~вкладка')
  assert.deepEqual(seen, ['браузер~вкладка'])
})

test('занявшая доску вкладка объявляет об этом — слышат только соседи по той же доске', () => {
  const browser = fakeBrowser()
  const learned: string[] = []
  const working = openBoardTabChannel('доска', silent, browser.create)
  const neighbour = openBoardTabChannel('доска', { onTake: () => {}, onHeld: (from) => learned.push(from) }, browser.create)
  const elsewhere = openBoardTabChannel('другая доска', { onTake: () => {}, onHeld: (from) => assert.fail(`чужая доска: ${from}`) }, browser.create)
  assert.ok(working && neighbour && elsewhere)
  working.announceHeld('браузер~рабочая')
  assert.deepEqual(learned, ['браузер~рабочая'], 'отправитель своего объявления не получает')
})

test('вопрос «у кого доска» слышит вторая вкладка той же доски — и только она', () => {
  const browser = fakeBrowser()
  let heard = 0
  const newcomer = openBoardTabChannel('доска', { onTake: () => {}, onAsk: () => assert.fail('спрашивающий свой вопрос не получает') }, browser.create)
  const working = openBoardTabChannel('доска', { onTake: () => {}, onAsk: () => { heard += 1 } }, browser.create)
  openBoardTabChannel('другая доска', { onTake: () => {}, onAsk: () => assert.fail('чужая доска') }, browser.create)
  assert.ok(newcomer && working)
  newcomer.askWhoHolds()
  assert.equal(heard, 1)
})

test('мусор в канале ничего не запускает', () => {
  const browser = fakeBrowser()
  const asked: string[] = []
  const learned: string[] = []
  let questions = 0
  openBoardTabChannel('доска', {
    onTake: (from) => asked.push(from),
    onHeld: (from) => learned.push(from),
    onAsk: () => { questions += 1 },
  }, browser.create)
  const raw = browser.create(BOARD_TAB_CHANNEL) as TabChannelApi
  for (const junk of [
    null, 42, 'take', 'held', 'ask', {}, { type: 'take' }, { type: 'take', project: 'доска' }, { type: 'take', project: 'доска', from: 7 },
    { type: 'yield', project: 'доска', from: 'x' }, { type: 'held' }, { type: 'held', project: 'доска' }, { type: 'held', project: 'доска', from: 7 },
    { type: 'held', project: 'чужая', from: 'x' }, { type: 'ask' }, { type: 'ask', project: 'чужая' },
  ]) {
    raw.postMessage(junk)
  }
  assert.deepEqual(asked, [])
  assert.deepEqual(learned, [])
  assert.equal(questions, 0)
})

test('без BroadcastChannel канала нет — и это не ошибка', () => {
  assert.equal(openBoardTabChannel('доска', silent, () => null), null)
  assert.equal(openBoardTabChannel('доска', silent, () => { throw new Error('SecurityError') }), null)
})

test('закрытый канал больше не слышит и не шлёт', () => {
  const browser = fakeBrowser()
  const asked: string[] = []
  const first = openBoardTabChannel('доска', { onTake: (from) => asked.push(from) }, browser.create)
  const second = openBoardTabChannel('доска', { onTake: (from) => asked.push(from) }, browser.create)
  assert.ok(first && second)
  first.close()
  second.requestTake('браузер~вторая')
  assert.deepEqual(asked, [])
  first.requestTake('браузер~первая')
  assert.deepEqual(asked, [])
})

test('умерший канал не роняет ни просящего, ни спрашивающего', () => {
  const breaking: TabChannelApi = {
    postMessage: () => { throw new Error('InvalidStateError') },
    close: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const channel = openBoardTabChannel('доска', { onTake: () => {} }, () => breaking)
  assert.ok(channel)
  channel.requestTake('браузер~вкладка')
  channel.announceHeld('браузер~вкладка')
  channel.askWhoHolds()
  channel.close()
})
