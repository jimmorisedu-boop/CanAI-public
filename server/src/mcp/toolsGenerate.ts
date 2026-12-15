import { randomUUID } from 'node:crypto'
import { promptSettingIssue, renderReferenceTokens } from '../../../packages/assistant-generation/contract.js'
import { boardBusy } from '../boardPresence.js'
import { freeSpotFor, markMcpCanvasJobFailed, placedItem, probeCanvasResultSize, type CanvasJobTarget } from '../canvasDelivery.js'
import { ensurePlacedItemNoOverlap } from '../canvasGeometry.js'
import { CATALOG, normalizeEndpoint } from '../catalog.js'
import { applyRuntimeCatalogOverlay, catalogLibrary } from '../catalogLibrary.js'
import { config } from '../config.js'
import { parseParams } from '../generationParams.js'
import { JobLimitError, jobs, MAX_LIVE_JOBS, type Job, type JobKind } from '../jobs.js'
import { publicLocalJob } from '../jobWait.js'
import { buildMacroInputSnapshot, deliveringNodeIds, GENERATIVE_KINDS, type MacroGraph } from '../macroGraph.js'
import { cancelMacroRun, getMacroRun, listMacroRuns, startMacroRun } from '../macroRuns.js'
import { modelExecutionError, validateModelParams } from '../modelParams.js'
import { effectiveCatalogPreset, validateModelRefs } from '../modelRefLimits.js'
import { isSafeProjectId, loadProjectSnapshot, mutateProjectSnapshot } from '../projects.js'
import { MAX_PROMPT_CHARS } from '../promptLimits.js'
import type { IncomingRef } from '../refs.js'
import {
  editionCatalogDefaults,
  selectEditionGenerationRoute,
  syncEditionModelVisibility,
} from '../routesEditionAdapter.js'
import { cancelJobById, persistAndEnqueueJob } from '../runner.js'
import { loadSettings } from '../settings.js'
import { workflowStore } from '../workflows.js'
import {
  assertValidSnapshot,
  extractBoardIdInput,
  finiteNumber,
  isRecord,
  itemAabb,
  normalizeSnapshot,
  placeNearOrFree,
  resolveBoard,
  toObstacleBox,
  type PlacementAdjustment,
} from './boardHelpers.js'
import { loadImageAsMcpBlock } from './previewRenderer.js'
import { jsonTextResult, McpToolError, type McpContentBlock, type RegisteredMcpTool } from './types.js'

async function waitForLocalJobs(ids: string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const allTerminal = ids.every((id) => {
      const job = jobs.get(id)
      return !job || job.status === 'done' || job.status === 'error'
    })
    if (allTerminal) return
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(10, deadline - Date.now()))))
  }
}

function estimatedRatio(params: Record<string, unknown>, refs: IncomingRef[], items: ReadonlyArray<Record<string, unknown>>, refIds: string[]): number {
  const aspect = typeof params.aspect_ratio === 'string' ? params.aspect_ratio : ''
  const ratioMatch = /^(\d+):(\d+)$/.exec(aspect)
  if (ratioMatch) {
    const rw = Number(ratioMatch[1])
    const rh = Number(ratioMatch[2])
    if (rw > 0 && rh > 0) return rh / rw
  }
  const firstVisual = items.find((item) => refIds.includes(String(item.id)) && (item.kind === 'image' || item.kind === 'video'))
  if (firstVisual) {
    const w = Number(firstVisual.w)
    const h = Number(firstVisual.h)
    if (w > 0 && h > 0) return h / w
  }
  void refs
  return 1
}

function isLocalCanvasTarget(target: Job['target']): target is CanvasJobTarget {
  return Boolean(target && target.kind === 'canvas' && (!target.source || target.source === 'local'))
}

