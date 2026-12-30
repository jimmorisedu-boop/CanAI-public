import { randomUUID } from 'node:crypto'
import { config } from './config.js'
import { GenerationContractError } from '../../packages/assistant-generation/contract.js'
import { logError } from './log.js'
import express, { Router } from 'express'
import { asyncHandler } from './asyncHandler.js'
import { CATALOG } from './catalog.js'
import { PromptChatCommandError, PromptChatCommands } from './promptChatCommands.js'
import {
  estimatePromptChatTurn,
  prepareWorkspacePromptChatInstruction,
  promptChatRepository,
  schedulePromptChatCompaction,
} from './promptChatDelivery.js'
import { ensurePromptChatV2 } from './promptChatMigration.js'
import { generationGate, GenerationShuttingDownError } from './generationGate.js'
import { jobs, JobLimitError, MAX_LIVE_JOBS, type Job } from './jobs.js'
import { loadProjectSnapshot } from './projects.js'
import { deliverJobResult, enqueueCompactionJob, persistAndEnqueueJob } from './runner.js'
import { loadSettings } from './settings.js'
import { takeLocalGenerationFromTablet } from './tabletDailyLimit.js'
import { activeAssistantContext } from './assistants.js'
import { catalogLibrary } from './catalogLibrary.js'
import { editionCatalogDefaults } from './routesEditionAdapter.js'
import { AssistantRulesError } from '../../packages/assistant-rules/readRules.js'
import { assistantMaxOutputTokens } from '../../packages/assistant-rules/contract.js'
import { ChatPreparationError } from './promptChatPreparation.js'
import { FolderSourcesPreparing } from './folderSourcePreparation.js'
import { ProjectContextError } from './projectContext.js'
import type { AppendHistoryMessagesInput, PromptChatAttachment } from './promptChatTypes.js'
import {
  generationUnavailableMessage,
  generationAvailable,
} from './generationAvailability.js'
import { agentHost, workspaceChatAgent } from './agents/runtime.js'
import { AgentHostError } from './agents/host-shared.js'
import { WorkspaceError } from './projectWorkspace.js'
import { requireObjectBody } from './requestValidation.js'

export const promptChatRouter = Router()

function rejectDisabledWorkspaceAgent(enabled: unknown): void {
  if (enabled === true) {
    throw new PromptChatCommandError(
      'Project folder and workspace file agent are disabled. Connect an external AI client via Settings -> MCP for folder and multi-step workflows.',
      'PROMPT_CHAT_WORKSPACE_UNSUPPORTED',
    )
  }
}

