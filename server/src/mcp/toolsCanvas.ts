import { randomUUID } from 'node:crypto'
import { scheduleMediaSort } from '../mediaSort.js'
import { cutVideo, detectShots, extractAudio, muxAudio, probeVideoTimeline } from '../mediaOps.js'
import { loadProjectSnapshot, mutateProjectSnapshot } from '../projects.js'
import { assertPublicLinkUrlSyntax } from '../safeRemote.js'
import {
  assertValidSnapshot,
  finiteNumber,
  ingestMediaToStorage,
  isRecord,
  normalizeSnapshot,
  placeNearOrFree,
  resolveBoard,
  unlinkMediaUrls,
  type PlacementAdjustment,
} from './boardHelpers.js'
import {
  mutateAddPreparedLink,
  mutateAddPreparedMedia,
  mutateAddText,
  mutateArrangeItems,
  mutateDeleteItems,
  mutateDuplicateItems,
  mutateManagePins,
  mutateReorderItems,
  mutateRestoreArchived,
  mutateUpdateItems,
  validateAddMediaGeometry,
  validateAddTextInput,
  validateManagePinsInput,
  validateUpdateItemsInput,
  type AdjustedItemPosition,
} from './canvasMutations.js'
import { jsonTextResult, McpToolError, type RegisteredMcpTool } from './types.js'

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
      validateAddTextInput({
        text: args.text,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        fontSize: args.fontSize,
        name: args.name,
        mark: args.mark,
        nearItemId: args.nearItemId,
        allowOverlap: args.allowOverlap,
      })
      const board = await resolveBoard(args.boardId)
      const id = randomUUID()
      let created: Record<string, unknown> | null = null
      let adjustedPosition: PlacementAdjustment | undefined

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        created = null
        adjustedPosition = undefined
        const snap = normalizeSnapshot(raw)
        const res = mutateAddText(snap, {
          id,
          text: args.text,
          x: args.x,
          y: args.y,
          w: args.w,
          h: args.h,
          fontSize: args.fontSize,
          name: args.name,
          mark: args.mark,
          nearItemId: args.nearItemId,
          allowOverlap: args.allowOverlap,
        })
        created = res.item
        adjustedPosition = res.adjustedPosition
        return snap
      }, 'mcp')

      if (outcome !== 'saved' || !created) throw new McpToolError('Could not save text card to board', 'INTERNAL_ERROR')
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
          isVoiceNote: { type: 'boolean', description: 'Mark imported audio as a board voice note (default false).' },
          voiceTranscript: { type: 'string', description: 'Optional transcript text for an imported voice note.' },
          targetItemId: { type: 'string', description: 'Optional target board item ID to attach an imported voice note to.' },
          nearItemId: { type: 'string' },
          allowOverlap: { type: 'boolean', description: 'Allow placing on top of existing items or pending placeholders (default false).' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      validateAddMediaGeometry({
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        isVoiceNote: args.isVoiceNote,
        voiceTranscript: args.voiceTranscript,
        targetItemId: args.targetItemId,
      })
      const board = await resolveBoard(args.boardId)
      const media = await ingestMediaToStorage({
        filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
        url: typeof args.url === 'string' ? args.url : undefined,
        base64: typeof args.base64 === 'string' ? args.base64 : undefined,
        mimeType: typeof args.mimeType === 'string' ? args.mimeType : undefined,
        mediaSrc: typeof args.mediaSrc === 'string' ? args.mediaSrc : undefined,
        isVoiceNote: args.isVoiceNote === true,
      })

      const id = randomUUID()
      let created: Record<string, unknown> | null = null
      let adjustedPosition: PlacementAdjustment | undefined
      let outcome: Awaited<ReturnType<typeof mutateProjectSnapshot>>
      try {
        outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
          created = null
          adjustedPosition = undefined
          const snap = normalizeSnapshot(raw)
          const res = mutateAddPreparedMedia(snap, media, {
            id,
            x: args.x,
            y: args.y,
            w: args.w,
            h: args.h,
            name: args.name,
            mark: args.mark,
            isVoiceNote: args.isVoiceNote,
            voiceTranscript: args.voiceTranscript,
            targetItemId: args.targetItemId,
            nearItemId: args.nearItemId,
            allowOverlap: args.allowOverlap,
          })
          created = res.item
          adjustedPosition = res.adjustedPosition
          return snap
        }, 'mcp')
      } catch (error) {
        if (media.createdOnDisk) await unlinkMediaUrls([media.src])
        throw error
      }

      if (outcome !== 'saved' || !created) {
        if (media.createdOnDisk) await unlinkMediaUrls([media.src])
        throw new McpToolError('Could not place media onto board', 'INTERNAL_ERROR')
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
      if (typeof args.url !== 'string' || !args.url.trim()) throw new McpToolError('url is required', 'INVALID_ARGS')
      let parsed: URL
      try {
        parsed = new URL(args.url.trim())
      } catch {
        throw new McpToolError('Invalid URL', 'INVALID_ARGS')
      }
      try {
        assertPublicLinkUrlSyntax(parsed)
      } catch (error) {
        throw new McpToolError(error instanceof Error ? error.message : 'Only public http/https URLs without embedded credentials are allowed', 'INVALID_ARGS')
      }
      if ((finiteNumber(args.x) !== undefined) !== (finiteNumber(args.y) !== undefined)) {
        throw new McpToolError('Provide both x and y coordinates, or omit both', 'INVALID_ARGS')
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
      let created: Record<string, unknown> | null = null
      let adjustedPosition: PlacementAdjustment | undefined
      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        created = null
        adjustedPosition = undefined
        const snap = normalizeSnapshot(raw)
        const res = mutateAddPreparedLink(snap, linkPayload, {
          id,
          x: args.x,
          y: args.y,
          nearItemId: args.nearItemId,
          allowOverlap: args.allowOverlap,
        })
        created = res.item
        adjustedPosition = res.adjustedPosition
        return snap
      }, 'mcp')
      if (outcome !== 'saved' || !created) throw new McpToolError('Could not save link card to board', 'INTERNAL_ERROR')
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
                isVoiceNote: { type: 'boolean' },
                voiceTranscript: { type: ['string', 'null'] },
                targetItemId: { type: ['string', 'null'] },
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
      validateUpdateItemsInput({ updates: args.updates, allowOverlap: args.allowOverlap })
      const board = await resolveBoard(args.boardId)
      let result: ReturnType<typeof mutateUpdateItems> | null = null

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        result = null
        const snap = normalizeSnapshot(raw)
        const next = mutateUpdateItems(snap, { updates: args.updates, allowOverlap: args.allowOverlap })
        result = next
        return next.changed ? snap : null
      }, 'mcp')

      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')
      const finalResult = result ?? { updatedIds: [], missingIds: [], ignoredFields: [], adjustedItems: [] as AdjustedItemPosition[] }
      return jsonTextResult({
        boardId: board.projectId,
        updatedIds: finalResult.updatedIds,
        missingIds: finalResult.missingIds,
        ...(finalResult.ignoredFields.length > 0 ? { ignoredFields: finalResult.ignoredFields } : {}),
        ...(finalResult.adjustedItems.length > 0 ? { adjustedItems: finalResult.adjustedItems } : {}),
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
      if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty', 'INVALID_ARGS')
      const board = await resolveBoard(args.boardId)
      let result: ReturnType<typeof mutateDeleteItems> | null = null

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        result = null
        const snap = normalizeSnapshot(raw)
        result = mutateDeleteItems(snap, { itemIds, mode: args.mode })
        return snap
      }, 'mcp')

      if (outcome === 'not-found' || !result) throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')
      const deleted: ReturnType<typeof mutateDeleteItems> = result
      for (const importId of deleted.activeImportIds) {
        await ctx.mediaImportManager?.cancel(importId).catch(() => undefined)
      }
      return jsonTextResult({
        boardId: board.projectId,
        mode: deleted.mode,
        removedIds: deleted.removedIds,
        ...(deleted.nonArchivableDeletedIds ? { nonArchivableDeletedIds: deleted.nonArchivableDeletedIds } : {}),
      })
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
      if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty', 'INVALID_ARGS')
      const board = await resolveBoard(args.boardId)
      let result: ReturnType<typeof mutateRestoreArchived> | null = null

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        result = null
        const snap = normalizeSnapshot(raw)
        const res = mutateRestoreArchived(snap, { itemIds, allowOverlap: args.allowOverlap })
        result = res
        return res.restoredIds.length > 0 ? snap : null
      }, 'mcp')
      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')
      const finalRes = result ?? { restoredIds: [], adjustedItems: [] }
      return jsonTextResult({
        boardId: board.projectId,
        restoredIds: finalRes.restoredIds,
        ...(finalRes.adjustedItems.length > 0 ? { adjustedItems: finalRes.adjustedItems } : {}),
      })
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
      if (itemIds.length === 0) throw new McpToolError('itemIds must be non-empty', 'INVALID_ARGS')
      const board = await resolveBoard(args.boardId)
      let result: ReturnType<typeof mutateDuplicateItems> | null = null

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        result = null
        const snap = normalizeSnapshot(raw)
        result = mutateDuplicateItems(snap, {
          itemIds,
          offsetX: args.offsetX,
          offsetY: args.offsetY,
          allowOverlap: args.allowOverlap,
        })
        return snap
      }, 'mcp')

      if (outcome === 'not-found' || !result) throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')
      const duplicated: ReturnType<typeof mutateDuplicateItems> = result
      return jsonTextResult({
        boardId: board.projectId,
        created: duplicated.created,
        ...(duplicated.adjustedOffset ? { adjustedOffset: duplicated.adjustedOffset } : {}),
      })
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
      const board = await resolveBoard(args.boardId)
      let result: ReturnType<typeof mutateArrangeItems> | null = null

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        result = null
        const snap = normalizeSnapshot(raw)
        const next = mutateArrangeItems(snap, {
          itemIds: args.itemIds,
          mode: args.mode,
          columns: args.columns,
          gap: args.gap,
          anchorX: args.anchorX,
          anchorY: args.anchorY,
          allowOverlap: args.allowOverlap,
        })
        result = next
        return next.changed ? snap : null
      }, 'mcp')

      if (outcome === 'not-found' || !result) throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')
      const arrangedRes: ReturnType<typeof mutateArrangeItems> = result
      return jsonTextResult({
        boardId: board.projectId,
        mode: arrangedRes.mode,
        arranged: arrangedRes.arranged,
        ...(arrangedRes.adjustedOffset ? { adjustedOffset: arrangedRes.adjustedOffset } : {}),
      })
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
      const board = await resolveBoard(args.boardId)
      let result: ReturnType<typeof mutateReorderItems> | null = null

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        result = null
        const snap = normalizeSnapshot(raw)
        const next = mutateReorderItems(snap, { itemIds: args.itemIds, position: args.position })
        result = next
        return next.changed ? snap : null
      }, 'mcp')
      if (outcome === 'not-found' || !result) throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')
      const reordered: ReturnType<typeof mutateReorderItems> = result
      return jsonTextResult({ boardId: board.projectId, position: reordered.position, itemOrder: reordered.orderedIds })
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
      validateManagePinsInput({ action: args.action, slot: args.slot, itemId: args.itemId })
      const board = await resolveBoard(args.boardId)
      let resultingAssets: Array<Record<string, unknown>> = []

      const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
        resultingAssets = []
        const snap = normalizeSnapshot(raw)
        const next = mutateManagePins(snap, { action: args.action, slot: args.slot, itemId: args.itemId })
        resultingAssets = next.assets
        return next.changed ? snap : null
      }, 'mcp')
      if (outcome === 'not-found') throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')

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
      if (!itemId) throw new McpToolError('itemId is required', 'INVALID_ARGS')
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board not found', 'BOARD_NOT_FOUND')
      const snap = normalizeSnapshot(loaded.snapshot)
      const source = snap.items.find((i) => i.id === itemId)
      if (!source || typeof source.src !== 'string') throw new McpToolError(`Media item "${itemId}" not found`, 'ITEM_NOT_FOUND')
      if (source.kind !== 'video') {
        throw new McpToolError(`${String(action)} requires a video item (got ${String(source.kind)})`, 'INVALID_ARGS')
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
            throw new McpToolError('Could not place extracted audio on board', 'INTERNAL_ERROR')
          }
          scheduleMediaSort()
        }
        return jsonTextResult({ boardId: board.projectId, audio, placedItems: createdItems })
      }

      if (action === 'mux_audio') {
        const audioId = typeof args.audioItemId === 'string' ? args.audioItemId.trim() : ''
        const audioItem = snap.items.find((i) => i.id === audioId)
        if (!audioItem || typeof audioItem.src !== 'string' || (audioItem.kind !== 'audio' && audioItem.kind !== 'video')) {
          throw new McpToolError(`Audio/video item "${audioId}" not found`, 'ITEM_NOT_FOUND')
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
            throw new McpToolError('Could not place muxed video on board', 'INTERNAL_ERROR')
          }
          scheduleMediaSort()
        }
        return jsonTextResult({ boardId: board.projectId, muxed, placedItems: createdItems })
      }

      if (action === 'cut_video') {
        const rawSegs = Array.isArray(args.segments) ? args.segments : []
        if (rawSegs.length > 50) throw new McpToolError('Too many segments (maximum 50)', 'LIMIT_EXCEEDED')
        const segments = rawSegs
          .filter(isRecord)
          .map((s) => ({ start: Number(s.start), end: Number(s.end) }))
          .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end > s.start)
        if (segments.length === 0 || segments.length !== rawSegs.length) {
          throw new McpToolError('Valid segments [{ start >= 0, end > start }] required', 'INVALID_ARGS')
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
            throw new McpToolError('Could not place cut video pieces on board', 'INTERNAL_ERROR')
          }
          scheduleMediaSort()
        }
        return jsonTextResult({ boardId: board.projectId, pieces, placedItems: createdItems })
      }

      throw new McpToolError('Unsupported canvas_media_op action', 'INVALID_ARGS')
    },
  },
]
