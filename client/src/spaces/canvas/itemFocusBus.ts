export interface ItemFocusRequest {
  projectKey: string
  itemId: string
}

type ItemFocusHandler = (request: ItemFocusRequest) => void

let activeSink: { projectKey: string; handler: ItemFocusHandler } | null = null
let pendingFocus: ItemFocusRequest | null = null

export function requestItemFocus(request: ItemFocusRequest): void {
  if (!request.projectKey || !request.itemId) return
  if (activeSink && activeSink.projectKey === request.projectKey) {
    pendingFocus = null
    activeSink.handler(request)
    return
  }
  pendingFocus = request
}

export function registerItemFocusSink(projectKey: string, handler: ItemFocusHandler): () => void {
  const sink = { projectKey, handler }
  activeSink = sink
  if (pendingFocus && pendingFocus.projectKey === projectKey) {
    const queued = pendingFocus
    pendingFocus = null
    handler(queued)
  }
  return () => {
    if (activeSink === sink) activeSink = null
  }
}

export function clearPendingItemFocus(): void {
  pendingFocus = null
}
