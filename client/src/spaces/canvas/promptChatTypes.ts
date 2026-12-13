import type { JobProgressStep } from '../../../../packages/prompt-chat/streaming'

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

/**
 * A prompt prepared for a canvas launch.  `refs` is intentionally a client
 * handoff field: it keeps each generated card's original references beside
 * that card instead of flattening all shots into one shared reference list.
 * Persisted assistant suggestions remain the small `{title,prompt}` shape.
 */
export interface AssistantCanvasPrompt extends PromptChatSuggestion {
  refs?: import('./konva/selection').SelectionRef[]
  mediaKind?: 'image' | 'video'
  /** Optional per-card model/parameter contract from a prepared action. */
  generationTarget?: import('../../../../packages/assistant-generation/contract.js').GenerationTarget
  /**
   * Staged character-generation provenance.  This is client-only metadata:
   * PromptBar carries it through its normal launch path so the Assistant card
   * can bind a portrait slot to the exact message/action that requested it.
   */
  portraitAction?: {
    conversationId: string
    messageId: string
    actionIndex: number
    stage: 'portrait' | 'uses-portrait' | 'independent'
  }
}

/** Opaque, server-pinned visual reference carried by a workspace scenario. */
export type ScenarioGenerationArtifactRef = import('../../../../packages/prompt-chat/scenario.js').WorkspaceScenarioArtifactRef

/**
 * Host-resolved scenario ref. `src` is the response-visible source; Native
 * Session responses also carry `localSrc`, which is an opaque private source
 * (`/media/...` or `private-folder-media:<sha256>`) the current desktop may
 * pass to its local/account-cloud generation bridge.
 */
export interface ScenarioGenerationResolvedRef {
  shapeId: string
  assetId?: string
  kind: 'image'
  label: string
  src: string
  localSrc?: string
  mime?: string
  artifactId: string
  revision: number
  checksum: string
}

export interface ScenarioGenerationReferenceResolution {
  refs: ScenarioGenerationResolvedRef[]
  artifactRefs: ScenarioGenerationArtifactRef[]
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

export type AssistantMode = 'act' | 'plan'
export type AssistantEffort = 'low' | 'medium' | 'high'

/**
 * A canvas reference captured with a queued follow-up.  This is deliberately
 * structural rather than importing the Konva SelectionRef type so the chat
 * contract stays usable by the non-canvas chat surfaces too.
 */
export interface QueuedFollowUpReference {
  shapeId: string
  assetId?: string
  kind: 'image' | 'video' | 'text' | 'audio'
  label: string
  src?: string
  mime?: string
  text?: string
  w?: number
  h?: number
}

export interface QueuedFollowUp {
  text: string
  attachments: PromptChatAttachment[]
  /** Frozen canvas refs used when the follow-up is finally dispatched. */
  refs: QueuedFollowUpReference[]
  /** Frozen execution metadata for approved media plans. */
  generationTarget?: PromptChatMessage['generationTarget']
  preserveReferences?: boolean
  workspaceAgent?: boolean
  assistantMode: AssistantMode
  effort: AssistantEffort
  createdAt: number
  /** Chat that was busy when this follow-up was queued. */
  conversationId: string
  /** The assistant response that must finish before this follow-up is sent. */
  assistantMessageId: string
}

export interface PromptChatMessage {
  originalSelection?: import('../../../../packages/project-context/originals').OriginalSelection
  workspaceAgent?: boolean
  scenarioGeneration?: import('../../../../packages/prompt-chat/scenario.js').WorkspaceScenarioGeneration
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
  completedAt?: number
  assistantMode?: AssistantMode
  effort?: AssistantEffort
  status?: PromptChatMessageStatus
  jobId?: string
  requestMessageId?: string
  reply?: string
  streamingReply?: string
  progressSteps?: JobProgressStep[]
  truncated?: boolean
  prompts?: PromptChatSuggestion[]
  attachments?: PromptChatAttachment[]
  error?: string
  modelId?: string | null
  referenceNotes?: string[]
  /** Frozen board-memory choice used for this request (legacy messages omit it). */
  boardMemoryEnabled?: boolean
  /** Optional local folder context toggle; false keeps folder docs excluded on retries. */
  folderContextEnabled?: boolean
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
    imageEdit?: import('../../../../packages/workspace-changes/image').WorkspaceImageEditQuote; supported: true; maxCalls: number; estimatedCostUsd: number | null; quoteId: string; checksEnabled?: boolean; maxCheckRuns?: number; execEnabled?: boolean; programs?: string[]; canvasInputs?: number; canvasOutput?: boolean; draftEnabled?: boolean; pathOperations?: boolean; continuation?: { approved: boolean; taskId: string; lineageId: string; remainingCalls: number; remainingCostMicros: number; requiresConfirmation?: boolean }; workspaceScenarioGeneration?: { version: 1; kind: 'image' | 'video'; target: import('../../../../packages/assistant-generation/contract').GenerationTarget }; folderImageCandidates?: Array<{ path: string; name: string; bytes: number; mime: string }>; folderImages?: Array<{ path: string; name: string; bytes: number; mime: string }>; folderImageSelection?: 'none' | 'sole' | 'explicit' | 'ambiguous' | 'missing' }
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
  folderContextEnabled?: boolean
  projectMemoryEnabled?: boolean
  contextHash?: string
  requestId: string
  text: string
  attachments: PromptChatAttachment[]
  confirmedCostUsd?: number
  /** Freeze the board-memory choice for this turn; absent means server preference. */
  boardMemoryEnabled?: boolean
  assistantMode?: AssistantMode
  effort?: AssistantEffort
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
