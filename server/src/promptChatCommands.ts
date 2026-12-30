import { CATALOG } from './catalog.js'
import type {
  AppendHistoryMessagesInput,
  AppendHistoryMessagesResult,
  AssistantEffort,
  AssistantMode,
  BeginTurnInput,
  BeginTurnResult,
  ConversationPatch,
  PromptChatAttachment,
  PromptChatHistoryMessageInput,
  PromptChatEstimate,
  PromptChatMessageV2,
  PromptChatMetaV2,
  RecordUserMessageInput,
  RecordUserMessageResult,
} from './promptChatTypes.js'
import { PromptChatRepository } from './promptChatStorage.js'
import { CHAT_PREPARATION, type FrozenChatPreparation, type WithChatPreparation } from './promptChatPreparation.js'
import { isAttachment } from './promptChatValidation.js'

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/

export interface PromptChatJobDescriptor {
  id: string
  kind: 'prompt-chat'
  prompt: string
  projectId: string
  conversationId: string
  requestMessageId: string
  responseMessageId: string
  requestId: string
  modelId: string
  boardMemoryEnabled: boolean
  preparation?: FrozenChatPreparation
  assistantMode?: AssistantMode
  effort?: AssistantEffort
  workspaceAgent?: boolean
  workspaceAgentQuoteId?: string
  workspaceAgentRequestText?: string
  workspaceAgentGenerationTarget?: BeginTurnInput['generationTarget']
  packageRefinement?:BeginTurnInput['packageRefinement']
  workspaceAgentAttachments?: PromptChatAttachment[]
  workspaceAgentBudget?: NonNullable<PromptChatEstimate['workspaceAgent']>
}

export interface PromptChatCommandsDeps {
  repository: PromptChatRepository
  now: () => number
  id: () => string
  estimateTurn: (
    projectId: string,
    conversationId: string,
    modelId: string,
    text: string,
    attachments: PromptChatAttachment[],
    boardMemoryEnabled?: boolean,
    projectContextEnabled?: boolean,
    contextHash?: string,
    projectMemoryEnabled?: boolean,
    generationTarget?: BeginTurnInput['generationTarget'],
    workspaceAgent?: boolean,
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
    folderContextEnabled?: boolean,
  ) => Promise<PromptChatEstimate>
  estimateWorkspaceAgent?: (
    projectId: string,
    conversationId: string,
    modelId: string,
    text: string,
    attachments: PromptChatAttachment[],
    generationTarget?: BeginTurnInput['generationTarget'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
  ) => Promise<NonNullable<PromptChatEstimate['workspaceAgent']>>
  resolveWorkspaceAgentQuote?: (
    projectId: string,
    conversationId: string,
    modelId: string,
    text: string,
    attachments: PromptChatAttachment[],
    quoteId: string,
    packageRefinement?:BeginTurnInput['packageRefinement'],
    generationTarget?: BeginTurnInput['generationTarget'],
    assistantMode?: AssistantMode,
    effort?: AssistantEffort,
  ) => Promise<NonNullable<PromptChatEstimate['workspaceAgent']>>
  getBoardMemoryEnabled?: (projectId: string) => Promise<boolean>
  getConfirmCostAboveUsd: () => Promise<number>
  createJob: (descriptor: PromptChatJobDescriptor) => Promise<void | { agentTaskId?: string }>
  onJobCreationError?: (error: unknown) => void
}

export class PromptChatCommandError extends Error {
  get status():number{
    if(['PROMPT_CHAT_ACTIVE_RESPONSE','PROMPT_CHAT_COST_CONFIRM_REQUIRED','PROMPT_CHAT_WORKSPACE_UNSUPPORTED','PROMPT_CHAT_COST_UNAVAILABLE','PROMPT_CHAT_WORKSPACE_QUOTE_REQUIRED'].includes(this.code))return 409
    return (this.code==='PROMPT_CHAT_SHUTTING_DOWN'||this.code==='TABLET_DAILY_LIMIT_UNAVAILABLE')?503:(this.code==='PROMPT_CHAT_JOB_LIMIT'||this.code==='TABLET_DAILY_LIMIT')?429:['PROMPT_CHAT_MODEL_NOT_FOUND','PROMPT_CHAT_INVALID'].includes(this.code)?400:500
  }
  constructor(
    message: string,
    readonly code: string,
    readonly estimate?: PromptChatEstimate,
  ) {
    super(message)
    this.name = 'PromptChatCommandError'
  }
}

function assertRequestId(requestId: string): void {
  if (!ID_RE.test(requestId)) throw new PromptChatCommandError('Invalid requestId', 'PROMPT_CHAT_INVALID')
}

export function validateAttachments(attachments: PromptChatAttachment[]): void {
  if (!Array.isArray(attachments) || attachments.length > 8) {
    throw new PromptChatCommandError('You can attach at most 8 references', 'PROMPT_CHAT_INVALID')
  }
  for (const attachment of attachments) {
    if (!isAttachment(attachment)) {
      throw new PromptChatCommandError('Invalid reference', 'PROMPT_CHAT_INVALID')
    }
  }
}

function validateHistoryMessages(messages: PromptChatHistoryMessageInput[]): void {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 8) {
    throw new PromptChatCommandError('Provide 1–8 workflow events', 'PROMPT_CHAT_INVALID')
  }
  for (const message of messages) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant') || typeof message.text !== 'string' || message.text.length > 12_000) {
      throw new PromptChatCommandError('Invalid workflow event', 'PROMPT_CHAT_INVALID')
    }
    if (message.role === 'user' && !message.text.trim()) {
      throw new PromptChatCommandError('Workflow message is empty', 'PROMPT_CHAT_INVALID')
    }
    if (message.role === 'assistant' && (
      message.text !== ''
      || typeof message.reply !== 'string'
      || !message.reply.trim()
      || message.reply.length > 12_000
    )) {
      throw new PromptChatCommandError('Invalid workflow result', 'PROMPT_CHAT_INVALID')
    }
    if (message.role === 'user' && message.reply !== undefined) {
      throw new PromptChatCommandError('Invalid workflow event', 'PROMPT_CHAT_INVALID')
    }
  }
}

