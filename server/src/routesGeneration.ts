import { Router } from 'express'
import { promptSettingIssue, renderReferenceTokens } from '../../packages/assistant-generation/contract.js'
import { asyncHandler } from './asyncHandler.js'
import { CATALOG, normalizeEndpoint } from './catalog.js'
import { catalogDefaultIssues, catalogLibrary } from './catalogLibrary.js'
import { GenerationRouteError, GenerationShuttingDownError } from './generationGate.js'
import { parseParams } from './generationParams.js'
import {
  findGenerationReplay,
  generationRequestHash,
  idempotencyAppliesTo,
  idempotencyScope,
  withGenerationIdempotencyLock,
} from './idempotency.js'
import { getJobsRecoveryStatus, JobLimitError, jobs } from './jobs.js'
import { MAX_WAITED_JOBS, publicLocalJob, waitForJobs } from './jobWait.js'
import { validateModelParams, modelExecutionError } from './modelParams.js'
import { effectiveCatalogPreset } from './modelRefLimits.js'
import { MAX_PROMPT_CHARS } from './promptLimits.js'
import { parseRefs } from './refs.js'
import { isPlainObject } from './requestValidation.js'
import {
  editionCatalogDefaults,
  handleEditionCancelJob,
  handleEditionGetJob,
  isCloudCanvasTarget,
  isEditionRouteUnavailable,
  jobWaitDepsForRequest,
  parseEditionCanvasTarget,
  rejectRemoteCloudGeneration,
  selectEditionGenerationRoute,
  syncEditionModelVisibility,
  validateEditionGenerationRefs,
} from './routesEditionAdapter.js'
import { cancelJobById, persistAndEnqueueJob } from './runner.js'
import { loadSettings } from './settings.js'
import { takeLocalGenerationFromTablet } from './tabletDailyLimit.js'

export interface GenerationRouteDeps {
  isShuttingDown: () => boolean
}