function reqProjectId(req: express.Request): string | null {
  const raw = req.query.project
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

async function requireProject(req: express.Request, res: express.Response): Promise<string | null> {
  const projectId = reqProjectId(req)
  if (!projectId) {
    res.status(400).json({ error: 'Missing board', code: 'PROMPT_CHAT_INVALID' })
    return null
  }
  // Битый project.json холст переживает (баннер «Доска не загрузилась… пустой
  // холст не будет сохранён поверх данных»), а эта ручка роняла необработанное
  // отклонение прямо из JSON.parse: процесс спасал глобальный перехватчик, но
  // человек получал невнятный ответ (найдено прогоном 20.08.2026).
  let known: unknown
  try {
    known = await loadProjectSnapshot(projectId)
  } catch (error) {
    logError('prompt-chat', error)
    res.status(500).json({ error: 'Board file cannot be read; restore it from the backup copy', code: 'PROMPT_CHAT_BROKEN' })
    return null
  }
  if (!known) {
    res.status(404).json({ error: 'Board not found', code: 'PROMPT_CHAT_NOT_FOUND' })
    return null
  }
  return projectId
}

async function defaultModelId(): Promise<string> {
  // Включённый помощник главнее общей настройки: «включил — подключилась
  // его модель» это и есть смысл переключателя.
  const active = await activeAssistantContext()
  if (active) return active.modelId
  const catalogDefault = editionCatalogDefaults(catalogLibrary.view().defaults, CATALOG).assistant
    ?? catalogLibrary.defaultModelId('assistant')
  if (catalogDefault) return catalogDefault
  const settings = await loadSettings()
  return CATALOG.some((model) => model.id === settings.assistantModelId && model.kind === 'text')
    ? settings.assistantModelId
    : 'gemini'
}

async function ensureProjectChats(projectId: string): Promise<void> {
  await ensurePromptChatV2(projectId, await defaultModelId(), {
    repository: promptChatRepository,
  })
}

const commands = new PromptChatCommands({
  onJobCreationError: error => logError('prompt-chat-job-create', error),
  repository: promptChatRepository,
  now: Date.now,
  id: randomUUID,
  estimateTurn: (projectId, conversationId, modelId, text, attachments, boardMemoryEnabled, projectContextEnabled, contextHash, projectMemoryEnabled, generationTarget, workspaceAgent, assistantMode, effort, folderContextEnabled) => (
    estimatePromptChatTurn(
      promptChatRepository,
      projectId,
      conversationId,
      modelId,
      text,
      attachments,
      boardMemoryEnabled,
      undefined,
      { enabled: workspaceAgent ? false : projectContextEnabled, ...(folderContextEnabled !== undefined ? { folderContextEnabled } : {}), contextHash: workspaceAgent ? undefined : contextHash, projectMemoryEnabled, generationTarget, assistantMode, effort },
    )
  ),
  estimateWorkspaceAgent: (projectId, conversationId, modelId, text, attachments, generationTarget, assistantMode, effort) => workspaceChatAgent.estimate({
    projectId,
    conversationId,
    modelId,
    text,
    attachments,
    ...(generationTarget ? { generationTarget } : {}),
    ...(assistantMode ? { assistantMode } : {}),
    ...(effort ? { effort } : {}),
  }),
  resolveWorkspaceAgentQuote: (projectId, conversationId, modelId, text, attachments, quoteId, packageRefinement, generationTarget, assistantMode, effort) => workspaceChatAgent.resolveQuote({
    projectId,
    conversationId,
    modelId,
    text,
    attachments,
    quoteId,
    ...(packageRefinement?{packageRefinement}:{}),
    ...(generationTarget ? { generationTarget } : {}),
    ...(assistantMode ? { assistantMode } : {}),
    ...(effort ? { effort } : {}),
  }),
  getBoardMemoryEnabled: (projectId) => promptChatRepository.getBoardMemoryEnabled(projectId),
  getConfirmCostAboveUsd: async () => (await loadSettings()).confirmCostAboveUsd,
  createJob: async (descriptor) => {
    if (descriptor.workspaceAgent) {
      const budget = descriptor.workspaceAgentBudget
      if (!budget) throw new PromptChatCommandError('Workspace assistant estimate is missing', 'PROMPT_CHAT_WORKSPACE_UNSUPPORTED')
      const instruction = await prepareWorkspacePromptChatInstruction(promptChatRepository, {
        projectId: descriptor.projectId,
        conversationId: descriptor.conversationId,
        requestMessageId: descriptor.requestMessageId,
        modelId: descriptor.modelId,
      })
      const admitted = await workspaceChatAgent.createTask({
        requestId: descriptor.requestId,
        projectId: descriptor.projectId,
        conversationId: descriptor.conversationId,
        instruction,
        modelId: descriptor.modelId,
        budget,
        quoteId: descriptor.workspaceAgentQuoteId!,
        requestText: descriptor.workspaceAgentRequestText ?? descriptor.prompt,
        attachments: descriptor.workspaceAgentAttachments ?? [],
        ...(descriptor.workspaceAgentGenerationTarget ? { generationTarget: descriptor.workspaceAgentGenerationTarget } : {}),
        ...(descriptor.assistantMode ? { assistantMode: descriptor.assistantMode } : {}),
        ...(descriptor.effort ? { effort: descriptor.effort } : {}),
        ...(descriptor.packageRefinement?{packageRefinement:descriptor.packageRefinement}:{}),
        responseMessageId: descriptor.responseMessageId,
        wrapperRequired: true,
      })
      let workspaceJob: Job | undefined
      try {
        workspaceJob = jobs.create(
          'text', descriptor.prompt, [], descriptor.modelId, {},
          {
            kind: 'prompt-chat',
            projectId: descriptor.projectId,
            conversationId: descriptor.conversationId,
            requestMessageId: descriptor.requestMessageId,
            responseMessageId: descriptor.responseMessageId,
            requestId: descriptor.requestId,
            boardMemoryEnabled: descriptor.boardMemoryEnabled,
            workspaceAgentTaskId: admitted.task.taskId,
          },
          false,
          descriptor.id,
        )
        workspaceJob.workspaceAgentTaskId = admitted.task.taskId
        await persistAndEnqueueJob(workspaceJob)
        return { agentTaskId: admitted.task.taskId }
      } catch (error) {
        if (workspaceJob) jobs.remove(workspaceJob.id)
        await agentHost.control(admitted.task.taskId, 'cancel', {
          requestId: `workspace-create-failed-${descriptor.requestId}`,
          expectedRevision: admitted.task.revision,
          reason: 'Companion chat job could not be persisted',
        }).catch(() => undefined)
        throw error
      }
    }
    const active = descriptor.preparation ? null : await activeAssistantContext().catch(() => null)
    const chatModelId = descriptor.preparation?.modelId ?? active?.modelId ?? descriptor.modelId
    const chatModel = CATALOG.find((item) => item.id === chatModelId && item.kind === 'text')
    let job
    try {
      job = jobs.create(
      'text',
      descriptor.prompt,
      [],
      chatModelId,
      {
        max_tokens: assistantMaxOutputTokens(chatModel),
        ...(descriptor.preparation?.systemPrompt ? { system_prompt: descriptor.preparation.systemPrompt }
          : active?.systemPrompt ? { system_prompt: active.systemPrompt } : {}),
      },
      {
        kind: 'prompt-chat',
        projectId: descriptor.projectId,
        conversationId: descriptor.conversationId,
        requestMessageId: descriptor.requestMessageId,
        responseMessageId: descriptor.responseMessageId,
        requestId: descriptor.requestId,
        boardMemoryEnabled: descriptor.boardMemoryEnabled,
        ...(descriptor.preparation ? { preparation: descriptor.preparation } : {}),
      },
      false,
      descriptor.id,
    )
    } catch (error) {
      if (error instanceof JobLimitError) {
        throw new PromptChatCommandError(error.message, 'PROMPT_CHAT_JOB_LIMIT')
      }
      throw error
    }
    try {
      await persistAndEnqueueJob(job)
    } catch (error) {
      if (error instanceof GenerationShuttingDownError) {
        throw new PromptChatCommandError(
          error.message,
          'PROMPT_CHAT_SHUTTING_DOWN',
        )
      }
      throw error
    }
  },
})

function sendError(res: express.Response, error: unknown): void {
  if (error instanceof WorkspaceError) { res.status(error.status).json({ error: error.message, code: error.code }); return }
  if (error instanceof FolderSourcesPreparing) { res.status(error.status).json({ error: error.message, code: error.code }); return }
  if (error instanceof ChatPreparationError || error instanceof ProjectContextError) {
    res.status(error.status).json({ error: error.message, code: error.code })
    return
  }
  if (error instanceof AssistantRulesError) {
    res.status(503).json({ error: error.message, code: error.code })
    return
  }
  if (error instanceof GenerationShuttingDownError) {
    res.status(503).json({
      error: error.message,
      code: 'PROMPT_CHAT_SHUTTING_DOWN',
    })
    return
  }
  if (error instanceof PromptChatCommandError) {
    const status = error.code === 'PROMPT_CHAT_ACTIVE_RESPONSE'
      || error.code === 'PROMPT_CHAT_COST_CONFIRM_REQUIRED'
      ? 409
      : error.code === 'PROMPT_CHAT_SHUTTING_DOWN' || error.code === 'TABLET_DAILY_LIMIT_UNAVAILABLE'
        ? 503
      : error.code === 'PROMPT_CHAT_JOB_LIMIT' || error.code === 'TABLET_DAILY_LIMIT'
        ? 429
        : error.code === 'PROMPT_CHAT_WORKSPACE_UNSUPPORTED'
          || error.code === 'PROMPT_CHAT_COST_UNAVAILABLE'
          || error.code === 'PROMPT_CHAT_WORKSPACE_QUOTE_REQUIRED'
          ? 409
        : error.code === 'PROMPT_CHAT_MODEL_NOT_FOUND'
          ? 400
          : error.code === 'PROMPT_CHAT_INVALID'
            ? 400
            : 500
    res.status(status).json({
      error: error.message,
      code: error.code,
      ...(error.estimate ? { estimate: error.estimate } : {}),
    })
    return
  }
  if (error instanceof GenerationContractError) { res.status(400).json({ error: error.message, code: error.code }); return }
  if (error instanceof AgentHostError) {
    res.status(error.status).json({ error: error.message, code: error.code })
    return
  }
  const message = error instanceof Error ? error.message : ''
  if (/не найден|отсутствует|not found|missing|does not exist/i.test(message)) {
    res.status(404).json({ error: 'Chat not found', code: 'PROMPT_CHAT_NOT_FOUND' })
    return
  }
  if (/неверн|запрещ|не больше|долж|invalid|forbidden|must|cannot|no more|requires|expected/i.test(message.toLocaleLowerCase('ru-RU'))) {
    res.status(400).json({ error: message || 'Invalid data', code: 'PROMPT_CHAT_INVALID' })
    return
  }
  res.status(500).json({ error: 'Could not complete the chat operation' })
}

const FROZEN_WORKSPACE_CHAT_PREFIXES = [
  '/prompt-chats/:conversationId/messages/:messageId/commands',
  '/prompt-chats/:conversationId/messages/:messageId/file-changes',
  '/prompt-chats/:conversationId/messages/:messageId/task-changes',
  '/prompt-chats/:conversationId/messages/:messageId/draft',
  '/prompt-chats/:conversationId/messages/:messageId/project-checks',
  '/prompt-chats/:conversationId/messages/:messageId/workspace-task',
]

promptChatRouter.use(FROZEN_WORKSPACE_CHAT_PREFIXES, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.status(503).json({
    error: 'Project folder and workspace file agent are disabled. Connect an external AI client via Settings -> MCP for folder and multi-step workflows.',
    code: 'WORKSPACE_FOLDER_UNAVAILABLE',
  })
})

