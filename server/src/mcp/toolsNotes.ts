import fs from 'node:fs/promises'
import { boardViewport } from '../boardPresence.js'
import { config } from '../config.js'
import { ffmpegBinary } from '../ffmpegTools.js'
import { loadProjectSnapshot, mutateProjectSnapshot } from '../projects.js'
import { defaultVoiceModelDir, VoiceNoteService } from '../voiceNotes.js'
import {
  assertValidSnapshot,
  finiteNumber,
  formatBoardUrl,
  normalizeSnapshot,
  readBoardSelection,
  resolveBoard,
} from './boardHelpers.js'
import {
  analyzeBoardNotes,
  isBoardNote,
  loadAudioAsMcpBlock,
  MAX_MCP_AUDIO_BLOCK_BYTES,
  MAX_MCP_AUDIO_BLOCKS_PER_CALL,
  resolveAudioMimeType,
  resolveItemDiskFile,
} from './noteHelpers.js'
import { renderCanvasPreview } from './previewRenderer.js'
import { jsonTextResult, McpToolError, type McpContentBlock, type McpServerContext, type RegisteredMcpTool } from './types.js'

let fallbackVoiceService: VoiceNoteService | null = null

export function resolveMcpVoiceService(
  ctx: Pick<McpServerContext, 'voiceNoteService'>,
): Pick<VoiceNoteService, 'transcribe' | 'getStatus' | 'locate'> {
  if (ctx.voiceNoteService) return ctx.voiceNoteService
  fallbackVoiceService ??= new VoiceNoteService({
    modelDir: defaultVoiceModelDir(),
    ffmpeg: ffmpegBinary,
  })
  return fallbackVoiceService
}

function parseFilterIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids = raw
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim())
  return ids.length > 0 ? ids : []
}

