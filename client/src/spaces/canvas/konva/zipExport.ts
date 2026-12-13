import type { CanvasItem } from './types'
import { reportOnboardingSuccess } from '../onboardingEvents'
import { exportEntryPath } from '../exportNaming'
import { api } from '../../../api'
import { canvasItemExtension, canvasItemFileName } from './mediaFileName'
import type { ProjectRef } from '../../../types'

async function loadJSZip() {
  const mod = await import('jszip')
  return (mod.default ?? mod) as typeof import('jszip')
}

async function itemBlob(item: CanvasItem): Promise<ExportBlob | null> {
  if (item.kind === 'text') {
    return item.text?.trim() ? new Blob([item.text], { type: 'text/plain;charset=utf-8' }) : null
  }
  if (!item.src) return null
  try {
    const res = await fetch(item.src)
    if (!res.ok) return null
    return await res.blob()
  } catch {
    return null
  }
}

const EXPORT_CONCURRENCY = 4
const REVOKE_OBJECT_URL_DELAY_MS = 60_000

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}

function triggerDownload(blob: ExportBlob, filename: string): void {
  const url = URL.createObjectURL(blob as Blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  reportOnboardingSuccess('export')
  a.remove()
  const timer = setTimeout(() => URL.revokeObjectURL(url), REVOKE_OBJECT_URL_DELAY_MS)
  ;(timer as { unref?: () => void }).unref?.()
}

function stamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

export interface ZipResult {
  ok: number
  failed: number
}

export interface DownloadResult extends ZipResult {
  delivery?: 'shared' | 'downloaded' | 'zip'
  cancelled?: boolean
}

export interface FileShareTarget {
  canShare?(data: ShareData): boolean
  share(data: ShareData): Promise<void>
}

/** Cloud board state needed to assemble a strict export confirmation manifest. */
export interface CloudExportContext {
  /** Wait for an in-flight save when the board transport can provide that hook. */
  waitForSettled?(): Promise<void>
  /** Number of local edits that have not been acknowledged by the server. */
  getPendingCount?(): number
  /** Revision acknowledged for an object; null means the object is unknown. */
  getObjectRevision(objectId: string): number | null
  /** Optional direct Cloud transport; desktop uses the account gateway by default. */
  reserve?(projectId: string, groups: Array<{ mark: number; count: number }>): Promise<ExportReservation>
  confirm?(
    projectId: string,
    batchId: string,
    input: Record<string, unknown>,
  ): Promise<unknown>
}

export class CloudExportNotReadyError extends Error {
  readonly code = 'CLOUD_EXPORT_NOT_READY'

  constructor(message = 'Save the team board before exporting again') {
    super(message)
    this.name = 'CloudExportNotReadyError'
  }
}

export class CloudExportConfirmationError extends Error {
  readonly code = 'CLOUD_EXPORT_CONFIRMATION_FAILED'

  constructor(cause?: unknown) {
    super('The archive download started, but the team server could not record this export. Check the connection and retry.')
    this.name = 'CloudExportConfirmationError'
    if (cause !== undefined) this.cause = cause
  }
}

type ExportBlob = Blob | Uint8Array

function blobType(blob: ExportBlob): string {
  const type = (blob as { type?: unknown }).type
  return typeof type === 'string' ? type : ''
}

async function blobBytes(blob: ExportBlob): Promise<ArrayBuffer> {
  const arrayBuffer = (blob as { arrayBuffer?: unknown }).arrayBuffer
  if (typeof arrayBuffer === 'function') return (await arrayBuffer.call(blob)) as ArrayBuffer
  if (ArrayBuffer.isView(blob)) {
    return blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength) as ArrayBuffer
  }
  throw new Error('The downloaded export file has no byte representation')
}

async function blobMetadata(blob: ExportBlob): Promise<{ bytes: number; checksum: string }> {
  const bytes = await blobBytes(blob)
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Cloud export checksums are unavailable in this browser')
  const digest = await subtle.digest('SHA-256', bytes)
  const checksum = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
  return { bytes: bytes.byteLength, checksum }
}

function browserFileShare(): FileShareTarget | null {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return null
  return navigator
}

function cancelledShare(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}


/**
 * Сообщает серверу, что эти кадры вывезли наружу.
 *
 * ⚠️ Зачем: панель руководителя без такого сигнала считает АКТИВНОСТЬ — сколько
 * человек нагенерировал. Накрутить попытки просто, и команда начнёт крутить
 * барабан вместо работы; накрутить дошедшее до сдачи нельзя.
 *
 * ⚠️ Вызывается ПОСЛЕ сборки архива и ничего не ждёт: файлы у человека уже
 * есть, и сбой отметки не имеет права ни задержать скачивание, ни показать
 * ошибку. Метрика недосчитается — это несравнимо дешевле.
 */
