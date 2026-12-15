import assert from 'node:assert/strict'
import test from 'node:test'
import { BoardBusyError, deliverCanvasJob, freeSpotFor, isCanvasTarget, markMcpCanvasJobFailed, placedItem } from './canvasDelivery.js'
import { claimBoard, resetBoardPresence, startPresenceWarmup } from './boardPresence.js'
import type { Job } from './jobs.js'

// Серверная доставка — подстраховка на случай «запустил и закрыл». Главное,
// что здесь проверяется: она не лезет к доске, за которой кто-то сидит, и
// ставит результат ровно туда, где стояла заглушка.

const SLOT = { id: 'slot-1', x: 100, y: 200, w: 400, h: 300, prompt: 'кот', modelId: 'nano-banana' }

function job(extra: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    kind: 'image',
    prompt: 'кот в скафандре',
    refs: [],
    status: 'done',
    createdAt: 0,
    result: { url: '/media/a.png', mime: 'image/png', width: 1024, height: 512 },
    ...extra,
  } as Job
}

test('картинка встаёт на место заглушки и держит нижнюю кромку', () => {
  // Низ ряда обязан сохраниться: иначе результат прыгнет относительно соседей,
  // которые уже стоят в этом ряду.
  const item = placedItem(job(), SLOT, { width: 1024, height: 512 })
  assert.equal(item.kind, 'image')
  assert.equal(item.x, 100)
  assert.equal(item.w, 400)
  assert.equal(item.h, 200)
  assert.equal(item.y, 300)
  assert.equal(Number(item.y) + Number(item.h), SLOT.y + SLOT.h)
})

test('без измеренного размера остаются размеры заглушки', () => {
  // Пропорции заглушки посчитаны по той же модели, что и результат, — промах
  // будет небольшим, зато объект окажется на доске.
  const item = placedItem(job({ result: { url: '/media/a.mp4', mime: 'video/mp4' } }), SLOT, null)
  assert.equal(item.kind, 'video')
  assert.equal(item.w, 400)
  assert.equal(item.h, 300)
  assert.equal(item.naturalWidth, undefined)
})

test('звук становится плашкой по нижней кромке', () => {
  const item = placedItem(job({ result: { url: '/media/a.mp3', mime: 'audio/mpeg' } }), SLOT, null)
  assert.equal(item.kind, 'audio')
  assert.equal(item.w, 320)
  assert.equal(item.h, 96)
  assert.equal(item.y, SLOT.y + SLOT.h - 96)
})

test('у поставленного объекта есть id задачи — по нему видно, что он уже доставлен', () => {
  const item = placedItem(job(), SLOT, { width: 100, height: 100 })
  assert.equal(item.sourceJobId, 'job-1')
  assert.equal(item.modelId, 'nano-banana')
  assert.equal(item.prompt, 'кот')
})

test('занятую доску сервер не трогает', async () => {
  // Главное правило модуля: пока за доской кто-то сидит, результат ставит он.
  // Иначе два писателя дадут либо дубль, либо конфликтную копию.
  resetBoardPresence()
  claimBoard('доска', 'ipad-1', 'iPad')
  await assert.rejects(
    () => deliverCanvasJob(job(), { kind: 'canvas', projectId: 'доска', placeholderId: 'slot-1' }),
    BoardBusyError,
  )
  resetBoardPresence()
})

test('незавершённую или пустую задачу доставлять нечего', async () => {
  resetBoardPresence()
  const target = { kind: 'canvas' as const, projectId: 'доска', placeholderId: 'slot-1' }
  assert.equal(await deliverCanvasJob(job({ status: 'running' }), target), false)
  assert.equal(await deliverCanvasJob(job({ result: undefined }), target), false)
})

test('цель доски отличается от целей чата', () => {
  assert.equal(isCanvasTarget({ kind: 'canvas', projectId: 'p', placeholderId: 's' }), true)
  assert.equal(isCanvasTarget(undefined), false)
})

test('без заглушки результат всё равно ложится на доску', () => {
  // Оплаченное терять нельзя. Заглушки может не быть, если страницу закрыли
  // раньше, чем автосейв успел её записать (поймано живым прогоном: макрос
  // доработал, а встать было некуда).
  const spot = freeSpotFor(
    [{ x: 0, y: 100, w: 400, h: 300 }, { x: 500, y: 40, w: 200, h: 200 }],
    { width: 1000, height: 500 },
  )
  assert.equal(spot.x, 760)
  assert.equal(spot.y, 40)
  assert.equal(spot.w, 440)
  assert.equal(spot.h, 220)
})

