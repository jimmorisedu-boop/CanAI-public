import { useSyncExternalStore } from 'react'

export type StudioKitKind = 'image' | 'video' | 'audio' | 'text'

export interface StudioKitAsset {
  id: string
  alias: string
  itemId: string
  kind: StudioKitKind
  label: string
  src?: string
  pinnedAt: number
}

const STORAGE_PREFIX = 'canai:studio-kit:'
const memoryFallback = new Map<string, StudioKitAsset[]>()
const cache = new Map<string, StudioKitAsset[]>()
const listeners = new Map<string, Set<() => void>>()
const EMPTY_LIST: StudioKitAsset[] = []
let activeKitProjectId: string | null = null

export function setActiveStudioKitProject(projectId: string | null): void {
  activeKitProjectId = projectId
}

export function getActiveStudioKitProject(): string | null {
  return activeKitProjectId
}

export function sanitizeStudioAlias(raw: string, fallback = 'Asset'): string {
  const cleaned = raw
    .trim()
    .replace(/^@+/u, '')
    .replace(/\.[a-z0-9]{1,5}$/iu, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 28)
  return cleaned || fallback
}

function readRawList(projectId: string): StudioKitAsset[] {
  const cached = cache.get(projectId)
  if (cached) return cached
  let parsed: StudioKitAsset[] = memoryFallback.get(projectId) ?? []
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`${STORAGE_PREFIX}${projectId}`)
      if (raw) {
        const rows = JSON.parse(raw)
        if (Array.isArray(rows)) {
          parsed = rows.filter((row): row is StudioKitAsset => Boolean(
            row && typeof row === 'object'
            && typeof row.id === 'string'
            && typeof row.alias === 'string'
            && typeof row.itemId === 'string'
            && ['image', 'video', 'audio', 'text'].includes(row.kind)
            && typeof row.label === 'string',
          ))
        }
      }
    }
  } catch {
    // Keep memory fallback when storage is unavailable
  }
  cache.set(projectId, parsed)
  return parsed
}

function writeList(projectId: string, next: StudioKitAsset[]): StudioKitAsset[] {
  cache.set(projectId, next)
  memoryFallback.set(projectId, next)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${STORAGE_PREFIX}${projectId}`, JSON.stringify(next))
    }
  } catch {
    // Ignore quota/storage errors cleanly
  }
  const bucket = listeners.get(projectId)
  if (bucket) {
    for (const listener of bucket) listener()
  }
  return next
}

export function listStudioKit(projectId: string): readonly StudioKitAsset[] {
  if (!projectId) return EMPTY_LIST
  return readRawList(projectId)
}

export function subscribeStudioKit(projectId: string, listener: () => void): () => void {
  if (!projectId) return () => {}
  let bucket = listeners.get(projectId)
  if (!bucket) {
    bucket = new Set()
    listeners.set(projectId, bucket)
  }
  bucket.add(listener)
  return () => {
    bucket?.delete(listener)
  }
}

export function useStudioKit(projectId: string): readonly StudioKitAsset[] {
  return useSyncExternalStore(
    (listener) => subscribeStudioKit(projectId, listener),
    () => listStudioKit(projectId),
    () => listStudioKit(projectId),
  )
}

export function pinStudioAsset(
  projectId: string,
  asset: { itemId: string; kind: StudioKitKind; label: string; alias?: string; src?: string },
): StudioKitAsset[] {
  if (!projectId || !asset.itemId) return []
  const current = readRawList(projectId)
  const baseAlias = sanitizeStudioAlias(asset.alias || asset.label, asset.kind === 'image' ? 'Visual' : asset.kind === 'video' ? 'Clip' : 'Asset')
  const taken = new Set(current.filter((entry) => entry.itemId !== asset.itemId).map((entry) => entry.alias.toLowerCase()))
  let alias = baseAlias
  let n = 2
  while (taken.has(alias.toLowerCase())) {
    alias = `${baseAlias}-${n}`
    n += 1
  }
  const entry: StudioKitAsset = {
    id: `kit-${asset.itemId}`,
    alias,
    itemId: asset.itemId,
    kind: asset.kind,
    label: asset.label.trim() || alias,
    ...(asset.src ? { src: asset.src } : {}),
    pinnedAt: Date.now(),
  }
  const next = [entry, ...current.filter((row) => row.itemId !== asset.itemId)].slice(0, 24)
  return writeList(projectId, next)
}

export function unpinStudioAsset(projectId: string, itemId: string): StudioKitAsset[] {
  if (!projectId) return []
  const current = readRawList(projectId)
  const next = current.filter((row) => row.itemId !== itemId)
  return next.length === current.length ? current : writeList(projectId, next)
}
