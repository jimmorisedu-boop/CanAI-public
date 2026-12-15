import { randomUUID } from 'node:crypto'
import {
  buildCmx3600Edl,
  buildPremiereXml,
  computeSequenceLayout,
  type SequenceAudioMode,
  type SequenceFitMode,
  type SequenceTransitionMode,
} from '../../../packages/sequence-export/index.js'
import { scheduleMediaSort } from '../mediaSort.js'
import { loadProjectSnapshot, mutateProjectSnapshot } from '../projects.js'
import { assembleVideoFiles, AssembleValidationError } from '../sequenceAssemble.js'
import { mediaFilePathAsync } from '../storage.js'
import {
  assertValidSnapshot,
  finiteNumber,
  normalizeSnapshot,
  placeNearOrFree,
  resolveBoard,
  unlinkMediaUrls,
} from './boardHelpers.js'
import { assertEvenDimension, buildTimelineSpec, parseSequenceInputs } from './sequenceHelpers.js'
import { jsonTextResult, McpToolError, type RegisteredMcpTool } from './types.js'

type ExportFormat = 'mp4' | 'premiere_xml' | 'edl'

export const sequenceTools: RegisteredMcpTool[] = [
  {
    definition: {
      name: 'canvas_export_sequence',
      title: 'Assemble MP4 or Export NLE Sequence (Premiere XML / EDL)',
      description: 'Assemble ordered board video and audio clips locally for free into an MP4 (placed on canvas if placeResult=true) or generate Premiere Pro XML / CMX 3600 EDL timelines with mapped localPaths.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          format: { type: 'string', enum: ['mp4', 'premiere_xml', 'edl'], description: 'Output format (default mp4).' },
          name: { type: 'string', description: 'Sequence name (used in Premiere XML, EDL, and placed MP4 card).' },
          clips: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                itemId: { type: 'string' },
                start: { type: 'number', description: 'Clip in-point in seconds (>= 0).' },
                end: { type: 'number', description: 'Clip out-point in seconds.' },
                muted: { type: 'boolean' },
                volume: { type: 'number', description: '0..2 (default 1).' },
              },
              required: ['itemId'],
              additionalProperties: false,
            },
          },
          audioTracks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                itemId: { type: 'string' },
                start: { type: 'number' },
                end: { type: 'number' },
                offset: { type: 'number', description: 'Timeline start offset in seconds (>= 0).' },
                volume: { type: 'number', description: '0..2 (default 1).' },
              },
              required: ['itemId'],
              additionalProperties: false,
            },
          },
          width: { type: 'number', description: 'Even integer 16..3840.' },
          height: { type: 'number', description: 'Even integer 16..3840.' },
          fps: { type: 'number', description: '12..60.' },
          fit: { type: 'string', enum: ['contain', 'cover'] },
          audioMode: { type: 'string', enum: ['keep', 'replace', 'mix'] },
          transition: { type: 'string', enum: ['cut', 'crossfade'] },
          transitionDuration: { type: 'number', description: '0..1.5 seconds (default 0).' },
          placeResult: { type: 'boolean', description: 'Place assembled MP4 onto the board (default true).' },
          nearItemId: { type: 'string', description: 'Optional existing item ID to place assembled MP4 near.' },
          mediaBaseUrl: { type: 'string', description: 'Optional pathurl prefix for premiere_xml.' },
          recordStartHour: { type: 'number', description: 'Optional integer hour 0..23 for edl timecode start.' },
        },
        required: ['clips'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false },
    },
    handler: async (args) => {
      const board = await resolveBoard(args.boardId)
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found', 'BOARD_NOT_FOUND')
      const snap = normalizeSnapshot(loaded.snapshot)

      const format = (typeof args.format === 'string' ? args.format : 'mp4') as ExportFormat
      const width = assertEvenDimension(args.width, 'width')
      const height = assertEvenDimension(args.height, 'height')
      const fps = args.fps === undefined ? undefined : finiteNumber(args.fps)
      if (args.fps !== undefined && (fps === undefined || fps < 12 || fps > 60)) {
        throw new McpToolError('fps must be between 12 and 60', 'INVALID_ARGS')
      }
      const fit = (args.fit ?? 'contain') as SequenceFitMode
      const audioMode = (args.audioMode ?? 'keep') as SequenceAudioMode
      const transition = (args.transition ?? 'cut') as SequenceTransitionMode
      const transitionDuration = args.transitionDuration === undefined ? 0 : finiteNumber(args.transitionDuration)
      if (transitionDuration === undefined || transitionDuration < 0 || transitionDuration > 1.5) {
        throw new McpToolError('transitionDuration must be between 0 and 1.5 seconds', 'INVALID_ARGS')
      }
      const recordStartHour = args.recordStartHour === undefined ? undefined : finiteNumber(args.recordStartHour)
      if (
        args.recordStartHour !== undefined
        && (recordStartHour === undefined || !Number.isInteger(recordStartHour) || recordStartHour < 0 || recordStartHour > 23)
      ) {
        throw new McpToolError('recordStartHour must be an integer between 0 and 23', 'INVALID_ARGS')
      }
      const sequenceName = typeof args.name === 'string' && args.name.trim()
        ? args.name.trim().slice(0, 120)
        : `${board.name || 'CanAI'} sequence`

      const { clips, audioTracks } = await parseSequenceInputs(args, snap.items)

      if (format === 'mp4') {
        let assembled
        try {
          assembled = await assembleVideoFiles({
            clips: clips.map((c) => ({
              file: c.file,
              ...(c.start !== undefined ? { start: c.start } : {}),
              ...(c.end !== undefined ? { end: c.end } : {}),
              ...(c.muted !== undefined ? { muted: c.muted } : {}),
              ...(c.volume !== undefined ? { volume: c.volume } : {}),
            })),
            ...(audioTracks.length > 0
              ? {
                  audioTracks: audioTracks.map((t) => ({
                    file: t.file,
                    ...(t.start !== undefined ? { start: t.start } : {}),
                    ...(t.end !== undefined ? { end: t.end } : {}),
                    ...(t.offset !== undefined ? { offset: t.offset } : {}),
                    ...(t.volume !== undefined ? { volume: t.volume } : {}),
                  })),
                }
              : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(fps !== undefined ? { fps } : {}),
            fit,
            audioMode,
            transition,
            transitionDuration,
          })
        } catch (error) {
          if (error instanceof AssembleValidationError) throw new McpToolError(error.message, 'INVALID_ARGS')
          throw error
        }

        const localPath = await mediaFilePathAsync(assembled.url)
        let placedItem: Record<string, unknown> | null = null
        if (args.placeResult !== false) {
          const w = 440
          const h = assembled.width > 0 && assembled.height > 0
            ? Math.max(40, Math.round((w * assembled.height) / assembled.width))
            : 248
          const anchorId = typeof args.nearItemId === 'string' && args.nearItemId.trim()
            ? args.nearItemId.trim()
            : clips[clips.length - 1]!.itemId
          let outcome: Awaited<ReturnType<typeof mutateProjectSnapshot>>
          try {
            outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
              placedItem = null
              const next = normalizeSnapshot(raw)
              const pos = placeNearOrFree([...next.items, ...next.pending], { width: w, height: h }, { nearItemId: anchorId })
              placedItem = {
                id: randomUUID(),
                kind: 'video',
                x: pos.x,
                y: pos.y,
                w,
                h,
                src: assembled.url,
                mime: assembled.mime,
                duration: assembled.duration,
                naturalWidth: assembled.width,
                naturalHeight: assembled.height,
                name: sequenceName,
              }
              next.items.push(placedItem)
              assertValidSnapshot(next)
              return next
            }, 'mcp')
          } catch (error) {
            await unlinkMediaUrls([assembled.url])
            throw error
          }
          if (outcome !== 'saved' || !placedItem) {
            await unlinkMediaUrls([assembled.url])
            throw new McpToolError('Could not place assembled video onto board', 'INTERNAL_ERROR')
          }
          scheduleMediaSort()
        }

        return jsonTextResult({
          boardId: board.projectId,
          format: 'mp4',
          sequence: { ...assembled, localPath },
          placedItem,
        })
      }

      const { spec, mediaFiles } = await buildTimelineSpec(sequenceName, clips, audioTracks, {
        width,
        height,
        fps,
        fit,
        audioMode,
        transition,
        transitionDuration,
      })
      const layout = computeSequenceLayout(spec)
      const mediaBaseUrl = typeof args.mediaBaseUrl === 'string' && args.mediaBaseUrl.trim()
        ? args.mediaBaseUrl.trim()
        : undefined
      const content = format === 'premiere_xml'
        ? buildPremiereXml(spec, mediaBaseUrl ? { mediaBaseUrl } : undefined)
        : buildCmx3600Edl(spec, recordStartHour !== undefined ? { recordStartHour } : undefined)

      return jsonTextResult({
        boardId: board.projectId,
        format,
        name: spec.name,
        layout: {
          fps: layout.fps,
          totalDurationSec: layout.totalDurationSec,
          totalFrames: layout.totalFrames,
          clipCount: layout.videoClips.length,
          audioTrackCount: layout.audioTracks.length,
        },
        mediaFiles,
        content,
      })
    },
  },
]