async function deliverMcpJob(projectId: string, jobId: string): Promise<Record<string, unknown> | null> {
  const job = jobs.get(jobId)
  if (!job || job.status !== 'done' || (!job.result?.url && !job.result?.text)) return null

  const size = job.result?.url ? await probeCanvasResultSize(job.result.url, job.result) : null

  let placedRecord: Record<string, unknown> | null = null
  const outcome = await mutateProjectSnapshot(projectId, (raw) => {
    placedRecord = null
    const snap = normalizeSnapshot(raw)
    const existing = snap.items.find((item) => item.sourceJobId === job.id)
    if (existing) {
      placedRecord = existing
      return null
    }
    if (snap.archive.some((item) => item.sourceJobId === job.id)) return null
    const slot = snap.pending.find((entry) => entry.jobId === job.id || entry.id === (job.target?.kind === 'canvas' ? job.target.placeholderId : ''))
    const remainingPending = slot ? snap.pending.filter((entry) => entry !== slot) : snap.pending
    const box = slot ?? freeSpotFor([...snap.items, ...snap.pending], size)
    placedRecord = placedItem(job, box, size)
    ensurePlacedItemNoOverlap(placedRecord, box, [...snap.items, ...remainingPending].map(toObstacleBox))
    snap.items.push(placedRecord)
    snap.pending = remainingPending
    assertValidSnapshot(snap)
    return snap
  }, 'mcp')

  if (outcome === 'saved' && job.deliveredAt === undefined) {
    job.deliveredAt = Date.now()
    await jobs.persistNow().catch(() => undefined)
  }
  return placedRecord
}

