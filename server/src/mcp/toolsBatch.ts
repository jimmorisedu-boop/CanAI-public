import { randomUUID } from 'node:crypto'
import { config } from '../config.js'
import { scheduleMediaSort } from '../mediaSort.js'
import { boardEventSubscriberCount, emitBoardViewport } from '../projectEvents.js'
import { loadProjectSnapshot, mutateProjectSnapshot } from '../projects.js'
import { assertPublicLinkUrlSyntax } from '../safeRemote.js'
import {
  assertValidSnapshot,
  finiteNumber,
  formatBoardUrl,
  ingestMediaToStorage,
  isRecord,
  normalizeSnapshot,
  resolveBoard,
  unlinkMediaUrls,
  type CanvasSnapshotShape,
} from './boardHelpers.js'
import {
  ARRANGE_MODES,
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
  type PreparedMediaPayload,
} from './canvasMutations.js'
import { renderCanvasPreview, type PreviewImageFormat } from './previewRenderer.js'
import { jsonTextResult, McpToolError, type McpContentBlock, type RegisteredMcpTool } from './types.js'

const MAX_BATCH_OPERATIONS = 50
const REF_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/u

const BATCH_OP_ALLOWED_KEYS: Record<string, readonly string[]> = {
  add_text: ['op', 'ref', 'text', 'x', 'y', 'w', 'h', 'fontSize', 'name', 'mark', 'nearItemId', 'allowOverlap'],
  add_media: ['op', 'ref', 'filePath', 'url', 'base64', 'mimeType', 'mediaSrc', 'x', 'y', 'w', 'h', 'name', 'mark', 'isVoiceNote', 'voiceTranscript', 'targetItemId', 'nearItemId', 'allowOverlap'],
  add_link: ['op', 'ref', 'url', 'x', 'y', 'nearItemId', 'resolvePreview', 'allowOverlap'],
  update_items: ['op', 'updates', 'allowOverlap'],
  delete_items: ['op', 'itemIds', 'mode'],
  restore_archived: ['op', 'itemIds', 'allowOverlap'],
  duplicate_items: ['op', 'refs', 'itemIds', 'offsetX', 'offsetY', 'allowOverlap'],
  arrange_items: ['op', 'itemIds', 'mode', 'columns', 'gap', 'anchorX', 'anchorY', 'allowOverlap'],
  reorder_items: ['op', 'itemIds', 'position'],
  manage_pins: ['op', 'action', 'slot', 'itemId'],
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed)
  const unknown = Object.keys(obj).filter((k) => !allowedSet.has(k))
  if (unknown.length > 0) {
    throw new McpToolError(`Unknown field(s) in ${label}: ${unknown.join(', ')}`, 'INVALID_ARGS')
  }
}

function validateDeclaredRef(rawRef: unknown, declaredRefs: Set<string>, label: string): string | undefined {
  if (rawRef === undefined) return undefined
  if (typeof rawRef !== 'string' || !REF_NAME_RE.test(rawRef)) {
    throw new McpToolError(`Invalid ref in ${label}: expected 1..64 chars [A-Za-z0-9_-]`, 'INVALID_ARGS')
  }
  if (declaredRefs.has(rawRef)) {
    throw new McpToolError(`Duplicate batch ref "${rawRef}"`, 'INVALID_ARGS')
  }
  declaredRefs.add(rawRef)
  return rawRef
}

function checkRefToken(token: unknown, availableRefs: ReadonlySet<string>, label: string): void {
  if (typeof token !== 'string') return
  if (token.startsWith('$')) {
    const refName = token.slice(1)
    if (!refName || !availableRefs.has(refName)) {
      throw new McpToolError(`Unknown batch ref "${token}" in ${label}`, 'INVALID_ARGS')
    }
  }
}

function resolveRefToken(token: string, refMap: ReadonlyMap<string, string>): string {
  if (!token.startsWith('$')) return token
  const refName = token.slice(1)
  const resolved = refMap.get(refName)
  if (!resolved) {
    throw new McpToolError(`Unknown batch ref "${token}"`, 'INVALID_ARGS')
  }
  return resolved
}

