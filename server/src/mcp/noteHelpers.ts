import fs from 'node:fs/promises'
import path from 'node:path'
import {
  boxesOverlap,
  computeBounds,
  itemAabb,
  type CanvasBounds,
} from '../canvasGeometry.js'
import { isValidMediaSrc } from '../canvasSnapshot.js'
import { mediaFilePathAsync } from '../storage.js'

export const MAX_MCP_AUDIO_BLOCK_BYTES = 6 * 1024 * 1024
export const MAX_MCP_AUDIO_BLOCKS_PER_CALL = 5
export const VOICE_NEARBY_THRESHOLD = 160
export const INK_ITEM_SNAP_THRESHOLD = 32
export const INK_CLUSTER_THRESHOLD = 80
export const INK_FREEHAND_NEAREST_THRESHOLD = 240

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.webm': 'audio/webm',
  '.weba': 'audio/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
}

export function isBoardNote(item: Record<string, unknown> | undefined | null): boolean {
  if (!item) return false
  return item.kind === 'ink' || item.isVoiceNote === true
}

export function computeVoiceConnectorPoints(
  target: Record<string, unknown>,
  note: Record<string, unknown>,
): [number, number, number, number] {
  const tb = itemAabb(target)
  const nb = itemAabb(note)
  const tcx = tb.x + tb.w / 2
  const tcy = tb.y + tb.h / 2
  const ncx = nb.x + nb.w / 2
  const ncy = nb.y + nb.h / 2
  if (nb.x >= tb.x + tb.w) return [tb.x + tb.w, tcy, nb.x, ncy]
  if (nb.x + nb.w <= tb.x) return [tb.x, tcy, nb.x + nb.w, ncy]
  if (nb.y >= tb.y + tb.h) return [tcx, tb.y + tb.h, ncx, nb.y]
  if (nb.y + nb.h <= tb.y) return [tcx, tb.y, ncx, nb.y + nb.h]
  return [tcx, tcy, ncx, ncy]
}

export function resolveAudioMimeType(src: string, mimeHint?: unknown): string {
  if (typeof mimeHint === 'string') {
    const clean = mimeHint.split(';')[0]!.trim().toLowerCase()
    if (clean.startsWith('audio/')) return clean
  }
  const ext = path.extname(src.split('?')[0] ?? '').toLowerCase()
  return AUDIO_MIME_BY_EXT[ext] ?? 'audio/webm'
}

export async function resolveItemDiskFile(
  item: Record<string, unknown>,
): Promise<{ localPath: string; sizeBytes: number } | null> {
  if (typeof item.src !== 'string' || !isValidMediaSrc(item.src)) return null
  try {
    const localPath = await mediaFilePathAsync(item.src)
    const stat = await fs.stat(localPath)
    if (!stat.isFile()) return null
    return { localPath, sizeBytes: stat.size }
  } catch {
    return null
  }
}

export async function loadAudioAsMcpBlock(
  src: string,
  mimeHint?: unknown,
  maxBytes = MAX_MCP_AUDIO_BLOCK_BYTES,
): Promise<{
  block?: { type: 'audio'; data: string; mimeType: string }
  localPath?: string
  sizeBytes?: number
  skippedReason?: 'missing' | 'too_large'
}> {
  if (!isValidMediaSrc(src)) return { skippedReason: 'missing' }
  try {
    const localPath = await mediaFilePathAsync(src)
    const stat = await fs.stat(localPath)
    if (!stat.isFile()) return { skippedReason: 'missing' }
    if (stat.size <= 0) return { localPath, sizeBytes: 0, skippedReason: 'missing' }
    if (stat.size > maxBytes) {
      return { localPath, sizeBytes: stat.size, skippedReason: 'too_large' }
    }
    const buffer = await fs.readFile(localPath)
    return {
      block: {
        type: 'audio',
        data: buffer.toString('base64'),
        mimeType: resolveAudioMimeType(src, mimeHint),
      },
      localPath,
      sizeBytes: buffer.byteLength,
    }
  } catch {
    return { skippedReason: 'missing' }
  }
}

export function overlapArea(a: CanvasBounds, b: CanvasBounds): number {
  const xOverlap = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  const yOverlap = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
  return xOverlap * yOverlap
}

