import fs from 'node:fs/promises'
import { listBoardHolders } from '../boardPresence.js'
import { isValidMediaSrc } from '../canvasSnapshot.js'
import { config } from '../config.js'
import { boardEventSubscriberCount, emitBoardViewport } from '../projectEvents.js'
import { projectPreviewFromSnapshot } from '../projectPreview.js'
import {
  createProject,
  listProjects,
  loadProjectSnapshot,
  mutateProjectSnapshot,
  updateProject,
} from '../projects.js'
import { trashProject } from '../projectTrash.js'
import { loadSettings } from '../settings.js'
import { mediaFilePathAsync } from '../storage.js'
import {
  activeBoardIdSet,
  assertValidSnapshot,
  computeBounds,
  computeFreeRegions,
  finiteNumber,
  isRecord,
  itemAabb,
  normalizeSnapshot,
  readBoardSelection,
  resolveBoard,
} from './boardHelpers.js'
import { loadImageAsMcpBlock, renderCanvasPreview } from './previewRenderer.js'
import { jsonTextResult, McpToolError, type McpContentBlock, type RegisteredMcpTool } from './types.js'

const LIST_BOARDS_CONCURRENCY = 8

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(runners)
  return results
}

export const boardTools: RegisteredMcpTool[] = [
  {
    definition: {
      name: 'canvas_status',
      title: 'CanAI Studio Status',
      description: 'Check CanAI server mode (mock/live fal.ai), MCP permissions, currently open boards, and total board count.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    handler: async () => {
      const [settings, projects] = await Promise.all([loadSettings(), listProjects()])
      const existingBoardIds = new Set(projects.map((project) => project.id))
      const holderById = new Map(listBoardHolders().map((entry) => [entry.projectId, entry.holder]))
      const openIds = [...activeBoardIdSet()].filter((id) => existingBoardIds.has(id))
      return jsonTextResult({
        mockMode: config.mockMode,
        falConfigured: Boolean(config.falKey),
        mcpEnabled: settings.mcpEnabled !== false,
        mcpAllowGeneration: settings.mcpAllowGeneration === true,
        boardCount: projects.length,
        openBoards: openIds.map((boardId) => {
          const holder = holderById.get(boardId) ?? null
          return {
            boardId,
            device: holder?.device ?? 'browser',
            lastSeen: holder?.lastSeen ?? null,
          }
        }),
      })
    },
  },
  {
    definition: {
      name: 'canvas_list_boards',
      title: 'List CanAI Boards',
      description: 'List all local boards (projects) with IDs, names, pinned status, revision, item count, and whether currently open in the UI.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    handler: async () => {
      const projects = await listProjects()
      const holders = new Map(listBoardHolders().map((entry) => [entry.projectId, entry.holder]))
      const activeIds = activeBoardIdSet()
      const enriched = await mapWithConcurrency(
        projects,
        LIST_BOARDS_CONCURRENCY,
        async (project) => {
          const loaded = await loadProjectSnapshot(project.id).catch(() => null)
          const preview = loaded?.snapshot ? projectPreviewFromSnapshot(loaded.snapshot) : null
          const snap = normalizeSnapshot(loaded?.snapshot)
          const holder = holders.get(project.id) ?? null
          return {
            boardId: project.id,
            name: project.name,
            pinned: project.pinned,
            revision: project.revision,
            updatedAt: project.updatedAt,
            itemCount: snap.items.length,
            pendingCount: snap.pending.length,
            archiveCount: snap.archive.length,
            previewSrc: preview?.src ?? null,
            isOpen: Boolean(holder) || activeIds.has(project.id),
            holderDevice: holder?.device ?? null,
          }
        },
      )
      return jsonTextResult({ boards: enriched })
    },
  },
  {
    definition: {
      name: 'canvas_create_board',
      title: 'Create Board',
      description: 'Create a new CanAI canvas board and return its boardId.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Board display name.' },
        },
        additionalProperties: false,
      },
      annotations: { destructiveHint: false },
    },
    handler: async (args) => {
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      const project = await createProject(name)
      return jsonTextResult({
        boardId: project.id,
        name: project.name,
        revision: project.revision,
        createdAt: project.createdAt,
      })
    },
  },
  {
    definition: {
      name: 'canvas_rename_board',
      title: 'Rename or Pin Board',
      description: 'Update a board name and/or pinned flag.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string', description: 'Target board ID.' },
          name: { type: 'string', description: 'New board name.' },
          pinned: { type: 'boolean', description: 'Whether board is pinned in gallery.' },
        },
        required: ['boardId'],
        additionalProperties: false,
      },
      annotations: { idempotentHint: true },
    },
    handler: async (args) => {
      if (typeof args.boardId !== 'string' || !args.boardId.trim()) {
        throw new McpToolError('boardId is required')
      }
      const { projectId } = await resolveBoard(args.boardId)
      const patch: { name?: string; pinned?: boolean } = {}
      if (typeof args.name === 'string' && args.name.trim()) patch.name = args.name.trim()
      if (typeof args.pinned === 'boolean') patch.pinned = args.pinned
      if (Object.keys(patch).length === 0) throw new McpToolError('Provide name and/or pinned')
      const updated = await updateProject(projectId, patch)
      if (!updated) throw new McpToolError('Board not found')
      return jsonTextResult({ boardId: updated.id, name: updated.name, pinned: updated.pinned })
    },
  },
  {
    definition: {
      name: 'canvas_delete_board',
      title: 'Move Board to Trash',
      description: 'Move a board to Trash (reversible from CanAI Trash).',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string', description: 'Board ID to move to Trash.' },
        },
        required: ['boardId'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
    },
    handler: async (args) => {
      if (typeof args.boardId !== 'string' || !args.boardId.trim()) {
        throw new McpToolError('boardId is required')
      }
      const { projectId } = await resolveBoard(args.boardId)
      const trashed = await trashProject(projectId)
      if (!trashed) throw new McpToolError('Board not found')
      return jsonTextResult({ trashed: true, boardId: projectId, name: trashed.name })
    },
  },
  {
    definition: {
      name: 'canvas_get_board',
      title: 'Inspect Board Contents',
      description: 'Read items, current UI selectedIds, pending generations, pinned shelf assets, camera, and bounds of a board. Supports filtering by kind, mark, selectedOnly, text search, or world region.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string', description: 'Board ID (optional if one board is open or exists).' },
          kind: { type: 'string', enum: ['image', 'video', 'text', 'link', 'audio'] },
          mark: { type: 'number', description: 'Filter items by export group mark number.' },
          selectedOnly: { type: 'boolean', description: 'Return only items currently selected in the open desktop or tablet UI.' },
          search: { type: 'string', description: 'Case-insensitive substring match against text, name, prompt, or link title/url.' },
          region: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' },
            },
            required: ['x', 'y', 'w', 'h'],
          },
          includeArchive: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      const board = await resolveBoard(args.boardId)
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found')
      const snap = normalizeSnapshot(loaded.snapshot)
      const selection = await readBoardSelection(board.projectId, snap)
      const selectedSet = new Set(selection.selectedIds)
      const selectedOnly = args.selectedOnly === true
      const kind = typeof args.kind === 'string' ? args.kind : null
      const mark = finiteNumber(args.mark)
      const search = typeof args.search === 'string' ? args.search.trim().toLowerCase() : ''
      const rawRegion = isRecord(args.region) ? args.region : null
      const region = rawRegion
        && finiteNumber(rawRegion.x) !== undefined
        && finiteNumber(rawRegion.y) !== undefined
        && (finiteNumber(rawRegion.w) ?? 0) > 0
        && (finiteNumber(rawRegion.h) ?? 0) > 0
        ? { x: Number(rawRegion.x), y: Number(rawRegion.y), w: Number(rawRegion.w), h: Number(rawRegion.h) }
        : null

      const filtered = snap.items.filter((item) => {
        if (selectedOnly && !selectedSet.has(String(item.id))) return false
        if (kind && item.kind !== kind) return false
        if (mark !== undefined && item.mark !== mark) return false
        if (search) {
          const link = isRecord(item.link) ? item.link : null
          const hay = [item.id, item.name, item.text, item.prompt, link?.title, link?.url]
            .filter((v): v is string => typeof v === 'string')
            .join('\n')
            .toLowerCase()
          if (!hay.includes(search)) return false
        }
        if (region) {
          const b = itemAabb(item)
          if (b.x + b.w < region.x || region.x + region.w < b.x || b.y + b.h < region.y || region.y + region.h < b.y) {
            return false
          }
        }
        return true
      })

      const bounds = computeBounds([...snap.items, ...snap.pending])
      return jsonTextResult({
        boardId: board.projectId,
        name: board.name,
        revision: loaded.revision,
        isOpen: board.isOpen,
        holderDevice: board.holderDevice,
        selectedIds: selection.selectedIds,
        ...(selection.selectionDevice ? { selectionDevice: selection.selectionDevice } : {}),
        ...(selection.selectionUpdatedAt !== null ? { selectionUpdatedAt: selection.selectionUpdatedAt } : {}),
        camera: snap.camera,
        bounds,
        freeRegions: computeFreeRegions(bounds),
        totalItems: snap.items.length,
        items: filtered,
        pending: snap.pending,
        assets: snap.assets,
        ...(args.includeArchive === true ? { archive: snap.archive } : { archiveCount: snap.archive.length }),
        ...(loaded.missingMedia?.length ? { missingMedia: loaded.missingMedia } : {}),
      })
    },
  },
  {
    definition: {
      name: 'canvas_get_item',
      title: 'Inspect Canvas Item',
      description: 'Get full metadata of a specific canvas item, attach its visual image content when applicable, and return a read-only localPath on disk for local /media/... items so external renderers can read them directly.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          itemId: { type: 'string' },
          includeImage: { type: 'boolean', description: 'Attach image pixels when item is an image (default true).' },
          maxImageSize: { type: 'number', description: 'Max width/height in pixels for returned image (128..2048, default 1024).' },
        },
        required: ['itemId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      const board = await resolveBoard(args.boardId)
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found')
      const snap = normalizeSnapshot(loaded.snapshot)
      const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : ''
      if (!itemId) throw new McpToolError('itemId is required')
      const item = snap.items.find((entry) => entry.id === itemId)
        ?? snap.archive.find((entry) => entry.id === itemId)
      if (!item) throw new McpToolError(`Item "${itemId}" not found on board "${board.projectId}"`)

      const extra: McpContentBlock[] = []
      const wantImage = args.includeImage !== false
      if (wantImage && item.kind === 'image' && typeof item.src === 'string') {
        const block = await loadImageAsMcpBlock(item.src, finiteNumber(args.maxImageSize) ?? 1024)
        if (block) extra.push(block)
      }
      let localPath: string | undefined
      if (typeof item.src === 'string' && isValidMediaSrc(item.src)) {
        try {
          const candidate = await mediaFilePathAsync(item.src)
          const stat = await fs.stat(candidate)
          if (stat.isFile()) localPath = candidate
        } catch {
          // Missing media file on disk: omit localPath cleanly.
        }
      }
      return jsonTextResult({ boardId: board.projectId, item, ...(localPath ? { localPath } : {}) }, extra)
    },
  },
  {
    definition: {
      name: 'canvas_render_preview',
      title: 'Render Visual Canvas Preview',
      description: 'Render a composite PNG overview image of the board (all items, specific itemIds, selectedOnly UI selection, or a world region) so the LLM can visually inspect the canvas layout, images, text cards, and IDs.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          itemIds: { type: 'array', items: { type: 'string' } },
          selectedOnly: { type: 'boolean', description: 'Render only currently selected items on the board (ignored if itemIds is provided).' },
          region: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' },
            },
            required: ['x', 'y', 'w', 'h'],
          },
          maxSize: { type: 'number', description: 'Output image max dimension (256..2048, default 1280).' },
          showIds: { type: 'boolean', description: 'Draw subtle ID/mark labels on items (default true).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      const board = await resolveBoard(args.boardId)
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found')
      const snap = normalizeSnapshot(loaded.snapshot)
      const selection = await readBoardSelection(board.projectId, snap)
      const itemIds = Array.isArray(args.itemIds)
        ? args.itemIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined
      let effectiveItemIds = itemIds
      if (args.selectedOnly === true && itemIds === undefined) {
        if (selection.selectedIds.length === 0) {
          throw new McpToolError('No items are currently selected on this board')
        }
        effectiveItemIds = selection.selectedIds
      }
      const rawRegion = isRecord(args.region) ? args.region : null
      const region = rawRegion
        && finiteNumber(rawRegion.x) !== undefined
        && finiteNumber(rawRegion.y) !== undefined
        && (finiteNumber(rawRegion.w) ?? 0) > 0
        && (finiteNumber(rawRegion.h) ?? 0) > 0
        ? { x: Number(rawRegion.x), y: Number(rawRegion.y), w: Number(rawRegion.w), h: Number(rawRegion.h) }
        : undefined
      const rendered = await renderCanvasPreview(snap, {
        itemIds: effectiveItemIds,
        region,
        maxSize: finiteNumber(args.maxSize),
        showIds: args.showIds !== false,
      })
      return jsonTextResult(
        {
          boardId: board.projectId,
          selectedIds: selection.selectedIds,
          width: rendered.width,
          height: rendered.height,
          worldBounds: rendered.worldBounds,
          renderedItems: rendered.renderedItems,
          renderedPending: rendered.renderedPending,
          truncatedImages: rendered.truncatedImages,
        },
        [{ type: 'image', data: rendered.pngBase64, mimeType: 'image/png' }],
      )
    },
  },
  {
    definition: {
      name: 'canvas_focus_viewport',
      title: 'Focus Open Canvas Viewport',
      description: 'Pan/zoom the currently open CanAI UI onto specific items, fit all items, or set camera coordinates.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          mode: { type: 'string', enum: ['reveal', 'fit', 'camera'] },
          itemIds: { type: 'array', items: { type: 'string' } },
          camera: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              scale: { type: 'number' },
            },
            required: ['x', 'y', 'scale'],
          },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      annotations: { idempotentHint: true },
    },
    handler: async (args) => {
      const board = await resolveBoard(args.boardId)
      const mode = args.mode
      if (mode === 'reveal') {
        const itemIds = Array.isArray(args.itemIds)
          ? args.itemIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : []
        if (itemIds.length === 0) throw new McpToolError('itemIds is required when mode is "reveal"')
        const openClientCount = boardEventSubscriberCount(board.projectId)
        emitBoardViewport(board.projectId, { kind: 'reveal', itemIds })
        return jsonTextResult({
          boardId: board.projectId,
          mode,
          itemIds,
          deliveredToOpenClients: openClientCount > 0,
          openClientCount,
        })
      }
      if (mode === 'fit') {
        const openClientCount = boardEventSubscriberCount(board.projectId)
        emitBoardViewport(board.projectId, { kind: 'fit' })
        return jsonTextResult({
          boardId: board.projectId,
          mode,
          deliveredToOpenClients: openClientCount > 0,
          openClientCount,
        })
      }
      if (mode === 'camera') {
        const cam = isRecord(args.camera) ? args.camera : null
        const x = finiteNumber(cam?.x)
        const y = finiteNumber(cam?.y)
        const scale = finiteNumber(cam?.scale)
        if (x === undefined || y === undefined || scale === undefined || scale <= 0 || scale > 100) {
          throw new McpToolError('Valid camera { x, y, scale (0..100] } is required')
        }
        let savedRevision: number | undefined
        await mutateProjectSnapshot(board.projectId, (raw) => {
          const snap = normalizeSnapshot(raw)
          if (snap.camera.x === x && snap.camera.y === y && snap.camera.scale === scale) {
            return null
          }
          snap.camera = { x, y, scale }
          assertValidSnapshot(snap)
          return snap
        }, 'mcp', {
          emitEvent: false,
          onSavedRevision: (rev) => {
            savedRevision = rev
          },
        })
        const openClientCount = boardEventSubscriberCount(board.projectId)
        emitBoardViewport(board.projectId, { kind: 'camera', camera: { x, y, scale } }, savedRevision)
        return jsonTextResult({
          boardId: board.projectId,
          mode,
          camera: { x, y, scale },
          deliveredToOpenClients: openClientCount > 0,
          openClientCount,
        })
      }
      throw new McpToolError('mode must be reveal, fit, or camera')
    },
  },
]