promptChatRouter.get('/prompt-chats', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  try {
    await ensureProjectChats(projectId)
    res.json({ index: await promptChatRepository.list(projectId), boardMemoryControlSupported: true, projectContextSupported: true, automaticProjectMemorySupported: true, workspaceAgentSupported: false })
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.patch('/prompt-chats/preferences', requireObjectBody('Invalid preferences payload'), asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { boardMemoryEnabled } = (req.body ?? {}) as { boardMemoryEnabled?: unknown }
  if (typeof boardMemoryEnabled !== 'boolean') {
    return res.status(400).json({ error: 'boardMemoryEnabled must be boolean', code: 'PROMPT_CHAT_INVALID' })
  }
  try {
    await ensureProjectChats(projectId)
    const index = await promptChatRepository.setBoardMemoryEnabled(projectId, boardMemoryEnabled)
    res.json({ index, boardMemoryControlSupported: true, projectContextSupported: true, automaticProjectMemorySupported: true, workspaceAgentSupported: false })
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.post('/prompt-chats', requireObjectBody('Invalid conversation payload'), asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId } = (req.body ?? {}) as { requestId?: unknown }
  if (typeof requestId !== 'string') return res.status(400).json({ error: 'requestId is required' })
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.create(projectId, { requestId, defaultModelId: await defaultModelId() }))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.get('/prompt-chats/trash', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  try {
    await ensureProjectChats(projectId)
    res.json({ conversations: await promptChatRepository.listTrash(projectId) })
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.get('/prompt-chats/:conversationId', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const before = typeof req.query.before === 'string' ? req.query.before : undefined
  const parsedLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
    return res.status(400).json({ error: 'limit must be between 1 and 50' })
  }
  try {
    await ensureProjectChats(projectId)
    res.json(await promptChatRepository.loadPage(projectId, req.params.conversationId, {
      ...(before ? { before } : {}),
      limit: parsedLimit as 50,
    }))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.patch('/prompt-chats/:conversationId', requireObjectBody('Invalid conversation update'), asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId, title, selectedModelId, draft } = (req.body ?? {}) as {
    requestId?: unknown
    title?: unknown
    selectedModelId?: unknown
    draft?: unknown
  }
  if (typeof requestId !== 'string') return res.status(400).json({ error: 'requestId is required' })
  const patch = {
    ...(title !== undefined ? { title: title as string } : {}),
    ...(selectedModelId !== undefined ? { selectedModelId: selectedModelId as string } : {}),
    ...(draft !== undefined ? { draft: draft as never } : {}),
  }
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.patch(projectId, req.params.conversationId, { requestId, patch }))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.post('/prompt-chats/:conversationId/activate', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId } = (req.body ?? {}) as { requestId?: unknown }
  if (typeof requestId !== 'string') return res.status(400).json({ error: 'requestId is required' })
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.activate(projectId, req.params.conversationId, requestId))
  } catch (error) {
    sendError(res, error)
  }
}))

