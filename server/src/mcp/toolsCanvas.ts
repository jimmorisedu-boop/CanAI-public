import { randomUUID } from 'node:crypto'
import { scheduleMediaSort } from '../mediaSort.js'
import { cutVideo, detectShots, extractAudio, muxAudio, probeVideoTimeline } from '../mediaOps.js'
import { loadProjectSnapshot, mutateProjectSnapshot } from '../projects.js'
import { assertPublicLinkUrlSyntax } from '../safeRemote.js'
import {
  assertValidSnapshot,
  boxesOverlap,
  computeArrangement,
  computeBounds,
  estimateTextBox,
  findNearestFreeOffset,
  finiteNumber,
  ingestMediaToStorage,
  isRecord,
  itemAabb,
  normalizeSnapshot,
  placeNearOrFree,
  resolveBoard,
  toObstacleBox,
  unlinkMediaUrls,
  type ArrangeMode,
  type ObstacleBox,
  type PlacementAdjustment,
} from './boardHelpers.js'
import { jsonTextResult, McpToolError, type RegisteredMcpTool } from './types.js'

const ARRANGE_MODES = new Set<ArrangeMode>([
  'grid', 'row', 'column',
  'align-left', 'align-center-x', 'align-right',
  'align-top', 'align-center-y', 'align-bottom',
])

function derivedItemName(rawName: unknown, suffix: string): string {
  const base = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'clip'
  const maxBase = Math.max(1, 200 - suffix.length)
  return `${base.slice(0, maxBase)}${suffix}`.slice(0, 200)
}

