export type PromptChatAttention = 'idle' | 'running' | 'unread' | 'error'
export type AssistantMode = 'act' | 'plan'
export type AssistantEffort = 'low' | 'medium' | 'high'

// shapeId ссылается либо на объект холста (uuid), либо на слот полки ассетов
// («asset:3»), поэтому двоеточие допустимо. В отличие от id диалогов и досок,
// в пути файлов он НЕ попадает — каталоги фильтруются своим ID_RE.
// Без двоеточия любой ассет в чате ронял сохранение черновика.
export const SHAPE_ID_RE = /^[A-Za-z0-9_:-]{1,80}$/

export interface PromptChatAttachment {
  shapeId: string
  assetId?: string
  kind: 'image' | 'video' | 'text' | 'audio'
  label: string
  src?: string
  text?: string
  width?: number
  height?: number
}

export interface PromptChatSuggestion {
  title: string
  prompt: string
}

export type PromptChatMessageStatus =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'done'
  | 'error'
  | 'cancelled'

export interface PromptChatMessageV2 {
  workspaceAgent?: boolean
  scenarioGeneration?: import('../../packages/prompt-chat/scenario.js').WorkspaceScenarioGeneration
  workspaceChecksEnabled?: boolean
  agentTaskId?: string
  workspaceTask?: import('../../packages/workspace-tasks/contract.js').WorkspaceChatTaskView
  progressText?: string
  workspaceOperations?: Array<{
    operationId: string
    changeId?: string
    tool: string
    path?: string
    targetPath?: string
    status: 'started' | 'done' | 'error'
    error?: string
    checksum?: string
    bytes?: number
  }>
  actions?: import('../../packages/prompt-chat/actions.js').AssistantAction[]
  /** Verified source-only PPTX original selection used by this turn. */
  originalSelection?: import('../../packages/project-context/originals.js').OriginalSelection
  generationTarget?: import('../../packages/assistant-generation/contract.js').GenerationTarget
  projectMemoryFailed?: boolean
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  completedAt?: number
  assistantMode?: AssistantMode
  effort?: AssistantEffort
  status?: PromptChatMessageStatus
  jobId?: string
  requestMessageId?: string
  requestId?: string
  reply?: string
  truncated?: boolean
  prompts?: PromptChatSuggestion[]
  attachments?: PromptChatAttachment[]
  error?: string
  modelId?: string | null
  referenceNotes?: string[]
  /** Whether this turn included automatic board memory (history stays intact). */
  boardMemoryEnabled?: boolean
  contextSources?: import('./projectContext.js').ProjectContextSource[]
  contextHash?: string
}

export interface PromptChatSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  preview: string
  attention: PromptChatAttention
}

export interface PromptChatIndexV2 {
  version: 2
  revision: number
  activeConversationId: string | null
  conversations: PromptChatSummary[]
  hasTrash: boolean
  /** Missing on legacy indexes means enabled. */
  boardMemoryEnabled?: boolean
}

export interface PromptChatDraft {
  text: string
  attachments: PromptChatAttachment[]
  selectionStart: number
  selectionEnd: number
}

export interface PromptChatMetaV2 {
  version: 2
  revision: number
  id: string
  projectId: string
  title: string
  selectedModelId: string
  createdAt: number
  updatedAt: number
  draft: PromptChatDraft
  activeJobIds: string[]
  lastReadAssistantMessageId?: string
}

export interface PromptChatMemory {
  goal: string
  facts: string[]
  decisions: Array<{ text: string; reason: string }>
  constraints: string[]
  preferences: string[]
  referenceNotes: string[]
  openQuestions: string[]
  chronology: string
}

export interface PromptChatCheckpoint {
  jobId?: string
  revision: number
  summary: PromptChatMemory
  fromMessageId: string | null
  throughMessageId: string
  createdAt: number
  modelId: string
}

export interface PromptChatSummaryMeta {
  jobId?: string
  fromMessageId: string | null
  throughMessageId: string
  createdAt: number
  modelId: string
}

export interface PromptChatContextV1 {
  version: 1
  revision: number
  summary: PromptChatMemory | null
  summaryThroughMessageId: string | null
  summaryMeta?: PromptChatSummaryMeta
  checkpoints: PromptChatCheckpoint[]
  compaction: import('../../packages/prompt-chat/memory.js').PromptChatMemoryUpdate
}