function textModel(modelId: string) {
  const model = CATALOG.find((item) => item.id === modelId && item.kind === 'text')
  if (!model) throw new PromptChatCommandError('Text model not found', 'PROMPT_CHAT_MODEL_NOT_FOUND')
  return model
}

export class PromptChatCommands {
  constructor(private readonly deps: PromptChatCommandsDeps) {}

  create(
    projectId: string,
    input: { requestId: string; defaultModelId: string },
  ): Promise<{ conversation: PromptChatMetaV2 }> {
    assertRequestId(input.requestId)
    textModel(input.defaultModelId)
    return this.deps.repository.withIdempotency(
      projectId,
      'project',
      input.requestId,
      'create',
      async () => ({
        conversation: await this.deps.repository.createOrReuseEmpty(projectId, input.defaultModelId),
      }),
    )
  }

  patch(
    projectId: string,
    conversationId: string,
    input: { requestId: string; patch: ConversationPatch },
  ): Promise<{ meta: PromptChatMetaV2 }> {
    assertRequestId(input.requestId)
    if (input.patch.selectedModelId !== undefined) textModel(input.patch.selectedModelId)
    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      input.requestId,
      'patch',
      async () => ({
        meta: await this.deps.repository.patchMeta(projectId, conversationId, input.patch),
      }),
    )
  }

  activate(
    projectId: string,
    conversationId: string,
    requestId: string,
  ): Promise<{ meta: PromptChatMetaV2 }> {
    assertRequestId(requestId)
    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      requestId,
      'activate',
      async () => ({
        meta: await this.deps.repository.activate(projectId, conversationId),
      }),
    )
  }

  recordUserMessage(
    projectId: string,
    conversationId: string,
    input: RecordUserMessageInput,
  ): Promise<RecordUserMessageResult> {
    assertRequestId(input.requestId)
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 12_000) {
      throw new PromptChatCommandError('Message must contain from 1 to 12 000 characters', 'PROMPT_CHAT_INVALID')
    }
    validateAttachments(input.attachments)

    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      input.requestId,
      'record',
      async () => {
        const meta = await this.deps.repository.loadMeta(projectId, conversationId)
        const firstTurn = (await this.deps.repository.loadAll(projectId, conversationId)).length === 0
        const userMessage: PromptChatMessageV2 = {
          id: this.deps.id(),
          role: 'user',
          text: input.text.trim(),
          createdAt: this.deps.now(),
          attachments: structuredClone(input.attachments),
        }
        await this.deps.repository.appendMessages(projectId, conversationId, [userMessage])
        const durableMeta = await this.deps.repository.patchMeta(projectId, conversationId, {
          draft: {
            text: '',
            attachments: [],
            selectionStart: 0,
            selectionEnd: 0,
          },
          ...(firstTurn && !input.text.startsWith('[WORKING CONTEXT]\n') && (meta.title === 'New chat' || meta.title === 'Новый диалог')
            ? { title: userMessage.text.replace(/\s+/g, ' ').slice(0, 60) }
            : {}),
        })
        return { userMessage, meta: durableMeta }
      },
    )
  }

  appendHistoryMessages(
    projectId: string,
    conversationId: string,
    input: AppendHistoryMessagesInput,
  ): Promise<AppendHistoryMessagesResult> {
    assertRequestId(input.requestId)
    validateHistoryMessages(input.messages)
    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      input.requestId,
      'append-history',
      async () => {
        const now = this.deps.now()
        const messages: PromptChatMessageV2[] = input.messages.map((message, index) => ({
          id: this.deps.id(),
          role: message.role,
          text: message.text,
          createdAt: now + index,
          ...(message.role === 'assistant' ? { reply: message.reply!.trim() } : {}),
        }))
        await this.deps.repository.appendMessages(projectId, conversationId, messages)
        return {
          messages,
          meta: await this.deps.repository.loadMeta(projectId, conversationId),
        }
      },
    )
  }

  beginTurn(
    projectId: string,
    conversationId: string,
    input: BeginTurnInput,
    admitTurn?: () => Promise<void>,
  ): Promise<BeginTurnResult> {
    assertRequestId(input.requestId)
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 12_000) {
      throw new PromptChatCommandError('Message must contain from 1 to 12 000 characters', 'PROMPT_CHAT_INVALID')
    }
    validateAttachments(input.attachments)
    if (
      input.confirmedCostUsd !== undefined
      && (!Number.isFinite(input.confirmedCostUsd) || input.confirmedCostUsd < 0)
    ) throw new PromptChatCommandError('Invalid price confirmation', 'PROMPT_CHAT_INVALID')
    if (input.boardMemoryEnabled !== undefined && typeof input.boardMemoryEnabled !== 'boolean') {
      throw new PromptChatCommandError('Invalid boardMemoryEnabled value', 'PROMPT_CHAT_INVALID')
    }
    if ((input.projectMemoryEnabled !== undefined && typeof input.projectMemoryEnabled !== 'boolean')
      || (input.projectContextEnabled !== undefined && typeof input.projectContextEnabled !== 'boolean')
      || (input.contextHash !== undefined && (input.projectContextEnabled !== true || !/^[a-f0-9]{64}$/u.test(input.contextHash)))) {
      throw new PromptChatCommandError('Invalid prepared context', 'PROMPT_CHAT_INVALID')
    }
    if (input.workspaceAgent !== undefined && typeof input.workspaceAgent !== 'boolean') {
      throw new PromptChatCommandError('Invalid workspaceAgent value', 'PROMPT_CHAT_INVALID')
    }
    if (input.folderContextEnabled !== undefined && typeof input.folderContextEnabled !== 'boolean') {
      throw new PromptChatCommandError('Invalid folderContextEnabled value', 'PROMPT_CHAT_INVALID')
    }

    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      input.requestId,
      'send',
      async () => {
        const meta = await this.deps.repository.loadMeta(projectId, conversationId)
        const existingMessages = await this.deps.repository.loadAll(projectId, conversationId)
        const recoveredAssistant = existingMessages.find((message) => (
          message.role === 'assistant'
          && message.requestId === input.requestId
          && typeof message.jobId === 'string'
          && typeof message.requestMessageId === 'string'
          && meta.activeJobIds.includes(message.jobId)
        ))
        if (recoveredAssistant && typeof recoveredAssistant.jobId === 'string') {
          const recoveredUser = existingMessages.find((message) => (
            message.id === recoveredAssistant.requestMessageId
          ))
          if (recoveredUser) {
            return {
              revision: meta.revision,
              jobId: recoveredAssistant.jobId,
              userMessage: recoveredUser,
              assistantMessage: recoveredAssistant,
              modelId: typeof recoveredAssistant.modelId === 'string'
                ? recoveredAssistant.modelId
                : meta.selectedModelId,
              ...(recoveredAssistant.agentTaskId ? { agentTaskId: recoveredAssistant.agentTaskId } : {}),
            }
          }
        }
        if (meta.activeJobIds.length > 0) {
          throw new PromptChatCommandError(
            'Wait for or stop the current response',
            'PROMPT_CHAT_ACTIVE_RESPONSE',
          )
        }
        // Do this after the idempotent replay check: once a paid AgentHost
        // task exists, replay must return its durable result even if the
        // short-lived browser quote has expired or the process restarted.
        if (input.workspaceAgentQuoteId !== undefined
          && (typeof input.workspaceAgentQuoteId !== 'string' || input.workspaceAgentQuoteId.length < 1 || input.workspaceAgentQuoteId.length > 200)) {
          throw new PromptChatCommandError('Invalid workspace assistant quote', 'PROMPT_CHAT_INVALID')
        }
        if (input.workspaceAgent !== true && input.workspaceAgentQuoteId !== undefined) {
          throw new PromptChatCommandError('Workspace assistant quote requires workspaceAgent', 'PROMPT_CHAT_INVALID')
        }
        if(input.packageRefinement!==undefined&&input.workspaceAgent!==true)throw new PromptChatCommandError('Material revision requires project files mode','PROMPT_CHAT_INVALID')
        if (input.workspaceAgent === true && !input.workspaceAgentQuoteId) {
          throw new PromptChatCommandError('Confirm a current workspace assistant estimate before sending', 'PROMPT_CHAT_WORKSPACE_QUOTE_REQUIRED')
        }
        if (input.assistantMode !== undefined && input.assistantMode !== 'act' && input.assistantMode !== 'plan') {
          throw new PromptChatCommandError('Invalid assistant mode', 'PROMPT_CHAT_INVALID')
        }
        if (input.effort !== undefined && input.effort !== 'low' && input.effort !== 'medium' && input.effort !== 'high') {
          throw new PromptChatCommandError('Invalid assistant effort', 'PROMPT_CHAT_INVALID')
        }
        textModel(meta.selectedModelId)
        const boardMemoryEnabled = input.boardMemoryEnabled
          ?? await this.deps.getBoardMemoryEnabled?.(projectId)
          ?? true
        let estimate = {
          ...(await this.deps.estimateTurn(
            projectId,
            conversationId,
            meta.selectedModelId,
            input.text,
            input.attachments,
            boardMemoryEnabled,
            input.projectContextEnabled === true,
            input.contextHash,
            input.projectMemoryEnabled,
            input.generationTarget,
            input.workspaceAgent,
            input.assistantMode,
            input.effort,
            input.folderContextEnabled,
          )),
          boardMemoryEnabled,
        }
        if (input.workspaceAgent) {
          if (!this.deps.resolveWorkspaceAgentQuote) {
            throw new PromptChatCommandError('Workspace assistant estimate is unavailable; request a new estimate', 'PROMPT_CHAT_WORKSPACE_QUOTE_REQUIRED')
          }
          const workspaceEstimate = await this.deps.resolveWorkspaceAgentQuote(
            projectId,
            conversationId,
            meta.selectedModelId,
            input.text,
            input.attachments,
            input.workspaceAgentQuoteId!,
            input.packageRefinement,
            input.generationTarget,
            input.assistantMode,
            input.effort,
          )
          estimate = { ...estimate, workspaceAgent: workspaceEstimate }
          if (workspaceEstimate.estimatedCostUsd === null) throw new PromptChatCommandError('Workspace assistant price is unavailable', 'PROMPT_CHAT_COST_UNAVAILABLE')
          estimate = { ...estimate, costUsd: workspaceEstimate.estimatedCostUsd }
        }
        const threshold = await this.deps.getConfirmCostAboveUsd()
        if (
          estimate.costUsd !== null
          && estimate.costUsd > 0
          && (estimate.requiresConfirmation || estimate.costUsd >= threshold)
          && !(estimate.workspaceAgent?.continuation?.approved === true)
          && (input.confirmedCostUsd === undefined || input.confirmedCostUsd + 1e-9 < estimate.costUsd)
        ) {
          throw new PromptChatCommandError(
            'Confirm the response cost',
            'PROMPT_CHAT_COST_CONFIRM_REQUIRED',
            { ...estimate, requiresConfirmation: true },
          )
        }
        if (admitTurn) await admitTurn()

        const now = this.deps.now()
        const firstTurn = existingMessages.length === 0
        const userMessage: PromptChatMessageV2 = {
          id: this.deps.id(),
          role: 'user',
          text: input.text.trim(),
          createdAt: now,
          attachments: structuredClone(input.attachments),
          ...(input.generationTarget ? { generationTarget: structuredClone(input.generationTarget) } : {}),
          ...(input.assistantMode ? { assistantMode: input.assistantMode } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          boardMemoryEnabled,
          ...(input.workspaceAgent ? { workspaceAgent: true } : {}),
          ...(estimate.contextSources ? { contextSources: estimate.contextSources, contextHash: estimate.contextHash } : {}),
        }
        const jobId = this.deps.id()
        // Mark before activeJobIds is persisted.  A concurrent UI refresh must
        // not clear this marker while createJob() is still admitting the
        // durable wrapper; the marker is process-local and therefore cannot
        // hide a true orphan after a restart.
        const assistantMessage: PromptChatMessageV2 = {
          id: this.deps.id(),
          role: 'assistant',
          text: '',
          createdAt: now + 1,
          status: 'queued',
          jobId,
          requestMessageId: userMessage.id,
          requestId: input.requestId,
          modelId: estimate.modelId,
          ...(input.generationTarget ? { generationTarget: structuredClone(input.generationTarget) } : {}),
          ...(input.assistantMode ? { assistantMode: input.assistantMode } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          boardMemoryEnabled,
          ...(input.workspaceAgent ? { workspaceAgent: true } : {}),
          ...(estimate.contextSources ? { contextSources: estimate.contextSources, contextHash: estimate.contextHash } : {}),
        }
        this.deps.repository.markJobCreationPending(jobId)
        let durableMeta: PromptChatMetaV2
        try {
          await this.deps.repository.appendMessages(
            projectId,
            conversationId,
            [userMessage, assistantMessage],
          )
          durableMeta = await this.deps.repository.patchMeta(
            projectId,
            conversationId,
            {
              activeJobIds: [jobId],
              draft: {
                text: '',
                attachments: [],
                selectionStart: 0,
                selectionEnd: 0,
              },
              ...(firstTurn && (meta.title === 'New chat' || meta.title === 'Новый диалог')
                ? { title: input.text.trim().replace(/\s+/g, ' ').slice(0, 60) }
                : {}),
            },
          )
        } catch (error) {
          this.deps.repository.clearJobCreationPending(jobId)
          throw error
        }
        let created: void | { agentTaskId?: string }
        try {
          created = await this.deps.createJob({
            id: jobId,
            kind: 'prompt-chat',
            prompt: userMessage.text,
            projectId,
            conversationId,
            requestMessageId: userMessage.id,
            responseMessageId: assistantMessage.id,
            requestId: input.requestId,
            modelId: estimate.modelId,
            boardMemoryEnabled,
            preparation: (estimate as WithChatPreparation)[CHAT_PREPARATION],
            ...(input.assistantMode ? { assistantMode: input.assistantMode } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.workspaceAgent ? { workspaceAgent: true } : {}),
            ...(input.workspaceAgent ? { workspaceAgentQuoteId: input.workspaceAgentQuoteId } : {}),
            ...(input.workspaceAgent ? { workspaceAgentRequestText: input.text, workspaceAgentAttachments: structuredClone(input.attachments),...(input.packageRefinement?{packageRefinement:structuredClone(input.packageRefinement)}:{}) } : {}),
            ...(input.workspaceAgent && input.generationTarget ? { workspaceAgentGenerationTarget: structuredClone(input.generationTarget) } : {}),
            ...(input.workspaceAgent && estimate.workspaceAgent ? { workspaceAgentBudget: estimate.workspaceAgent } : {}),
          })
        } catch (error) {
          try { this.deps.onJobCreationError?.(error) } catch { /* Logging must not prevent durable error delivery. */ }
          try {
            await this.deps.repository.replaceMessage(projectId, conversationId, {
              ...assistantMessage,
              status: 'error',
              completedAt: this.deps.now(),
              error: 'Could not create the job. Try sending again.',
            })
            await this.deps.repository.patchMeta(projectId, conversationId, { activeJobIds: [] })
          } finally {
            this.deps.repository.clearJobCreationPending(jobId)
          }
          if (
            error instanceof PromptChatCommandError
            && error.code === 'PROMPT_CHAT_SHUTTING_DOWN'
          ) {
            throw error
          }
          throw new PromptChatCommandError(
            'Could not create the Assistant job',
            'PROMPT_CHAT_JOB_CREATE_FAILED',
          )
        }
        this.deps.repository.clearJobCreationPending(jobId)
        const agentTaskId = created && typeof created === 'object' && typeof created.agentTaskId === 'string'
          ? created.agentTaskId
          : undefined
        if (agentTaskId) {
          assistantMessage.agentTaskId = agentTaskId
          assistantMessage.workspaceAgent = true
          await this.deps.repository.replaceMessage(projectId, conversationId, assistantMessage)
        }
        return {
          revision: durableMeta.revision,
          jobId,
          userMessage,
          assistantMessage,
          modelId: estimate.modelId,
          ...(agentTaskId ? { agentTaskId } : {}),
        }
      },
    )
  }

  trash(projectId: string, conversationId: string, requestId: string): Promise<{ ok: true }> {
    assertRequestId(requestId)
    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      requestId,
      'trash',
      async () => {
        const meta = await this.deps.repository.loadMeta(projectId, conversationId)
        if (meta.activeJobIds.length > 0) {
          throw new PromptChatCommandError(
            'Stop the response before deleting the chat',
            'PROMPT_CHAT_ACTIVE_RESPONSE',
          )
        }
        await this.deps.repository.moveToTrash(projectId, conversationId)
        return { ok: true as const }
      },
    )
  }

  restore(
    projectId: string,
    conversationId: string,
    requestId: string,
  ): Promise<{ conversation: PromptChatMetaV2 }> {
    assertRequestId(requestId)
    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      requestId,
      'restore',
      async () => {
        await this.deps.repository.restore(projectId, conversationId)
        return { conversation: await this.deps.repository.loadMeta(projectId, conversationId) }
      },
    )
  }

  permanentDelete(
    projectId: string,
    conversationId: string,
    requestId: string,
  ): Promise<{ ok: true }> {
    assertRequestId(requestId)
    return this.deps.repository.withIdempotency(
      projectId,
      conversationId,
      requestId,
      'permanent-delete',
      async () => {
        await this.deps.repository.permanentDelete(projectId, conversationId)
        return { ok: true as const }
      },
    )
  }
}
