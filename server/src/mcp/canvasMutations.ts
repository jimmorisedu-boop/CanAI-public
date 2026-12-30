import { randomUUID } from 'node:crypto'
import {
  assertValidSnapshot,
  boxesOverlap,
  computeArrangement,
  computeBounds,
  estimateTextBox,
  findNearestFreeOffset,
  finiteNumber,
  isRecord,
  itemAabb,
  placeNearOrFree,
  toObstacleBox,
  type ArrangeMode,
  type CanvasSnapshotShape,
  type ObstacleBox,
  type PlacementAdjustment,
} from './boardHelpers.js'
import { McpToolError } from './types.js'

export const ARRANGE_MODES = new Set<ArrangeMode>([
  'grid', 'row', 'column',
  'align-left', 'align-center-x', 'align-right',
  'align-top', 'align-center-y', 'align-bottom',
])

export interface PreparedMediaPayload {
  src: string
  mime: string
  kind: 'image' | 'video' | 'audio'
  naturalWidth?: number
  naturalHeight?: number
  duration?: number
}

export interface AddTextInput {
  id?: string
  text: unknown
  x?: unknown
  y?: unknown
  w?: unknown
  h?: unknown
  fontSize?: unknown
  name?: unknown
  mark?: unknown
  nearItemId?: unknown
  allowOverlap?: unknown
}

export function validateAddTextInput(input: AddTextInput): {
  text: string
  w: number
  h: number
  fontSize: number
  x?: number
  y?: number
  name: string
  mark?: number
  nearItemId?: string
  allowOverlap: boolean
} {
  if (typeof input.text !== 'string' || !input.text.trim()) {
    throw new McpToolError('text must be non-empty', 'INVALID_ARGS')
  }
  if (input.text.length > 50_000) {
    throw new McpToolError('text exceeds 50000 characters limit', 'INVALID_ARGS')
  }
  if (input.w !== undefined) {
    const rawW = finiteNumber(input.w)
    if (rawW === undefined || rawW <= 0 || rawW > 50_000) {
      throw new McpToolError('w must be between 0 and 50000', 'INVALID_ARGS')
    }
  }
  if (input.h !== undefined) {
    const rawH = finiteNumber(input.h)
    if (rawH === undefined || rawH <= 0 || rawH > 50_000) {
      throw new McpToolError('h must be between 0 and 50000', 'INVALID_ARGS')
    }
  }
  const x = finiteNumber(input.x)
  const y = finiteNumber(input.y)
  if ((x !== undefined) !== (y !== undefined)) {
    throw new McpToolError('Provide both x and y coordinates, or omit both', 'INVALID_ARGS')
  }
  const fontSize = Math.max(8, Math.min(200, finiteNumber(input.fontSize) ?? 15))
  const box = estimateTextBox(input.text, finiteNumber(input.w) ?? 280, fontSize)
  const w = finiteNumber(input.w) ? Math.max(40, Number(input.w)) : box.w
  const h = finiteNumber(input.h) ? Math.max(30, Number(input.h)) : box.h
  const markRaw = finiteNumber(input.mark)
  return {
    text: input.text,
    w,
    h,
    fontSize,
    x,
    y,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 200) : 'text',
    ...(markRaw !== undefined ? { mark: Math.max(1, Math.min(999, Math.round(markRaw))) } : {}),
    ...(typeof input.nearItemId === 'string' && input.nearItemId.trim() ? { nearItemId: input.nearItemId.trim() } : {}),
    allowOverlap: input.allowOverlap === true,
  }
}

export function mutateAddText(
  snap: CanvasSnapshotShape,
  input: AddTextInput,
): { item: Record<string, unknown>; adjustedPosition?: PlacementAdjustment } {
  const parsed = validateAddTextInput(input)
  const id = input.id?.trim() || randomUUID()
  const pos = placeNearOrFree([...snap.items, ...snap.pending], { width: parsed.w, height: parsed.h }, {
    x: parsed.x,
    y: parsed.y,
    nearItemId: parsed.nearItemId,
    allowOverlap: parsed.allowOverlap,
  })
  const created: Record<string, unknown> = {
    id,
    kind: 'text',
    x: pos.x,
    y: pos.y,
    w: parsed.w,
    h: parsed.h,
    text: parsed.text,
    fontSize: parsed.fontSize,
    name: parsed.name,
    ...(parsed.mark !== undefined ? { mark: parsed.mark } : {}),
  }
  snap.items.push(created)
  assertValidSnapshot(snap)
  return { item: created, ...(pos.adjusted ? { adjustedPosition: pos.adjusted } : {}) }
}

const SAFE_TARGET_ID_RE = /^[A-Za-z0-9_-]{1,160}$/u

function assertValidVoiceTranscript(value: unknown, label = 'voiceTranscript'): void {
  if (typeof value !== 'string') {
    throw new McpToolError(`${label} must be a string`, 'INVALID_ARGS')
  }
  if (value.length > 50_000) {
    throw new McpToolError(`${label} exceeds 50000 characters limit`, 'INVALID_ARGS')
  }
}