function projectPreparationInput(body: Record<string, unknown>): { enabled: boolean; contextHash?: string; projectMemoryEnabled?: boolean; folderContextEnabled?: boolean } {
  if ((body.projectContextEnabled !== undefined && typeof body.projectContextEnabled !== 'boolean')
    || (body.folderContextEnabled !== undefined && typeof body.folderContextEnabled !== 'boolean')
    || (body.contextHash !== undefined && (typeof body.contextHash !== 'string' || !/^[a-f0-9]{64}$/u.test(body.contextHash)))
    || (body.contextHash !== undefined && body.projectContextEnabled !== true)
    || (body.projectMemoryEnabled !== undefined && typeof body.projectMemoryEnabled !== 'boolean')) {
    throw new PromptChatCommandError('Invalid prepared project context', 'PROMPT_CHAT_INVALID')
  }
  return {
    enabled: body.projectContextEnabled === true,
    projectMemoryEnabled: body.projectMemoryEnabled === true,
    ...(body.folderContextEnabled !== undefined ? { folderContextEnabled: body.folderContextEnabled } : {}),
    ...(typeof body.contextHash === 'string' ? { contextHash: body.contextHash } : {}),
  }
}

function parseAssistantModeField(value: unknown): 'act' | 'plan' | undefined {
  if (value === undefined) return undefined
  if (value === 'act' || value === 'plan') return value
  throw new PromptChatCommandError('Invalid assistantMode', 'PROMPT_CHAT_INVALID')
}

