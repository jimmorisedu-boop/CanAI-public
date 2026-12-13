import type { GenerationQuote, GenerationQuoteResponse, SessionDraft } from './types'
import { logRepeating, resetRepeating } from './diag/log'
import { systemMessage } from './ui/systemMessage'
import { askConfirm } from './ui/confirmBus'
import { quoteConfirmationRequest } from './ui/quotePresentation'
import type { PromptChatEstimate } from './spaces/canvas/promptChatTypes'
import type { JobWaitEntry } from './apiTypes'

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let optimiseLargeImages = false

export function getOptimiseLargeImages(): boolean {
  return optimiseLargeImages
}

export function setOptimiseLargeImages(value: boolean): void {
  optimiseLargeImages = value
}

export function uploadMimeFromName(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.mp4')) return 'video/mp4'
  if (lower.endsWith('.webm')) return 'video/webm'
  if (lower.endsWith('.ogv')) return 'video/ogg'
  if (lower.endsWith('.mov')) return 'video/quicktime'
  if (lower.endsWith('.m4v')) return 'video/x-m4v'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.wav')) return 'audio/wav'
  return ''
}

export class ApiError extends Error {
  readonly originalMessage: string
  code?: string
  details?: unknown
  estimate?: PromptChatEstimate
  quote?: GenerationQuoteResponse['quote']
  idempotencyKey?: string
  // HTTP-статус ответа: 404 у опроса задачи означает «сервер её забыл»
  status?: number
  // ⚠️ Подробности нужны УЖЕ в конструкторе: по ним собирается текст отказа
  // (paramRefusal.ts), а присвоенные после `super` они до него не доезжали.
  constructor(message: string, code?: string, status?: number, details?: unknown) {
    super(systemMessage(message, undefined, code, details))
    this.originalMessage = message
    this.code = code
    this.status = status
    this.details = details
  }
}

export const LOCAL_SERVICE_UNAVAILABLE = 'LOCAL_SERVICE_UNAVAILABLE'
export const LOCAL_SERVICE_UNAVAILABLE_MESSAGE = 'CanAI is temporarily unavailable'

export function isLocalServiceUnavailable(error: unknown): error is ApiError {
  return error instanceof ApiError && error.code === LOCAL_SERVICE_UNAVAILABLE
}

function localServiceUnavailable(status?: number): ApiError {
  return new ApiError(
    LOCAL_SERVICE_UNAVAILABLE_MESSAGE,
    LOCAL_SERVICE_UNAVAILABLE,
    status,
  )
}

function isGatewayFailureWithoutBody(status: number, body: unknown): boolean {
  return body === null && [500, 502, 503, 504].includes(status)
}

/** Метод и путь без строки запроса — ключ, по которому сжимаются повторы. */
function requestKey(url: string, init?: RequestInit): string {
  return `${init?.method ?? 'GET'} ${url.split('?')[0]}`
}