export interface AddMediaGeometryInput {
  id?: string
  x?: unknown
  y?: unknown
  w?: unknown
  h?: unknown
  name?: unknown
  mark?: unknown
  nearItemId?: unknown
  allowOverlap?: unknown
  isVoiceNote?: unknown
  voiceTranscript?: unknown
  targetItemId?: unknown
}

export function validateAddMediaGeometry(input: AddMediaGeometryInput): void {
  if (input.w !== undefined) {
    const rawW = finiteNumber(input.w)
    if (rawW === undefined || rawW <= 0 || rawW > 50_000) {
      throw new McpToolError('w must be between 0 and 50000', 'INVALID_ARGS')
    }
  }
  if (input.h !== undefined) {
    const rawH = finiteNumber(input.h)
    if (rawH === undefined || rawH <= 0 || rawH > 50_000) {
      throw new McpToolError('h must be between 0 and 50000', 'INVALID_ARGS')
    }
  }
  if ((finiteNumber(input.x) !== undefined) !== (finiteNumber(input.y) !== undefined)) {
    throw new McpToolError('Provide both x and y coordinates, or omit both', 'INVALID_ARGS')
  }
  if (input.isVoiceNote !== undefined && typeof input.isVoiceNote !== 'boolean') {
    throw new McpToolError('isVoiceNote must be a boolean', 'INVALID_ARGS')
  }
  if (input.voiceTranscript !== undefined) {
    assertValidVoiceTranscript(input.voiceTranscript)
  }
  if (input.targetItemId !== undefined) {
    if (typeof input.targetItemId !== 'string' || !input.targetItemId.trim()) {
      throw new McpToolError('targetItemId must be a non-empty string', 'INVALID_ARGS')
    }
    const trimmed = input.targetItemId.trim()
    if (!trimmed.startsWith('$') && !SAFE_TARGET_ID_RE.test(trimmed)) {
      throw new McpToolError('targetItemId contains invalid characters', 'INVALID_ARGS')
    }
  }
}

export function mutateAddPreparedMedia(
  snap: CanvasSnapshotShape,
  media: PreparedMediaPayload,
  input: AddMediaGeometryInput,
): { item: Record<string, unknown>; adjustedPosition?: PlacementAdjustment } {
  validateAddMediaGeometry(input)
  const isVoiceNote = media.kind === 'audio' && input.isVoiceNote === true
  const voiceTranscript = media.kind === 'audio' && typeof input.voiceTranscript === 'string' && input.voiceTranscript.trim()
    ? input.voiceTranscript.trim()
    : undefined
  const targetItemId = media.kind === 'audio' && typeof input.targetItemId === 'string' && input.targetItemId.trim()
    ? input.targetItemId.trim()
    : undefined
  if (targetItemId && !SAFE_TARGET_ID_RE.test(targetItemId)) {
    throw new McpToolError('targetItemId contains invalid characters', 'INVALID_ARGS')
  }

  const defaultW = media.kind === 'audio' ? (isVoiceNote ? 340 : 320) : 440
  const ratio = media.naturalWidth && media.naturalHeight && media.naturalWidth > 0
    ? media.naturalHeight / media.naturalWidth
    : (media.kind === 'audio' ? 96 / 320 : 1)
  const w = finiteNumber(input.w) ? Math.max(40, Number(input.w)) : defaultW
  const h = finiteNumber(input.h)
    ? Math.max(30, Number(input.h))
    : (media.kind === 'audio' ? (isVoiceNote ? (voiceTranscript ? 132 : 92) : 96) : Math.max(40, Math.round(w * ratio)))
  const id = input.id?.trim() || randomUUID()

  const pos = placeNearOrFree([...snap.items, ...snap.pending], { width: w, height: h }, {
    x: finiteNumber(input.x),
    y: finiteNumber(input.y),
    nearItemId: typeof input.nearItemId === 'string' && input.nearItemId.trim() ? input.nearItemId.trim() : undefined,
    allowOverlap: input.allowOverlap === true,
  })
  const defaultName = isVoiceNote ? 'Voice note' : media.kind
  const created: Record<string, unknown> = {
    id,
    kind: media.kind,
    x: pos.x,
    y: pos.y,
    w,
    h,
    src: media.src,
    mime: media.mime,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 200) : defaultName,
    ...(media.naturalWidth ? { naturalWidth: media.naturalWidth } : {}),
    ...(media.naturalHeight ? { naturalHeight: media.naturalHeight } : {}),
    ...(media.duration !== undefined ? { duration: media.duration } : {}),
    ...(isVoiceNote ? { isVoiceNote: true } : {}),
    ...(voiceTranscript ? { voiceTranscript } : {}),
    ...(targetItemId ? { targetItemId } : {}),
    ...(finiteNumber(input.mark) !== undefined ? { mark: Math.max(1, Math.min(999, Math.round(Number(input.mark)))) } : {}),
  }
  snap.items.push(created)
  assertValidSnapshot(snap)
  return { item: created, ...(pos.adjusted ? { adjustedPosition: pos.adjusted } : {}) }
}

export interface AddLinkPlacementInput {
  id?: string
  x?: unknown
  y?: unknown
  nearItemId?: unknown
  allowOverlap?: unknown
}