function parseAssistantEffortField(value: unknown): 'low' | 'medium' | 'high' | undefined {
  if (value === undefined) return undefined
  if (value === 'low' || value === 'medium' || value === 'high') return value
  throw new PromptChatCommandError('Invalid effort', 'PROMPT_CHAT_INVALID')
}

promptChatRouter.post('/prompt-chats/:conversationId/estimate', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { text, attachments, boardMemoryEnabled, workspaceAgent, generationTarget, assistantMode: rawAssistantMode, effort: rawEffort } = (req.body ?? {}) as {
    text?: unknown
    attachments?: unknown
    boardMemoryEnabled?: unknown
    workspaceAgent?: unknown
    generationTarget?: unknown
    assistantMode?: unknown
    effort?: unknown
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 12_000 || !Array.isArray(attachments)) {
    return res.status(400).json({ error: 'Invalid message or references' })
  }
  if (boardMemoryEnabled !== undefined && typeof boardMemoryEnabled !== 'boolean') {
    return res.status(400).json({ error: 'boardMemoryEnabled must be boolean', code: 'PROMPT_CHAT_INVALID' })
  }
  if (workspaceAgent !== undefined && typeof workspaceAgent !== 'boolean') {
    return res.status(400).json({ error: 'workspaceAgent must be boolean', code: 'PROMPT_CHAT_INVALID' })
  }
  let assistantMode: 'act' | 'plan' | undefined
  let effort: 'low' | 'medium' | 'high' | undefined
  try {
    assistantMode = parseAssistantModeField(rawAssistantMode)
    effort = parseAssistantEffortField(rawEffort)
    rejectDisabledWorkspaceAgent(workspaceAgent)
  } catch (error) { return sendError(res, error), undefined }
  try {
    await ensureProjectChats(projectId)
    const meta = await promptChatRepository.loadMeta(projectId, req.params.conversationId)
    const resolvedBoardMemoryEnabled = boardMemoryEnabled === undefined
      ? await promptChatRepository.getBoardMemoryEnabled(projectId)
      : boardMemoryEnabled
    if(req.body?.packageRefinement!==undefined&&workspaceAgent!==true)return res.status(400).json({error:'Material revision requires project files mode',code:'PROMPT_CHAT_INVALID'})
    const preparation = projectPreparationInput(req.body ?? {})
    const estimate = await estimatePromptChatTurn(
      promptChatRepository,
      projectId,
      req.params.conversationId,
      meta.selectedModelId,
      text,
      attachments as PromptChatAttachment[],
      resolvedBoardMemoryEnabled,
      undefined,
      { ...preparation, folderContextEnabled: false, enabled: preparation.enabled, generationTarget: req.body?.generationTarget, assistantMode, effort },
    )
    const threshold = (await loadSettings()).confirmCostAboveUsd
    res.json({
      ...estimate,
      requiresConfirmation: estimate.requiresConfirmation || estimate.costUsd !== null
        && estimate.costUsd > 0
        && estimate.costUsd >= threshold,
    })
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.post('/prompt-chats/:conversationId/messages', requireObjectBody('Invalid message payload'), asyncHandler(async (req, res) => {
  if (generationGate.shuttingDown) {
    return res.status(503).json({
      error: 'CanAI is shutting down — try again after restart',
      code: 'PROMPT_CHAT_SHUTTING_DOWN',
    })
  }
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId, text, attachments, confirmedCostUsd, boardMemoryEnabled, workspaceAgent, workspaceAgentQuoteId, assistantMode: rawAssistantMode, effort: rawEffort } = (req.body ?? {}) as {
    requestId?: unknown
    text?: unknown
    attachments?: unknown
    confirmedCostUsd?: unknown
    boardMemoryEnabled?: unknown
    workspaceAgent?: unknown
    workspaceAgentQuoteId?: unknown
    assistantMode?: unknown
    effort?: unknown
  }
  if (typeof requestId !== 'string' || typeof text !== 'string' || !Array.isArray(attachments)) {
    return res.status(400).json({ error: 'Invalid message' })
  }
  if (confirmedCostUsd !== undefined && (typeof confirmedCostUsd !== 'number' || !Number.isFinite(confirmedCostUsd) || confirmedCostUsd < 0)) {
    return res.status(400).json({ error: 'Invalid confirmedCostUsd' })
  }
  if (boardMemoryEnabled !== undefined && typeof boardMemoryEnabled !== 'boolean') {
    return res.status(400).json({ error: 'boardMemoryEnabled must be boolean', code: 'PROMPT_CHAT_INVALID' })
  }
  if (workspaceAgent !== undefined && typeof workspaceAgent !== 'boolean') {
    return res.status(400).json({ error: 'workspaceAgent must be boolean', code: 'PROMPT_CHAT_INVALID' })
  }
  if (workspaceAgentQuoteId !== undefined && (typeof workspaceAgentQuoteId !== 'string' || workspaceAgentQuoteId.length < 1 || workspaceAgentQuoteId.length > 200)) {
    return res.status(400).json({ error: 'Invalid workspace assistant quote', code: 'PROMPT_CHAT_INVALID' })
  }
  if (workspaceAgent !== true && workspaceAgentQuoteId !== undefined) {
    return res.status(400).json({ error: 'Workspace assistant quote requires workspaceAgent', code: 'PROMPT_CHAT_INVALID' })
  }
  if (req.body?.packageRefinement !== undefined && workspaceAgent !== true) {
    return res.status(400).json({ error: 'Material revision requires project files mode', code: 'PROMPT_CHAT_INVALID' })
  }
  let assistantMode: 'act' | 'plan' | undefined
  let effort: 'low' | 'medium' | 'high' | undefined
  try {
    rejectDisabledWorkspaceAgent(workspaceAgent)
    assistantMode = parseAssistantModeField(rawAssistantMode)
    effort = parseAssistantEffortField(rawEffort)
  } catch (error) { return sendError(res, error), undefined }
  if (!generationAvailable()) {
    return res.status(503).json({
      error: generationUnavailableMessage(),
      code: 'PROMPT_CHAT_GENERATION_UNAVAILABLE',
    })
  }
  if (jobs.liveCount() >= MAX_LIVE_JOBS) {
    return res.status(429).json({
      error: 'Too many active generations — wait for the current ones to finish',
      code: 'PROMPT_CHAT_JOB_LIMIT',
    })
  }
  try {
    await ensureProjectChats(projectId)
    const preparation = projectPreparationInput(req.body ?? {})
    const admitTurn = res.locals.remoteTablet === true
      ? async () => {
        if (config.mockMode || !config.falKey) return
        let settings
        try {
          settings = await loadSettings()
        } catch {
          throw new PromptChatCommandError(
            'Could not verify daily tablet generation limit',
            'TABLET_DAILY_LIMIT_UNAVAILABLE',
          )
        }
        const limit = settings?.tabletDailyGenerationLimit ?? 0
        if (limit > 0 && !(await takeLocalGenerationFromTablet(limit))) {
          throw new PromptChatCommandError(
            `Daily tablet generation limit used (${limit}) — counter resets after midnight`,
            'TABLET_DAILY_LIMIT',
          )
        }
      }
      : undefined
    res.json(await commands.beginTurn(projectId, req.params.conversationId, {
      requestId,
      text,
      attachments: attachments as PromptChatAttachment[],
      ...(typeof confirmedCostUsd === 'number' ? { confirmedCostUsd } : {}),
      ...(boardMemoryEnabled !== undefined ? { boardMemoryEnabled } : {}),
      projectContextEnabled: preparation.enabled,
      folderContextEnabled: false,
      generationTarget: req.body?.generationTarget,
      projectMemoryEnabled: preparation.projectMemoryEnabled,
      ...(assistantMode ? { assistantMode } : {}),
      ...(effort ? { effort } : {}),
      ...(preparation.contextHash ? { contextHash: preparation.contextHash } : {}),
    }, admitTurn))
  } catch (error) {
    sendError(res, error)
  }
}))

// Сценарий использует сообщение как вход для графа, но не должен отправлять
// его в LLM отдельно. Всё равно фиксируем этот вход в истории диалога.
promptChatRouter.post('/prompt-chats/:conversationId/history', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId, text, attachments } = (req.body ?? {}) as {
    requestId?: unknown
    text?: unknown
    attachments?: unknown
  }
  if (typeof requestId !== 'string' || typeof text !== 'string' || !Array.isArray(attachments)) {
    return res.status(400).json({ error: 'Invalid message' })
  }
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.recordUserMessage(projectId, req.params.conversationId, {
      requestId,
      text,
      attachments: attachments as PromptChatAttachment[],
    }))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.post('/prompt-chats/:conversationId/history/events', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId, messages } = (req.body ?? {}) as {
    requestId?: unknown
    messages?: unknown
  }
  if (typeof requestId !== 'string' || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'Invalid workflow events' })
  }
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.appendHistoryMessages(projectId, req.params.conversationId, {
      requestId,
      messages: messages as AppendHistoryMessagesInput['messages'],
    }))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.delete('/prompt-chats/:conversationId', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId } = (req.body ?? {}) as { requestId?: unknown }
  if (typeof requestId !== 'string') return res.status(400).json({ error: 'requestId is required' })
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.trash(projectId, req.params.conversationId, requestId))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.post('/prompt-chats/:conversationId/restore', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId } = (req.body ?? {}) as { requestId?: unknown }
  if (typeof requestId !== 'string') return res.status(400).json({ error: 'requestId is required' })
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.restore(projectId, req.params.conversationId, requestId))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.delete('/prompt-chats/:conversationId/permanent', asyncHandler(async (req, res) => {
  const projectId = await requireProject(req, res)
  if (!projectId) return
  const { requestId } = (req.body ?? {}) as { requestId?: unknown }
  if (typeof requestId !== 'string') return res.status(400).json({ error: 'requestId is required' })
  try {
    await ensureProjectChats(projectId)
    res.json(await commands.permanentDelete(projectId, req.params.conversationId, requestId))
  } catch (error) {
    sendError(res, error)
  }
}))