function validateNonEmptyIdArray(raw: unknown, availableRefs: ReadonlySet<string>, label: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((id): id is string => typeof id === 'string' && id.trim().length > 0)) {
    throw new McpToolError(`${label} must be a non-empty array of item IDs`, 'INVALID_ARGS')
  }
  for (const token of raw) {
    checkRefToken(token, availableRefs, label)
  }
  return raw
}

interface ParsedFocusViewport {
  mode: 'reveal' | 'fit' | 'camera'
  itemIds?: string[]
  camera?: { x: number; y: number; scale: number }
}

function parseFocusViewport(raw: unknown, allDeclaredRefs: ReadonlySet<string>): ParsedFocusViewport | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    throw new McpToolError('focusViewport must be an object', 'INVALID_ARGS')
  }
  assertAllowedKeys(raw, ['mode', 'itemIds', 'camera'], 'focusViewport')
  const mode = raw.mode
  if (mode === 'fit') {
    return { mode }
  }
  if (mode === 'reveal') {
    const itemIds = validateNonEmptyIdArray(raw.itemIds, allDeclaredRefs, 'focusViewport.itemIds')
    return { mode, itemIds }
  }
  if (mode === 'camera') {
    const cam = isRecord(raw.camera) ? raw.camera : null
    if (cam) assertAllowedKeys(cam, ['x', 'y', 'scale'], 'focusViewport.camera')
    const x = finiteNumber(cam?.x)
    const y = finiteNumber(cam?.y)
    const scale = finiteNumber(cam?.scale)
    if (x === undefined || y === undefined || scale === undefined || scale <= 0 || scale > 100) {
      throw new McpToolError('focusViewport.camera requires valid { x, y, scale (0..100] }', 'INVALID_ARGS')
    }
    return { mode, camera: { x, y, scale } }
  }
  throw new McpToolError('focusViewport.mode must be reveal, fit, or camera', 'INVALID_ARGS')
}

interface PreparedOpData {
  media?: PreparedMediaPayload
  linkPayload?: Record<string, unknown>
}

