import path from 'node:path'
import { Router, type Response } from 'express'
import { asyncHandler } from './asyncHandler.js'
import { safeServerError } from './apiError.js'
import { requireObjectBody } from './requestValidation.js'
import { buildInfo } from './buildInfo.js'
import { componentInventory } from './components.js'
import { config } from './config.js'
import { DesktopUpdateError, type DesktopUpdateService } from './desktopUpdate.js'
import { hasPendingDurableRecovery } from './durableJsonRecovery.js'
import { generationGate } from './generationGate.js'
import { getJobsRecoveryStatus } from './jobs.js'
import type { LifecycleManager } from './lifecycle.js'
import { onboarding } from './onboarding.js'
import { listProjects } from './projects.js'
import { editionStatusFields } from './routesEditionAdapter.js'
import { looksLikeBrowser, markBrowserPoll, uiAlive, uiOpened } from './uiOpened.js'
import { promptBaseKnowledgeStatus } from '../../packages/assistant-knowledge/livePromptBase.js'

export interface SystemRouteDeps {
  getLifecycle: () => LifecycleManager | null
  getLifecycleShutdown: () => (() => Promise<void>) | null
  getDesktopUpdates: () => DesktopUpdateService | null
}

function updateErrorResponse(res: Response, error: unknown): void {
  if (error instanceof DesktopUpdateError) {
    res.status(error.status).json({ error: error.message, code: error.code })
    return
  }
  safeServerError(res, error, 'Desktop update failed', 'update-error', 'desktop-update')
}

export function createSystemRoutes(deps: SystemRouteDeps): Router {
  const router = Router()

  // Опись портативных компонентов. Только смотрит — качают их кнопками в
  // настройках, каждый своей ручкой.
  router.get('/components', asyncHandler(async (_req, res) => {
    res.json({ components: await componentInventory() })
  }))

  router.get('/status', asyncHandler(async (req, res) => {
    const lifecycle = deps.getLifecycle()
    if (!lifecycle) return res.status(503).json({ error: 'Lifecycle still not ready' })
    // ⚠️ Опрос состояния шлёт каждая ОТКРЫТАЯ страница — по нему и видно, что
    // вкладка жива прямо сейчас. Без этого лаунчер после перезапуска открывал
    // вторую, и две вкладки на одной доске давали конфликтную копию
    // (см. uiOpened.ts).
    if (looksLikeBrowser({ get: (name: string) => req.get(name) })) markBrowserPoll()
    res.json({
      falConfigured: Boolean(config.falKey),
      recoveryNeedsReview: await hasPendingDurableRecovery(path.dirname(config.projectFile)),
      jobsRecovery: { state: getJobsRecoveryStatus().state },
      ...(await editionStatusFields()),
      mockMode: config.mockMode,
      serverFingerprint: config.serverFingerprint,
      // Дошёл ли браузер до интерфейса — по этому лаунчер понимает, надо ли
      // повторить попытку и назвать адрес словами (см. uiOpened.ts).
      uiOpened: uiOpened(),
      // Есть ли открытая вкладка ПРЯМО СЕЙЧАС: по ней лаунчер понимает, что
      // открывать вторую не нужно.
      uiAlive: uiAlive(),
      instanceId: lifecycle.instanceId,
      shuttingDown: lifecycle.shuttingDown,
      // Какая сборка у сервера: интерфейс сверяет со своей (пункт 5.1).
      build: buildInfo(),
      promptBase: promptBaseKnowledgeStatus(),
    })
  }))

  router.get('/desktop-updates', asyncHandler(async (_req, res) => {
    const desktopUpdates = deps.getDesktopUpdates()
    if (!desktopUpdates) return res.status(503).json({ error: 'Desktop updater still not ready', code: 'not-ready' })
    try { res.json(await desktopUpdates.status()) } catch (error) { updateErrorResponse(res, error) }
  }))

  router.post('/desktop-updates/check', asyncHandler(async (_req, res) => {
    const desktopUpdates = deps.getDesktopUpdates()
    if (!desktopUpdates) return res.status(503).json({ error: 'Desktop updater still not ready', code: 'not-ready' })
    try { res.json(await desktopUpdates.check()) } catch (error) { updateErrorResponse(res, error) }
  }))

  router.post('/desktop-updates/prepare', requireObjectBody('Invalid desktop update payload'), (req, res) => {
    const desktopUpdates = deps.getDesktopUpdates()
    if (!desktopUpdates) return res.status(503).json({ error: 'Desktop updater still not ready', code: 'not-ready' })
    try {
      const status = desktopUpdates.startPrepare({ target: req.body?.target })
      res.status(202).json(status)
    } catch (error) { updateErrorResponse(res, error) }
  })

  router.post('/desktop-updates/apply', requireObjectBody('Invalid desktop update payload'), asyncHandler(async (req, res) => {
    const desktopUpdates = deps.getDesktopUpdates()
    if (!desktopUpdates) return res.status(503).json({ error: 'Desktop updater still not ready', code: 'not-ready' })
    const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId : ''
    if (!jobId) return res.status(400).json({ error: 'A valid jobId is required', code: 'invalid-job' })
    try { res.status(202).json(await desktopUpdates.apply(jobId)) } catch (error) { updateErrorResponse(res, error) }
  }))

  router.post('/lifecycle/shutdown', (req, res) => {
    const lifecycle = deps.getLifecycle()
    const lifecycleShutdown = deps.getLifecycleShutdown()
    if (!lifecycle || !lifecycleShutdown) {
      return res.status(503).json({ error: 'Lifecycle still not ready' })
    }
    if (!lifecycle.authorize(req.get('x-canai-shutdown-token'))) {
      return res.status(403).json({ error: 'Invalid token completion' })
    }
    res.status(202).json({ shuttingDown: true })
    generationGate.close()
    lifecycle.beginShutdown(lifecycleShutdown)
  })

  router.get('/onboarding', asyncHandler(async (_req, res) => {
    try {
      res.json({ onboarding: await onboarding.load((await listProjects()).length > 0) })
    } catch {
      res.status(500).json({ error: 'Could not read onboarding progress' })
    }
  }))

  router.patch('/onboarding', requireObjectBody('Invalid onboarding progress change'), asyncHandler(async (req, res) => {
    try {
      res.json({ onboarding: await onboarding.patch(req.body, (await listProjects()).length > 0) })
    } catch (error) {
      const invalid = error instanceof TypeError
      res.status(invalid ? 400 : 500).json({
        error: invalid ? 'Invalid onboarding progress change' : 'Could not save onboarding progress',
      })
    }
  }))

  return router
}
