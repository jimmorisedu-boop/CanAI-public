export type CatalogErrorReason = 'transient' | 'auth' | 'permission' | 'unknown'

export const CATALOG_AUTO_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const

export function catalogErrorReason(error: unknown): CatalogErrorReason {
  const raw = error && typeof error === 'object' ? error as { status?: unknown; code?: unknown } : {}
  const status = raw.status == null ? undefined : Number(raw.status)
  const code = String(raw.code ?? '').toUpperCase()
  if (status === 401 || /AUTH|LOGIN|SIGN.?IN/.test(code)) return 'auth'
  if (status === 403 || /FORBIDDEN|PERMISSION|ACCESS.?DENIED/.test(code)) return 'permission'
  if ((status !== undefined && [0, 408, 425, 429, 500, 502, 503, 504].includes(status))
    || code === 'LOCAL_SERVICE_UNAVAILABLE'
    || (status === undefined && error instanceof Error)) return 'transient'
  return 'unknown'
}

export interface CatalogResourceState<T> {
  phase: 'idle' | 'loading' | 'ready' | 'error'
  data: T | null
  errorReason: CatalogErrorReason | null
}

/** One request, retry budget, and observable result per catalog source. */
export function createCatalogResource<T>(
  read: () => Promise<T>,
  options: {
    retryDelays?: readonly number[]
    schedule?: (callback: () => void, delay: number) => () => void
  } = {},
) {
  const delays = options.retryDelays ?? CATALOG_AUTO_RETRY_DELAYS_MS
  const schedule = options.schedule ?? ((callback, delay) => {
    const timer = setTimeout(callback, delay)
    return () => clearTimeout(timer)
  })
  const listeners = new Set<() => void>()
  let state: CatalogResourceState<T> = { phase: 'idle', data: null, errorReason: null }
  let epoch = 0
  let pending: Promise<T> | null = null
  let retryCount = 0
  let cancelRetry: (() => void) | null = null

  function publish(next: CatalogResourceState<T>): void {
    state = next
    for (const listener of listeners) listener()
  }

  function clearRetry(): void {
    cancelRetry?.()
    cancelRetry = null
  }

  function load(): Promise<T> {
    if (pending) return pending
    if (state.phase === 'ready' && state.data !== null) return Promise.resolve(state.data)
    clearRetry()
    const requestEpoch = epoch
    const request: Promise<T> = Promise.resolve().then(read).then(
      (data) => {
        if (epoch === requestEpoch && pending === request) {
          pending = null
          retryCount = 0
          publish({ phase: 'ready', data, errorReason: null })
        }
        return data
      },
      (error: unknown) => {
        if (epoch === requestEpoch && pending === request) {
          pending = null
          const reason = catalogErrorReason(error)
          const delay = delays[retryCount]
          if (reason === 'transient' && listeners.size > 0 && delay !== undefined) {
            retryCount++
            cancelRetry = schedule(() => {
              cancelRetry = null
              if (epoch === requestEpoch && listeners.size > 0) void load().catch(() => {})
            }, delay)
          }
          publish({ phase: 'error', data: state.data, errorReason: reason })
        }
        throw error
      },
    )
    pending = request
    publish({ phase: 'loading', data: state.data, errorReason: null })
    return request
  }

  function retry(): void {
    if (pending || state.phase === 'ready') return
    retryCount = 0
    void load().catch(() => {})
  }

  function invalidate(reload = true): void {
    epoch++
    pending = null
    retryCount = 0
    clearRetry()
    publish({ phase: 'idle', data: null, errorReason: null })
    if (reload && listeners.size > 0) void load().catch(() => {})
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      if (listeners.size === 0) retryCount = 0
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) clearRetry()
      }
    },
    load,
    retry,
    recover() {
      if (state.phase === 'error' && state.errorReason === 'transient') retry()
    },
    invalidate,
  }
}