export interface ConversationPage {
  memoryUpdate?: import('../../packages/prompt-chat/memory.js').PromptChatMemoryUpdate
  meta: PromptChatMetaV2
  messages: PromptChatMessageV2[]
  before: string | null
  contextHealth: 'ready' | 'stale' | 'error'
}

export interface ConversationPatch {
  title?: string
  selectedModelId?: string
  draft?: PromptChatDraft
  activeJobIds?: string[]
}

export type PromptChatCommandName =
  | 'create'
  | 'activate'
  | 'patch'
  | 'record'
  | 'append-history'
  | 'send'
  | 'trash'
  | 'restore'
  | 'permanent-delete'

export interface PromptChatRequestReceipt {
  scope: string
  requestId: string
  command: PromptChatCommandName
  createdAt: number
  result: unknown
}

export interface PromptChatEstimate {
  // The whole package cycle is disclosed before its first provider request.
  workspaceAgent?: { packageCycle?:import('../../packages/workspace-drafts/cycle.js').PackageCycleQuote; imageSeries?: import('../../packages/workspace-changes/image.js').WorkspaceImageSeriesQuote
    imageEdit?: import('../../packages/workspace-changes/image.js').WorkspaceImageEditQuote; supported: true; maxCalls: number; estimatedCostUsd: number | null; quoteId: string; checksEnabled?: boolean; maxCheckRuns?: number; continuation?: { approved: boolean; taskId: string; lineageId: string; remainingCalls: number; remainingCostMicros: number; requiresConfirmation?: boolean }; workspaceScenarioGeneration?: { version: 1; kind: 'image' | 'video'; target: import('../../packages/assistant-generation/contract.js').GenerationTarget } }
  mediaReview?: import('../../packages/project-context/media.js').MediaReviewSummary
  modelId: string
  inputTokens: number
  outputTokens: number
  costUsd: number | null
  requiresConfirmation: boolean
  contextHealth: 'ready' | 'stale'
  /** Frozen preference used to calculate this estimate when known. */
  boardMemoryEnabled?: boolean
  contextSources?: import('./projectContext.js').ProjectContextSource[]
  contextHash?: string
}

export interface BeginTurnInput {
  packageRefinement?:import('../../packages/workspace-changes/contentPackage.js').PackageDraftRefinement
  workspaceAgent?: boolean
  /** Opaque Host-owned quote returned by the workspace-agent estimate. */
  workspaceAgentQuoteId?: string
  generationTarget?: import('../../packages/assistant-generation/contract.js').GenerationTarget
  projectMemoryEnabled?: boolean
  requestId: string
  text: string
  attachments: PromptChatAttachment[]
  assistantMode?: AssistantMode
  effort?: AssistantEffort
  confirmedCostUsd?: number
  /** Explicit value freezes this turn; omitted resolves the project preference. */
  boardMemoryEnabled?: boolean
  projectContextEnabled?: boolean
  /** Optional local folder context toggle; omitted defaults to enabled when board memory is on. */
  folderContextEnabled?: boolean
  contextHash?: string
}

export interface BeginTurnResult {
  agentTaskId?: string
  revision: number
  jobId: string
  userMessage: PromptChatMessageV2
  assistantMessage: PromptChatMessageV2
  modelId: string
}

export interface RecordUserMessageInput {
  requestId: string
  text: string
  attachments: PromptChatAttachment[]
}

export interface RecordUserMessageResult {
  userMessage: PromptChatMessageV2
  meta: PromptChatMetaV2
}

export interface PromptChatHistoryMessageInput {
  role: 'user' | 'assistant'
  text: string
  reply?: string
}

export interface AppendHistoryMessagesInput {
  requestId: string
  messages: PromptChatHistoryMessageInput[]
}

export interface AppendHistoryMessagesResult {
  messages: PromptChatMessageV2[]
  meta: PromptChatMetaV2
}

export interface RepositoryDeps {
  rootDir: string
  now: () => number
  id: () => string
  /** Optional durable wrapper lookup used to repair crash-window markers. */
  jobExists?: (jobId: string) => Promise<boolean> | boolean
}

export const EMPTY_PROMPT_CHAT_CONTEXT: PromptChatContextV1 = {
  version: 1,
  revision: 0,
  summary: null,
  summaryThroughMessageId: null,
  checkpoints: [],
  compaction: { status: 'idle' },
}
