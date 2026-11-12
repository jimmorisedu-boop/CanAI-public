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

export interface ProjectContextSource {
  scope?: 'personal' | 'folder' | 'board'
  excerpt?: string
  materialId: string
  title: string
  revision: number
  checksum: string
  start: number
  end: number
}

export type PromptChatMessageStatus =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'done'
  | 'error'
  | 'cancelled'

export interface PromptChatMessage {
  workspaceAgent?: boolean
  workspaceChecksEnabled?: boolean
  agentTaskId?: string
  workspaceTask?: import('../../../../packages/workspace-tasks/contract.js').WorkspaceChatTaskView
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
  actions?: import('../../../../packages/prompt-chat/actions.js').AssistantAction[]
  generationTarget?: import('../../../../packages/assistant-generation/contract.js').GenerationTarget
  projectMemoryFailed?: boolean
  contextSources?: ProjectContextSource[]
  contextHash?: string
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  status?: PromptChatMessageStatus
  jobId?: string
  requestMessageId?: string
  reply?: string
  prompts?: PromptChatSuggestion[]
  attachments?: PromptChatAttachment[]
  error?: string
  modelId?: string | null
  referenceNotes?: string[]
  /** Frozen board-memory choice used for this request (legacy messages omit it). */
  boardMemoryEnabled?: boolean
}

export type PromptChatMessageV2 = PromptChatMessage
export type PromptChatAttention = 'idle' | 'running' | 'unread' | 'error'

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
  /** Missing on legacy indexes and means enabled. The scope is the board. */
  boardMemoryEnabled?: boolean
}

export interface PromptChatIndexEnvelope {
  workspaceAgentSupported?: boolean
  projectContextSupported?: boolean
  automaticProjectMemorySupported?: boolean
  index: PromptChatIndexV2
  /** Cloud bridges that cannot persist this preference return false or omit it. */
  boardMemoryControlSupported?: boolean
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

export interface ConversationPage {
  memoryUpdate?: import('../../../../packages/prompt-chat/memory').PromptChatMemoryUpdate
  meta: PromptChatMetaV2
  messages: PromptChatMessageV2[]
  before: string | null
  contextHealth: 'ready' | 'stale' | 'error'
}

export interface ConversationPatch {
  title?: string
  selectedModelId?: string
  draft?: PromptChatDraft
}

export interface PromptChatEstimate {
  workspaceAgent?: { packageCycle?:import('../../../../packages/workspace-drafts/cycle.js').PackageCycleQuote; contentPackage?: import('../../../../packages/workspace-changes/contentPackage.js').ContentPackageQuote; imageSeries?: import('../../../../packages/workspace-changes/image.js').WorkspaceImageSeriesQuote
    imageEdit?: import('../../../../packages/workspace-changes/image').WorkspaceImageEditQuote; supported: true; maxCalls: number; estimatedCostUsd: number | null; quoteId: string; checksEnabled?: boolean; maxCheckRuns?: number; execEnabled?: boolean; programs?: string[]; canvasInputs?: number; canvasOutput?: boolean; draftEnabled?: boolean; pathOperations?: boolean }
  mediaReview?: import('../../../../packages/project-context/media.js').MediaReviewSummary
  contextSources?: ProjectContextSource[]
  contextHash?: string
  modelId: string
  inputTokens: number
  outputTokens: number
  costUsd: number | null
  requiresConfirmation: boolean
  contextHealth: 'ready' | 'stale'
  /** The estimate was made with this frozen preference (legacy responses omit it). */
  boardMemoryEnabled?: boolean
}

export interface BeginTurnInput {
  packageRefinement?:import('../../../../packages/workspace-changes/contentPackage.js').PackageDraftRefinement
  workspaceAgentQuoteId?: string
  workspaceAgent?: boolean
  generationTarget?: import('../../../../packages/assistant-generation/contract.js').GenerationTarget
  projectContextEnabled?: boolean
  projectMemoryEnabled?: boolean
  contextHash?: string
  requestId: string
  text: string
  attachments: PromptChatAttachment[]
  confirmedCostUsd?: number
  /** Freeze the board-memory choice for this turn; absent means server preference. */
  boardMemoryEnabled?: boolean
}

export interface BeginTurnResult {
  agentTaskId?: string
  revision: number
  jobId: string
  userMessage: PromptChatMessageV2
  assistantMessage: PromptChatMessageV2
  modelId: string
  boardMemoryEnabled?: boolean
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

export interface ParsedPromptChatResponse {
  reply: string
  prompts: PromptChatSuggestion[]
}