export function mutateAddPreparedLink(
  snap: CanvasSnapshotShape,
  linkPayload: Record<string, unknown>,
  input: AddLinkPlacementInput,
): { item: Record<string, unknown>; adjustedPosition?: PlacementAdjustment } {
  const id = input.id?.trim() || randomUUID()
  const w = 320
  const h = 240
  const pos = placeNearOrFree([...snap.items, ...snap.pending], { width: w, height: h }, {
    x: finiteNumber(input.x),
    y: finiteNumber(input.y),
    nearItemId: typeof input.nearItemId === 'string' && input.nearItemId.trim() ? input.nearItemId.trim() : undefined,
    allowOverlap: input.allowOverlap === true,
  })
  const created: Record<string, unknown> = { id, kind: 'link', x: pos.x, y: pos.y, w, h, link: linkPayload }
  snap.items.push(created)
  assertValidSnapshot(snap)
  return { item: created, ...(pos.adjusted ? { adjustedPosition: pos.adjusted } : {}) }
}

export interface UpdateItemsInput {
  updates: unknown
  allowOverlap?: unknown
}

export interface AdjustedItemPosition {
  itemId: string
  requested: { x: number; y: number }
  placed: { x: number; y: number }
  overlappedIds: string[]
}

export function validateUpdateItemsInput(input: UpdateItemsInput): Array<Record<string, unknown>> {
  if (!Array.isArray(input.updates) || input.updates.length === 0) {
    throw new McpToolError('updates array must be non-empty', 'INVALID_ARGS')
  }
  for (const rawPatch of input.updates as unknown[]) {
    if (!isRecord(rawPatch) || typeof rawPatch.itemId !== 'string' || !rawPatch.itemId.trim()) {
      throw new McpToolError('Each update entry must be an object with itemId', 'INVALID_ARGS')
    }
    if (rawPatch.w !== undefined) {
      const wVal = finiteNumber(rawPatch.w)
      if (wVal === undefined || wVal < 1 || wVal > 50_000) {
        throw new McpToolError('w must be between 1 and 50000', 'INVALID_ARGS')
      }
    }
    if (rawPatch.h !== undefined) {
      const hVal = finiteNumber(rawPatch.h)
      if (hVal === undefined || hVal < 1 || hVal > 50_000) {
        throw new McpToolError('h must be between 1 and 50000', 'INVALID_ARGS')
      }
    }
    if (rawPatch.fontSize !== undefined) {
      const fsVal = finiteNumber(rawPatch.fontSize)
      if (fsVal === undefined || fsVal <= 0 || fsVal > 200) {
        throw new McpToolError('fontSize must be between 1 and 200', 'INVALID_ARGS')
      }
    }
    if (typeof rawPatch.text === 'string' && rawPatch.text.length > 50_000) {
      throw new McpToolError('text exceeds 50000 characters limit', 'INVALID_ARGS')
    }
    if (rawPatch.isVoiceNote !== undefined && typeof rawPatch.isVoiceNote !== 'boolean') {
      throw new McpToolError('isVoiceNote must be a boolean', 'INVALID_ARGS')
    }
    if (rawPatch.voiceTranscript !== undefined && rawPatch.voiceTranscript !== null) {
      assertValidVoiceTranscript(rawPatch.voiceTranscript)
    }
    if (rawPatch.targetItemId !== undefined && rawPatch.targetItemId !== null) {
      if (typeof rawPatch.targetItemId !== 'string' || !rawPatch.targetItemId.trim()) {
        throw new McpToolError('targetItemId must be a non-empty string or null', 'INVALID_ARGS')
      }
      const trimmedTarget = rawPatch.targetItemId.trim()
      if (!trimmedTarget.startsWith('$') && !SAFE_TARGET_ID_RE.test(trimmedTarget)) {
        throw new McpToolError('targetItemId contains invalid characters', 'INVALID_ARGS')
      }
    }
  }
  return input.updates as Array<Record<string, unknown>>
}

