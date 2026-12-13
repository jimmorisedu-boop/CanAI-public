export interface BoardUpdatedEvent {
  type: 'board.updated'
  projectId: string
  revision: number
  writer: string | null
}

export type BoardViewportAction =
  | { kind: 'reveal'; itemIds: string[] }
  | { kind: 'fit' }
  | { kind: 'camera'; camera: { x: number; y: number; scale: number } }

export interface BoardViewportEvent {
  type: 'board.viewport'
  projectId: string
  action: BoardViewportAction
  revision?: number
}

export type BoardEvent = BoardUpdatedEvent | BoardViewportEvent
export type BoardEventStreamScope = 'local' | 'remote'

const MAX_STREAMS_PER_BOARD = 32
const MAX_TOTAL_STREAMS = 128

interface ActiveBoardStream {
  projectId: string
  scope: BoardEventStreamScope
  close: () => void
}

const subscribers = new Map<string, Set<(event: BoardEvent) => void>>()
const activeStreams = new Set<ActiveBoardStream>()

function notify(projectId: string, event: BoardEvent): void {
  const listeners = subscribers.get(projectId)
  if (!listeners || listeners.size === 0) return
  for (const listener of [...listeners]) {
    try {
      listener(event)
    } catch {
      // A broken SSE listener must never interrupt snapshot persistence.
    }
  }
}

export function subscribeBoardEvents(
  projectId: string,
  listener: (event: BoardEvent) => void,
): () => void {
  let listeners = subscribers.get(projectId)
  if (!listeners) {
    listeners = new Set()
    subscribers.set(projectId, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = subscribers.get(projectId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) subscribers.delete(projectId)
  }
}

export function emitBoardUpdated(event: Omit<BoardUpdatedEvent, 'type'>): void {
  notify(event.projectId, { type: 'board.updated', ...event })
}

export function emitBoardViewport(projectId: string, action: BoardViewportAction, revision?: number): void {
  notify(projectId, {
    type: 'board.viewport',
    projectId,
    action,
    ...(revision !== undefined ? { revision } : {}),
  })
}

export function boardEventSubscriberCount(projectId: string): number {
  return subscribers.get(projectId)?.size ?? 0
}

export function listSubscribedBoardIds(): string[] {
  const out: string[] = []
  for (const [projectId, listeners] of subscribers) {
    if (listeners.size > 0) out.push(projectId)
  }
  return out
}

export function registerBoardEventStream(
  projectId: string,
  scope: BoardEventStreamScope,
  close: () => void,
): (() => void) | null {
  if (activeStreams.size >= MAX_TOTAL_STREAMS) return null
  let boardCount = 0
  for (const entry of activeStreams) {
    if (entry.projectId === projectId) boardCount += 1
  }
  if (boardCount >= MAX_STREAMS_PER_BOARD) return null
  const record: ActiveBoardStream = { projectId, scope, close }
  activeStreams.add(record)
  return () => {
    activeStreams.delete(record)
  }
}

export function closeBoardEventStreams(scope: 'all' | BoardEventStreamScope = 'all'): void {
  for (const entry of [...activeStreams]) {
    if (scope !== 'all' && entry.scope !== scope) continue
    activeStreams.delete(entry)
    try {
      entry.close()
    } catch {
      // Closing an SSE stream must never throw during shutdown.
    }
  }
}

export function closeBoardEventStreamsForProject(projectId: string): void {
  for (const entry of [...activeStreams]) {
    if (entry.projectId !== projectId) continue
    activeStreams.delete(entry)
    try {
      entry.close()
    } catch {
      // Closing an SSE stream must never throw when a project is trashed.
    }
  }
}