function reportExported(items: CanvasItem[]): void {
  const jobIds = [...new Set(items.map((item) => item.sourceJobId).filter((id): id is string => Boolean(id)))]
  void api.reportGenerationOutcome(jobIds, 'exported')
}

/**
 * Планшетная доставка файлов.
 *
 * Один файл отдаём системному меню iPadOS: изображение там можно сохранить в
 * «Фото», а любой поддерживаемый тип — в «Файлы». Если Web Share с файлами не
 * поддерживается, скачиваем сам файл обычной ссылкой. ZIP нужен только пачке.
 */
export async function downloadItems(
  items: CanvasItem[],
  shareTarget: FileShareTarget | null = browserFileShare(),
): Promise<DownloadResult> {
  const exportable = items.filter((item) => item.kind !== 'link' && item.kind !== 'ink')
  if (exportable.length !== 1) {
    const result = await downloadItemsAsZip(exportable)
    return result.ok > 0 ? { ...result, delivery: 'zip' } : result
  }

  const item = exportable[0]
  const blob = await itemBlob(item)
  if (!blob) return { ok: 0, failed: 1 }
  const filename = canvasItemFileName(item, undefined, blobType(blob))

  if (shareTarget) {
    try {
      const file = new File([blob as unknown as BlobPart], filename, {
        type: blobType(blob) || item.mime || 'application/octet-stream',
      })
      const data: ShareData = { files: [file], title: filename }
      if (!shareTarget.canShare || shareTarget.canShare(data)) {
        await shareTarget.share(data)
        reportOnboardingSuccess('export')
        reportExported([item])
        return { ok: 1, failed: 0, delivery: 'shared' }
      }
    } catch (error) {
      if (cancelledShare(error)) return { ok: 0, failed: 0, cancelled: true }
      // Safari может знать navigator.share, но отказать конкретному MIME или
      // потерять transient activation на долгой загрузке. Файл всё равно
      // должен сохраниться, поэтому ниже остаётся обычный download.
    }
  }

  triggerDownload(blob, filename)
  reportExported([item])
  return { ok: 1, failed: 0, delivery: 'downloaded' }
}

// Фича 1: выделенное — плоский архив, имена по названию объекта (с дедупом).
export async function downloadItemsAsZip(
  items: CanvasItem[],
  // Что это за пачка: «выделение» с холста или «архив» доски. Уточнение стоит
  // в имени файла, потому что внутри у них разная раскладка.
  part = 'selection',
): Promise<ZipResult> {
  const exportable = items.filter((item) => item.kind !== 'link' && item.kind !== 'ink')
  const blobs = await mapBounded(exportable, EXPORT_CONCURRENCY, itemBlob)
  const JSZip = await loadJSZip()
  const zip = new JSZip()
  const usedNames = new Set<string>()
  const exportedItems: CanvasItem[] = []
  let ok = 0
  let failed = 0

  exportable.forEach((item, i) => {
    const blob = blobs[i]
    if (!blob) {
      failed++
      return
    }
    const originalName = canvasItemFileName(item, `file-${i + 1}`, blobType(blob))
    const dot = originalName.lastIndexOf('.')
    const base = dot > 0 ? originalName.slice(0, dot) : originalName
    const suffix = dot > 0 ? originalName.slice(dot) : ''
    let name = originalName
    let n = 2
    while (usedNames.has(name)) {
      name = `${base} (${n})${suffix}`
      n++
    }
    usedNames.add(name)
    zip.file(name, blob)
    exportedItems.push(item)
    ok++
  })

  if (ok === 0) return { ok, failed }
  // ⚠️ Имя доски, а не имя программы — то же правило, что у экспорта по меткам
  // ниже. Починили его когда-то ТОЛЬКО там, и «CanAI-выделение-<дата>» осталось
  // жить на второй кнопке (жалоба 19.09.2026: «мы уже делали, почему опять»).
  triggerDownload(await zip.generateAsync({ type: 'blob' }), archiveName(openBoard, part))
  reportExported(exportedItems)
  return { ok, failed }
}

export interface MarkedZipResult extends ZipResult {
  groups: number
}