export const batchTools: RegisteredMcpTool[] = [
  {
    definition: {
      name: 'canvas_batch',
      title: 'Atomic Batch Board Operations',
      description: 'Execute 1..50 board mutations (add_text, add_media, add_link, update_items, delete_items, restore_archived, duplicate_items, arrange_items, reorder_items, manage_pins) in a single atomic transaction with $ref linking, automatic overlap avoidance, optional focusViewport, and optional includePreview.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string', description: 'Board ID or CanAI board URL (optional if one board is open or exists).' },
          operations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: Object.keys(BATCH_OP_ALLOWED_KEYS),
                },
              },
              required: ['op'],
            },
            description: 'Ordered list of 1..50 operations. add_text/add_media/add_link accept ref; duplicate_items accepts refs[]; later ops can reference "$<ref>" in itemId, itemIds[], or nearItemId.',
          },
          focusViewport: {
            type: 'object',
            properties: {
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
          },
          includePreview: { type: 'boolean', description: 'Render and attach a visual overview image after commit (default false).' },
          previewFormat: { type: 'string', enum: ['webp', 'jpeg', 'png'], description: 'Format for includePreview (default "webp").' },
          previewMaxSize: { type: 'number', description: 'Max dimension for includePreview (256..2048, default 1280).' },
        },
        required: ['operations'],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
    },
    handler: async (args, ctx) => {
      const port = ctx.port?.() ?? config.port
      if (!Array.isArray(args.operations) || args.operations.length === 0) {
        throw new McpToolError('operations must be a non-empty array', 'INVALID_ARGS')
      }
      if (args.operations.length > MAX_BATCH_OPERATIONS) {
        throw new McpToolError(`Too many operations in batch (maximum ${MAX_BATCH_OPERATIONS})`, 'LIMIT_EXCEEDED')
      }

      const rawPreviewFormat = args.previewFormat === undefined ? 'webp' : args.previewFormat
      if (rawPreviewFormat !== 'webp' && rawPreviewFormat !== 'jpeg' && rawPreviewFormat !== 'png') {
        throw new McpToolError('previewFormat must be webp, jpeg, or png', 'INVALID_ARGS')
      }
      const previewFormat: PreviewImageFormat = rawPreviewFormat
      const previewMaxSize = finiteNumber(args.previewMaxSize)
      if (args.previewMaxSize !== undefined && (previewMaxSize === undefined || previewMaxSize < 256 || previewMaxSize > 2048)) {
        throw new McpToolError('previewMaxSize must be between 256 and 2048', 'INVALID_ARGS')
      }

      const ops = args.operations as unknown[]
      const availableRefs = new Set<string>()
      const parsedUrls = new Map<number, URL>()

      for (let i = 0; i < ops.length; i += 1) {
        const rawOp = ops[i]
        const label = `operations[${i}]`
        if (!isRecord(rawOp) || typeof rawOp.op !== 'string') {
          throw new McpToolError(`${label} must be an object with op`, 'INVALID_ARGS')
        }
        const opName = rawOp.op
        const allowed = BATCH_OP_ALLOWED_KEYS[opName]
        if (!allowed) {
          throw new McpToolError(`Unsupported op "${opName}" at ${label}`, 'INVALID_ARGS')
        }
        assertAllowedKeys(rawOp, allowed, label)

        if (opName === 'add_text') {
          checkRefToken(rawOp.nearItemId, availableRefs, `${label}.nearItemId`)
          validateAddTextInput({
            text: rawOp.text,
            x: rawOp.x,
            y: rawOp.y,
            w: rawOp.w,
            h: rawOp.h,
            fontSize: rawOp.fontSize,
            name: rawOp.name,
            mark: rawOp.mark,
            nearItemId: rawOp.nearItemId,
            allowOverlap: rawOp.allowOverlap,
          })
          validateDeclaredRef(rawOp.ref, availableRefs, label)
        } else if (opName === 'add_media') {
          checkRefToken(rawOp.nearItemId, availableRefs, `${label}.nearItemId`)
          checkRefToken(rawOp.targetItemId, availableRefs, `${label}.targetItemId`)
          validateAddMediaGeometry({
            x: rawOp.x,
            y: rawOp.y,
            w: rawOp.w,
            h: rawOp.h,
            isVoiceNote: rawOp.isVoiceNote,
            voiceTranscript: rawOp.voiceTranscript,
            targetItemId: rawOp.targetItemId,
          })
          validateDeclaredRef(rawOp.ref, availableRefs, label)
        } else if (opName === 'add_link') {
          checkRefToken(rawOp.nearItemId, availableRefs, `${label}.nearItemId`)
          if ((finiteNumber(rawOp.x) !== undefined) !== (finiteNumber(rawOp.y) !== undefined)) {
            throw new McpToolError(`Provide both x and y coordinates, or omit both at ${label}`, 'INVALID_ARGS')
          }
          if (typeof rawOp.url !== 'string' || !rawOp.url.trim()) {
            throw new McpToolError(`url is required at ${label}`, 'INVALID_ARGS')
          }
          let parsed: URL
          try {
            parsed = new URL(rawOp.url.trim())
          } catch {
            throw new McpToolError(`Invalid URL at ${label}`, 'INVALID_ARGS')
          }
          try {
            assertPublicLinkUrlSyntax(parsed)
          } catch (error) {
            throw new McpToolError(
              error instanceof Error ? error.message : 'Only public http/https URLs without embedded credentials are allowed',
              'INVALID_ARGS',
            )
          }
          parsedUrls.set(i, parsed)
          validateDeclaredRef(rawOp.ref, availableRefs, label)
        } else if (opName === 'update_items') {
          const patches = validateUpdateItemsInput({ updates: rawOp.updates, allowOverlap: rawOp.allowOverlap })
          const updateAllowed = ['itemId', 'x', 'y', 'w', 'h', 'rotation', 'text', 'fontSize', 'name', 'mark', 'muted', 'isVoiceNote', 'voiceTranscript', 'targetItemId']
          for (let pIdx = 0; pIdx < patches.length; pIdx += 1) {
            assertAllowedKeys(patches[pIdx]!, updateAllowed, `${label}.updates[${pIdx}]`)
            checkRefToken(patches[pIdx]!.itemId, availableRefs, `${label}.updates[${pIdx}].itemId`)
            checkRefToken(patches[pIdx]!.targetItemId, availableRefs, `${label}.updates[${pIdx}].targetItemId`)
          }
        } else if (opName === 'delete_items') {
          validateNonEmptyIdArray(rawOp.itemIds, availableRefs, `${label}.itemIds`)
          if (rawOp.mode !== undefined && rawOp.mode !== 'archive' && rawOp.mode !== 'delete') {
            throw new McpToolError(`mode must be archive or delete at ${label}`, 'INVALID_ARGS')
          }
        } else if (opName === 'restore_archived') {
          validateNonEmptyIdArray(rawOp.itemIds, availableRefs, `${label}.itemIds`)
        } else if (opName === 'duplicate_items') {
          const ids = validateNonEmptyIdArray(rawOp.itemIds, availableRefs, `${label}.itemIds`)
          if (rawOp.refs !== undefined) {
            if (!Array.isArray(rawOp.refs) || rawOp.refs.length > ids.length) {
              throw new McpToolError(`refs in ${label} must be an array with at most ${ids.length} entries`, 'INVALID_ARGS')
            }
            if (rawOp.refs.length > 0 && new Set(ids).size !== ids.length) {
              throw new McpToolError(`duplicate_items itemIds in ${label} must not contain duplicates when refs are provided`, 'INVALID_ARGS')
            }
            for (const r of rawOp.refs) {
              validateDeclaredRef(r, availableRefs, `${label}.refs`)
            }
          }
        } else if (opName === 'arrange_items') {
          if (!ARRANGE_MODES.has(rawOp.mode as never)) {
            throw new McpToolError(`Invalid arrange mode at ${label}`, 'INVALID_ARGS')
          }
          if (rawOp.itemIds !== undefined) {
            if (!Array.isArray(rawOp.itemIds) || !rawOp.itemIds.every((id): id is string => typeof id === 'string' && id.trim().length > 0)) {
              throw new McpToolError(`${label}.itemIds must be an array of item IDs`, 'INVALID_ARGS')
            }
            for (const token of rawOp.itemIds) {
              checkRefToken(token, availableRefs, `${label}.itemIds`)
            }
          }
        } else if (opName === 'reorder_items') {
          validateNonEmptyIdArray(rawOp.itemIds, availableRefs, `${label}.itemIds`)
          if (rawOp.position !== 'front' && rawOp.position !== 'back' && rawOp.position !== 'forward' && rawOp.position !== 'backward') {
            throw new McpToolError(`position must be front, back, forward, or backward at ${label}`, 'INVALID_ARGS')
          }
        } else if (opName === 'manage_pins') {
          const parsedPin = validateManagePinsInput({ action: rawOp.action, slot: rawOp.slot, itemId: rawOp.itemId })
          if (parsedPin.action === 'pin') {
            if (!parsedPin.itemId) throw new McpToolError(`itemId is required for pin at ${label}`, 'INVALID_ARGS')
            checkRefToken(parsedPin.itemId, availableRefs, `${label}.itemId`)
          }
        }
      }

      const focusViewport = parseFocusViewport(args.focusViewport, availableRefs)
      const board = await resolveBoard(args.boardId)

      const preparedByIndex = new Map<number, PreparedOpData>()
      const createdDiskUrls: string[] = []
      try {
        for (let i = 0; i < ops.length; i += 1) {
          const rawOp = ops[i] as Record<string, unknown>
          if (rawOp.op === 'add_media') {
            const media = await ingestMediaToStorage({
              filePath: typeof rawOp.filePath === 'string' ? rawOp.filePath : undefined,
              url: typeof rawOp.url === 'string' ? rawOp.url : undefined,
              base64: typeof rawOp.base64 === 'string' ? rawOp.base64 : undefined,
              mimeType: typeof rawOp.mimeType === 'string' ? rawOp.mimeType : undefined,
              mediaSrc: typeof rawOp.mediaSrc === 'string' ? rawOp.mediaSrc : undefined,
              isVoiceNote: rawOp.isVoiceNote === true,
            })
            if (media.createdOnDisk) createdDiskUrls.push(media.src)
            preparedByIndex.set(i, { media })
          } else if (rawOp.op === 'add_link') {
            const parsed = parsedUrls.get(i)!
            let linkPayload: Record<string, unknown> = {
              url: parsed.toString(),
              normalizedUrl: parsed.toString(),
              provider: 'direct',
              sourceLabel: parsed.hostname.slice(0, 100),
              title: parsed.hostname.slice(0, 500),
              state: 'ready',
              entries: [],
            }
            if (rawOp.resolvePreview !== false && ctx.mediaImportManager) {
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
            preparedByIndex.set(i, { linkPayload })
          }
        }
      } catch (error) {
        await unlinkMediaUrls(createdDiskUrls)
        throw error
      }

      let refMap = new Map<string, string>()
      let createdIds: string[] = []
      let opResults: Array<Record<string, unknown>> = []
      let activeImportIds: string[] = []
      let savedSnap = null as CanvasSnapshotShape | null
      let savedRevision: number | undefined

      let outcome: Awaited<ReturnType<typeof mutateProjectSnapshot>>
      const mutateOptions: { emitEvent?: boolean; onSavedRevision: (rev: number) => void } = {
        onSavedRevision: (rev) => {
          savedRevision = rev
        },
      }
      try {
        outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
          refMap = new Map<string, string>()
          createdIds = []
          opResults = []
          activeImportIds = []
          savedSnap = null

          const snap = normalizeSnapshot(raw)
          let contentChanged = false
          let cameraChanged = false

          for (let i = 0; i < ops.length; i += 1) {
            const rawOp = ops[i] as Record<string, unknown>
            const opName = String(rawOp.op)

            if (opName === 'add_text') {
              const id = randomUUID()
              const nearItemId = typeof rawOp.nearItemId === 'string' && rawOp.nearItemId.trim()
                ? resolveRefToken(rawOp.nearItemId.trim(), refMap)
                : undefined
              const res = mutateAddText(snap, {
                id,
                text: rawOp.text,
                x: rawOp.x,
                y: rawOp.y,
                w: rawOp.w,
                h: rawOp.h,
                fontSize: rawOp.fontSize,
                name: rawOp.name,
                mark: rawOp.mark,
                nearItemId,
                allowOverlap: rawOp.allowOverlap,
              })
              if (typeof rawOp.ref === 'string') refMap.set(rawOp.ref, id)
              createdIds.push(id)
              contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                ...(typeof rawOp.ref === 'string' ? { ref: rawOp.ref } : {}),
                item: res.item,
                ...(res.adjustedPosition ? { adjustedPosition: res.adjustedPosition } : {}),
              })
            } else if (opName === 'add_media') {
              const id = randomUUID()
              const media = preparedByIndex.get(i)!.media!
              const nearItemId = typeof rawOp.nearItemId === 'string' && rawOp.nearItemId.trim()
                ? resolveRefToken(rawOp.nearItemId.trim(), refMap)
                : undefined
              const targetItemId = typeof rawOp.targetItemId === 'string' && rawOp.targetItemId.trim()
                ? resolveRefToken(rawOp.targetItemId.trim(), refMap)
                : undefined
              const res = mutateAddPreparedMedia(snap, media, {
                id,
                x: rawOp.x,
                y: rawOp.y,
                w: rawOp.w,
                h: rawOp.h,
                name: rawOp.name,
                mark: rawOp.mark,
                isVoiceNote: rawOp.isVoiceNote,
                voiceTranscript: rawOp.voiceTranscript,
                targetItemId,
                nearItemId,
                allowOverlap: rawOp.allowOverlap,
              })
              if (typeof rawOp.ref === 'string') refMap.set(rawOp.ref, id)
              createdIds.push(id)
              contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                ...(typeof rawOp.ref === 'string' ? { ref: rawOp.ref } : {}),
                item: res.item,
                ...(res.adjustedPosition ? { adjustedPosition: res.adjustedPosition } : {}),
              })
            } else if (opName === 'add_link') {
              const id = randomUUID()
              const linkPayload = preparedByIndex.get(i)!.linkPayload!
              const nearItemId = typeof rawOp.nearItemId === 'string' && rawOp.nearItemId.trim()
                ? resolveRefToken(rawOp.nearItemId.trim(), refMap)
                : undefined
              const res = mutateAddPreparedLink(snap, linkPayload, {
                id,
                x: rawOp.x,
                y: rawOp.y,
                nearItemId,
                allowOverlap: rawOp.allowOverlap,
              })
              if (typeof rawOp.ref === 'string') refMap.set(rawOp.ref, id)
              createdIds.push(id)
              contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                ...(typeof rawOp.ref === 'string' ? { ref: rawOp.ref } : {}),
                item: res.item,
                ...(res.adjustedPosition ? { adjustedPosition: res.adjustedPosition } : {}),
              })
            } else if (opName === 'update_items') {
              const resolvedUpdates = (rawOp.updates as Array<Record<string, unknown>>).map((patch) => ({
                ...patch,
                itemId: resolveRefToken(String(patch.itemId), refMap),
                ...(typeof patch.targetItemId === 'string' && patch.targetItemId.trim()
                  ? { targetItemId: resolveRefToken(patch.targetItemId.trim(), refMap) }
                  : {}),
              }))
              const res = mutateUpdateItems(snap, {
                updates: resolvedUpdates,
                allowOverlap: rawOp.allowOverlap,
              })
              if (res.changed) contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                updatedIds: res.updatedIds,
                missingIds: res.missingIds,
                ...(res.ignoredFields.length > 0 ? { ignoredFields: res.ignoredFields } : {}),
                ...(res.adjustedItems.length > 0 ? { adjustedItems: res.adjustedItems } : {}),
              })
            } else if (opName === 'delete_items') {
              const resolvedIds = (rawOp.itemIds as string[]).map((id) => resolveRefToken(id, refMap))
              const res = mutateDeleteItems(snap, { itemIds: resolvedIds, mode: rawOp.mode })
              activeImportIds.push(...res.activeImportIds)
              contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                mode: res.mode,
                removedIds: res.removedIds,
                ...(res.nonArchivableDeletedIds ? { nonArchivableDeletedIds: res.nonArchivableDeletedIds } : {}),
              })
            } else if (opName === 'restore_archived') {
              const resolvedIds = (rawOp.itemIds as string[]).map((id) => resolveRefToken(id, refMap))
              const res = mutateRestoreArchived(snap, { itemIds: resolvedIds, allowOverlap: rawOp.allowOverlap })
              if (res.restoredIds.length > 0) contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                restoredIds: res.restoredIds,
                ...(res.adjustedItems.length > 0 ? { adjustedItems: res.adjustedItems } : {}),
              })
            } else if (opName === 'duplicate_items') {
              const resolvedIds = (rawOp.itemIds as string[]).map((id) => resolveRefToken(id, refMap))
              const refNames = Array.isArray(rawOp.refs) ? (rawOp.refs as string[]) : []
              const res = mutateDuplicateItems(snap, {
                itemIds: resolvedIds,
                offsetX: rawOp.offsetX,
                offsetY: rawOp.offsetY,
                allowOverlap: rawOp.allowOverlap,
                strict: refNames.length > 0,
              })
              for (let cIdx = 0; cIdx < res.created.length; cIdx += 1) {
                const cloneId = String(res.created[cIdx]!.id)
                createdIds.push(cloneId)
                const refName = refNames[cIdx]
                if (typeof refName === 'string') refMap.set(refName, cloneId)
              }
              contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                created: res.created,
                ...(res.adjustedOffset ? { adjustedOffset: res.adjustedOffset } : {}),
              })
            } else if (opName === 'arrange_items') {
              const resolvedIds = Array.isArray(rawOp.itemIds)
                ? (rawOp.itemIds as string[]).map((id) => resolveRefToken(id, refMap))
                : undefined
              const res = mutateArrangeItems(snap, {
                itemIds: resolvedIds,
                mode: rawOp.mode,
                columns: rawOp.columns,
                gap: rawOp.gap,
                anchorX: rawOp.anchorX,
                anchorY: rawOp.anchorY,
                allowOverlap: rawOp.allowOverlap,
              })
              if (res.changed) contentChanged = true
              opResults.push({
                index: i,
                op: opName,
                mode: res.mode,
                arranged: res.arranged,
                ...(res.adjustedOffset ? { adjustedOffset: res.adjustedOffset } : {}),
              })
            } else if (opName === 'reorder_items') {
              const resolvedIds = (rawOp.itemIds as string[]).map((id) => resolveRefToken(id, refMap))
              const res = mutateReorderItems(snap, { itemIds: resolvedIds, position: rawOp.position })
              if (res.changed) contentChanged = true
              opResults.push({ index: i, op: opName, position: res.position, itemOrder: res.orderedIds })
            } else if (opName === 'manage_pins') {
              const resolvedItemId = typeof rawOp.itemId === 'string' && rawOp.itemId.trim()
                ? resolveRefToken(rawOp.itemId.trim(), refMap)
                : rawOp.itemId
              const res = mutateManagePins(snap, {
                action: rawOp.action,
                slot: rawOp.slot,
                itemId: resolvedItemId,
              })
              if (res.changed) contentChanged = true
              opResults.push({ index: i, op: opName, assets: res.assets })
            }
          }

          if (focusViewport?.mode === 'camera' && focusViewport.camera) {
            const c = focusViewport.camera
            if (snap.camera.x !== c.x || snap.camera.y !== c.y || snap.camera.scale !== c.scale) {
              snap.camera = { x: c.x, y: c.y, scale: c.scale }
              cameraChanged = true
            }
          }

          if (!contentChanged && !cameraChanged) {
            savedSnap = snap
            return null
          }
          mutateOptions.emitEvent = contentChanged || !cameraChanged
          assertValidSnapshot(snap)
          savedSnap = snap
          return snap
        }, 'mcp', mutateOptions)
      } catch (error) {
        await unlinkMediaUrls(createdDiskUrls)
        throw error
      }

      if (outcome === 'not-found') {
        await unlinkMediaUrls(createdDiskUrls)
        throw new McpToolError(`Board "${board.projectId}" not found`, 'BOARD_NOT_FOUND')
      }
      if (outcome !== 'saved' && createdDiskUrls.length > 0) {
        await unlinkMediaUrls(createdDiskUrls)
        throw new McpToolError('Could not save batch mutations to board', 'INTERNAL_ERROR')
      }

      if (createdDiskUrls.length > 0) scheduleMediaSort()
      for (const importId of activeImportIds) {
        await ctx.mediaImportManager?.cancel(importId).catch(() => undefined)
      }

      let viewportInfo: Record<string, unknown> | undefined
      if (focusViewport) {
        const openClientCount = boardEventSubscriberCount(board.projectId)
        if (focusViewport.mode === 'fit') {
          emitBoardViewport(board.projectId, { kind: 'fit' })
          viewportInfo = { mode: 'fit', deliveredToOpenClients: openClientCount > 0, openClientCount }
        } else if (focusViewport.mode === 'reveal') {
          const itemIds = (focusViewport.itemIds ?? []).map((id) => resolveRefToken(id, refMap))
          emitBoardViewport(board.projectId, { kind: 'reveal', itemIds })
          viewportInfo = { mode: 'reveal', itemIds, deliveredToOpenClients: openClientCount > 0, openClientCount }
        } else if (focusViewport.mode === 'camera' && focusViewport.camera) {
          emitBoardViewport(board.projectId, { kind: 'camera', camera: focusViewport.camera }, savedRevision)
          viewportInfo = { mode: 'camera', camera: focusViewport.camera, deliveredToOpenClients: openClientCount > 0, openClientCount }
        }
      }

      const extraBlocks: McpContentBlock[] = []
      let previewInfo: Record<string, unknown> | undefined
      if (args.includePreview === true) {
        let previewSnap = savedSnap
        if (!previewSnap) {
          const reloaded = await loadProjectSnapshot(board.projectId)
          previewSnap = normalizeSnapshot(reloaded?.snapshot)
        }
        const rendered = await renderCanvasPreview(previewSnap, {
          format: previewFormat,
          maxSize: previewMaxSize ?? 1280,
        })
        extraBlocks.push({ type: 'image', data: rendered.imageBase64, mimeType: rendered.mimeType })
        previewInfo = {
          width: rendered.width,
          height: rendered.height,
          mimeType: rendered.mimeType,
          worldBounds: rendered.worldBounds,
          renderedItems: rendered.renderedItems,
          renderedPending: rendered.renderedPending,
          truncatedImages: rendered.truncatedImages,
        }
      }

      return jsonTextResult(
        {
          boardId: board.projectId,
          boardUrl: formatBoardUrl(board.projectId, port),
          ...(savedRevision !== undefined ? { revision: savedRevision } : {}),
          operationCount: ops.length,
          refs: Object.fromEntries(refMap.entries()),
          createdIds,
          results: opResults,
          ...(viewportInfo ? { viewport: viewportInfo } : {}),
          ...(previewInfo ? { preview: previewInfo } : {}),
        },
        extraBlocks,
      )
    },
  },
]