test('на пустой доске место находится в начале координат', () => {
  const spot = freeSpotFor([], null)
  assert.equal(spot.x, 0)
  assert.equal(spot.y, 0)
})

test('после перезапуска сервер не ставит результат, пока вкладки не отметились', async () => {
  resetBoardPresence()
  startPresenceWarmup()
  await assert.rejects(
    () => deliverCanvasJob(job(), { kind: 'canvas', projectId: 'доска', placeholderId: 'slot-1' }),
    (error: unknown) => error instanceof BoardBusyError && /server just started/.test(error.message),
  )
  resetBoardPresence()
})

test('freeSpotFor учитывает повёрнутые объекты (rotation AABB)', () => {
  // 200x100 в (0, 0) с поворотом -90° уходит по Y вверх до -200, по X остаётся 0..100
  const spotNeg = freeSpotFor(
    [{ x: 0, y: 0, w: 200, h: 100, rotation: -90 }],
    { width: 400, height: 400 },
  )
  assert.equal(spotNeg.x, 160)
  assert.equal(spotNeg.y, -200)

  // 200x100 в (0, 0) с поворотом -45° расширяется правее 200 (200*cos45 + 100*sin45 ≈ 212.13) и выше 0 (-200*sin45 ≈ -141.42)
  const spotNeg45 = freeSpotFor(
    [{ x: 0, y: 0, w: 200, h: 100, rotation: -45 }],
    { width: 400, height: 400 },
  )
  assert.ok(Number(spotNeg45.x) > 200 + 60)
  assert.ok(Number(spotNeg45.y) < -100)
})

test('MCP-originated async canvas delivery records writer=mcp so browser saves rebase instead of conflicting', async (t) => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-delivery-writer-'))
  const prev = process.env.CANAI_DATA_DIR
  process.env.CANAI_DATA_DIR = dir
  t.after(async () => {
    if (prev === undefined) delete process.env.CANAI_DATA_DIR
    else process.env.CANAI_DATA_DIR = prev
    resetBoardPresence()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {})
  })
  resetBoardPresence()
  const { createProject, saveProjectSnapshot } = await import('./projects.js')
  const tab = '11111111-1111-4111-8111-111111111111'

  const mcpBoard = await createProject('MCP delivery')
  assert.equal((await saveProjectSnapshot(mcpBoard.id, { version: 1, items: [], camera: { x: 0, y: 0, scale: 1 } }, 0, tab)).status, 'saved')
  assert.equal(await deliverCanvasJob(job({ id: 'job-mcp' }), {
    kind: 'canvas',
    projectId: mcpBoard.id,
    placeholderId: 'slot-mcp',
    origin: 'mcp',
  }), true)
  const afterMcp = await saveProjectSnapshot(mcpBoard.id, { version: 1, items: [], camera: { x: 5, y: 0, scale: 1 } }, 1, tab)
  assert.equal(afterMcp.status, 'rebase-required')

  const normalBoard = await createProject('Server delivery')
  assert.equal((await saveProjectSnapshot(normalBoard.id, { version: 1, items: [], camera: { x: 0, y: 0, scale: 1 } }, 0, tab)).status, 'saved')
  assert.equal(await deliverCanvasJob(job({ id: 'job-srv' }), {
    kind: 'canvas',
    projectId: normalBoard.id,
    placeholderId: 'slot-srv',
  }), true)
  const afterSrv = await saveProjectSnapshot(normalBoard.id, { version: 1, items: [], camera: { x: 5, y: 0, scale: 1 } }, 1, tab)
  assert.equal(afterSrv.status, 'conflict')

  // origin=mcp also delivers directly when the board is held open and reuses slot.id
  claimBoard(mcpBoard.id, tab, 'Desktop')
  await saveProjectSnapshot(mcpBoard.id, {
    ...(await (await import('./projects.js')).loadProjectSnapshot(mcpBoard.id))!.snapshot as object,
    pending: [{ id: 'slot-mcp-direct', jobId: 'job-mcp-open', x: 50, y: 60, w: 300, h: 300 }],
  }, 2)
  assert.equal(await deliverCanvasJob(job({ id: 'job-mcp-open' }), {
    kind: 'canvas',
    projectId: mcpBoard.id,
    placeholderId: 'slot-mcp-direct',
    origin: 'mcp',
  }), true)
  const afterOpenMcp = (await (await import('./projects.js')).loadProjectSnapshot(mcpBoard.id))!.snapshot as {
    items: Array<{ id?: string; sourceJobId?: string }>
    pending: Array<{ id?: string }>
  }
  assert.ok(afterOpenMcp.items.some((entry) => entry.id === 'slot-mcp-direct' && entry.sourceJobId === 'job-mcp-open'))
  assert.equal(afterOpenMcp.pending.length, 0)
})