// Экспорт по меткам: раскладка по ПАПКАМ ТИПА (Картинки/Видео/Звук/Текст),
// имя файла — «<метка>-<номер>_<название доски>» (см. exportNaming.ts).
//
// Номер выдаёт СЕРВЕР и запоминает: иначе каждый экспорт начинал бы отсчёт с
// единицы, и в папке пользователя оказывались бы два «1-1_моя свалка.png».
/** Выдача номеров вынесена в зависимость: без неё экспорт не проверить в
 *  тесте, где нет ни окна, ни сервера. */
export type ExportNumberProvider = (
  projectId: string,
  groups: Array<{ mark: number; count: number }>,
) => Promise<ExportReservation>

export type ExportNumberReserver = (
  project: ProjectRef,
  groups: Array<{ mark: number; count: number }>,
) => Promise<ExportReservation>

export interface ExportReservation {
  board: string
  starts: Record<string, number>
  /** Present only for Cloud reservations; local numbering has no batch. */
  batchId?: string
}

/** Convert the direct Cloud v3 ExportBatch shape to the client export shape. */
export function normalizeCloudExportReservation(raw: unknown): ExportReservation {
  if (!raw || typeof raw !== 'object') throw new Error('The team server returned an invalid export reservation')
  const row = raw as Record<string, unknown>
  const board = typeof row.board === 'string' ? row.board : ''
  const batchId = typeof row.batchId === 'string' ? row.batchId : ''
  const groups = Array.isArray(row.groups) ? row.groups : []
  if (!board || !batchId || groups.length === 0) {
    throw new Error('The team server returned an invalid export reservation')
  }
  const starts: Record<string, number> = {}
  for (const rawGroup of groups) {
    const group = (rawGroup ?? {}) as Record<string, unknown>
    const mark = Number(group.mark)
    const start = Number(group.start)
    const count = Number(group.count)
    if (!Number.isSafeInteger(mark) || mark < 1 || mark > 999
      || !Number.isSafeInteger(start) || start < 1
      || !Number.isSafeInteger(count) || count < 1
      || starts[String(mark)] !== undefined) {
      throw new Error('The team server returned invalid export reservation amounts')
    }
    starts[String(mark)] = start
  }
  return { board, starts, batchId }
}

export function reserveExportNumbersForProject(
  project: ProjectRef,
  groups: Array<{ mark: number; count: number }>,
  local: ExportNumberProvider = api.reserveExportNumbers,
  cloud: ExportNumberProvider = api.reserveExportNumbers,
): Promise<ExportReservation> {
  return local(project.id, groups)
}