export async function request<T>(url: string, init?: RequestInit, timeoutMs = 30_000): Promise<T> {
  const controller = new AbortController()
  let timedOut = false
  const timer = window.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const externalSignal = init?.signal
  const onExternalAbort = () => controller.abort()
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  let responseReceived = false
  try {
    const res = await fetch(url, { ...init, signal: controller.signal })
    responseReceived = true
    const body = (await res.json().catch(() => null)) as {
      error?: string
      code?: string
      details?: unknown
      estimate?: PromptChatEstimate
      quote?: GenerationQuoteResponse['quote']
      idempotencyKey?: string
    } | null
    if (!res.ok) {
      if (isGatewayFailureWithoutBody(res.status, body)) {
        throw localServiceUnavailable(res.status)
      }
      const error = new ApiError(
        body?.error ?? `Server error (HTTP ${res.status})`,
        body?.code,
        res.status,
        body?.details,
      )
      error.estimate = body?.estimate
      error.quote = body?.quote
      error.idempotencyKey = body?.idempotencyKey
      if (res.status !== 425) {
        logRepeating('warn', 'net', 'server returned an error', `${requestKey(url, init)}:${res.status}`, {
          request: requestKey(url, init),
          status: res.status,
          error: error.originalMessage,
          code: body?.code,
        })
      }
      throw error
    }
    resetRepeating(`${requestKey(url, init)}:network`)
    // Status endpoints can return HTTP 200 with a persisted server failure.
    // Translate only the envelope's system error, never board/chat content.
    if (typeof body?.error === 'string') {
      const error = systemMessage(body.error, undefined, body.code, body.details)
      if (error !== body.error) {
        logRepeating('warn', 'net', 'server reported an error', `${requestKey(url, init)}:stored-error`, {
          request: requestKey(url, init), error: body.error,
        })
        return { ...body, error } as T
      }
    }
    return body as T
  } catch (err) {
    if (err instanceof ApiError) throw err
    if (externalSignal?.aborted && !timedOut) throw err
    logRepeating('warn', 'net', 'request did not reach server', `${requestKey(url, init)}:network`, {
      request: requestKey(url, init),
      reason: timedOut ? 'timed out' : 'connection failed',
      error: err instanceof Error ? err.message : String(err),
    })
    if (timedOut || !responseReceived) throw localServiceUnavailable()
    throw err
  } finally {
    window.clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}

export const apiRequest = request

/** Сколько сервер держит ожидание задач. */
export const JOB_WAIT_MS = 15_000

/**
 * Состояние задач одним запросом, с ожиданием изменения (пункт 3.7): ответ
 * приходит в тот же миг, когда исполнитель узнал новость, а не по опросу
 * каждой задачи раз в 0,9 с.
 *
 * ⚠️ `priority: 'low'`: пока в пути три и больше обычных fetch, Chrome
 * придерживает картинки доски по 15 секунд, а этот запрос живёт до пятнадцати
 * секунд по построению (см. «Три долгих fetch» в заметках проекта).
 * ⚠️ null — сервер такого не умеет: реестр вернётся к опросу по одной задаче.
 */
export async function waitJobs(
  ids: readonly string[],
  seen: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<JobWaitEntry[] | null> {
  const controller = new AbortController()
  const forward = () => controller.abort()
  if (signal.aborted) controller.abort()
  else signal.addEventListener('abort', forward, { once: true })
  const timer = window.setTimeout(() => controller.abort(), JOB_WAIT_MS + 15_000)
  try {
    const response = await fetch('/api/jobs/wait', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, seen, waitMs: JOB_WAIT_MS }),
      signal: controller.signal,
      priority: 'low',
    })
    if (response.status === 403 || response.status === 404 || response.status === 405) return null
    const body = await response.json().catch(() => null) as { entries?: unknown; error?: string; code?: string } | null
    if (!response.ok || !body || !Array.isArray(body.entries)) {
      throw new ApiError(body?.error ?? `Server error (HTTP ${response.status})`, body?.code, response.status)
    }
    return body.entries as JobWaitEntry[]
  } finally {
    window.clearTimeout(timer)
    signal.removeEventListener('abort', forward)
  }
}

export function post<T>(url: string, payload: unknown, timeoutMs?: number): Promise<T> {
  return request<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }, timeoutMs)
}

/** The browser can finish a small draft write after the tab closes. Large
 * text attachments still use ordinary fetch, outside its 64 KiB keepalive quota. */
export function sessionDraftPost(draft: SessionDraft, device: string): RequestInit {
  const body = JSON.stringify({ draft, device })
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: new Blob([body]).size < 64 * 1024 }
}

/**
 * Правке клипа мало общих 30 секунд: пережатие длинного ролика идёт минутами,
 * а у сетевой доски сперва докачивается сам файл. Оборванное ожидание человек
 * увидел бы как «приложение недоступно», хотя работа идёт.
 */
export const MEDIA_TOOL_TIMEOUT_MS = 10 * 60_000

export async function compressImageIfNeeded(file: File): Promise<File> {
  if (!file.type.startsWith('image/') || file.type.includes('svg') || file.type.includes('gif')) {
    return file
  }
  if (file.size <= 5 * 1024 * 1024) {
    return file
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      const url = URL.createObjectURL(file)
      el.onload = () => {
        URL.revokeObjectURL(url)
        resolve(el)
      }
      el.onerror = (err) => {
        URL.revokeObjectURL(url)
        reject(err)
      }
      el.src = url
    })

    const maxSide = 2560
    let { width, height } = img
    if (width > maxSide || height > maxSide) {
      if (width > height) {
        height = Math.round((height * maxSide) / width)
        width = maxSide
      } else {
        width = Math.round((width * maxSide) / height)
        height = maxSide
      }
    }

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return file

    ctx.drawImage(img, 0, 0, width, height)

    const targetMime = file.type === 'image/png' ? 'image/png' : 'image/jpeg'
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, targetMime, 0.88)
    })

    if (blob && blob.size < file.size) {
      const ext = targetMime === 'image/jpeg' ? '.jpg' : '.png'
      return new File([blob], file.name.replace(/\.[^.]+$/, ext), { type: blob.type })
    }
  } catch (e) {
    console.warn('[CanAI] Image compression skipped:', e)
  }
  return file
}

let generationConfirmationTail: Promise<void> = Promise.resolve()

export async function confirmGenerationQuote(quote: GenerationQuote, model?: string): Promise<boolean> {
  const previous = generationConfirmationTail
  let release!: () => void
  generationConfirmationTail = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    return await askConfirm(quoteConfirmationRequest({
      amountUsd: quote.amountUsd,
      quantity: quote.quantity,
      model,
      pricingMode: quote.pricingMode,
      guaranteed: quote.guaranteed,
      meteredUncapped: quote.meteredUncapped,
      quantityLabel: 'Results',
    }))
  } finally {
    release()
  }
}