export const noteTools: RegisteredMcpTool[] = [
  {
    definition: {
      name: 'canvas_get_notes',
      title: 'Inspect Board Voice & Ink Annotations',
      description: 'Read all voice notes and hand-drawn ink annotations on a board, automatically resolved to their target items (via targetItemId, overlap, or proximity) with transcripts, local audio disk paths, optional audio content blocks, on-demand transcription, and optional annotated visual preview.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string', description: 'Board ID or CanAI board URL (optional if one board is open or exists).' },
          itemIds: { type: 'array', items: { type: 'string' }, description: 'Optional IDs of content items or note items to filter by.' },
          selectedOnly: { type: 'boolean', description: 'Filter to notes attached to or within the currently selected items.' },
          viewportOnly: { type: 'boolean', description: 'Filter to notes visible inside the active UI viewport.' },
          includeVoice: { type: 'boolean', description: 'Include voice notes (default true).' },
          includeInk: { type: 'boolean', description: 'Include hand-drawn ink annotations (default true).' },
          includeAudio: { type: 'boolean', description: 'Attach native MCP audio blocks for matched voice notes (default false; up to 5 notes / 6 MB total).' },
          transcribeMissing: { type: 'boolean', description: 'Transcribe voice notes lacking a saved transcript on the fly without modifying the board (default false).' },
          includeAnnotatedPreview: { type: 'boolean', description: 'Attach a composite visual preview image covering annotated targets and their notes (default false).' },
          previewMaxSize: { type: 'number', description: 'Max image edge for annotated preview (256..2048, default 1280).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    handler: async (args, ctx) => {
      const port = ctx.port?.() ?? config.port
      const board = await resolveBoard(args.boardId)
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found', 'BOARD_NOT_FOUND')
      const snap = normalizeSnapshot(loaded.snapshot)

      const includeVoice = args.includeVoice !== false
      const includeInk = args.includeInk !== false
      const includeAudio = args.includeAudio === true
      const transcribeMissing = args.transcribeMissing === true
      const includeAnnotatedPreview = args.includeAnnotatedPreview === true

      const targetItemIds = new Set<string>()
      const noteItemIds = new Set<string>()
      let hasIdFilter = false

      const explicitIds = parseFilterIds(args.itemIds)
      if (explicitIds !== undefined) {
        hasIdFilter = true
        const itemsById = new Map(snap.items.map((it) => [String(it.id), it]))
        for (const id of explicitIds) {
          const item = itemsById.get(id)
          if (item && isBoardNote(item)) noteItemIds.add(id)
          else targetItemIds.add(id)
        }
      } else if (args.selectedOnly === true) {
        hasIdFilter = true
        const selection = await readBoardSelection(board.projectId, snap)
        const itemsById = new Map(snap.items.map((it) => [String(it.id), it]))
        for (const id of selection.selectedIds) {
          const item = itemsById.get(id)
          if (item && isBoardNote(item)) noteItemIds.add(id)
          else targetItemIds.add(id)
        }
      }

      let region: { x: number; y: number; w: number; h: number } | undefined
      if (args.viewportOnly === true) {
        const liveViewport = boardViewport(board.projectId)
        if (!liveViewport) {
          throw new McpToolError('No active UI viewport is available for this board', 'NO_VIEWPORT')
        }
        region = liveViewport.bounds
      }

      const emptyFilter = hasIdFilter && targetItemIds.size === 0 && noteItemIds.size === 0
      const analysis = emptyFilter
        ? analyzeBoardNotes([], { includeVoice, includeInk })
        : analyzeBoardNotes(snap.items, {
            includeVoice,
            includeInk,
            ...(hasIdFilter ? { targetItemIds, noteItemIds } : {}),
            ...(region ? { region } : {}),
          })

      const matchedVoiceIds = new Set(analysis.voiceNotes.map((v) => v.itemId))
      const matchedTargetIds = new Set(analysis.byTargetItem.map((b) => b.targetItem.id))
      const matchedStrokeIds = new Set([
        ...analysis.inkGroups.flatMap((g) => g.strokeIds),
        ...analysis.freehandInkGroups.flatMap((g) => g.strokeIds),
      ])

      const rawItemById = new Map(snap.items.map((it) => [String(it.id), it]))

      // Resolve disk paths for annotated target items once and propagate across summaries
      const targetDiskPath = new Map<string, string>()
      await Promise.all(
        [...matchedTargetIds].map(async (targetId) => {
          const rawTarget = rawItemById.get(targetId)
          if (!rawTarget) return
          const disk = await resolveItemDiskFile(rawTarget)
          if (disk) targetDiskPath.set(targetId, disk.localPath)
        }),
      )
      for (const bundle of analysis.byTargetItem) {
        const lp = targetDiskPath.get(bundle.targetItem.id)
        if (lp) bundle.targetItem.localPath = lp
      }
      for (const v of analysis.voiceNotes) {
        if (v.targetItem) {
          const lp = targetDiskPath.get(v.targetItem.id)
          if (lp) v.targetItem.localPath = lp
        }
      }
      for (const g of analysis.inkGroups) {
        if (g.targetItem) {
          const lp = targetDiskPath.get(g.targetItem.id)
          if (lp) g.targetItem.localPath = lp
        }
      }

      const extraBlocks: McpContentBlock[] = []
      let audioBlocksAttached = 0
      let audioBytesAttached = 0
      const voiceService = transcribeMissing ? resolveMcpVoiceService(ctx) : null

      for (const voice of analysis.voiceNotes) {
        const rawItem = rawItemById.get(voice.itemId)
        if (!rawItem) continue

        const disk = await resolveItemDiskFile(rawItem)
        if (disk) {
          voice.localPath = disk.localPath
          voice.audioBytes = disk.sizeBytes
        }

        if (transcribeMissing && !voice.transcript && disk && voiceService) {
          try {
            const buf = await fs.readFile(disk.localPath)
            const mime = resolveAudioMimeType(String(rawItem.src ?? ''), rawItem.mime)
            const res = await voiceService.transcribe(buf, mime, { allowFalFallbackWhileDownloading: false })
            voice.transcriptEngine = res.engine
            voice.transcribedOnDemand = true
            if (res.text.trim()) {
              voice.transcript = res.text.trim()
            } else if (res.silent) {
              voice.transcriptStatus = 'silent'
            } else if (res.engine === 'downloading') {
              voice.transcriptStatus = 'downloading'
            }
          } catch {
            // Keep existing transcript metadata cleanly on transient errors
          }
        }

        if (includeAudio && typeof rawItem.src === 'string') {
          if (
            audioBlocksAttached >= MAX_MCP_AUDIO_BLOCKS_PER_CALL
            || audioBytesAttached >= MAX_MCP_AUDIO_BLOCK_BYTES
          ) {
            voice.audioIncluded = false
            voice.audioSkippedReason = 'limit_reached'
            continue
          }
          const remainingBudget = MAX_MCP_AUDIO_BLOCK_BYTES - audioBytesAttached
          const loadedAudio = await loadAudioAsMcpBlock(rawItem.src, rawItem.mime, remainingBudget)
          if (loadedAudio.block) {
            extraBlocks.push(loadedAudio.block)
            audioBlocksAttached += 1
            audioBytesAttached += loadedAudio.sizeBytes ?? 0
            voice.audioIncluded = true
          } else {
            voice.audioIncluded = false
            voice.audioSkippedReason = loadedAudio.skippedReason === 'too_large'
              ? (audioBytesAttached > 0 ? 'limit_reached' : 'too_large')
              : 'missing'
          }
        }
      }

      if (includeAnnotatedPreview) {
        const previewIds = [
          ...new Set([
            ...matchedTargetIds,
            ...matchedVoiceIds,
            ...matchedStrokeIds,
          ]),
        ]
        if (previewIds.length > 0) {
          const rendered = await renderCanvasPreview(snap, {
            itemIds: previewIds,
            maxSize: finiteNumber(args.previewMaxSize) ?? 1280,
            showIds: true,
            format: 'webp',
            quality: 84,
          })
          extraBlocks.push({
            type: 'image',
            data: rendered.imageBase64,
            mimeType: rendered.mimeType,
          })
        }
      }

      return jsonTextResult(
        {
          boardId: board.projectId,
          boardUrl: formatBoardUrl(board.projectId, port),
          summary: analysis.summary,
          byTargetItem: analysis.byTargetItem,
          voiceNotes: analysis.voiceNotes,
          inkGroups: analysis.inkGroups,
          freehandInkGroups: analysis.freehandInkGroups,
          unattachedVoiceNotes: analysis.unattachedVoiceNotes,
        },
        extraBlocks,
      )
    },
  },
  {
    definition: {
      name: 'canvas_transcribe_audio',
      title: 'Transcribe Audio or Voice Note',
      description: 'Transcribe a voice note or audio item on a board using CanAI speech recognition (GigaAM local ONNX or optional fal Whisper fallback) and optionally save the transcript back onto the board item.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string', description: 'Board ID or CanAI board URL (optional if one board is open or exists).' },
          itemId: { type: 'string', description: 'ID of the audio or voice note item to transcribe.' },
          saveToItem: { type: 'boolean', description: 'Save transcript back to the board item (defaults to true for voice notes, false for regular audio items).' },
          allowFalFallback: { type: 'boolean', description: 'Use fal.ai Whisper fallback if local GigaAM model is still downloading (default false).' },
        },
        required: ['itemId'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    handler: async (args, ctx) => {
      const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : ''
      if (!itemId) throw new McpToolError('itemId is required', 'INVALID_ARGS')

      const board = await resolveBoard(args.boardId)
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found', 'BOARD_NOT_FOUND')
      const snap = normalizeSnapshot(loaded.snapshot)

      const rawItem = snap.items.find((entry) => entry.id === itemId)
      if (!rawItem) throw new McpToolError(`Item "${itemId}" not found on board "${board.projectId}"`, 'ITEM_NOT_FOUND')
      if (rawItem.kind !== 'audio') {
        throw new McpToolError(`Item "${itemId}" is "${String(rawItem.kind)}", expected "audio"`, 'INVALID_ARGS')
      }

      const disk = await resolveItemDiskFile(rawItem)
      if (!disk) {
        throw new McpToolError(`Audio file for item "${itemId}" is missing on disk`, 'MEDIA_ERROR')
      }

      const buffer = await fs.readFile(disk.localPath)
      const mime = resolveAudioMimeType(String(rawItem.src ?? ''), rawItem.mime)
      const service = resolveMcpVoiceService(ctx)
      const result = await service.transcribe(buffer, mime, {
        allowFalFallbackWhileDownloading: args.allowFalFallback === true,
      })

      const isVoiceNote = rawItem.isVoiceNote === true
      const shouldSave = typeof args.saveToItem === 'boolean' ? args.saveToItem : isVoiceNote
      let saved = false
      const cleanText = result.text.trim()

      if (shouldSave && (cleanText || result.silent)) {
        const outcome = await mutateProjectSnapshot(board.projectId, (latestRaw) => {
          const latestSnap = normalizeSnapshot(latestRaw)
          const target = latestSnap.items.find((entry) => entry.id === itemId)
          if (!target) return null
          let changed = false
          if (cleanText) {
            if (target.voiceTranscript !== cleanText) {
              target.voiceTranscript = cleanText
              changed = true
            }
            if ('voiceTranscriptStatus' in target) {
              delete target.voiceTranscriptStatus
              changed = true
            }
          } else if (result.silent && target.voiceTranscriptStatus !== 'silent') {
            target.voiceTranscriptStatus = 'silent'
            delete target.voiceTranscript
            changed = true
          }
          if (!changed) return null
          assertValidSnapshot(latestSnap)
          return latestSnap
        }, 'mcp')
        saved = outcome === 'saved'
      }

      return jsonTextResult({
        boardId: board.projectId,
        itemId,
        isVoiceNote,
        ...(typeof rawItem.targetItemId === 'string' ? { targetItemId: rawItem.targetItemId } : {}),
        localPath: disk.localPath,
        text: cleanText,
        engine: result.engine,
        duration: result.duration,
        silent: Boolean(result.silent),
        saved,
        modelState: result.modelState,
      })
    },
  },
]