export async function downloadMarkedAsZip(
  items: CanvasItem[],
  project: ProjectRef | string,
  reserve: ExportNumberReserver = reserveExportNumbersForProject,
  cloudContext?: CloudExportContext,
): Promise<MarkedZipResult> {
  const marked = items.filter((i): i is CanvasItem & { mark: number } => i.kind !== 'link' && i.kind !== 'ink' && i.mark != null)
  const projectRef = typeof project === 'string' ? { source: 'local' as const, id: project } : project
  const revisions = new Map<string, number>()
  if (projectRef.source === 'cloud') {
    await cloudContext?.waitForSettled?.()
    if (!cloudContext || (cloudContext.getPendingCount?.() ?? 0) > 0) {
      throw new CloudExportNotReadyError()
    }
    // Capture every revision before fetching any media. A later network await
    // must not mix versions from two different board states.
    for (const item of marked) {
      const revision = cloudContext.getObjectRevision(item.id)
      if (revision == null || !Number.isSafeInteger(revision) || revision < 1) {
        throw new CloudExportNotReadyError('Save the team board before exporting these objects')
      }
      revisions.set(item.id, revision)
    }
  }

  const blobs = await mapBounded(marked, EXPORT_CONCURRENCY, itemBlob)

  const byMark = new Map<number, Array<{ item: CanvasItem; blob: ExportBlob }>>()
  marked.forEach((item, i) => {
    const blob = blobs[i]
    if (!blob) return
    const group = byMark.get(item.mark)
    if (group) group.push({ item, blob })
    else byMark.set(item.mark, [{ item, blob }])
  })

  const groups = [...byMark.entries()].sort((a, b) => a[0] - b[0])
  if (groups.length === 0) return { ok: 0, failed: marked.length, groups: 0 }

  // Hash the exact bytes that will be placed in the archive before reserving
  // numbers. A checksum failure must not leave an unconfirmable Cloud batch.
  const metadata = new Map<string, { bytes: number; checksum: string }>()
  if (projectRef.source === 'cloud') {
    const entries = groups.flatMap(([, group]) => group)
    await mapBounded(entries, EXPORT_CONCURRENCY, async ({ item, blob }) => {
      metadata.set(item.id, await blobMetadata(blob))
    })
  }

  // Номера занимаем ОДНИМ запросом до сборки архива: если сервер недоступен,
  // честнее не собрать архив вовсе, чем выдать файлы с повторной нумерацией.
  const reservationGroups = groups.map(([mark, group]) => ({ mark, count: group.length }))
  const reservation = projectRef.source === 'cloud' && cloudContext?.reserve
    ? await cloudContext.reserve(projectRef.id, reservationGroups)
    : await reserve(projectRef, reservationGroups)
  const { board, starts, batchId } = reservation
  let cloudBatchId: string | undefined
  if (projectRef.source === 'cloud' && (typeof batchId !== 'string' || batchId.trim() === '')) {
    throw new Error('The team server returned no export batch')
  }
  if (projectRef.source === 'cloud') cloudBatchId = batchId

  const JSZip = await loadJSZip()
  const zip = new JSZip()
  const files: Array<{
    objectId: string
    objectRevision: number
    mark: number
    number: number
    bytes: number
    checksum: string
    assetId?: string
    sourceJobId?: string
  }> = []
  const exportedItems: CanvasItem[] = []
  let ok = 0
  for (const [mark, group] of groups) {
    const start = starts[String(mark)]
    if (!Number.isSafeInteger(start) || start < 1) {
      throw new Error(`The team server returned no export number for mark ${mark}`)
    }
    for (let i = 0; i < group.length; i++) {
      const entry = group[i]
      if (!entry) continue
      const { item, blob } = entry
      const number = start + i
      const zipData = typeof window === 'undefined' ? await blobBytes(blob) : blob
      zip.file(exportEntryPath({
        kind: item.kind,
        mark,
        number,
        board,
        extension: canvasItemExtension(item, blobType(blob)),
      }), zipData)
      if (projectRef.source === 'cloud') {
        const itemMetadata = metadata.get(item.id)
        const objectRevision = revisions.get(item.id)
        if (!itemMetadata || objectRevision == null) {
          throw new CloudExportNotReadyError('Save the team board before exporting these objects')
        }
        files.push({
          objectId: item.id,
          objectRevision,
          mark,
          number,
          bytes: itemMetadata.bytes,
          checksum: itemMetadata.checksum,
          // `assetId` points to the immutable Cloud binary.  A text item or a
          // derived export can retain the source asset id while its downloaded
          // bytes have changed; only send the id when its recorded checksum
          // proves that these are still the original bytes.
          ...(item.assetId && item.assetChecksum?.toLowerCase() === itemMetadata.checksum
            ? { assetId: item.assetId }
            : {}),
          ...(item.sourceJobId ? { sourceJobId: item.sourceJobId } : {}),
        })
      }
      exportedItems.push(item)
      ok++
    }
  }

  const failed = marked.length - ok
  if (ok === 0) return { ok, failed, groups: groups.length }
  // ⚠️ Имя доски, а не имя программы: в папке загрузок таких архивов
  // десятки, и «CanAI-экспорт» не отличает один от другого.
  triggerDownload(await zip.generateAsync({ type: 'blob' }), archiveName(board))
  reportExported(exportedItems)
  return { ok, failed, groups: groups.length }
}

// Имя открытой доски для подписи архива.
//
// ⚠️ Ставит его `CanvasSpace` (на планшете — `TabletBoard`): он единственный
// знает, что открыто. Пропом сюда не дотянуться — скачивание зовут из панели
// над выделением, из контекстного меню и из архива, то есть из глубины Konva,
// куда доска не доходит. Тот же приём, что у `setBoardUploadTarget`.
//
// ⚠️ Пусто — архив назовётся «доска», но НЕ именем программы: человеку нужно
// знать, ОТКУДА архив, а как называется программа он и так знает.
let openBoard = ''

export function setExportBoardName(name: string): void {
  openBoard = name.trim()
}

/**
 * Имя архива — по доске.
 *
 * ⚠️ Раньше все архивы звались «CanAI-экспорт-<дата>»: в папке загрузок их
 * десятки, и по имени не отличить один от другого. Название программы человек
 * и так знает — ему нужно знать, ОТКУДА этот архив.
 *
 * Дату оставляем: с одной доски выгружают не по разу.
 */
export function archiveName(board: string, part?: string): string {
  const clean = board.replace(/[\/:*?"<>|]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  return `${clean || 'board'} — ${part ? `${part} — ` : ''}${stamp()}.zip`
}