export function mutateUpdateItems(
  snap: CanvasSnapshotShape,
  input: UpdateItemsInput,
): {
  updatedIds: string[]
  missingIds: string[]
  ignoredFields: Array<{ itemId: string; fields: string[] }>
  adjustedItems: AdjustedItemPosition[]
  changed: boolean
} {
  const patches = validateUpdateItemsInput(input)
  const allowOverlap = input.allowOverlap === true
  const updatedSet = new Set<string>()
  const missingSet = new Set<string>()
  const ignoredFields: Array<{ itemId: string; fields: string[] }> = []
  const adjustedItems: AdjustedItemPosition[] = []

  const byId = new Map(snap.items.map((item) => [String(item.id), item]))
  const beforeState = new Map(
    snap.items.map((item) => [
      String(item.id),
      {
        x: Number(item.x) || 0,
        y: Number(item.y) || 0,
        w: Number(item.w) || 0,
        h: Number(item.h) || 0,
        rotation: Number(item.rotation) || 0,
        box: itemAabb(item),
      },
    ]),
  )
  const beforeOverlapSigs = new Map<string, Set<string>>()
  if (!allowOverlap) {
    const allPreObstacles = [
      ...snap.items.map((item) => ({
        id: String(item.id),
        key: `item:${String(item.id)}`,
        box: beforeState.get(String(item.id))!.box,
      })),
      ...snap.pending.map((p, idx) => ({
        id: undefined as string | undefined,
        key: `pending:${typeof p.id === 'string' && p.id ? p.id : idx}`,
        box: itemAabb(p),
      })),
    ]
    for (const item of snap.items) {
      const id = String(item.id)
      const b = beforeState.get(id)!.box
      const keys = new Set<string>()
      for (const obs of allPreObstacles) {
        if (obs.id === id) continue
        if (boxesOverlap(b, obs.box)) keys.add(obs.key)
      }
      beforeOverlapSigs.set(id, keys)
    }
  }

  for (const rawPatch of patches) {
    const itemId = String(rawPatch.itemId)
    const target = byId.get(itemId)
    if (!target) {
      missingSet.add(itemId)
      continue
    }
    let applied = false
    const ignored: string[] = []
    const nextX = finiteNumber(rawPatch.x)
    if (nextX !== undefined && target.x !== nextX) { target.x = nextX; applied = true }
    const nextY = finiteNumber(rawPatch.y)
    if (nextY !== undefined && target.y !== nextY) { target.y = nextY; applied = true }
    const nextW = finiteNumber(rawPatch.w)
    if (nextW !== undefined && target.w !== nextW) { target.w = nextW; applied = true }
    const nextH = finiteNumber(rawPatch.h)
    if (nextH !== undefined && target.h !== nextH) { target.h = nextH; applied = true }
    const nextRot = finiteNumber(rawPatch.rotation)
    if (nextRot !== undefined && (target.rotation ?? 0) !== nextRot) { target.rotation = nextRot; applied = true }
    if (typeof rawPatch.text === 'string') {
      if (target.kind === 'text') {
        if (target.text !== rawPatch.text) { target.text = rawPatch.text; applied = true }
      } else {
        ignored.push('text')
      }
    }
    const nextFontSize = finiteNumber(rawPatch.fontSize)
    if (nextFontSize !== undefined) {
      if (target.kind === 'text') {
        const clamped = Math.max(8, Math.min(200, nextFontSize))
        if (target.fontSize !== clamped) { target.fontSize = clamped; applied = true }
      } else {
        ignored.push('fontSize')
      }
    }
    if (typeof rawPatch.name === 'string') {
      const clampedName = rawPatch.name.slice(0, 200)
      if (target.name !== clampedName) { target.name = clampedName; applied = true }
    }
    if (rawPatch.mark === null) {
      if (target.mark !== undefined) { delete target.mark; applied = true }
    } else {
      const nextMarkRaw = finiteNumber(rawPatch.mark)
      if (nextMarkRaw !== undefined) {
        const clampedMark = Math.max(1, Math.min(999, Math.round(nextMarkRaw)))
        if (target.mark !== clampedMark) { target.mark = clampedMark; applied = true }
      }
    }
    if (typeof rawPatch.muted === 'boolean') {
      if (target.kind === 'video' || target.kind === 'audio') {
        if (Boolean(target.muted) !== rawPatch.muted) { target.muted = rawPatch.muted; applied = true }
      } else {
        ignored.push('muted')
      }
    }
    if (typeof rawPatch.isVoiceNote === 'boolean') {
      if (target.kind === 'audio') {
        if (rawPatch.isVoiceNote) {
          if (target.isVoiceNote !== true) { target.isVoiceNote = true; applied = true }
        } else if ('isVoiceNote' in target) {
          delete target.isVoiceNote
          applied = true
        }
      } else {
        ignored.push('isVoiceNote')
      }
    }
    if (rawPatch.voiceTranscript === null) {
      if (target.kind === 'audio') {
        if ('voiceTranscript' in target) { delete target.voiceTranscript; applied = true }
        if ('voiceTranscriptStatus' in target) { delete target.voiceTranscriptStatus; applied = true }
      } else {
        ignored.push('voiceTranscript')
      }
    } else if (typeof rawPatch.voiceTranscript === 'string') {
      if (target.kind === 'audio') {
        const cleaned = rawPatch.voiceTranscript.trim()
        if (cleaned) {
          if (target.voiceTranscript !== cleaned) { target.voiceTranscript = cleaned; applied = true }
        } else if ('voiceTranscript' in target) {
          delete target.voiceTranscript
          applied = true
        }
        if ('voiceTranscriptStatus' in target) { delete target.voiceTranscriptStatus; applied = true }
      } else {
        ignored.push('voiceTranscript')
      }
    }
    if (rawPatch.targetItemId === null) {
      if (target.kind === 'audio') {
        if ('targetItemId' in target) { delete target.targetItemId; applied = true }
      } else {
        ignored.push('targetItemId')
      }
    } else if (typeof rawPatch.targetItemId === 'string') {
      if (target.kind === 'audio') {
        const nextTargetId = rawPatch.targetItemId.trim()
        if (!SAFE_TARGET_ID_RE.test(nextTargetId)) {
          throw new McpToolError('targetItemId contains invalid characters', 'INVALID_ARGS')
        }
        if (target.targetItemId !== nextTargetId) { target.targetItemId = nextTargetId; applied = true }
      } else {
        ignored.push('targetItemId')
      }
    }
    if (ignored.length > 0) {
      ignoredFields.push({ itemId, fields: ignored })
    }
    if (applied) updatedSet.add(itemId)
  }

  if (updatedSet.size === 0) {
    const missingIds = [...missingSet]
    if (missingIds.length > 0) {
      throw new McpToolError(`No matching items found: ${missingIds.join(', ')}`, 'ITEM_NOT_FOUND')
    }
    return {
      updatedIds: [],
      missingIds: [],
      ignoredFields,
      adjustedItems,
      changed: false,
    }
  }

  if (!allowOverlap) {
    const positionChangedIds = new Set<string>()
    const geometryOnlyChangedIds = new Set<string>()
    const requestedPos = new Map<string, { x: number; y: number }>()
    for (const id of updatedSet) {
      const target = byId.get(id)
      const prev = beforeState.get(id)
      if (!target || !prev) continue
      const nextX = Number(target.x) || 0
      const nextY = Number(target.y) || 0
      const nextW = Number(target.w) || 0
      const nextH = Number(target.h) || 0
      const nextRot = Number(target.rotation) || 0
      requestedPos.set(id, { x: nextX, y: nextY })
      if (nextX !== prev.x || nextY !== prev.y) {
        positionChangedIds.add(id)
      } else if (nextW !== prev.w || nextH !== prev.h || nextRot !== prev.rotation) {
        geometryOnlyChangedIds.add(id)
      }
    }

    const overlappedIdsByItem = new Map<string, Set<string>>()
    const recordOverlaps = (id: string, ids: readonly string[]) => {
      if (ids.length === 0) return
      let set = overlappedIdsByItem.get(id)
      if (!set) {
        set = new Set<string>()
        overlappedIdsByItem.set(id, set)
      }
      for (const oid of ids) set.add(oid)
    }

    if (positionChangedIds.size > 0) {
      const movedItems = snap.items.filter((item) => positionChangedIds.has(String(item.id)))
      const staticObstacles: ObstacleBox[] = [
        ...snap.items.filter((item) => !positionChangedIds.has(String(item.id))).map(toObstacleBox),
        ...snap.pending.map(toObstacleBox),
      ]
      const groupShift = findNearestFreeOffset(
        movedItems.map((item) => itemAabb(item)),
        staticObstacles,
        { gap: 40, checkIndividual: true },
      )
      if (groupShift.shifted) {
        for (const item of movedItems) {
          item.x = (Number(item.x) || 0) + groupShift.dx
          item.y = (Number(item.y) || 0) + groupShift.dy
          recordOverlaps(String(item.id), groupShift.overlappedIds)
        }
      }
      const placed: ObstacleBox[] = [...staticObstacles]
      for (const item of movedItems) {
        const id = String(item.id)
        const stepShift = findNearestFreeOffset([itemAabb(item)], placed, { gap: 40 })
        if (stepShift.shifted) {
          item.x = (Number(item.x) || 0) + stepShift.dx
          item.y = (Number(item.y) || 0) + stepShift.dy
          recordOverlaps(id, stepShift.overlappedIds)
        }
        placed.push(toObstacleBox(item))
      }
    }

    for (const id of geometryOnlyChangedIds) {
      const item = byId.get(id)
      if (!item) continue
      const preKeys = beforeOverlapSigs.get(id) ?? new Set<string>()
      const otherEntries = [
        ...snap.items
          .filter((other) => String(other.id) !== id)
          .map((other) => ({ key: `item:${String(other.id)}`, box: toObstacleBox(other) })),
        ...snap.pending.map((p, idx) => ({
          key: `pending:${typeof p.id === 'string' && p.id ? p.id : idx}`,
          box: toObstacleBox(p),
        })),
      ]
      const curBox = itemAabb(item)
      const hasNewOverlap = otherEntries.some((entry) => !preKeys.has(entry.key) && boxesOverlap(curBox, entry.box))
      if (!hasNewOverlap) continue
      const shift = findNearestFreeOffset(
        [curBox],
        otherEntries.map((entry) => entry.box),
        { gap: 40 },
      )
      if (shift.shifted) {
        item.x = (Number(item.x) || 0) + shift.dx
        item.y = (Number(item.y) || 0) + shift.dy
        recordOverlaps(id, shift.overlappedIds)
      }
    }

    for (const id of updatedSet) {
      const req = requestedPos.get(id)
      const item = byId.get(id)
      if (!req || !item) continue
      const finalX = Number(item.x) || 0
      const finalY = Number(item.y) || 0
      if (finalX !== req.x || finalY !== req.y) {
        adjustedItems.push({
          itemId: id,
          requested: req,
          placed: { x: finalX, y: finalY },
          overlappedIds: [...(overlappedIdsByItem.get(id) ?? [])],
        })
      }
    }
  }

  assertValidSnapshot(snap)
  return {
    updatedIds: [...updatedSet],
    missingIds: [...missingSet],
    ignoredFields,
    adjustedItems,
    changed: true,
  }
}