export function boxGapDistance(a: CanvasBounds, b: CanvasBounds): number {
  const dx = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w))
  const dy = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h))
  return Math.hypot(dx, dy)
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

export type NormalizedAreaLabel =
  | 'full'
  | 'top-left'
  | 'top'
  | 'top-right'
  | 'left'
  | 'center'
  | 'right'
  | 'bottom-left'
  | 'bottom'
  | 'bottom-right'

export interface NormalizedRegion {
  x0: number
  y0: number
  x1: number
  y1: number
  areaLabel: NormalizedAreaLabel
}

export function describeNormalizedRegion(
  strokeBounds: CanvasBounds,
  targetBounds: CanvasBounds,
): NormalizedRegion {
  const w = Math.max(1, targetBounds.w)
  const h = Math.max(1, targetBounds.h)
  const x0 = Math.max(0, Math.min(1, (strokeBounds.x - targetBounds.x) / w))
  const y0 = Math.max(0, Math.min(1, (strokeBounds.y - targetBounds.y) / h))
  const x1 = Math.max(x0, Math.min(1, (strokeBounds.x + strokeBounds.w - targetBounds.x) / w))
  const y1 = Math.max(y0, Math.min(1, (strokeBounds.y + strokeBounds.h - targetBounds.y) / h))

  let areaLabel: NormalizedAreaLabel
  if (x1 - x0 >= 0.72 && y1 - y0 >= 0.72) {
    areaLabel = 'full'
  } else {
    const cx = (x0 + x1) / 2
    const cy = (y0 + y1) / 2
    const col = cx < 0.34 ? 'left' : cx > 0.66 ? 'right' : 'center'
    const row = cy < 0.34 ? 'top' : cy > 0.66 ? 'bottom' : 'middle'
    if (row === 'middle') {
      areaLabel = col
    } else if (col === 'center') {
      areaLabel = row
    } else {
      areaLabel = `${row}-${col}` as NormalizedAreaLabel
    }
  }

  return {
    x0: round3(x0),
    y0: round3(y0),
    x1: round3(x1),
    y1: round3(y1),
    areaLabel,
  }
}

export interface TargetItemSummary {
  id: string
  kind: string
  name?: string
  mark?: number
  src?: string
  textPreview?: string
  bounds: CanvasBounds
  localPath?: string
}

export function summarizeTargetItem(
  item: Record<string, unknown>,
  localPath?: string,
): TargetItemSummary {
  const summary: TargetItemSummary = {
    id: String(item.id),
    kind: String(item.kind ?? 'unknown'),
    bounds: itemAabb(item),
  }
  if (typeof item.name === 'string' && item.name.trim()) summary.name = item.name.trim()
  if (typeof item.mark === 'number' && Number.isFinite(item.mark)) summary.mark = item.mark
  if (typeof item.src === 'string' && item.src.trim()) summary.src = item.src
  if (typeof item.text === 'string' && item.text.trim()) {
    const flat = item.text.replace(/\s+/gu, ' ').trim()
    summary.textPreview = flat.length > 160 ? `${flat.slice(0, 159)}…` : flat
  }
  if (localPath) summary.localPath = localPath
  return summary
}

export type VoiceRelationType =
  | 'attached'
  | 'dangling_target'
  | 'overlapping'
  | 'nearby'
  | 'unattached'

export interface VoiceNoteAnalysis {
  itemId: string
  name?: string
  src?: string
  mime?: string
  duration?: number
  mark?: number
  bounds: CanvasBounds
  transcript: string | null
  transcriptStatus?: string
  relation: VoiceRelationType
  targetItemId?: string
  inferredTargetItemId?: string
  distance?: number
  targetItem?: TargetItemSummary
  localPath?: string
  audioBytes?: number
  audioIncluded?: boolean
  audioSkippedReason?: 'missing' | 'too_large' | 'limit_reached'
  transcriptEngine?: string
  transcribedOnDemand?: boolean
}

export interface InkAnnotationGroup {
  relation: 'on_item' | 'freehand'
  targetItemId?: string
  targetItem?: TargetItemSummary
  nearestItem?: TargetItemSummary & { distance: number }
  strokeIds: string[]
  strokeCount: number
  colors: string[]
  tools: string[]
  bounds: CanvasBounds
  normalizedRegion?: NormalizedRegion
}

