import fs from 'node:fs/promises'
import os from 'node:os'
import { Router, type Response } from 'express'
import { asyncHandler } from './asyncHandler.js'
import { isPlainObject, requireObjectBody } from './requestValidation.js'
import { config } from './config.js'
import { EditorPathError, resolveEditorTarget } from './editorTarget.js'
import { isCookieMode } from './extractorCookies.js'
import { resetFalBalanceCache } from './falBillingRoutes.js'
import { FilePickError, pickFilePath, type PickTarget } from './filePicker.js'
import { loadSettings, saveFalKey, saveSettings } from './settings.js'

// На macOS диалог тоже есть — свой. Когда-то здесь стоял отказ «только в
// Windows», и человеку оставалось вписывать путь руками, не зная даже, что
// указывать надо бандл «.app». Машинерия обоих диалогов — filePicker.ts.
async function browseFor(target: PickTarget, res: Response): Promise<void> {
  try {
    res.json({ path: await pickFilePath(target) })
  } catch (error) {
    const status = error instanceof FilePickError ? error.status : 500
    res.status(status).json({
      error: error instanceof FilePickError ? error.message : 'Could not open the file picker',
    })
  }
}

export function createSettingsRoutes(options: { onMcpDisabled?: () => void } = {}): Router {
  const router = Router()

  router.get('/settings', asyncHandler(async (_req, res) => {
    try {
      const settings = await loadSettings()
      // Система нужна интерфейсу, чтобы не показывать маковскому пользователю
      // подсказку с путём вида «C:\Program Files\…». Это не про «определить
      // клиента»: сервер и приложение здесь всегда на одной машине.
      res.json({ ...settings, falKeySet: Boolean(config.falKey), platform: os.platform() })
    } catch {
      res.status(500).json({ error: 'Could not read settings' })
    }
  }))

  router.post('/settings', asyncHandler(async (req, res) => {
    if (req.body !== undefined && !isPlainObject(req.body)) {
      return res.status(400).json({ error: 'Invalid settings format', code: 'INVALID_BODY' })
    }
    const { externalEditorPath, falKey, optimiseLargeImages, confirmCostAboveUsd, assistantModelId, assistantSystemPrompt, shareLanAccess, faceThreshold, extractorCookiesMode, extractorCookiesFile, tabletDailyGenerationLimit, tabletApproveDailyLimit, mcpEnabled, mcpAllowGeneration } = (req.body ?? {}) as {
      externalEditorPath?: unknown
      falKey?: unknown
      optimiseLargeImages?: unknown
      confirmCostAboveUsd?: unknown
      assistantModelId?: unknown
      assistantSystemPrompt?: unknown
      shareLanAccess?: unknown
      faceThreshold?: unknown
      extractorCookiesMode?: unknown
      extractorCookiesFile?: unknown
      tabletDailyGenerationLimit?: unknown
      tabletApproveDailyLimit?: unknown
      mcpEnabled?: unknown
      mcpAllowGeneration?: unknown
    }
    if (shareLanAccess !== undefined && typeof shareLanAccess !== 'boolean') {
      return res.status(400).json({ error: 'Invalid local-network access setting' })
    }
    if (externalEditorPath !== undefined && externalEditorPath !== null && typeof externalEditorPath !== 'string') {
      return res.status(400).json({ error: 'Invalid settings format' })
    }
    if (falKey !== undefined && falKey !== null && typeof falKey !== 'string') {
      return res.status(400).json({ error: 'Invalid key format' })
    }
    if (optimiseLargeImages !== undefined && typeof optimiseLargeImages !== 'boolean') {
      return res.status(400).json({ error: 'Invalid image-optimization setting' })
    }
    if (assistantModelId !== undefined && typeof assistantModelId !== 'string') {
      return res.status(400).json({ error: 'Invalid model ID format' })
    }
    if (assistantSystemPrompt !== undefined && typeof assistantSystemPrompt !== 'string') {
      return res.status(400).json({ error: 'Invalid system prompt format' })
    }
    if (confirmCostAboveUsd !== undefined && (
      typeof confirmCostAboveUsd !== 'number' ||
      !Number.isFinite(confirmCostAboveUsd) ||
      confirmCostAboveUsd < 0 ||
      confirmCostAboveUsd > 1000
    )) return res.status(400).json({ error: 'Invalid cost-confirmation threshold' })
    // Порог держим в разумных пределах: за ними вердикт становится
    // бессмысленным — либо всё «тот же человек», либо ничего.
    if (faceThreshold !== undefined && (
      typeof faceThreshold !== 'number' ||
      !Number.isFinite(faceThreshold) ||
      faceThreshold < 0.1 ||
      faceThreshold > 0.95
    )) return res.status(400).json({ error: 'Invalid face-similarity threshold' })
    // Ежедневный лимит генераций с планшета. 0 — выключен. Держим в разумных
    // пределах: сотни генераций за день с планшета — это уже не «осторожно».
    if (tabletDailyGenerationLimit !== undefined && (
      typeof tabletDailyGenerationLimit !== 'number' ||
      !Number.isInteger(tabletDailyGenerationLimit) ||
      tabletDailyGenerationLimit < 0 ||
      tabletDailyGenerationLimit > 10000
    )) return res.status(400).json({ error: 'Invalid daily generation limit' })
    // Дневной лимит подтверждённых платных решений агентов с планшета.
    // То же правило валидации, что и у лимита генераций: целое 0..10000, 0 = выкл.
    if (tabletApproveDailyLimit !== undefined && (
      typeof tabletApproveDailyLimit !== 'number' ||
      !Number.isInteger(tabletApproveDailyLimit) ||
      tabletApproveDailyLimit < 0 ||
      tabletApproveDailyLimit > 10000
    )) return res.status(400).json({ error: 'Invalid daily approval limit' })
    if (mcpEnabled !== undefined && typeof mcpEnabled !== 'boolean') {
      return res.status(400).json({ error: 'Invalid MCP setting' })
    }
    if (mcpAllowGeneration !== undefined && typeof mcpAllowGeneration !== 'boolean') {
      return res.status(400).json({ error: 'Invalid MCP generation setting' })
    }
    if (typeof falKey === 'string' && (falKey.length > 500 || /[\r\n\0]/.test(falKey))) {
      return res.status(400).json({ error: 'Invalid key format' })
    }
    if (extractorCookiesMode !== undefined && !isCookieMode(extractorCookiesMode)) {
      return res.status(400).json({ error: 'Invalid platform sign-in method' })
    }
    if (extractorCookiesFile !== undefined && extractorCookiesFile !== null
      && (typeof extractorCookiesFile !== 'string' || /[\r\n\0]/.test(extractorCookiesFile))) {
      return res.status(400).json({ error: 'Invalid cookie-file path' })
    }
    try {
      const trimmed = typeof externalEditorPath === 'string' ? externalEditorPath.trim() : null
      if (trimmed) {
        const ok = await fs.access(trimmed).then(() => true, () => false)
        if (!ok) return res.status(400).json({ error: `File not found: ${trimmed}` })
      }
      // Файл cookies указан, но его нет — молча сохранить такой путь значит
      // обещать вход, которого не будет, а отказ вылезет уже на скачивании.
      const cookiesFile = typeof extractorCookiesFile === 'string' ? extractorCookiesFile.trim() : null
      if (cookiesFile) {
        const ok = await fs.access(cookiesFile).then(() => true, () => false)
        if (!ok) return res.status(400).json({ error: `Cookie file not found: ${cookiesFile}` })
      }
      const currentSettings = await loadSettings().catch(() => ({
        externalEditorPath: null,
        optimiseLargeImages: false,
        confirmCostAboveUsd: 1,
        assistantModelId: 'gemini',
        assistantSystemPrompt: '',
        shareLanAccess: false,
        faceThreshold: 0.36,
        extractorCookiesMode: 'none' as const,
        extractorCookiesFile: null,
        tabletDailyGenerationLimit: 0,
        tabletApproveDailyLimit: 0,
        mcpEnabled: true,
        mcpAllowGeneration: false,
      }))
      const modelId = typeof assistantModelId === 'string' ? assistantModelId.trim() : currentSettings.assistantModelId || 'gemini'
      const systemPrompt = typeof assistantSystemPrompt === 'string' ? assistantSystemPrompt : currentSettings.assistantSystemPrompt || ''
      await saveSettings({
        externalEditorPath: externalEditorPath === undefined
          ? currentSettings.externalEditorPath ?? null
          : trimmed || null,
        // Частичная отправка (например, только новый ключ) не должна сбрасывать
        // прежние значения — берём их из текущих настроек.
        optimiseLargeImages: typeof optimiseLargeImages === 'boolean' ? optimiseLargeImages : currentSettings.optimiseLargeImages === true,
        confirmCostAboveUsd: typeof confirmCostAboveUsd === 'number' ? confirmCostAboveUsd : currentSettings.confirmCostAboveUsd ?? 1,
        assistantModelId: modelId,
        assistantSystemPrompt: systemPrompt,
        // Переключатель «где выполнять генерацию». Чужое значение молча
        // игнорируем и оставляем прежнее: подменять путь генерации по опечатке в
        // запросе — последнее, что стоит делать.
        shareLanAccess: typeof shareLanAccess === 'boolean' ? shareLanAccess : currentSettings.shareLanAccess === true,
        faceThreshold: typeof faceThreshold === 'number' ? faceThreshold : currentSettings.faceThreshold ?? 0.36,
        extractorCookiesMode: isCookieMode(extractorCookiesMode)
          ? extractorCookiesMode
          : currentSettings.extractorCookiesMode ?? 'none',
        extractorCookiesFile: extractorCookiesFile === undefined
          ? currentSettings.extractorCookiesFile ?? null
          : cookiesFile || null,
        tabletDailyGenerationLimit: typeof tabletDailyGenerationLimit === 'number'
          ? tabletDailyGenerationLimit
          : currentSettings.tabletDailyGenerationLimit ?? 0,
        tabletApproveDailyLimit: typeof tabletApproveDailyLimit === 'number'
          ? tabletApproveDailyLimit
          : currentSettings.tabletApproveDailyLimit ?? 0,
        mcpEnabled: typeof mcpEnabled === 'boolean'
          ? mcpEnabled
          : currentSettings.mcpEnabled !== false,
        mcpAllowGeneration: typeof mcpAllowGeneration === 'boolean'
          ? mcpAllowGeneration
          : currentSettings.mcpAllowGeneration === true,
      })
      if (mcpEnabled === false) {
        options.onMcpDisabled?.()
      }
      // ключ: undefined — не трогать; строка — сохранить; null — убрать
      if (typeof falKey === 'string' && falKey.trim()) {
        await saveFalKey(falKey.trim())
        resetFalBalanceCache()
      } else if (falKey === null) {
        await saveFalKey(null)
        resetFalBalanceCache()
      }
      res.json({ ok: true })
    } catch {
      res.status(500).json({ error: 'Could not save settings' })
    }
  }))

  // Частичная правка настроек БЕЗ секретов.
  //
  // Заведена ради планшета. POST /settings принимает ключ fal и путь к внешнему
  // редактору, поэтому с планшетной двери он закрыт и закрытым останется: ключ —
  // это чужие деньги. Но порог сходства лиц и порог подтверждения цены — обычные
  // рабочие настройки, и запрещать их правку с планшета значит делать планшет
  // пультом вместо рабочего места.
  //
  // Список полей ЯВНЫЙ. Новое поле недоступно отсюда, пока его не впишут руками:
  // то же правило, что у белого списка ручек (remoteAllowlist.ts).
  //
  // Дневной лимит генераций с планшета отсюда НАМЕРЕННО не правится: PATCH
  // открыт с планшетной двери, а лимит — это то, чем хозяин ограничивает
  // планшет. Дай сюда это поле — гость мог бы сам его снять или спрятать.
  // Лимит ставится только с компьютера, через POST /settings.
  router.patch('/settings', requireObjectBody('Invalid settings format'), asyncHandler(async (req, res) => {
    const { confirmCostAboveUsd, faceThreshold, optimiseLargeImages, assistantModelId } = (req.body ?? {}) as {
      confirmCostAboveUsd?: unknown
      faceThreshold?: unknown
      optimiseLargeImages?: unknown
      assistantModelId?: unknown
    }
    if (confirmCostAboveUsd !== undefined && (
      typeof confirmCostAboveUsd !== 'number'
      || !Number.isFinite(confirmCostAboveUsd)
      || confirmCostAboveUsd < 0
      || confirmCostAboveUsd > 1000
    )) return res.status(400).json({ error: 'Invalid cost-confirmation threshold' })
    if (faceThreshold !== undefined && (
      typeof faceThreshold !== 'number'
      || !Number.isFinite(faceThreshold)
      || faceThreshold < 0.1
      || faceThreshold > 0.95
    )) return res.status(400).json({ error: 'Invalid face-similarity threshold' })
    if (optimiseLargeImages !== undefined && typeof optimiseLargeImages !== 'boolean') {
      return res.status(400).json({ error: 'Invalid image-optimization setting' })
    }
    if (assistantModelId !== undefined && (typeof assistantModelId !== 'string' || assistantModelId.length > 120)) {
      return res.status(400).json({ error: 'Invalid model ID format' })
    }
    try {
      const current = await loadSettings()
      await saveSettings({
        ...current,
        confirmCostAboveUsd: typeof confirmCostAboveUsd === 'number' ? confirmCostAboveUsd : current.confirmCostAboveUsd,
        faceThreshold: typeof faceThreshold === 'number' ? faceThreshold : current.faceThreshold,
        optimiseLargeImages: typeof optimiseLargeImages === 'boolean' ? optimiseLargeImages : current.optimiseLargeImages,
        assistantModelId: typeof assistantModelId === 'string' && assistantModelId.trim()
          ? assistantModelId.trim()
          : current.assistantModelId,
      })
      res.json({ ok: true })
    } catch {
      res.status(500).json({ error: 'Could not save settings' })
    }
  }))

  router.post('/settings/editor/browse', asyncHandler(async (_req, res) => {
    await browseFor('application', res)
  }))

  /** Файл cookies для импорта по ссылке — см. extractorCookies.ts. */
  router.post('/settings/cookies/browse', asyncHandler(async (_req, res) => {
    await browseFor('cookies', res)
  }))

  router.post('/settings/editor/test', requireObjectBody('Invalid editor test payload'), asyncHandler(async (req, res) => {
    const { path: editorPath } = (req.body ?? {}) as { path?: unknown }
    if (typeof editorPath !== 'string' || !editorPath.trim()) {
      return res.status(400).json({ error: 'Provide the application path' })
    }
    // ⚠️ Проверяем ТЕМ ЖЕ разрешением пути, которым потом запускаем. Прежняя
    // проверка звала fs.access, а он проходит и на папке: «/Applications/…app»
    // получал «Программа найдена и доступна», а F2 падал со spawn EACCES.
    try {
      const target = await resolveEditorTarget(editorPath)
      res.json({
        ok: true,
        message: target.resolvedFrom
          ? 'Program found. Its executable file inside the bundle will be launched.'
          : 'Program found and available',
        executable: target.executable,
      })
    } catch (error) {
      res.status(400).json({
        error: error instanceof EditorPathError ? error.message : `File not found: ${editorPath.trim()}`,
      })
    }
  }))

  return router
}