export function mutateDeleteItems(
  snap: CanvasSnapshotShape,
  input: { itemIds: unknown; mode?: unknown },
): { removedIds: string[]; activeImportIds: string[]; mode: 'archive' | 'delete'; nonArchivableDeletedIds?: string[] } {
  const itemIds = Array.isArray(input.itemIds) ? input.itemIds.filter((id): id is string => typeof id === 'string') : []
  if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty', 'INVALID_ARGS')
  const mode: 'archive' | 'delete' = input.mode === 'delete' ? 'delete' : 'archive'
  const targetSet = new Set(itemIds)
  const removedIds: string[] = []
  const activeImportIds: string[] = []
  const nonArchivableDeletedIds: string[] = []

  const nextItems: Array<Record<string, unknown>> = []
  for (const item of snap.items) {
    const id = String(item.id)
    if (!targetSet.has(id)) {
      nextItems.push(item)
      continue
    }
    removedIds.push(id)
    if (item.kind === 'link' && isRecord(item.link) && typeof item.link.activeImportId === 'string') {
      activeImportIds.push(item.link.activeImportId)
    }
    if (mode === 'archive') {
      if (item.kind === 'ink' || item.isVoiceNote === true) {
        nonArchivableDeletedIds.push(id)
      } else {
        snap.archive = [
          ...snap.archive.filter((entry) => entry.id !== id),
          { ...item, archivedAt: Date.now() },
        ]
      }
    }
  }
  if (removedIds.length === 0) {
    throw new McpToolError('No matching items found to remove', 'ITEM_NOT_FOUND')
  }
  snap.items = nextItems
  assertValidSnapshot(snap)
  return {
    removedIds,
    activeImportIds,
    mode,
    ...(nonArchivableDeletedIds.length > 0 ? { nonArchivableDeletedIds } : {}),
  }
}