test('MCP deliverCanvasJob avoids overlapping item above tall portrait result and markMcpCanvasJobFailed handles errors/cancellations', async (t) => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-delivery-mcp-'))
  const prev = process.env.CANAI_DATA_DIR
  process.env.CANAI_DATA_DIR = dir
  t.after(async () => {
    if (prev === undefined) delete process.env.CANAI_DATA_DIR
    else process.env.CANAI_DATA_DIR = prev
    resetBoardPresence()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {})
  })
  resetBoardPresence()
  const { createProject, loadProjectSnapshot, saveProjectSnapshot } = await import('./projects.js')

  const board = await createProject('MCP portrait overlap & error')
  // Existing item sits right above where a bottom-anchored tall portrait result would expand upward
  await saveProjectSnapshot(board.id, {
    version: 1,
    items: [{ id: 'above-item', kind: 'text', text: 'Header', x: 100, y: 0, w: 300, h: 180 }],
    pending: [{ id: 'slot-tall', jobId: 'job-tall', x: 100, y: 220, w: 300, h: 300 }],
    camera: { x: 0, y: 0, scale: 1 },
  }, 0)

  const tallJob = job({
    id: 'job-tall',
    result: { url: '/media/tall.png', mime: 'image/png', width: 500, height: 1000 },
  })
  assert.equal(await deliverCanvasJob(tallJob, {
    kind: 'canvas',
    projectId: board.id,
    placeholderId: 'slot-tall',
    origin: 'mcp',
  }), true)

  const afterTall = (await loadProjectSnapshot(board.id))!.snapshot as {
    items: Array<{ id: string; x: number; y: number; w: number; h: number }>
  }
  const header = afterTall.items.find((i) => i.id === 'above-item')!
  const placed = afterTall.items.find((i) => i.id === 'slot-tall')!
  const overlaps = !(
    header.x + header.w <= placed.x
    || placed.x + placed.w <= header.x
    || header.y + header.h <= placed.y
    || placed.y + placed.h <= header.y
  )
  assert.equal(overlaps, false, 'Tall MCP portrait delivery must not overlap item above placeholder')

  // markMcpCanvasJobFailed marks errored pending slot and removes cancelled pending slot
  const errBoard = await createProject('MCP error states')
  await saveProjectSnapshot(errBoard.id, {
    version: 1,
    items: [],
    pending: [
      { id: 'slot-err', jobId: 'job-err', kind: 'image', x: 0, y: 0, w: 300, h: 300, status: 'loading' },
      { id: 'slot-cancel', jobId: 'job-cancel', kind: 'image', x: 340, y: 0, w: 300, h: 300, status: 'loading' },
    ],
    camera: { x: 0, y: 0, scale: 1 },
  }, 0)

  const errJob = { ...job({ id: 'job-err', status: 'error' }), error: 'Provider timeout', result: undefined }
  assert.equal(await markMcpCanvasJobFailed(errJob, {
    kind: 'canvas',
    projectId: errBoard.id,
    placeholderId: 'slot-err',
    origin: 'mcp',
  }), true)

  const cancelJob = { ...job({ id: 'job-cancel', status: 'error' }), cancelled: true, error: 'Cancelled', result: undefined }
  assert.equal(await markMcpCanvasJobFailed(cancelJob, {
    kind: 'canvas',
    projectId: errBoard.id,
    placeholderId: 'slot-cancel',
    origin: 'mcp',
  }), true)

  const afterFail = (await loadProjectSnapshot(errBoard.id))!.snapshot as {
    pending: Array<{ id: string; status?: string; error?: string }>
  }
  assert.equal(afterFail.pending.length, 1)
  assert.equal(afterFail.pending[0]?.id, 'slot-err')
  assert.equal(afterFail.pending[0]?.status, 'error')
  assert.equal(afterFail.pending[0]?.error, 'Provider timeout')
})