export interface TargetNotesBundle {
  targetItem: TargetItemSummary
  voiceNotes: VoiceNoteAnalysis[]
  inkAnnotation?: InkAnnotationGroup
}

export interface BoardNotesAnalysis {
  voiceNotes: VoiceNoteAnalysis[]
  inkGroups: InkAnnotationGroup[]
  freehandInkGroups: InkAnnotationGroup[]
  byTargetItem: TargetNotesBundle[]
  unattachedVoiceNotes: VoiceNoteAnalysis[]
  summary: {
    voiceNoteCount: number
    attachedVoiceCount: number
    inkStrokeCount: number
    inkGroupCount: number
    annotatedItemCount: number
  }
}

function findBestContentMatch(
  noteBounds: CanvasBounds,
  contentEntries: readonly { item: Record<string, unknown>; bounds: CanvasBounds }[],
  maxDistance: number,
): { item: Record<string, unknown>; bounds: CanvasBounds; overlap: number; distance: number } | null {
  let bestOverlap: { item: Record<string, unknown>; bounds: CanvasBounds; overlap: number; distance: number } | null = null
  let bestNear: { item: Record<string, unknown>; bounds: CanvasBounds; overlap: number; distance: number } | null = null

  for (const entry of contentEntries) {
    const area = overlapArea(noteBounds, entry.bounds)
    if (area > 0) {
      if (!bestOverlap || area > bestOverlap.overlap) {
        bestOverlap = { item: entry.item, bounds: entry.bounds, overlap: area, distance: 0 }
      }
      continue
    }
    const dist = boxGapDistance(noteBounds, entry.bounds)
    if (dist <= maxDistance && (!bestNear || dist < bestNear.distance)) {
      bestNear = { item: entry.item, bounds: entry.bounds, overlap: 0, distance: Math.round(dist * 10) / 10 }
    }
  }

  return bestOverlap ?? bestNear
}