export function mutateRestoreArchived(
  snap: CanvasSnapshotShape,
  input: { itemIds: unknown; allowOverlap?: unknown },
): { restoredIds: string[]; adjustedItems: AdjustedItemPosition[] } {
  const itemIds = Array.isArray(input.itemIds) ? input.itemIds.filter((id): id is string => typeof id === 'string') : []
  if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty', 'INVALID_ARGS')
  const targetSet = new Set(itemIds)
  const restoredIds: string[] = []
  const adjustedItems: AdjustedItemPosition[] = []

  const occupied: ObstacleBox[] = [
    ...snap.items.filter((item) => !targetSet.has(String(item.id))).map(toObstacleBox),
    ...snap.pending.map(toObstacleBox),
  ]
  const nextArchive: Array<Record<string, unknown>> = []
  for (const entry of snap.archive) {
    const id = String(entry.id)
    if (!targetSet.has(id)) {
      nextArchive.push(entry)
      continue
    }
    const restored = { ...entry }
    delete restored.archivedAt
    if (input.allowOverlap !== true) {
      const reqX = Number(restored.x) || 0
      const reqY = Number(restored.y) || 0
      const shift = findNearestFreeOffset([itemAabb(restored)], occupied, { gap: 40 })
      if (shift.shifted) {
        const placedX = reqX + shift.dx
        const placedY = reqY + shift.dy
        restored.x = placedX
        restored.y = placedY
        adjustedItems.push({
          itemId: id,
          requested: { x: reqX, y: reqY },
          placed: { x: placedX, y: placedY },
          overlappedIds: shift.overlappedIds,
        })
      }
    }
    occupied.push(toObstacleBox(restored))
    snap.items = [...snap.items.filter((item) => item.id !== id), restored]
    restoredIds.push(id)
  }
  if (restoredIds.length === 0) {
    throw new McpToolError('No matching archived items found to restore', 'ITEM_NOT_FOUND')
  }
  snap.archive = nextArchive
  assertValidSnapshot(snap)
  return { restoredIds, adjustedItems }
}