export function createGenerationRoutes(deps: GenerationRouteDeps): Router {
  const router = Router()

  // каталог моделей fal (с описанием настраиваемых параметров) для нод
  router.get('/models', asyncHandler(async (_req, res) => {
    await syncEditionModelVisibility()
    const library = catalogLibrary.view()
    const defaults = editionCatalogDefaults(library.defaults, CATALOG)
    res.json({
      models: CATALOG.map(({ contractRevision, adapterVersion, minExecutorVersion, lifecycle, pricingNote, id, name, kind, refs, params, pairId, videoRefs, videoPairId, refTagStyle, canvasHidden, englishPromptOnly, pricing, textPricing, contextWindowTokens, inputModalities, mediaInputMode, conditionalReferenceRequirement, minImageRefs, minAudioRefs, minVideoRefs, minTotalRefs, maxImageRefs, maxVideoRefs, maxAudioRefs, maxTotalRefs, audioRequiresVisualRef, audioFormats, imageInputField, videoInputField, audioInputField, endImageInputField, promptInputField, promptOptional, seedOutput }) => ({
        contractRevision, adapterVersion, minExecutorVersion, lifecycle, pricingNote,
        id,
        name,
        kind,
        refs: Boolean(refs),
        pairId,
        videoRefs: Boolean(videoRefs),
        videoPairId,
        refTagStyle: refTagStyle ?? null,
        canvasHidden: Boolean(canvasHidden),
        params: params ?? [],
        pricing,
        textPricing,
        contextWindowTokens,
        inputModalities,
        mediaInputMode,
        conditionalReferenceRequirement,
        maxImageRefs,
        minImageRefs,
        minAudioRefs,
        minVideoRefs,
        maxVideoRefs,
        maxAudioRefs,
        minTotalRefs,
        maxTotalRefs,
        audioRequiresVisualRef,
        audioFormats,
        imageInputField,
        videoInputField,
        audioInputField,
        endImageInputField,
        promptRequired: promptInputField !== null,
        promptOptional: Boolean(promptOptional),
        englishPromptOnly,
        seedOutput: Boolean(seedOutput),
      })),
      defaults,
      defaultIssues: defaults === library.defaults ? library.defaultIssues : catalogDefaultIssues(CATALOG, defaults),
    })
  }))

  router.post('/generate', asyncHandler(async (req, res) => {
    if (deps.isShuttingDown()) {
      return res.status(503).json({ error: 'CanAI is shutting down — try again after restart' })
    }
    if (getJobsRecoveryStatus().state === 'blocked') {
      return res.status(503).json({ error: 'The job queue is blocked until its recovery files are reviewed', code: 'JOBS_RECOVERY_BLOCKED' })
    }
    if (req.body !== undefined && !isPlainObject(req.body)) {
      return res.status(400).json({ error: 'Invalid generation request body', code: 'INVALID_BODY' })
    }
    const reqBody = (req.body ?? {}) as Record<string, unknown>
    const { kind, prompt, refs: rawRefs, model, params: rawParams, target: rawTarget,
      idempotencyKey: rawIdempotencyKey } = reqBody as {
      kind?: unknown
      prompt?: unknown
      refs?: unknown
      model?: unknown
      params?: unknown
      target?: unknown
      idempotencyKey?: unknown
    }

    if (rawIdempotencyKey !== undefined && (typeof rawIdempotencyKey !== 'string'
      || !rawIdempotencyKey.trim() || rawIdempotencyKey.trim().length > 160
      || /[\u0000/]/u.test(rawIdempotencyKey.trim()))) {
      return res.status(400).json({ error: 'Invalid generation run key' })
    }

    if (kind !== 'image' && kind !== 'video' && kind !== 'text' && kind !== 'audio' && kind !== 'other') {
      return res.status(400).json({ error: 'kind must be image, video, text, audio or other' })
    }
    if (typeof prompt !== 'string') {
      return res.status(400).json({ error: 'Prompt is empty' })
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      return res.status(400).json({
        error: `Prompt is too long (maximum ${MAX_PROMPT_CHARS} characters)`,
      })
    }
    if (model !== undefined && (typeof model !== 'string' || model.length > 300)) {
      return res.status(400).json({ error: 'Invalid model format' })
    }
    // Доска, на которую встанет результат. Нужна не для доставки в открытый
    // клиент (он и так опрашивает задачу), а для случая «запустил и закрыл»:
    // тогда результат поставит сам сервер (canvasDelivery).
    const target = parseEditionCanvasTarget(rawTarget)
    if (rawTarget !== undefined && !target) {
      return res.status(400).json({ error: 'Invalid generation target' })
    }
    /**
     * ⚠️ У СЕТЕВОЙ доски каталог моделей ЧУЖОЙ — его отдаёт сервер команды, и
     * имена там свои: например `gpt-image-2` вместо нашего `chatgpt-image-2`.
     * Сверять такую модель со своим каталогом значит отклонять то, что команда
     * законно предлагает: генерация падала с «Не запустилось задач: 1 из 1»
     * (жалоба 03.09.2026). Здесь мы посредник — решает сервер команды, он же и
     * откажет, если модель ему незнакома.
     */
    const cloudModel = isCloudCanvasTarget(target)
    if (rejectRemoteCloudGeneration(res, cloudModel)) return
    if (!cloudModel) await syncEditionModelVisibility()
    if (
      !cloudModel &&
      typeof model === 'string' &&
      model.trim() &&
      !CATALOG.some((preset) => preset.id === model) &&
      !normalizeEndpoint(model)
    ) {
      return res.status(400).json({ error: 'Only a fal endpoint in owner/model form or an official fal.ai/models/… link is allowed' })
    }
    const refs = parseRefs(rawRefs)
    if (refs === null) {
      return res.status(400).json({ error: 'References have an invalid format' })
    }
    const params = parseParams(rawParams, cloudModel)
    if (params === null) {
      return res.status(400).json({ error: 'Parameters have an invalid format' })
    }

    let settingsLoadFailed = false
    const settings = await loadSettings().catch(() => {
      settingsLoadFailed = true
      return null
    })
    let resolvedModel = typeof model === 'string' && model.trim() ? model.trim() : undefined
    const defaultSlot = kind === 'text'
      ? 'assistant'
      : kind === 'image' || kind === 'video' || kind === 'audio'
        ? kind
        : null
    if (!cloudModel && !resolvedModel && defaultSlot) {
      resolvedModel = editionCatalogDefaults(catalogLibrary.view().defaults, CATALOG)[defaultSlot]
        ?? catalogLibrary.defaultModelId(defaultSlot)
        ?? undefined
    }
    if (kind === 'text' && !resolvedModel) {
      resolvedModel = settings?.assistantModelId || 'gemini'
    }
    if (!prompt.trim()) {
      if (cloudModel) {
        if (refs.length === 0) return res.status(400).json({ error: 'Prompt is empty' })
      } else {
        const promptPreset = effectiveCatalogPreset(resolvedModel, kind, refs)
        const canSkipPrompt = Boolean(promptPreset?.promptOptional || promptPreset?.promptInputField === null)
          && refs.some((ref) => ref.kind !== 'text')
        if (!canSkipPrompt) return res.status(400).json({ error: 'Prompt is empty' })
      }
    }
    const executionError = cloudModel ? null : modelExecutionError(resolvedModel, kind, refs)
    if (executionError) return res.status(409).json({ error: executionError })
    // ⚠️ Сначала референсы, потом параметры. Ролик к модели, которая роликов не
    // берёт (MiniMax H3), сверялся бы с ЧУЖОЙ моделью — той, на которую
    // resolveModel переключил бы запуск, — и человек читал «Parameters do not
    // match» вместо настоящей причины.
    const refLimitError = await validateEditionGenerationRefs({ cloudModel, resolvedModel, kind, refs })
    if (refLimitError) {
      return res.status(400).json({ error: refLimitError })
    }
    if (!cloudModel && !validateModelParams(resolvedModel, kind, refs, params)) {
      return res.status(400).json({ error: 'Parameters do not match the selected model' })
    }
    if (kind === 'image' || kind === 'video') {
      const preset = !cloudModel ? effectiveCatalogPreset(resolvedModel, kind, refs) : undefined
      const effective = { ...Object.fromEntries((preset?.params ?? []).map(spec => [spec.name, spec.default])), ...params }
      const issue = promptSettingIssue(prompt, effective)
      if (issue) return res.status(400).json({ error: issue, code: 'PROMPT_MODEL_MISMATCH' })
      try { renderReferenceTokens(prompt, refs.map(ref => ref.kind), null) }
      catch (error) { return res.status(400).json({ error: (error as Error).message, code: 'PROMPT_REFERENCE_MISMATCH' }) }
    }
    let generationRoute
    try {
      generationRoute = await selectEditionGenerationRoute(target)
    } catch (error) {
      if (error instanceof GenerationRouteError) {
        return res.status(isEditionRouteUnavailable(error.code) ? 503 : 409).json({ error: error.message, code: error.code })
      }
      throw error
    }

    const requestKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : undefined
    const requestHash = generationRequestHash({
      kind,
      prompt: prompt.trim(),
      refs,
      model: typeof model === 'string' ? model.trim() : '',
      params,
      projectId: target?.kind === 'canvas' ? target.projectId : undefined,
      source: target?.kind === 'canvas' ? (target.source ?? 'local') : 'local',
    })
    const projectId = target?.kind === 'canvas' ? target.projectId : undefined

    const routeKey = requestKey
    const createOrReplay = async (): Promise<{ jobId: string; errorStatus?: number; error?: string; errorCode?: string }> => {
      if (routeKey && (idempotencyAppliesTo(generationRoute))) {
        const replay = findGenerationReplay(jobs.all(), {
          key: routeKey,
          route: generationRoute,
          projectId,
          hash: requestHash,
        })
        if (replay.kind === 'replay') return { jobId: replay.job.id }
        if (replay.kind === 'conflict') {
          return { jobId: '', errorStatus: 409, error: 'Run key was already used for a different request', errorCode: 'IDEMPOTENCY_KEY_REUSED' }
        }
      }
      // Replays are checked before tablet counters, capacity checks and writes.
      if (res.locals.remoteTablet === true && generationRoute === 'local' && settingsLoadFailed) {
        return {
          jobId: '',
          errorStatus: 503,
          error: 'Could not verify daily tablet generation limit',
          errorCode: 'TABLET_DAILY_LIMIT_UNAVAILABLE',
        }
      }
      const tabletDailyLimit = settings?.tabletDailyGenerationLimit ?? 0
      if (res.locals.remoteTablet === true && generationRoute === 'local' && tabletDailyLimit > 0) {
        const allowed = await takeLocalGenerationFromTablet(tabletDailyLimit)
        if (!allowed) return { jobId: '', errorStatus: 429, error: `Daily tablet generation limit used (${tabletDailyLimit}) — counter resets after midnight` }
      }
      let job
      try {
        job = jobs.create(kind, prompt.trim(), refs, resolvedModel, params, target)
        job.generationRoute = generationRoute
        if (routeKey) job.idempotencyKey = routeKey
        if (routeKey) job.idempotencyHash = requestHash
      } catch (error) {
        if (error instanceof JobLimitError) return { jobId: '', errorStatus: 429, error: error.message }
        throw error
      }
      try {
        await persistAndEnqueueJob(job)
      } catch (error) {
        if (error instanceof GenerationShuttingDownError) return { jobId: '', errorStatus: 503, error: error.message }
        return { jobId: '', errorStatus: 500, error: 'Could not safely persist the job to disk' }
      }
      return { jobId: job.id }
    }
    const result = routeKey
      ? await withGenerationIdempotencyLock(idempotencyScope({ key: routeKey, route: generationRoute, projectId }), createOrReplay)
      : await createOrReplay()
    if (result.errorStatus) {
      return res.status(result.errorStatus).json({ error: result.error, ...(result.errorCode ? { code: result.errorCode } : {}) })
    }
    res.json({ jobId: result.jobId })
  }))

  router.get('/jobs/:id', asyncHandler(async (req, res) => {
    if (await handleEditionGetJob(req, res)) return
    const job = jobs.get(req.params.id)
    if (!job || job.internal) {
      return res.status(404).json({ error: 'Job not found' })
    }
    // refs наружу не отдаём: там могут быть большие data-URI
    res.json(publicLocalJob(job))
  }))

  /**
   * Состояние сразу нескольких задач с ожиданием изменения (пункт 3.7): вместо
   * опроса каждой задачи раз в 0,9 с приложение держит один запрос, и ответ
   * приходит в тот же миг, когда исполнитель узнал новость. См. `jobWait.ts`.
   */
  router.post('/jobs/wait', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as { ids?: unknown; seen?: unknown; waitMs?: unknown }
    const ids = Array.isArray(body.ids)
      ? [...new Set(body.ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 400))]
      : []
    if (ids.length === 0 || ids.length > MAX_WAITED_JOBS) {
      return res.status(400).json({ error: 'No jobs specified' })
    }
    const seen: Record<string, string> = {}
    if (body.seen && typeof body.seen === 'object' && !Array.isArray(body.seen)) {
      for (const [id, version] of Object.entries(body.seen as Record<string, unknown>)) {
        if (typeof version === 'string') seen[id] = version
      }
    }
    const waitMs = typeof body.waitMs === 'number' && Number.isFinite(body.waitMs) ? body.waitMs : 0
    // ⚠️ Уход клиента ловим на ОТВЕТЕ: у POST событие close запроса приходит,
    // как только прочитано тело, — задолго до того, как клиент ушёл.
    const gone = { aborted: false }
    res.on('close', () => { if (!res.writableEnded) gone.aborted = true })
    const entries = await waitForJobs(ids, seen, waitMs, jobWaitDepsForRequest(res), gone)
    if (gone.aborted || res.writableEnded) return
    res.json({ entries })
  }))

  // отмена генерации: помечаем задачу и просим fal снять её из очереди.
  // Задачу В ОЧЕРЕДИ отменяем сразу (денег ещё не потрачено). Задачу В РАБОТЕ
  // не перетираем: fal может отказать в отмене (генерация уже оплачена) — тогда
  // runner доведёт её до done и результат НЕ потеряется (аудит GEN-02);
  // если fal успел снять запрос — runner сам поставит «отменено».
  router.post('/jobs/:id/cancel', asyncHandler(async (req, res) => {
    if (await handleEditionCancelJob(req, res)) return
    try {
      const outcome = await cancelJobById(req.params.id)
      if (outcome === 'not-found') return res.status(404).json({ error: 'Job not found' })
      res.json({ ok: true })
    } catch {
      res.status(500).json({ error: 'Cancellation accepted but could not be saved to disk' })
    }
  }))

  return router
}