export function analyzeBoardNotes(
  items: readonly Record<string, unknown>[],
  options: {
    includeVoice?: boolean
    includeInk?: boolean
    targetItemIds?: ReadonlySet<string>
    noteItemIds?: ReadonlySet<string>
    region?: CanvasBounds
  } = {},
): BoardNotesAnalysis {
  const includeVoice = options.includeVoice !== false
  const includeInk = options.includeInk !== false
  const targetFilter = options.targetItemIds
  const noteFilter = options.noteItemIds
  const region = options.region

  const contentEntries = items
    .filter((item) => !isBoardNote(item))
    .map((item) => ({ item, bounds: itemAabb(item) }))
  const contentById = new Map(contentEntries.map((entry) => [String(entry.item.id), entry]))

  const hasFilter = Boolean(targetFilter || noteFilter || region)
  const matchesVoiceFilter = (note: VoiceNoteAnalysis): boolean => {
    if (!hasFilter) return true
    if (noteFilter?.has(note.itemId)) return true
    const linkedId = note.relation === 'attached' ? note.targetItemId : note.inferredTargetItemId
    if (targetFilter && linkedId && targetFilter.has(linkedId)) return true
    if (region && boxesOverlap(note.bounds, region)) return true
    if (region && linkedId) {
      const targetEntry = contentById.get(linkedId)
      if (targetEntry && boxesOverlap(targetEntry.bounds, region)) return true
    }
    return false
  }

  const rawVoiceItems = includeVoice
    ? items.filter((item) => item.kind === 'audio' && item.isVoiceNote === true)
    : []

  const voiceNotes: VoiceNoteAnalysis[] = []
  for (const item of rawVoiceItems) {
    const bounds = itemAabb(item)
    const explicitTargetId = typeof item.targetItemId === 'string' && item.targetItemId.trim()
      ? item.targetItemId.trim()
      : undefined

    let relation: VoiceRelationType = 'unattached'
    let inferredTargetItemId: string | undefined
    let distance: number | undefined
    let targetSummary: TargetItemSummary | undefined

    if (explicitTargetId) {
      const explicitTarget = contentById.get(explicitTargetId)
      if (explicitTarget) {
        relation = 'attached'
        targetSummary = summarizeTargetItem(explicitTarget.item)
        distance = Math.round(boxGapDistance(bounds, explicitTarget.bounds) * 10) / 10
      } else {
        relation = 'dangling_target'
      }
    } else {
      const matched = findBestContentMatch(bounds, contentEntries, VOICE_NEARBY_THRESHOLD)
      if (matched) {
        inferredTargetItemId = String(matched.item.id)
        targetSummary = summarizeTargetItem(matched.item)
        distance = matched.distance
        relation = matched.overlap > 0 ? 'overlapping' : 'nearby'
      }
    }

    const transcript = typeof item.voiceTranscript === 'string' && item.voiceTranscript.trim()
      ? item.voiceTranscript.trim()
      : null

    const entry: VoiceNoteAnalysis = {
      itemId: String(item.id),
      ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
      ...(typeof item.src === 'string' ? { src: item.src } : {}),
      ...(typeof item.mime === 'string' ? { mime: item.mime } : {}),
      ...(typeof item.duration === 'number' && Number.isFinite(item.duration) ? { duration: item.duration } : {}),
      ...(typeof item.mark === 'number' && Number.isFinite(item.mark) ? { mark: item.mark } : {}),
      bounds,
      transcript,
      ...(typeof item.voiceTranscriptStatus === 'string' ? { transcriptStatus: item.voiceTranscriptStatus } : {}),
      relation,
      ...(explicitTargetId ? { targetItemId: explicitTargetId } : {}),
      ...(inferredTargetItemId ? { inferredTargetItemId } : {}),
      ...(distance !== undefined ? { distance } : {}),
      ...(targetSummary ? { targetItem: targetSummary } : {}),
    }

    if (matchesVoiceFilter(entry)) voiceNotes.push(entry)
  }

  // Ink annotations: snap strokes overlapping/near a content item into one group per target item,
  // and cluster remaining freehand strokes by spatial proximity.
  const rawInkItems = includeInk ? items.filter((item) => item.kind === 'ink') : []
  const strokesByTarget = new Map<string, Array<{ item: Record<string, unknown>; bounds: CanvasBounds }>>()
  const freehandStrokes: Array<{ item: Record<string, unknown>; bounds: CanvasBounds }> = []

  for (const stroke of rawInkItems) {
    const strokeBounds = itemAabb(stroke)
    const matched = findBestContentMatch(strokeBounds, contentEntries, INK_ITEM_SNAP_THRESHOLD)
    if (matched) {
      const targetId = String(matched.item.id)
      const list = strokesByTarget.get(targetId) ?? []
      list.push({ item: stroke, bounds: strokeBounds })
      strokesByTarget.set(targetId, list)
    } else {
      freehandStrokes.push({ item: stroke, bounds: strokeBounds })
    }
  }

  const inkMeta = (strokes: ReadonlyArray<{ item: Record<string, unknown>; bounds: CanvasBounds }>) => {
    const strokeIds: string[] = []
    const colors = new Set<string>()
    const tools = new Set<string>()
    for (const s of strokes) {
      strokeIds.push(String(s.item.id))
      const ink = s.item.ink && typeof s.item.ink === 'object' ? (s.item.ink as Record<string, unknown>) : null
      if (ink && typeof ink.color === 'string' && ink.color) colors.add(ink.color)
      if (ink && typeof ink.tool === 'string' && ink.tool) tools.add(ink.tool)
    }
    const mergedBounds = computeBounds(strokes.map((s) => s.item)) ?? strokes[0]!.bounds
    return { strokeIds, colors: [...colors], tools: [...tools], bounds: mergedBounds }
  }

  const inkGroups: InkAnnotationGroup[] = []
  for (const [targetId, strokes] of strokesByTarget.entries()) {
    const targetEntry = contentById.get(targetId)!
    const meta = inkMeta(strokes)
    const group: InkAnnotationGroup = {
      relation: 'on_item',
      targetItemId: targetId,
      targetItem: summarizeTargetItem(targetEntry.item),
      strokeIds: meta.strokeIds,
      strokeCount: strokes.length,
      colors: meta.colors,
      tools: meta.tools,
      bounds: meta.bounds,
      normalizedRegion: describeNormalizedRegion(meta.bounds, targetEntry.bounds),
    }
    const matches = !hasFilter
      || Boolean(targetFilter?.has(targetId))
      || Boolean(noteFilter && group.strokeIds.some((id) => noteFilter.has(id)))
      || Boolean(region && (boxesOverlap(group.bounds, region) || boxesOverlap(targetEntry.bounds, region)))
    if (matches) inkGroups.push(group)
  }

  // Connected-component clustering for freehand strokes
  const visited = new Array<boolean>(freehandStrokes.length).fill(false)
  const freehandInkGroups: InkAnnotationGroup[] = []
  for (let i = 0; i < freehandStrokes.length; i += 1) {
    if (visited[i]) continue
    visited[i] = true
    const cluster: Array<{ item: Record<string, unknown>; bounds: CanvasBounds }> = [freehandStrokes[i]!]
    const queue = [i]
    while (queue.length > 0) {
      const idx = queue.shift()!
      const cur = freehandStrokes[idx]!
      for (let j = 0; j < freehandStrokes.length; j += 1) {
        if (visited[j]) continue
        if (boxGapDistance(cur.bounds, freehandStrokes[j]!.bounds) <= INK_CLUSTER_THRESHOLD) {
          visited[j] = true
          cluster.push(freehandStrokes[j]!)
          queue.push(j)
        }
      }
    }
    const meta = inkMeta(cluster)
    const nearest = findBestContentMatch(meta.bounds, contentEntries, INK_FREEHAND_NEAREST_THRESHOLD)
    const group: InkAnnotationGroup = {
      relation: 'freehand',
      ...(nearest ? { nearestItem: { ...summarizeTargetItem(nearest.item), distance: nearest.distance } } : {}),
      strokeIds: meta.strokeIds,
      strokeCount: cluster.length,
      colors: meta.colors,
      tools: meta.tools,
      bounds: meta.bounds,
    }
    const matches = !hasFilter
      || Boolean(noteFilter && group.strokeIds.some((id) => noteFilter.has(id)))
      || Boolean(targetFilter && nearest && targetFilter.has(String(nearest.item.id)))
      || Boolean(region && boxesOverlap(group.bounds, region))
    if (matches) freehandInkGroups.push(group)
  }

  // Reverse index grouped by annotated content item
  const bundleMap = new Map<string, TargetNotesBundle>()
  const ensureBundle = (targetId: string, summary: TargetItemSummary): TargetNotesBundle => {
    let existing = bundleMap.get(targetId)
    if (!existing) {
      existing = { targetItem: summary, voiceNotes: [] }
      bundleMap.set(targetId, existing)
    }
    return existing
  }

  const unattachedVoiceNotes: VoiceNoteAnalysis[] = []
  for (const voice of voiceNotes) {
    const linkedId = voice.relation === 'attached' ? voice.targetItemId : voice.inferredTargetItemId
    if (linkedId && voice.targetItem) {
      ensureBundle(linkedId, voice.targetItem).voiceNotes.push(voice)
    } else {
      unattachedVoiceNotes.push(voice)
    }
  }
  for (const inkGroup of inkGroups) {
    if (inkGroup.targetItemId && inkGroup.targetItem) {
      ensureBundle(inkGroup.targetItemId, inkGroup.targetItem).inkAnnotation = inkGroup
    }
  }

  const byTargetItem = [...bundleMap.values()]
  const matchedInkStrokes = inkGroups.reduce((sum, g) => sum + g.strokeCount, 0)
    + freehandInkGroups.reduce((sum, g) => sum + g.strokeCount, 0)

  return {
    voiceNotes,
    inkGroups,
    freehandInkGroups,
    byTargetItem,
    unattachedVoiceNotes,
    summary: {
      voiceNoteCount: voiceNotes.length,
      attachedVoiceCount: voiceNotes.filter((v) => v.relation === 'attached').length,
      inkStrokeCount: matchedInkStrokes,
      inkGroupCount: inkGroups.length + freehandInkGroups.length,
      annotatedItemCount: byTargetItem.length,
    },
  }
}