export function mutateDuplicateItems(
  snap: CanvasSnapshotShape,
  input: { itemIds: unknown; offsetX?: unknown; offsetY?: unknown; allowOverlap?: unknown; strict?: boolean },
): {
  created: Array<Record<string, unknown>>
  adjustedOffset?: {
    dx: number
    dy: number
    requestedOffset: { dx: number; dy: number }
    overlappedIds: string[]
  }
} {
  const itemIds = Array.isArray(input.itemIds) ? input.itemIds.filter((id): id is string => typeof id === 'string') : []
  const uniqueItemIds = [...new Set(itemIds)]
  if (uniqueItemIds.length === 0) throw new McpToolError('itemIds must be non-empty', 'INVALID_ARGS')
  if (input.strict && uniqueItemIds.length !== itemIds.length) {
    throw new McpToolError('duplicate_items itemIds must not contain duplicates when refs are provided', 'INVALID_ARGS')
  }
  const hasExplicitOffset = finiteNumber(input.offsetX) !== undefined || finiteNumber(input.offsetY) !== undefined
  const requestedOffsetX = finiteNumber(input.offsetX) ?? 0
  const requestedOffsetY = finiteNumber(input.offsetY) ?? 0

  const byId = new Map(snap.items.map((item) => [String(item.id), item]))
  const sources: Array<Record<string, unknown>> = []
  for (const id of uniqueItemIds) {
    const src = byId.get(id)
    if (src) {
      sources.push(src)
    } else if (input.strict) {
      throw new McpToolError(`Item "${id}" not found to duplicate`, 'ITEM_NOT_FOUND')
    }
  }
  if (sources.length === 0) {
    throw new McpToolError('No matching items found to duplicate', 'ITEM_NOT_FOUND')
  }
  const sourceBounds = computeBounds(sources)!
  const dx = hasExplicitOffset ? requestedOffsetX : Math.round(sourceBounds.w + 40)
  const dy = hasExplicitOffset ? requestedOffsetY : 0
  const copies: Array<Record<string, unknown>> = []
  for (const src of sources) {
    const copy: Record<string, unknown> = {
      ...structuredClone(src),
      id: randomUUID(),
      x: (Number(src.x) || 0) + dx,
      y: (Number(src.y) || 0) + dy,
    }
    delete copy.externalEditSessionId
    delete copy.sourceJobId
    delete copy.sourceLaunch
    delete copy.portraitApproval
    delete copy.workspaceTextFile
    delete copy.workspaceImageFile
    if (isRecord(copy.link)) {
      delete copy.link.activeImportId
      delete copy.link.downloadedItemIds
    }
    copies.push(copy)
  }
  let adjustedOffset: {
    dx: number
    dy: number
    requestedOffset: { dx: number; dy: number }
    overlappedIds: string[]
  } | undefined
  if (input.allowOverlap !== true) {
    const obstacles = [...snap.items, ...snap.pending].map(toObstacleBox)
    const shift = findNearestFreeOffset(
      copies.map((c) => itemAabb(c)),
      obstacles,
      { gap: 40, checkIndividual: true },
    )
    if (shift.shifted) {
      for (const copy of copies) {
        copy.x = (Number(copy.x) || 0) + shift.dx
        copy.y = (Number(copy.y) || 0) + shift.dy
      }
      adjustedOffset = {
        dx: dx + shift.dx,
        dy: dy + shift.dy,
        requestedOffset: { dx, dy },
        overlappedIds: shift.overlappedIds,
      }
    }
  }
  snap.items.push(...copies)
  assertValidSnapshot(snap)
  return { created: copies, ...(adjustedOffset ? { adjustedOffset } : {}) }
}

export function mutateArrangeItems(
  snap: CanvasSnapshotShape,
  input: {
    itemIds?: unknown
    mode: unknown
    columns?: unknown
    gap?: unknown
    anchorX?: unknown
    anchorY?: unknown
    allowOverlap?: unknown
  },
): {
  mode: ArrangeMode
  arranged: Array<{ id: string; x: number; y: number }>
  changed: boolean
  adjustedOffset?: { dx: number; dy: number; overlappedIds: string[] }
} {
  const mode = input.mode as ArrangeMode
  if (!ARRANGE_MODES.has(mode)) throw new McpToolError('Invalid arrange mode', 'INVALID_ARGS')
  const requestedIds = Array.isArray(input.itemIds)
    ? input.itemIds.filter((id): id is string => typeof id === 'string')
    : null
  const byId = new Map(snap.items.map((item) => [String(item.id), item]))
  let targets: Array<Record<string, unknown>>
  if (requestedIds && requestedIds.length > 0) {
    const seenIds = new Set<string>()
    targets = []
    for (const reqId of requestedIds) {
      if (seenIds.has(reqId)) continue
      const found = byId.get(reqId)
      if (found) {
        seenIds.add(reqId)
        targets.push(found)
      }
    }
  } else {
    targets = snap.items
  }
  if (targets.length === 0) {
    throw new McpToolError('No matching items found to arrange', 'ITEM_NOT_FOUND')
  }
  const gapArg = finiteNumber(input.gap)
  let arranged = computeArrangement(targets, mode, {
    columns: finiteNumber(input.columns),
    gap: gapArg,
    anchorX: finiteNumber(input.anchorX),
    anchorY: finiteNumber(input.anchorY),
  })
  let adjustedOffset: { dx: number; dy: number; overlappedIds: string[] } | undefined
  if (input.allowOverlap !== true) {
    const targetIdSet = new Set(targets.map((t) => String(t.id)))
    const obstacles = [
      ...snap.items.filter((i) => !targetIdSet.has(String(i.id))).map(toObstacleBox),
      ...snap.pending.map(toObstacleBox),
    ]
    if (obstacles.length > 0) {
      const arrangedAabbs = arranged.map((entry) => {
        const src = byId.get(entry.id)!
        return itemAabb({ ...src, x: entry.x, y: entry.y })
      })
      const isAlign = mode.startsWith('align-')
      const avoidGap = isAlign ? 40 : Math.max(gapArg ?? 32, 40)
      const shift = findNearestFreeOffset(arrangedAabbs, obstacles, {
        gap: avoidGap,
        checkIndividual: isAlign,
      })
      if (shift.shifted) {
        arranged = arranged.map((entry) => ({
          id: entry.id,
          x: entry.x + shift.dx,
          y: entry.y + shift.dy,
        }))
        adjustedOffset = {
          dx: shift.dx,
          dy: shift.dy,
          overlappedIds: shift.overlappedIds,
        }
      }
    }
  }
  const patchById = new Map(arranged.map((entry) => [entry.id, entry]))
  let changed = false
  for (const item of snap.items) {
    const patch = patchById.get(String(item.id))
    if (patch && (item.x !== patch.x || item.y !== patch.y)) {
      item.x = patch.x
      item.y = patch.y
      changed = true
    }
  }
  if (changed) assertValidSnapshot(snap)
  return { mode, arranged, changed, ...(adjustedOffset ? { adjustedOffset } : {}) }
}