export const canvasTools: RegisteredMcpTool[] = [
  {
    definition: {
      name: 'canvas_add_text',
      title: 'Add Text Card',
      description: 'Add a text card onto a CanAI canvas board. Automatically chooses a free spot if x/y are omitted, or shifts to the nearest free spot if occupied unless allowOverlap=true.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          text: { type: 'string' },
          x: { type: 'number', description: 'Optional preferred world X. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          y: { type: 'number', description: 'Optional preferred world Y. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          w: { type: 'number' },
          h: { type: 'number' },
          fontSize: { type: 'number' },
          name: { type: 'string' },
          mark: { type: 'number' },
          nearItemId: { type: 'string', description: 'Optional existing item ID to place this card next to.' },
          allowOverlap: { type: 'boolean', description: 'Allow placing on top of existing items or pending placeholders (default false).' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      if (typeof args.text !== 'string' || !args.text.trim()) throw new McpToolError('text must be non-empty')
      if (args.text.length > 50_000) throw new McpToolError('text exceeds 50000 characters limit')
      if (args.w !== undefined) {
        const rawW = finiteNumber(args.w)
        if (rawW === undefined || rawW <= 0 || rawW > 50_000) throw new McpToolError('w must be between 0 and 50000')
      }
      if (args.h !== undefined) {
        const rawH = finiteNumber(args.h)
        if (rawH === undefined || rawH <= 0 || rawH > 50_000) throw new McpToolError('h must be between 0 and 50000')
      }
      const board = await resolveBoard(args.boardId)
      const fontSize = Math.max(8, Math.min(200, finiteNumber(args.fontSize) ?? 15))
      const box = estimateTextBox(args.text, finiteNumber(args.w) ?? 280, fontSize)
      const w = finiteNumber(args.w) ? Math.max(40, Number(args.w)) : box.w
      const h = finiteNumber(args.h) ? Math.max(30, Number(args.h)) : box.h
      const id = randomUUID()
      let created: Record<string, unknown> | null = null
      let adjustedPosition: PlacementAdjustment | undefined

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        created = null
        adjustedPosition = undefined
        const snap = normalizeSnapshot(raw)
        const pos = placeNearOrFree([...snap.items, ...snap.pending], { width: w, height: h }, {
          x: finiteNumber(args.x),
          y: finiteNumber(args.y),
          nearItemId: typeof args.nearItemId === 'string' ? args.nearItemId : undefined,
          allowOverlap: args.allowOverlap === true,
        })
        adjustedPosition = pos.adjusted
        created = {
          id,
          kind: 'text',
          x: pos.x,
          y: pos.y,
          w,
          h,
          text: args.text,
          fontSize,
          name: typeof args.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 200) : 'text',
          ...(finiteNumber(args.mark) !== undefined ? { mark: Math.max(1, Math.min(999, Math.round(Number(args.mark)))) } : {}),
        }
        snap.items.push(created)
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')

      if (outcome !== 'saved' || !created) throw new McpToolError('Could not save text card to board')
      return jsonTextResult({ boardId: board.projectId, item: created, ...(adjustedPosition ? { adjustedPosition } : {}) })
    },
  },
  {
    definition: {
      name: 'canvas_add_media',
      title: 'Add Media to Canvas',
      description: 'Import an image, video, or audio file from a local filePath, HTTPS url, base64/dataUrl, or existing /media/... path onto the canvas. Automatically chooses a free spot or avoids overlaps unless allowOverlap=true.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          filePath: { type: 'string', description: 'Absolute path to local image/video/audio file.' },
          url: { type: 'string', description: 'Direct HTTPS URL to download safely into CanAI media storage.' },
          base64: { type: 'string', description: 'Base64 payload or data URL up to 2.8 MB decoded (~3.7 MB base64; prefer filePath or url for larger files; SVG rejected).' },
          mimeType: { type: 'string', description: 'Required when passing raw base64 without data: prefix.' },
          mediaSrc: { type: 'string', description: 'Existing /media/... path already in CanAI.' },
          x: { type: 'number', description: 'Optional preferred world X. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          y: { type: 'number', description: 'Optional preferred world Y. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          w: { type: 'number' },
          h: { type: 'number' },
          name: { type: 'string' },
          mark: { type: 'number' },
          nearItemId: { type: 'string' },
          allowOverlap: { type: 'boolean', description: 'Allow placing on top of existing items or pending placeholders (default false).' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      if (args.w !== undefined) {
        const rawW = finiteNumber(args.w)
        if (rawW === undefined || rawW <= 0 || rawW > 50_000) throw new McpToolError('w must be between 0 and 50000')
      }
      if (args.h !== undefined) {
        const rawH = finiteNumber(args.h)
        if (rawH === undefined || rawH <= 0 || rawH > 50_000) throw new McpToolError('h must be between 0 and 50000')
      }
      if ((finiteNumber(args.x) !== undefined) !== (finiteNumber(args.y) !== undefined)) {
        throw new McpToolError('Provide both x and y coordinates, or omit both')
      }
      const board = await resolveBoard(args.boardId)
      const media = await ingestMediaToStorage({
        filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
        url: typeof args.url === 'string' ? args.url : undefined,
        base64: typeof args.base64 === 'string' ? args.base64 : undefined,
        mimeType: typeof args.mimeType === 'string' ? args.mimeType : undefined,
        mediaSrc: typeof args.mediaSrc === 'string' ? args.mediaSrc : undefined,
      })

      const defaultW = media.kind === 'audio' ? 320 : 440
      const ratio = media.naturalWidth && media.naturalHeight && media.naturalWidth > 0
        ? media.naturalHeight / media.naturalWidth
        : (media.kind === 'audio' ? 96 / 320 : 1)
      const w = finiteNumber(args.w) ? Math.max(40, Number(args.w)) : defaultW
      const h = finiteNumber(args.h)
        ? Math.max(30, Number(args.h))
        : (media.kind === 'audio' ? 96 : Math.max(40, Math.round(w * ratio)))

      const id = randomUUID()
      let created: Record<string, unknown> | null = null
      let adjustedPosition: PlacementAdjustment | undefined
      let outcome: Awaited<ReturnType<typeof mutateProjectSnapshot>>
      try {
        outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
          created = null
          adjustedPosition = undefined
          const snap = normalizeSnapshot(raw)
          const pos = placeNearOrFree([...snap.items, ...snap.pending], { width: w, height: h }, {
            x: finiteNumber(args.x),
            y: finiteNumber(args.y),
            nearItemId: typeof args.nearItemId === 'string' ? args.nearItemId : undefined,
            allowOverlap: args.allowOverlap === true,
          })
          adjustedPosition = pos.adjusted
          created = {
            id,
            kind: media.kind,
            x: pos.x,
            y: pos.y,
            w,
            h,
            src: media.src,
            mime: media.mime,
            name: typeof args.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 200) : media.kind,
            ...(media.naturalWidth ? { naturalWidth: media.naturalWidth } : {}),
            ...(media.naturalHeight ? { naturalHeight: media.naturalHeight } : {}),
            ...(media.duration !== undefined ? { duration: media.duration } : {}),
            ...(finiteNumber(args.mark) !== undefined ? { mark: Math.max(1, Math.min(999, Math.round(Number(args.mark)))) } : {}),
          }
          snap.items.push(created)
          assertValidSnapshot(snap)
          return snap
        }, 'mcp')
      } catch (error) {
        if (media.createdOnDisk) await unlinkMediaUrls([media.src])
        throw error
      }

      if (outcome !== 'saved' || !created) {
        if (media.createdOnDisk) await unlinkMediaUrls([media.src])
        throw new McpToolError('Could not place media onto board')
      }
      scheduleMediaSort()
      return jsonTextResult({ boardId: board.projectId, item: created, ...(adjustedPosition ? { adjustedPosition } : {}) })
    },
  },
  {
    definition: {
      name: 'canvas_add_link',
      title: 'Add Link Card',
      description: 'Create a link card for an HTTP/HTTPS URL on the canvas, optionally fetching metadata preview. Automatically chooses a free spot or avoids overlaps unless allowOverlap=true.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          url: { type: 'string' },
          x: { type: 'number', description: 'Optional preferred world X. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          y: { type: 'number', description: 'Optional preferred world Y. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          nearItemId: { type: 'string' },
          resolvePreview: { type: 'boolean', description: 'Resolve link metadata/thumbnail via CanAI previewer (default true).' },
          allowOverlap: { type: 'boolean', description: 'Allow placing on top of existing items or pending placeholders (default false).' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
    handler: async (args, ctx) => {
      if (typeof args.url !== 'string' || !args.url.trim()) throw new McpToolError('url is required')
      let parsed: URL
      try {
        parsed = new URL(args.url.trim())
      } catch {
        throw new McpToolError('Invalid URL')
      }
      try {
        assertPublicLinkUrlSyntax(parsed)
      } catch (error) {
        throw new McpToolError(error instanceof Error ? error.message : 'Only public http/https URLs without embedded credentials are allowed')
      }
      if ((finiteNumber(args.x) !== undefined) !== (finiteNumber(args.y) !== undefined)) {
        throw new McpToolError('Provide both x and y coordinates, or omit both')
      }
      const board = await resolveBoard(args.boardId)
      let linkPayload: Record<string, unknown> = {
        url: parsed.toString(),
        normalizedUrl: parsed.toString(),
        provider: 'direct',
        sourceLabel: parsed.hostname.slice(0, 100),
        title: parsed.hostname.slice(0, 500),
        state: 'ready',
        entries: [],
      }
      if (args.resolvePreview !== false && ctx.mediaImportManager) {
        try {
          const preview = await ctx.mediaImportManager.preview(parsed.toString())
          linkPayload = { url: parsed.toString(), ...preview, state: 'ready' }
        } catch (error) {
          linkPayload = {
            ...linkPayload,
            state: 'error',
            error: error instanceof Error ? error.message.slice(0, 1000) : 'Preview unavailable',
          }
        }
      }
      const id = randomUUID()
      const w = 320
      const h = 240
      let created: Record<string, unknown> | null = null
      let adjustedPosition: PlacementAdjustment | undefined
      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        created = null
        adjustedPosition = undefined
        const snap = normalizeSnapshot(raw)
        const pos = placeNearOrFree([...snap.items, ...snap.pending], { width: w, height: h }, {
          x: finiteNumber(args.x),
          y: finiteNumber(args.y),
          nearItemId: typeof args.nearItemId === 'string' ? args.nearItemId : undefined,
          allowOverlap: args.allowOverlap === true,
        })
        adjustedPosition = pos.adjusted
        created = { id, kind: 'link', x: pos.x, y: pos.y, w, h, link: linkPayload }
        snap.items.push(created)
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')
      if (outcome !== 'saved' || !created) throw new McpToolError('Could not save link card to board')
      return jsonTextResult({ boardId: board.projectId, item: created, ...(adjustedPosition ? { adjustedPosition } : {}) })
    },
  },
  {
    definition: {
      name: 'canvas_update_items',
      title: 'Batch Update Canvas Items',
      description: 'Atomically update position, dimensions, rotation, text, fontSize, name, mark, or muted on one or more canvas items. Automatically avoids overlapping unrelated items or pending placeholders when moving or expanding items unless allowOverlap=true.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          updates: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                itemId: { type: 'string' },
                x: { type: 'number' },
                y: { type: 'number' },
                w: { type: 'number' },
                h: { type: 'number' },
                rotation: { type: 'number' },
                text: { type: 'string' },
                fontSize: { type: 'number' },
                name: { type: 'string' },
                mark: { type: ['number', 'null'] },
                muted: { type: 'boolean' },
              },
              required: ['itemId'],
              additionalProperties: false,
            },
          },
          allowOverlap: { type: 'boolean', description: 'Allow moved or resized items to overlap other items or pending placeholders (default false).' },
        },
        required: ['updates'],
        additionalProperties: false,
      },
      annotations: { idempotentHint: true },
    },
    handler: async (args) => {
      if (!Array.isArray(args.updates) || args.updates.length === 0) throw new McpToolError('updates array must be non-empty')
      for (const rawPatch of args.updates as unknown[]) {
        if (!isRecord(rawPatch)) continue
        if (rawPatch.w !== undefined) {
          const wVal = finiteNumber(rawPatch.w)
          if (wVal === undefined || wVal < 1 || wVal > 50_000) throw new McpToolError('w must be between 1 and 50000')
        }
        if (rawPatch.h !== undefined) {
          const hVal = finiteNumber(rawPatch.h)
          if (hVal === undefined || hVal < 1 || hVal > 50_000) throw new McpToolError('h must be between 1 and 50000')
        }
        if (rawPatch.fontSize !== undefined) {
          const fsVal = finiteNumber(rawPatch.fontSize)
          if (fsVal === undefined || fsVal <= 0 || fsVal > 200) throw new McpToolError('fontSize must be between 1 and 200')
        }
        if (typeof rawPatch.text === 'string' && rawPatch.text.length > 50_000) {
          throw new McpToolError('text exceeds 50000 characters limit')
        }
      }
      const board = await resolveBoard(args.boardId)
      const updatedSet = new Set<string>()
      const missingSet = new Set<string>()
      const ignoredFields: Array<{ itemId: string; fields: string[] }> = []
      const adjustedItems: Array<{
        itemId: string
        requested: { x: number; y: number }
        placed: { x: number; y: number }
        overlappedIds: string[]
      }> = []

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        updatedSet.clear()
        missingSet.clear()
        ignoredFields.length = 0
        adjustedItems.length = 0
        const snap = normalizeSnapshot(raw)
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
        if (args.allowOverlap !== true) {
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

        for (const rawPatch of args.updates as unknown[]) {
          if (!isRecord(rawPatch) || typeof rawPatch.itemId !== 'string') continue
          const target = byId.get(rawPatch.itemId)
          if (!target) {
            missingSet.add(rawPatch.itemId)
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
          if (ignored.length > 0) {
            ignoredFields.push({ itemId: rawPatch.itemId, fields: ignored })
          }
          if (applied) updatedSet.add(rawPatch.itemId)
        }
        if (updatedSet.size === 0) return null

        if (args.allowOverlap !== true) {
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
        return snap
      }, 'mcp')

      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`)
      const updatedIds = [...updatedSet]
      const missingIds = [...missingSet]
      if (updatedIds.length === 0 && missingIds.length > 0) throw new McpToolError(`No matching items found: ${missingIds.join(', ')}`)
      return jsonTextResult({
        boardId: board.projectId,
        updatedIds,
        missingIds,
        ...(ignoredFields.length > 0 ? { ignoredFields } : {}),
        ...(adjustedItems.length > 0 ? { adjustedItems } : {}),
      })
    },
  },
  {
    definition: {
      name: 'canvas_delete_items',
      title: 'Archive or Delete Items',
      description: 'Remove items from the canvas by moving them to the board Archive (default) or deleting permanently.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          mode: { type: 'string', enum: ['archive', 'delete'], description: 'Default "archive" preserves items in board Archive.' },
        },
        required: ['itemIds'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
    },
    handler: async (args, ctx) => {
      const itemIds = Array.isArray(args.itemIds) ? args.itemIds.filter((id): id is string => typeof id === 'string') : []
      if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty')
      const mode = args.mode === 'delete' ? 'delete' : 'archive'
      const board = await resolveBoard(args.boardId)
      const targetSet = new Set(itemIds)
      const removedIds: string[] = []
      const activeImportIds: string[] = []

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        removedIds.length = 0
        activeImportIds.length = 0
        const snap = normalizeSnapshot(raw)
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
            snap.archive = [
              ...snap.archive.filter((entry) => entry.id !== id),
              { ...item, archivedAt: Date.now() },
            ]
          }
        }
        if (removedIds.length === 0) return null
        snap.items = nextItems
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')

      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`)
      if (removedIds.length === 0) throw new McpToolError('No matching items found to remove')
      for (const importId of activeImportIds) {
        await ctx.mediaImportManager?.cancel(importId).catch(() => undefined)
      }
      return jsonTextResult({ boardId: board.projectId, mode, removedIds })
    },
  },
  {
    definition: {
      name: 'canvas_restore_archived',
      title: 'Restore Archived Items',
      description: 'Restore archived items back onto the board canvas. Shifts restored items to nearby free space if their original coordinates are now occupied unless allowOverlap=true.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          allowOverlap: { type: 'boolean', description: 'Restore at exact archived coordinates even if now occupied (default false).' },
        },
        required: ['itemIds'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const itemIds = Array.isArray(args.itemIds) ? args.itemIds.filter((id): id is string => typeof id === 'string') : []
      if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty')
      const board = await resolveBoard(args.boardId)
      const targetSet = new Set(itemIds)
      const restoredIds: string[] = []
      const adjustedItems: Array<{
        itemId: string
        requested: { x: number; y: number }
        placed: { x: number; y: number }
        overlappedIds: string[]
      }> = []

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        restoredIds.length = 0
        adjustedItems.length = 0
        const snap = normalizeSnapshot(raw)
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
          if (args.allowOverlap !== true) {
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
        if (restoredIds.length === 0) return null
        snap.archive = nextArchive
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')
      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`)

      return jsonTextResult({ boardId: board.projectId, restoredIds, ...(adjustedItems.length > 0 ? { adjustedItems } : {}) })
    },
  },
  {
    definition: {
      name: 'canvas_duplicate_items',
      title: 'Duplicate Canvas Items',
      description: 'Clone existing canvas items with a configurable world offset. Places clones cleanly in free space beside originals by default or avoids overlaps unless allowOverlap=true.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          offsetX: { type: 'number', description: 'Optional explicit world X offset. Omit to place clones cleanly next to the originals in free space.' },
          offsetY: { type: 'number', description: 'Optional explicit world Y offset. Omit to place clones cleanly next to the originals in free space.' },
          allowOverlap: { type: 'boolean', description: 'Allow clones to overlap existing items or pending placeholders (default false).' },
        },
        required: ['itemIds'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const itemIds = Array.isArray(args.itemIds) ? args.itemIds.filter((id): id is string => typeof id === 'string') : []
      const uniqueItemIds = [...new Set(itemIds)]
      if (uniqueItemIds.length === 0) throw new McpToolError('itemIds must be non-empty')
      const hasExplicitOffset = finiteNumber(args.offsetX) !== undefined || finiteNumber(args.offsetY) !== undefined
      const requestedOffsetX = finiteNumber(args.offsetX) ?? 0
      const requestedOffsetY = finiteNumber(args.offsetY) ?? 0
      const board = await resolveBoard(args.boardId)
      const created: Array<Record<string, unknown>> = []
      let adjustedOffset: {
        dx: number
        dy: number
        requestedOffset: { dx: number; dy: number }
        overlappedIds: string[]
      } | undefined

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        created.length = 0
        adjustedOffset = undefined
        const snap = normalizeSnapshot(raw)
        const byId = new Map(snap.items.map((item) => [String(item.id), item]))
        const sources: Array<Record<string, unknown>> = []
        for (const id of uniqueItemIds) {
          const src = byId.get(id)
          if (src) sources.push(src)
        }
        if (sources.length === 0) return null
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
        if (args.allowOverlap !== true) {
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
        created.push(...copies)
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')

      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`)
      if (created.length === 0) throw new McpToolError('No matching items found to duplicate')
      return jsonTextResult({ boardId: board.projectId, created, ...(adjustedOffset ? { adjustedOffset } : {}) })
    },
  },
  {
    definition: {
      name: 'canvas_arrange_items',
      title: 'Arrange or Align Items',
      description: 'Arrange items in a clean grid, row, column, or align edges/centers. Automatically shifts away from unrelated items or pending placeholders unless allowOverlap=true.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' }, description: 'Omit to arrange all items on the board.' },
          mode: {
            type: 'string',
            enum: ['grid', 'row', 'column', 'align-left', 'align-center-x', 'align-right', 'align-top', 'align-center-y', 'align-bottom'],
          },
          columns: { type: 'number' },
          gap: { type: 'number' },
          anchorX: { type: 'number', description: 'Optional world X coordinate for the top-left corner of the arranged grid/row/column.' },
          anchorY: { type: 'number', description: 'Optional world Y coordinate for the top-left corner of the arranged grid/row/column.' },
          allowOverlap: { type: 'boolean', description: 'Allow arranged items to overlap unrelated items or pending placeholders (default false).' },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      annotations: { idempotentHint: true },
    },
    handler: async (args) => {
      const mode = args.mode as ArrangeMode
      if (!ARRANGE_MODES.has(mode)) throw new McpToolError('Invalid arrange mode')
      const board = await resolveBoard(args.boardId)
      const requestedIds = Array.isArray(args.itemIds)
        ? args.itemIds.filter((id): id is string => typeof id === 'string')
        : null
      let arranged: Array<{ id: string; x: number; y: number }> = []
      let adjustedOffset: { dx: number; dy: number; overlappedIds: string[] } | undefined

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        arranged = []
        adjustedOffset = undefined
        const snap = normalizeSnapshot(raw)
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
        if (targets.length === 0) return null
        const gapArg = finiteNumber(args.gap)
        arranged = computeArrangement(targets, mode, {
          columns: finiteNumber(args.columns),
          gap: gapArg,
          anchorX: finiteNumber(args.anchorX),
          anchorY: finiteNumber(args.anchorY),
        })
        if (args.allowOverlap !== true) {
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
        for (const item of snap.items) {
          const patch = patchById.get(String(item.id))
          if (patch) {
            item.x = patch.x
            item.y = patch.y
          }
        }
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')

      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`)
      if (arranged.length === 0) throw new McpToolError('No matching items found to arrange')
      return jsonTextResult({ boardId: board.projectId, mode, arranged, ...(adjustedOffset ? { adjustedOffset } : {}) })
    },
  },
  {
    definition: {
      name: 'canvas_reorder_items',
      title: 'Change Layer Z-Order',
      description: 'Move canvas items to front, back, forward one step, or backward one step.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          position: { type: 'string', enum: ['front', 'back', 'forward', 'backward'] },
        },
        required: ['itemIds', 'position'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const itemIds = Array.isArray(args.itemIds) ? args.itemIds.filter((id): id is string => typeof id === 'string') : []
      if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty')
      const pos = args.position
      if (pos !== 'front' && pos !== 'back' && pos !== 'forward' && pos !== 'backward') {
        throw new McpToolError('position must be front, back, forward, or backward')
      }
      const board = await resolveBoard(args.boardId)
      const targetSet = new Set(itemIds)
      let orderedIds: string[] = []

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        const snap = normalizeSnapshot(raw)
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
          orderedIds = beforeOrder
          return null
        }
        orderedIds = nextOrder
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')
      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`)

      return jsonTextResult({ boardId: board.projectId, position: pos, itemOrder: orderedIds })
    },
  },
  {
    definition: {
      name: 'canvas_manage_pins',
      title: 'Pin or Unpin Shelf Assets',
      description: 'Pin a canvas item into quick-access asset shelf slot 0..7 or unpin a slot.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          action: { type: 'string', enum: ['pin', 'unpin'] },
          slot: { type: 'number', minimum: 0, maximum: 7 },
          itemId: { type: 'string', description: 'Required when action is "pin".' },
        },
        required: ['action', 'slot'],
        additionalProperties: false,
      },
      annotations: { idempotentHint: true },
    },
    handler: async (args) => {
      const action = args.action
      const slot = finiteNumber(args.slot)
      if (slot === undefined || !Number.isInteger(slot) || slot < 0 || slot > 7) {
        throw new McpToolError('slot must be an integer 0..7')
      }
      if (action !== 'pin' && action !== 'unpin') throw new McpToolError('action must be pin or unpin')
      const board = await resolveBoard(args.boardId)
      let resultingAssets: Array<Record<string, unknown>> = []

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        const snap = normalizeSnapshot(raw)
        if (action === 'unpin') {
          if (!snap.assets.some((a) => a.slot === slot)) {
            resultingAssets = snap.assets
            return null
          }
          snap.assets = snap.assets.filter((a) => a.slot !== slot)
        } else {
          const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : ''
          const source = snap.items.find((i) => i.id === itemId)
          if (!source) throw new McpToolError(`Item "${itemId}" not found on board`)
          if (source.kind === 'link') throw new McpToolError('Link cards cannot be pinned to asset shelf')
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
        }
        resultingAssets = snap.assets
        assertValidSnapshot(snap)
        return snap
      }, 'mcp')
      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`)

      return jsonTextResult({ boardId: board.projectId, assets: resultingAssets })
    },
  },
  {
    definition: {
      name: 'canvas_media_op',
      title: 'Local Video & Audio Processing (FFmpeg)',
      description: 'Run free local FFmpeg media operations on canvas video/audio items: probe_video, detect_shots, extract_audio, cut_video, or mux_audio.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          action: { type: 'string', enum: ['probe_video', 'detect_shots', 'extract_audio', 'cut_video', 'mux_audio'] },
          itemId: { type: 'string' },
          audioItemId: { type: 'string', description: 'Required for mux_audio.' },
          segments: {
            type: 'array',
            items: {
              type: 'object',
              properties: { start: { type: 'number' }, end: { type: 'number' } },
              required: ['start', 'end'],
            },
            description: 'Required for cut_video (seconds).',
          },
          placeResult: { type: 'boolean', description: 'Place extracted/cut/muxed output onto the board (default true).' },
        },
        required: ['action', 'itemId'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const board = await resolveBoard(args.boardId)
      const action = args.action
      const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : ''
      if (!itemId) throw new McpToolError('itemId is required')
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board not found')
      const snap = normalizeSnapshot(loaded.snapshot)
      const source = snap.items.find((i) => i.id === itemId)
      if (!source || typeof source.src !== 'string') throw new McpToolError(`Media item "${itemId}" not found`)
      if (source.kind !== 'video') {
        throw new McpToolError(`${String(action)} requires a video item (got ${String(source.kind)})`)
      }

      if (action === 'probe_video') {
        return jsonTextResult({ boardId: board.projectId, itemId, timeline: await probeVideoTimeline(source.src) })
      }
      if (action === 'detect_shots') {
        return jsonTextResult({ boardId: board.projectId, itemId, shots: await detectShots(source.src) })
      }

      const placeResult = args.placeResult !== false
      const createdItems: Array<Record<string, unknown>> = []

      if (action === 'extract_audio') {
        const audio = await extractAudio(source.src)
        if (placeResult) {
          let outcome: Awaited<ReturnType<typeof mutateProjectSnapshot>>
          try {
            outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
              createdItems.length = 0
              const next = normalizeSnapshot(raw)
              const pos = placeNearOrFree([...next.items, ...next.pending], { width: 320, height: 96 }, { nearItemId: itemId })
              const placed = {
                id: randomUUID(),
                kind: 'audio',
                x: pos.x,
                y: pos.y,
                w: 320,
                h: 96,
                src: audio.url,
                mime: audio.mime,
                name: derivedItemName(source.name, ' audio'),
                ...(audio.duration !== undefined ? { duration: audio.duration } : {}),
                ...(audio.peaks ? { peaks: audio.peaks } : {}),
              }
              next.items.push(placed)
              createdItems.push(placed)
              assertValidSnapshot(next)
              return next
            }, 'mcp')
          } catch (error) {
            await unlinkMediaUrls([audio.url])
            throw error
          }
          if (outcome !== 'saved') {
            await unlinkMediaUrls([audio.url])
            throw new McpToolError('Could not place extracted audio on board')
          }
          scheduleMediaSort()
        }
        return jsonTextResult({ boardId: board.projectId, audio, placedItems: createdItems })
      }

      if (action === 'mux_audio') {
        const audioId = typeof args.audioItemId === 'string' ? args.audioItemId.trim() : ''
        const audioItem = snap.items.find((i) => i.id === audioId)
        if (!audioItem || typeof audioItem.src !== 'string' || (audioItem.kind !== 'audio' && audioItem.kind !== 'video')) {
          throw new McpToolError(`Audio/video item "${audioId}" not found`)
        }
        const muxed = await muxAudio(source.src, audioItem.src)
        if (placeResult) {
          const probed = await probeVideoTimeline(muxed.url).catch(() => null)
          const naturalWidth = probed?.width ?? finiteNumber(source.naturalWidth)
          const naturalHeight = probed?.height ?? finiteNumber(source.naturalHeight)
          const duration = probed?.duration ?? finiteNumber(source.duration)
          let outcome: Awaited<ReturnType<typeof mutateProjectSnapshot>>
          try {
            outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
              createdItems.length = 0
              const next = normalizeSnapshot(raw)
              const w = Number(source.w) || 440
              const h = Number(source.h) || 248
              const pos = placeNearOrFree([...next.items, ...next.pending], { width: w, height: h }, { nearItemId: itemId })
              const placed = {
                id: randomUUID(),
                kind: 'video',
                x: pos.x,
                y: pos.y,
                w,
                h,
                src: muxed.url,
                mime: muxed.mime,
                name: derivedItemName(source.name, ' muxed'),
                ...(naturalWidth ? { naturalWidth } : {}),
                ...(naturalHeight ? { naturalHeight } : {}),
                ...(duration !== undefined ? { duration } : {}),
              }
              next.items.push(placed)
              createdItems.push(placed)
              assertValidSnapshot(next)
              return next
            }, 'mcp')
          } catch (error) {
            await unlinkMediaUrls([muxed.url])
            throw error
          }
          if (outcome !== 'saved') {
            await unlinkMediaUrls([muxed.url])
            throw new McpToolError('Could not place muxed video on board')
          }
          scheduleMediaSort()
        }
        return jsonTextResult({ boardId: board.projectId, muxed, placedItems: createdItems })
      }

      if (action === 'cut_video') {
        const rawSegs = Array.isArray(args.segments) ? args.segments : []
        if (rawSegs.length > 50) throw new McpToolError('Too many segments (maximum 50)')
        const segments = rawSegs
          .filter(isRecord)
          .map((s) => ({ start: Number(s.start), end: Number(s.end) }))
          .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end > s.start)
        if (segments.length === 0 || segments.length !== rawSegs.length) {
          throw new McpToolError('Valid segments [{ start >= 0, end > start }] required')
        }
        const pieces = await cutVideo(source.src, segments)
        if (placeResult) {
          let outcome: Awaited<ReturnType<typeof mutateProjectSnapshot>>
          try {
            outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
              createdItems.length = 0
              const next = normalizeSnapshot(raw)
              let prevId = itemId
              for (const [idx, piece] of pieces.entries()) {
                const w = Number(source.w) || 440
                const h = piece.width && piece.height ? Math.max(40, Math.round((w * piece.height) / piece.width)) : (Number(source.h) || 248)
                const pos = placeNearOrFree([...next.items, ...next.pending], { width: w, height: h }, { nearItemId: prevId })
                const id = randomUUID()
                const placed = {
                  id,
                  kind: 'video',
                  x: pos.x,
                  y: pos.y,
                  w,
                  h,
                  src: piece.url,
                  mime: piece.mime,
                  duration: piece.duration,
                  name: derivedItemName(source.name, ` #${idx + 1}`),
                  ...(piece.width ? { naturalWidth: piece.width } : {}),
                  ...(piece.height ? { naturalHeight: piece.height } : {}),
                }
                next.items.push(placed)
                createdItems.push(placed)
                prevId = id
              }
              assertValidSnapshot(next)
              return next
            }, 'mcp')
          } catch (error) {
            await unlinkMediaUrls(pieces.map((piece) => piece.url))
            throw error
          }
          if (outcome !== 'saved') {
            await unlinkMediaUrls(pieces.map((piece) => piece.url))
            throw new McpToolError('Could not place cut video pieces on board')
          }
          scheduleMediaSort()
        }
        return jsonTextResult({ boardId: board.projectId, pieces, placedItems: createdItems })
      }

      throw new McpToolError('Unsupported canvas_media_op action')
    },
  },
]
