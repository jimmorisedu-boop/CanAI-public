// @ts-expect-error Тест запускается через tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import test from 'node:test'
import type { ToastMessage } from '../spaces/canvas/toastBus'
import { applyToastEvent } from './globalNotificationModel'
import { noticeCornerBottom } from './NoticeCorner'
import { canvasOverlayLayout } from '../spaces/canvas/useCanvasOverlayLayout'

test('обучение получает доступную высоту над доком и всю высоту без него', () => {
  const root = { top: 50, bottom: 844, left: 0, right: 390 }
  const dock = { top: 599, bottom: 838, left: 6, right: 384 }
  assert.deepEqual(canvasOverlayLayout(root, dock), { dockTop: 549 })
  assert.deepEqual(canvasOverlayLayout(root, null), { dockTop: 794 })
  assert.deepEqual(canvasOverlayLayout(root, { ...dock, bottom: dock.top }), { dockTop: 794 })
})

test('уведомление оставляет доступными и архив, и пересекающуюся панель ввода', () => {
  const notice = { left: 1002, right: 1422, top: 0, bottom: 64, height: 64 }
  const archive = { left: 1368, right: 1424, top: 812, bottom: 884, height: 72 }
  const dock = { left: 320, right: 1120, top: 636, bottom: 882, height: 246 }
  assert.equal(noticeCornerBottom(900, notice, [dock, archive]), 280)
  assert.equal(noticeCornerBottom(900, notice, [archive]), 104)
  assert.equal(noticeCornerBottom(900, notice, [{ ...dock, left: 0, right: 800 }, archive]), 104)
  assert.equal(noticeCornerBottom(900, notice, [{ ...dock, top: 80, bottom: 400 }, archive]), 104,
    'плавающая панель выше уведомления не поднимает его без необходимости')
})

test('уведомление учитывает настоящий размер мобильной панели и остаётся в окне', () => {
  const notice = { left: 18, right: 372, top: 0, bottom: 100, height: 100 }
  const dock = { left: 8, right: 382, top: 580, bottom: 836, height: 256 }
  assert.equal(noticeCornerBottom(844, notice, [dock]), 280)
  assert.equal(noticeCornerBottom(568, notice, [{ ...dock, top: 80, bottom: 560 }]), 404,
    'в коротком окне сохраняется место под верхнюю панель')
  assert.equal(noticeCornerBottom(844, notice, []), 18)
})

function toast(id: string, replaceKey?: string): ToastMessage {
  return { id, kind: 'error', message: id, replaceKey }
}

test('закрытие удаляет только toast с точным replaceKey', () => {
  const result = applyToastEvent(
    [toast('target', 'generation-result-navigation'), toast('other', 'save'), toast('plain')],
    { type: 'dismiss', replaceKey: 'generation-result-navigation' },
  )

  assert.deepEqual(result.map((item) => item.id), ['other', 'plain'])
})

test('закрытие отсутствующего ключа идемпотентно и не трогает список', () => {
  const current = [toast('other', 'save'), toast('plain')]

  assert.deepEqual(applyToastEvent(current, { type: 'dismiss', replaceKey: 'missing' }), current)
  assert.deepEqual(applyToastEvent(current, { type: 'dismiss', replaceKey: 'missing' }), current)
})

test('новый toast с replaceKey по-прежнему заменяет предыдущий', () => {
  const result = applyToastEvent(
    [toast('old', 'retry'), toast('other')],
    { type: 'show', toast: toast('new', 'retry') },
  )

  assert.deepEqual(result.map((item) => item.id), ['other', 'new'])
})