export function mutateReorderItems(
  snap: CanvasSnapshotShape,
  input: { itemIds: unknown; position: unknown },
): { position: 'front' | 'back' | 'forward' | 'backward'; orderedIds: string[]; changed: boolean } {
  const itemIds = Array.isArray(input.itemIds) ? input.itemIds.filter((id): id is string => typeof id === 'string') : []
  if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty', 'INVALID_ARGS')
  const pos = input.position
  if (pos !== 'front' && pos !== 'back' && pos !== 'forward' && pos !== 'backward') {
    throw new McpToolError('position must be front, back, forward, or backward', 'INVALID_ARGS')
  }
  const targetSet = new Set(itemIds)
  const items = [...snap.items]
  const beforeOrder = items.map((item) => String(item.id))
  if (pos === 'front') {
    const rest = items.filter((i) => !targetSet.has(String(i.id)))
    const sel = items.filter((i) => targetSet.has(String(i.id)))
    snap.items = [...rest, ...sel]
  } else if (pos === 'back') {
    const sel = items.filter((i) => targetSet.has(String(i.id)))
    const rest = items.filter((i) => !targetSet.has(String(i.id)))
    snap.items = [...sel, ...rest]
  } else if (pos === 'forward') {
    for (let i = items.length - 2; i >= 0; i--) {
      if (targetSet.has(String(items[i]!.id)) && !targetSet.has(String(items[i + 1]!.id))) {
        ;[items[i], items[i + 1]] = [items[i + 1]!, items[i]!]
      }
    }
    snap.items = items
  } else {
    for (let i = 1; i < items.length; i++) {
      if (targetSet.has(String(items[i]!.id)) && !targetSet.has(String(items[i - 1]!.id))) {
        ;[items[i - 1], items[i]] = [items[i]!, items[i - 1]!]
      }
    }
    snap.items = items
  }
  const nextOrder = snap.items.map((item) => String(item.id))
  if (nextOrder.length === beforeOrder.length && nextOrder.every((id, idx) => id === beforeOrder[idx])) {
    return { position: pos, orderedIds: beforeOrder, changed: false }
  }
  assertValidSnapshot(snap)
  return { position: pos, orderedIds: nextOrder, changed: true }
}

export function validateManagePinsInput(input: { action: unknown; slot: unknown; itemId?: unknown }): {
  action: 'pin' | 'unpin'
  slot: number
  itemId: string
} {
  const action = input.action
  const slot = finiteNumber(input.slot)
  if (slot === undefined || !Number.isInteger(slot) || slot < 0 || slot > 7) {
    throw new McpToolError('slot must be an integer 0..7', 'INVALID_ARGS')
  }
  if (action !== 'pin' && action !== 'unpin') {
    throw new McpToolError('action must be pin or unpin', 'INVALID_ARGS')
  }
  const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : ''
  return { action, slot, itemId }
}

export function mutateManagePins(
  snap: CanvasSnapshotShape,
  input: { action: unknown; slot: unknown; itemId?: unknown },
): { assets: Array<Record<string, unknown>>; changed: boolean } {
  const { action, slot, itemId } = validateManagePinsInput(input)
  if (action === 'unpin') {
    if (!snap.assets.some((a) => a.slot === slot)) {
      return { assets: snap.assets, changed: false }
    }
    snap.assets = snap.assets.filter((a) => a.slot !== slot)
    assertValidSnapshot(snap)
    return { assets: snap.assets, changed: true }
  }
  const source = snap.items.find((i) => i.id === itemId)
  if (!source) throw new McpToolError(`Item "${itemId}" not found on board`, 'ITEM_NOT_FOUND')
  if (source.kind === 'link' || source.kind === 'ink') {
    throw new McpToolError(
      `${source.kind === 'link' ? 'Link cards' : 'Ink strokes'} cannot be pinned to asset shelf`,
      'INVALID_ARGS',
    )
  }
  const pinned: Record<string, unknown> = {
    slot,
    kind: source.kind,
    ...(typeof source.src === 'string' ? { src: source.src } : {}),
    ...(typeof source.mime === 'string' ? { mime: source.mime } : {}),
    ...(typeof source.text === 'string' ? { text: source.text } : {}),
    ...(typeof source.name === 'string' ? { name: source.name } : {}),
    ...(finiteNumber(source.w) ? { width: Number(source.w) } : {}),
    ...(finiteNumber(source.h) ? { height: Number(source.h) } : {}),
  }
  snap.assets = [...snap.assets.filter((a) => a.slot !== slot), pinned]
  assertValidSnapshot(snap)
  return { assets: snap.assets, changed: true }
}