promptChatRouter.post('/prompt-chats/:conversationId/context/rebuild', asyncHandler(async (req, res) => {
  if (generationGate.shuttingDown) {
    return res.status(503).json({
      error: 'CanAI is shutting down — try again after restart',
      code: 'PROMPT_CHAT_SHUTTING_DOWN',
    })
  }
  const projectId = await requireProject(req, res)
  if (!projectId) return
  if (!generationAvailable()) {
    return res.status(503).json({
      error: generationUnavailableMessage(),
      code: 'PROMPT_CHAT_GENERATION_UNAVAILABLE',
    })
  }
  try {
    await ensureProjectChats(projectId)
    const meta = await promptChatRepository.loadMeta(projectId, req.params.conversationId)
    const { confirmedCostUsd, modelId } = req.body ?? {}
    if ((confirmedCostUsd !== undefined && (typeof confirmedCostUsd !== 'number' || !Number.isFinite(confirmedCostUsd) || confirmedCostUsd < 0))
      || (modelId !== undefined && typeof modelId !== 'string')) return res.status(400).json({ error: 'Invalid memory confirmation' })
    if (modelId !== undefined && modelId !== meta.selectedModelId) return res.status(409).json({ error: 'The chat model changed. Review the memory price again.' })
    const context = await promptChatRepository.loadContext(projectId, req.params.conversationId)
    const saved = context.compaction.jobId ? jobs.get(context.compaction.jobId) : undefined
    if (saved?.target?.kind === 'prompt-chat-compaction' && saved.target.projectId === projectId && saved.target.conversationId === req.params.conversationId && saved.result?.text) {
      await deliverJobResult(saved)
      return res.json({ status: 'skipped', memoryUpdate: (await promptChatRepository.loadContext(projectId, req.params.conversationId)).compaction })
    }
    const sourceJob: Job = {
      id: randomUUID(),
      kind: 'text',
      prompt: 'Retry memory',
      refs: [],
      model: meta.selectedModelId,
      params: {},
      status: 'done',
      createdAt: Date.now(),
      target: {
        kind: 'prompt-chat',
        projectId,
        conversationId: req.params.conversationId,
        requestMessageId: 'manual',
        responseMessageId: 'manual',
        requestId: 'manual',
      },
    }
    const result = await schedulePromptChatCompaction(promptChatRepository, sourceJob, {
      confirmCostAboveUsd: (await loadSettings()).confirmCostAboveUsd,
      reserveId: randomUUID,
      createJob: enqueueCompactionJob,
      force: true,
      confirmedCostUsd,
      confirmedModelId: modelId,
    })
    res.json({ status: result, memoryUpdate: (await promptChatRepository.loadContext(projectId, req.params.conversationId)).compaction })
  } catch (error) {
    sendError(res, error)
  }
}))

// Старый singular API больше не пишет данные. Сам legacy-файл читается только
// мигратором при первом обращении к plural V2 API.
promptChatRouter.all('/prompt-chat', (_req, res) => {
  res.status(410).json({
    code: 'PROMPT_CHAT_V1_REMOVED',
    error: 'Update the CanAI client: the new chat format is required',
  })
})