async function collectDeliveredItems(projectId: string, jobIds: string[]): Promise<Map<string, Record<string, unknown>>> {
  const placed = new Map<string, Record<string, unknown>>()
  for (const jobId of jobIds) {
    const item = await deliverMcpJob(projectId, jobId)
    if (item) placed.set(jobId, item)
  }
  if (placed.size === jobIds.length) return placed
  for (let attempt = 0; attempt < 20; attempt++) {
    const loaded = await loadProjectSnapshot(projectId)
    const snap = normalizeSnapshot(loaded?.snapshot)
    for (const item of snap.items) {
      if (typeof item.sourceJobId === 'string' && jobIds.includes(item.sourceJobId)) {
        placed.set(item.sourceJobId, item)
      }
    }
    const allAccounted = jobIds.every((id) => {
      if (placed.has(id)) return true
      if (snap.archive.some((item) => item.sourceJobId === id)) return true
      const j = jobs.get(id)
      return !j || j.status === 'error'
    })
    if (allAccounted || !boardBusy(projectId)) return placed
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return placed
}

export const generationTools: RegisteredMcpTool[] = [
  {
    definition: {
      name: 'canvas_list_models',
      title: 'List Available Generation Models',
      description: 'List curated fal.ai models configured in CanAI (with IDs, supported references, pricing, and parameter specs) plus current defaults.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['image', 'video', 'audio', 'text'] },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      await syncEditionModelVisibility()
      const kind = typeof args.kind === 'string' ? args.kind : null
      const library = catalogLibrary.view()
      const effectiveModels = applyRuntimeCatalogOverlay(library.models)
      const effectiveDefaults = editionCatalogDefaults(library.defaults, effectiveModels)
      const models = effectiveModels
        .filter((m) => (!kind || m.kind === kind) && m.lifecycle !== 'disabled')
        .map((m) => ({
          id: m.id,
          name: m.name,
          kind: m.kind,
          refs: Boolean(m.refs),
          videoRefs: Boolean(m.videoRefs),
          pairId: m.pairId ?? null,
          videoPairId: m.videoPairId ?? null,
          canvasHidden: Boolean(m.canvasHidden),
          refTagStyle: m.refTagStyle ?? null,
          englishPromptOnly: Boolean(m.englishPromptOnly),
          minImageRefs: m.minImageRefs ?? null,
          maxImageRefs: m.maxImageRefs ?? null,
          maxVideoRefs: m.maxVideoRefs ?? null,
          maxAudioRefs: m.maxAudioRefs ?? null,
          maxTotalRefs: m.maxTotalRefs ?? null,
          inputModalities: m.inputModalities ?? null,
          params: m.params ?? [],
          pricing: m.pricing ?? m.textPricing ?? null,
        }))
      return jsonTextResult({ defaults: effectiveDefaults, models })
    },
  },
  {
    definition: {
      name: 'canvas_generate',
      title: 'Generate Media or Text on Canvas',
      description: 'Start an AI generation (image, video, audio, or text) via fal.ai (or mock mode if CANAI_MOCK=1), placing placeholders in free space (or avoiding overlaps unless allowOverlap=true) and optionally waiting for completion.',
      inputSchema: {
        type: 'object',
        properties: {
          boardId: { type: 'string' },
          kind: { type: 'string', enum: ['image', 'video', 'audio', 'text'] },
          prompt: { type: 'string' },
          model: { type: 'string', description: 'Optional model ID from canvas_list_models or fal endpoint.' },
          params: { type: 'object', description: 'Optional model-specific parameters.' },
          referenceItemIds: { type: 'array', items: { type: 'string' }, description: 'Canvas item IDs to use as image/video/audio/text references.' },
          count: { type: 'number', description: 'Number of variants (1..4, default 1).' },
          x: { type: 'number', description: 'Optional preferred world X. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          y: { type: 'number', description: 'Optional preferred world Y. Omit to auto-place in free space; if occupied, CanAI shifts to the nearest free spot unless allowOverlap=true.' },
          allowOverlap: { type: 'boolean', description: 'Allow placing generation placeholders on top of existing items or pending placeholders (default false).' },
          wait: { type: 'boolean', description: 'Wait up to waitTimeoutSec for jobs to finish and place results (default false).' },
          waitTimeoutSec: { type: 'number', description: 'Seconds to wait when wait=true (1..120, default 60).' },
          includeImage: { type: 'boolean', description: 'Attach generated image pixels when finished (default true when wait=true and kind=image).' },
        },
        required: ['kind', 'prompt'],
        additionalProperties: false,
      },
      annotations: { openWorldHint: true },
    },
    handler: async (args, ctx) => {
      if (ctx.isShuttingDown()) throw new McpToolError('CanAI is shutting down; try again after restart', 'SHUTTING_DOWN')
      const settings = await loadSettings()
      if (!config.mockMode && settings.mcpAllowGeneration !== true) {
        throw new McpToolError('AI generation via MCP is disabled in CanAI Settings -> MCP', 'GENERATION_DISABLED')
      }

      const kind = args.kind as JobKind
      if (kind !== 'image' && kind !== 'video' && kind !== 'audio' && kind !== 'text') {
        throw new McpToolError('kind must be image, video, audio, or text', 'INVALID_ARGS')
      }
      if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new McpToolError('prompt is empty', 'INVALID_ARGS')
      if (args.prompt.length > MAX_PROMPT_CHARS) throw new McpToolError(`prompt exceeds ${MAX_PROMPT_CHARS} chars`, 'INVALID_ARGS')
      const prompt = args.prompt.trim()
      if ((finiteNumber(args.x) !== undefined) !== (finiteNumber(args.y) !== undefined)) {
        throw new McpToolError('Provide both x and y coordinates, or omit both', 'INVALID_ARGS')
      }
      const board = await resolveBoard(args.boardId)
      const count = Math.max(1, Math.min(4, Math.round(finiteNumber(args.count) ?? 1)))

      if (jobs.liveCount() + count > MAX_LIVE_JOBS) {
        throw new McpToolError('Too many active generations — wait for current jobs to finish', 'LIMIT_EXCEEDED')
      }

      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found', 'BOARD_NOT_FOUND')
      const currentSnap = normalizeSnapshot(loaded.snapshot)
      if (currentSnap.pending.length + count > 200) {
        throw new McpToolError('Too many pending items on board (limit 200)', 'LIMIT_EXCEEDED')
      }

      const refItemIds = Array.isArray(args.referenceItemIds)
        ? args.referenceItemIds.filter((id): id is string => typeof id === 'string')
        : []
      if (refItemIds.length > 50) {
        throw new McpToolError('Too many reference items (maximum 50)', 'LIMIT_EXCEEDED')
      }
      const refs: IncomingRef[] = []
      for (const refId of refItemIds) {
        const item = currentSnap.items.find((entry) => entry.id === refId)
        if (!item) throw new McpToolError(`Reference item "${refId}" not found on board`, 'ITEM_NOT_FOUND')
        if (item.kind === 'text' && typeof item.text === 'string') {
          if (item.text.length > 8000) throw new McpToolError(`Text reference "${refId}" exceeds 8000 characters`, 'INVALID_ARGS')
          refs.push({ kind: 'text', text: item.text })
        } else if ((item.kind === 'image' || item.kind === 'video' || item.kind === 'audio') && typeof item.src === 'string') {
          refs.push({ kind: item.kind, src: item.src })
        } else {
          throw new McpToolError(`Item "${refId}" (${String(item.kind)}) cannot be used as a generation reference`, 'INVALID_ARGS')
        }
      }

      const rawModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
      if (rawModel && rawModel.length > 300) {
        throw new McpToolError('Model ID exceeds 300 characters', 'INVALID_ARGS')
      }
      await syncEditionModelVisibility()
      const effectiveModels = applyRuntimeCatalogOverlay(catalogLibrary.models())
      const effectiveDefaults = editionCatalogDefaults(catalogLibrary.view().defaults, effectiveModels)
      const catalogPreset = rawModel
        ? effectiveModels.find((preset) => preset.id === rawModel) ?? CATALOG.find((preset) => preset.id === rawModel)
        : undefined
      if (catalogPreset?.lifecycle === 'disabled') {
        throw new McpToolError(`Model "${rawModel}" is disabled and cannot be used`, 'INVALID_ARGS')
      }
      if (rawModel && !catalogPreset && !normalizeEndpoint(rawModel)) {
        throw new McpToolError('Only a catalog model ID or fal.ai owner/model endpoint is allowed', 'INVALID_ARGS')
      }
      const defaultSlot = kind === 'text' ? 'assistant' : kind
      const resolvedModel = rawModel
        ?? effectiveDefaults[defaultSlot]
        ?? catalogLibrary.defaultModelId(defaultSlot)
        ?? (kind === 'text' ? (settings.assistantModelId || 'gemini') : undefined)

      const params = parseParams(args.params, false)
      if (params === null) throw new McpToolError('Invalid generation params format', 'INVALID_ARGS')
      const execErr = modelExecutionError(resolvedModel, kind, refs)
      if (execErr) throw new McpToolError(execErr, 'INVALID_ARGS')
      const refErr = validateModelRefs(resolvedModel, kind, refs)
      if (refErr) throw new McpToolError(refErr, 'INVALID_ARGS')
      if (!validateModelParams(resolvedModel, kind, refs, params)) {
        throw new McpToolError('Parameters do not match the selected model', 'INVALID_ARGS')
      }
      if (kind === 'image' || kind === 'video') {
        const preset = effectiveCatalogPreset(resolvedModel, kind, refs)
        const effective = { ...Object.fromEntries((preset?.params ?? []).map((spec) => [spec.name, spec.default])), ...params }
        const issue = promptSettingIssue(prompt, effective)
        if (issue) throw new McpToolError(issue, 'INVALID_ARGS')
        try {
          renderReferenceTokens(prompt, refs.map((r) => r.kind), null)
        } catch (error) {
          throw new McpToolError((error as Error).message, 'INVALID_ARGS')
        }
      }

      let generationRoute: 'mock' | 'local'
      try {
        const route = await selectEditionGenerationRoute(undefined)
        generationRoute = route === 'mock' ? 'mock' : 'local'
      } catch (error) {
        throw new McpToolError(error instanceof Error ? error.message : 'Generation route unavailable', 'INTERNAL_ERROR')
      }

      const modelLabel = effectiveModels.find((m) => m.id === resolvedModel)?.name
        ?? CATALOG.find((m) => m.id === resolvedModel)?.name
        ?? resolvedModel
        ?? kind
      const ratio = estimatedRatio(params, refs, currentSnap.items, refItemIds)
      const cardW = kind === 'audio' ? 320 : 440
      const cardH = kind === 'audio' ? 96 : Math.max(80, Math.round(cardW * ratio))
      const gap = 32
      const createdJobs: Array<{ jobId: string; placeholderId: string; job: Job }> = []
      try {
        for (let i = 0; i < count; i++) {
          const placeholderId = randomUUID()
          const job = jobs.create(kind, prompt, refs, resolvedModel, params, {
            kind: 'canvas',
            projectId: board.projectId,
            placeholderId,
            source: 'local',
            origin: 'mcp',
          })
          job.generationRoute = generationRoute
          createdJobs.push({ jobId: job.id, placeholderId, job })
        }
      } catch (error) {
        for (const entry of createdJobs) jobs.remove(entry.jobId)
        if (error instanceof JobLimitError) throw new McpToolError(error.message, 'LIMIT_EXCEEDED')
        throw error
      }

      const stripW = count * cardW + (count - 1) * gap
      let adjustedPosition: PlacementAdjustment | undefined
      let savedOutcome: 'saved' | 'not-found' | 'skipped' = 'not-found'
      try {
        savedOutcome = await mutateProjectSnapshot(board.projectId, (raw) => {
          adjustedPosition = undefined
          const snap = normalizeSnapshot(raw)
          if (snap.pending.length + count > 200) {
            throw new McpToolError('Too many pending items on board (limit 200)', 'LIMIT_EXCEEDED')
          }
          const firstRefId = refItemIds.length ? snap.items.find((i) => i.id === refItemIds[0])?.id : undefined
          const pos = placeNearOrFree([...snap.items, ...snap.pending], { width: stripW, height: cardH }, {
            x: finiteNumber(args.x),
            y: finiteNumber(args.y),
            nearItemId: typeof firstRefId === 'string' ? firstRefId : undefined,
            gap: 48,
            allowOverlap: args.allowOverlap === true,
          })
          adjustedPosition = pos.adjusted

          for (let i = 0; i < createdJobs.length; i += 1) {
            const entry = createdJobs[i]!
            snap.pending.push({
              id: entry.placeholderId,
              jobId: entry.jobId,
              x: pos.x + i * (cardW + gap),
              y: pos.y,
              w: cardW,
              h: cardH,
              kind,
              label: modelLabel,
              status: 'loading',
              startedAt: Date.now(),
              prompt,
              ...(resolvedModel ? { modelId: resolvedModel } : {}),
              ...(refItemIds.length > 0 ? { referenceIds: refItemIds, usedReferences: true } : {}),
            })
          }
          assertValidSnapshot(snap)
          return snap
        }, 'mcp')
      } catch (error) {
        for (const entry of createdJobs) jobs.remove(entry.jobId)
        throw error
      }
      if (savedOutcome !== 'saved') {
        for (const entry of createdJobs) jobs.remove(entry.jobId)
        throw new McpToolError('Could not place generation placeholders on board', 'INTERNAL_ERROR')
      }

      for (let idx = 0; idx < createdJobs.length; idx += 1) {
        const entry = createdJobs[idx]!
        try {
          await persistAndEnqueueJob(entry.job)
        } catch (error) {
          for (const leftover of createdJobs.slice(idx + 1)) jobs.remove(leftover.jobId)
          const removeSet = new Set(createdJobs.slice(idx).map((e) => e.placeholderId))
          await mutateProjectSnapshot(board.projectId, (raw) => {
            const snap = normalizeSnapshot(raw)
            const before = snap.pending.length
            snap.pending = snap.pending.filter((p) => !removeSet.has(String(p.id)))
            if (snap.pending.length === before) return null
            assertValidSnapshot(snap)
            return snap
          }, 'mcp').catch(() => undefined)
          throw new McpToolError(error instanceof Error ? error.message : 'Could not enqueue generation job', 'INTERNAL_ERROR')
        }
      }

      const publicJobs = createdJobs.map(({ jobId, placeholderId }) => ({ jobId, placeholderId }))

      if (args.wait !== true) {
        return jsonTextResult({
          boardId: board.projectId,
          status: 'queued',
          jobs: publicJobs,
          ...(adjustedPosition ? { adjustedPosition } : {}),
        })
      }

      const timeoutMs = Math.max(1000, Math.min(120_000, (finiteNumber(args.waitTimeoutSec) ?? 60) * 1000))
      const ids = publicJobs.map((j) => j.jobId)
      await waitForLocalJobs(ids, timeoutMs)

      for (const id of ids) {
        const job = jobs.get(id)
        if (job && job.status === 'error' && isLocalCanvasTarget(job.target)) {
          await markMcpCanvasJobFailed(job, job.target).catch(() => undefined)
        }
      }

      const doneIds = ids.filter((id) => jobs.get(id)?.status === 'done')
      const placedMap = doneIds.length > 0 ? await collectDeliveredItems(board.projectId, doneIds) : new Map()
      const extraBlocks: McpContentBlock[] = []
      const wantImage = args.includeImage !== false && kind === 'image'

      const results = publicJobs.map(({ jobId, placeholderId }) => {
        const job = jobs.get(jobId)
        const item = placedMap.get(jobId) ?? null
        return {
          jobId,
          placeholderId,
          job: job ? publicLocalJob(job) : null,
          placedItem: item,
        }
      })

      if (wantImage) {
        for (const row of results) {
          const src = (row.placedItem?.src as string | undefined)
            ?? ((row.job as { result?: { url?: string } } | null)?.result?.url)
          if (src) {
            const block = await loadImageAsMcpBlock(src, 1024)
            if (block) extraBlocks.push(block)
          }
        }
      }

      return jsonTextResult({
        boardId: board.projectId,
        jobs: results,
        ...(adjustedPosition ? { adjustedPosition } : {}),
      }, extraBlocks)
    },
  },
  {
    definition: {
      name: 'canvas_get_job',
      title: 'Check Generation Jobs',
      description: 'Get status and result of one or more generation jobs, optionally long-polling up to waitSec seconds.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: { type: 'string' },
          jobIds: { type: 'array', items: { type: 'string' } },
          waitSec: { type: 'number', description: 'Optional wait timeout 0..30s.' },
          includeImage: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      const ids = [
        ...(typeof args.jobId === 'string' && args.jobId.trim() ? [args.jobId.trim()] : []),
        ...(Array.isArray(args.jobIds) ? args.jobIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : []),
      ]
      if (ids.length === 0) throw new McpToolError('Provide jobId or jobIds', 'INVALID_ARGS')
      if (ids.length > 100) throw new McpToolError('Too many job IDs (maximum 100)', 'LIMIT_EXCEEDED')
      const isVisibleCanvasJob = (job: Job | undefined): job is Job =>
        Boolean(job && !job.internal && isLocalCanvasTarget(job.target))
      const waitIds = ids.filter((id) => isVisibleCanvasJob(jobs.get(id)))
      const waitMs = Math.max(0, Math.min(30_000, (finiteNumber(args.waitSec) ?? 0) * 1000))
      if (waitMs > 0 && waitIds.length > 0) {
        await waitForLocalJobs(waitIds, waitMs)
      }
      const list = ids.map((id) => {
        const job = jobs.get(id)
        return isVisibleCanvasJob(job) ? publicLocalJob(job) : { id, missing: true }
      })
      const MAX_INCLUDED_IMAGES = 8
      const extra: McpContentBlock[] = []
      let includedImages = 0
      let truncatedImages = false
      if (args.includeImage === true) {
        for (const id of ids) {
          const job = jobs.get(id)
          if (isVisibleCanvasJob(job) && job.status === 'done' && job.result?.url && (job.result.mime ?? 'image/').startsWith('image/')) {
            if (includedImages >= MAX_INCLUDED_IMAGES) {
              truncatedImages = true
              break
            }
            const block = await loadImageAsMcpBlock(job.result.url, 1024)
            if (block) {
              extra.push(block)
              includedImages += 1
            }
          }
        }
      }
      return jsonTextResult({
        jobs: list,
        ...(truncatedImages ? { truncatedImages: true, includedImages } : {}),
      }, extra)
    },
  },
  {
    definition: {
      name: 'canvas_cancel_job',
      title: 'Cancel Generation Job',
      description: 'Cancel a queued or running generation job and optionally remove its placeholder from the board.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: { type: 'string' },
          boardId: { type: 'string' },
          removePlaceholder: { type: 'boolean', description: 'Remove matching pending placeholder from the board (default true).' },
        },
        required: ['jobId'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : ''
      if (!jobId) throw new McpToolError('jobId is required', 'INVALID_ARGS')
      const existingJob = jobs.get(jobId)
      if (!existingJob || existingJob.internal || !isLocalCanvasTarget(existingJob.target)) {
        throw new McpToolError(`Canvas generation job "${jobId}" not found`, 'ITEM_NOT_FOUND')
      }
      const requestedBoardId = typeof args.boardId === 'string' && args.boardId.trim()
        ? extractBoardIdInput(args.boardId)
        : ''
      if (requestedBoardId && !isSafeProjectId(requestedBoardId)) {
        throw new McpToolError(`Invalid boardId "${requestedBoardId}"`, 'INVALID_ARGS')
      }
      const outcome = await cancelJobById(jobId)
      if (outcome === 'not-found') throw new McpToolError(`Job "${jobId}" not found`, 'ITEM_NOT_FOUND')
      if (args.removePlaceholder !== false) {
        const job = jobs.get(jobId)
        const pid = requestedBoardId
          || (job?.target?.kind === 'canvas' ? job.target.projectId : null)
        if (pid) {
          await mutateProjectSnapshot(pid, (raw) => {
            const snap = normalizeSnapshot(raw)
            const before = snap.pending.length
            snap.pending = snap.pending.filter((p) => p.jobId !== jobId)
            if (snap.pending.length === before) return null
            assertValidSnapshot(snap)
            return snap
          }, 'mcp')
        }
      }
      return jsonTextResult({ jobId, cancelled: true })
    },
  },
  {
    definition: {
      name: 'canvas_list_macros',
      title: 'List Workflow Macros',
      description: 'List saved CanAI node workflow macros that can be triggered on a board.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    handler: async () => {
      const macros = await workflowStore.listMacros()
      return jsonTextResult({
        macros: macros.map((macro) => {
          const graph = macro.graph as MacroGraph | undefined
          return {
            id: macro.id,
            name: macro.name,
            slot: macro.slot ?? null,
            scope: macro.scope ?? 'canvas',
            deliveringCount: graph && Array.isArray(graph.nodes) ? deliveringNodeIds(graph).length : 0,
            updatedAt: macro.updatedAt,
          }
        }),
      })
    },
  },
  {
    definition: {
      name: 'canvas_run_macro',
      title: 'Run Workflow Macro',
      description: 'Execute a saved CanAI workflow macro on a board using optional reference items as inputs.',
      inputSchema: {
        type: 'object',
        properties: {
          macroId: { type: 'string' },
          boardId: { type: 'string' },
          referenceItemIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['macroId'],
        additionalProperties: false,
      },
      annotations: { openWorldHint: true },
    },
    handler: async (args, ctx) => {
      if (ctx.isShuttingDown()) throw new McpToolError('CanAI is shutting down; try again after restart', 'SHUTTING_DOWN')
      const macroId = typeof args.macroId === 'string' ? args.macroId.trim() : ''
      const macros = await workflowStore.listMacros()
      const macro = macros.find((m) => m.id === macroId)
      if (!macro) throw new McpToolError(`Macro "${macroId}" not found`, 'ITEM_NOT_FOUND')
      const graph = macro.graph as unknown as MacroGraph
      if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
        throw new McpToolError('Macro graph is empty', 'INVALID_ARGS')
      }
      const hasGenerativeNodes = graph.nodes.some((node) => GENERATIVE_KINDS.has(node.data?.kind ?? ''))
      if (hasGenerativeNodes) {
        const settings = await loadSettings()
        if (!config.mockMode && settings.mcpAllowGeneration !== true) {
          throw new McpToolError('AI generation via MCP is disabled in CanAI Settings -> MCP', 'GENERATION_DISABLED')
        }
        try {
          await selectEditionGenerationRoute(undefined)
        } catch (error) {
          throw new McpToolError(error instanceof Error ? error.message : 'Generation route unavailable', 'INTERNAL_ERROR')
        }
      }
      const board = await resolveBoard(args.boardId)
      const loaded = await loadProjectSnapshot(board.projectId)
      if (!loaded) throw new McpToolError('Board snapshot not found', 'BOARD_NOT_FOUND')
      const snap = normalizeSnapshot(loaded.snapshot)
      const refIds = Array.isArray(args.referenceItemIds)
        ? args.referenceItemIds.filter((id): id is string => typeof id === 'string')
        : []
      if (refIds.length > 50) throw new McpToolError('Too many reference items (maximum 50)', 'LIMIT_EXCEEDED')
      const seedRefs: IncomingRef[] = []
      for (const refId of refIds) {
        const item = snap.items.find((entry) => entry.id === refId)
        if (!item) throw new McpToolError(`Reference item "${refId}" not found on board`, 'ITEM_NOT_FOUND')
        if (item.kind === 'text' && typeof item.text === 'string') {
          if (item.text.length > 8000) throw new McpToolError(`Text reference "${refId}" exceeds 8000 characters`, 'INVALID_ARGS')
          seedRefs.push({ kind: 'text', text: item.text })
        } else if ((item.kind === 'image' || item.kind === 'video' || item.kind === 'audio') && typeof item.src === 'string') {
          seedRefs.push({ kind: item.kind, src: item.src })
        } else {
          throw new McpToolError(`Item "${refId}" (${String(item.kind)}) cannot be used as a macro reference`, 'INVALID_ARGS')
        }
      }
      const deliveringIds = deliveringNodeIds(graph)
      const count = deliveringIds.length
      if (snap.pending.length + count > 200) {
        throw new McpToolError('Too many pending items on board (limit 200)', 'LIMIT_EXCEEDED')
      }
      const placeholderIds: string[] = Array.from({ length: count }, () => randomUUID())
      if (count > 0) {
        const specs = deliveringIds.map((deliveringId) => {
          const nodeKind = graph.nodes.find((n) => n.id === deliveringId)?.data?.kind
          if (nodeKind === 'text' || nodeKind === 'note' || nodeKind === 'combine') return { kind: 'text' as const, w: 300, h: 180 }
          if (nodeKind === 'video' || nodeKind === 'muxAudio') return { kind: 'video' as const, w: 320, h: 200 }
          if (nodeKind === 'audio' || nodeKind === 'extractAudio') return { kind: 'audio' as const, w: 300, h: 96 }
          return { kind: 'image' as const, w: 320, h: 240 }
        })
        const gap = 32
        const totalW = specs.reduce((s, c) => s + c.w, 0) + gap * Math.max(0, specs.length - 1)
        const maxH = Math.max(...specs.map((c) => c.h))
        const outcome = await mutateProjectSnapshot(board.projectId, (raw) => {
          const next = normalizeSnapshot(raw)
          if (next.pending.length + count > 200) {
            throw new McpToolError('Too many pending items on board (limit 200)', 'LIMIT_EXCEEDED')
          }
          const existingBoxes = [...next.items.map((item) => ({ ...itemAabb(item) })), ...next.pending.map((item) => ({ ...itemAabb(item) }))]
          const spot = freeSpotFor(existingBoxes, { width: totalW, height: maxH })
          let cursorX = Number(spot.x) || 0
          const baseY = Number(spot.y) || 0
          for (let i = 0; i < count; i += 1) {
            const spec = specs[i]!
            next.pending.push({
              id: placeholderIds[i]!,
              x: cursorX,
              y: baseY,
              w: spec.w,
              h: spec.h,
              kind: spec.kind,
              label: macro.name,
              status: 'loading',
              startedAt: Date.now(),
              ...(refIds.length > 0 ? { referenceIds: refIds, usedReferences: true } : {}),
            })
            cursorX += spec.w + gap
          }
          assertValidSnapshot(next)
          return next
        }, 'mcp')
        if (outcome !== 'saved') {
          throw new McpToolError('Could not place macro placeholders on board', 'INTERNAL_ERROR')
        }
      }
      const snapshot = buildMacroInputSnapshot(graph, seedRefs, snap.assets)
      let run
      try {
        run = startMacroRun({
          macroId: macro.id,
          macroName: macro.name,
          projectId: board.projectId,
          graph,
          seedRefs,
          snapshot,
          placeholderIds,
          deliverDirectlyToBoard: true,
        })
      } catch (error) {
        if (placeholderIds.length > 0) {
          const removeSet = new Set(placeholderIds)
          await mutateProjectSnapshot(board.projectId, (raw) => {
            const next = normalizeSnapshot(raw)
            const before = next.pending.length
            next.pending = next.pending.filter((entry) => !removeSet.has(String(entry.id)))
            if (next.pending.length === before) return null
            assertValidSnapshot(next)
            return next
          }, 'mcp').catch(() => undefined)
        }
        throw new McpToolError(error instanceof Error ? error.message : 'Could not start macro run', 'INTERNAL_ERROR')
      }
      return jsonTextResult({ boardId: board.projectId, run })
    },
  },
  {
    definition: {
      name: 'canvas_get_macro_run',
      title: 'Get Workflow Macro Run',
      description: 'Read status and node results of a workflow macro run by runId, or list macro runs for a board.',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          boardId: { type: 'string' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      const runId = typeof args.runId === 'string' ? args.runId.trim() : ''
      if (runId) {
        const run = getMacroRun(runId)
        if (!run) throw new McpToolError(`Macro run "${runId}" not found`, 'ITEM_NOT_FOUND')
        return jsonTextResult({ run })
      }
      if (args.boardId !== undefined) {
        const board = await resolveBoard(args.boardId)
        return jsonTextResult({ boardId: board.projectId, runs: listMacroRuns(board.projectId) })
      }
      return jsonTextResult({ runs: listMacroRuns() })
    },
  },
  {
    definition: {
      name: 'canvas_cancel_macro_run',
      title: 'Cancel Workflow Macro Run',
      description: 'Cancel an active workflow macro run and any in-flight generation steps.',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
        },
        required: ['runId'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const runId = typeof args.runId === 'string' ? args.runId.trim() : ''
      if (!runId) throw new McpToolError('runId is required', 'INVALID_ARGS')
      const cancelled = cancelMacroRun(runId)
      return jsonTextResult({ runId, cancelled })
    },
  },
]
