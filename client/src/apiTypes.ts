import type {
  GenerationQuote,
  GenerationQuoteResponse,
  GenRef,
  Job,
  JobKind,
  PricingMode,
  ProjectRef,
} from './types'

export interface ComponentInfo {
  id: 'ffmpeg' | 'yt-dlp' | 'face-models' | 'login-browser'
  name: string
  purpose: string
  sizeHint: string
  state: 'ready' | 'missing' | 'unsupported'
  system?: boolean
}

/** «Сообщить о проблеме» (5.9): что добавляет к жалобе сама страница. */
export interface ProblemReportRequest {
  description: string
  clientLog: string
  clientBuild: string
  userAgent: string
}

export interface FaceModelsResponse {
  state: 'ready' | 'missing' | 'downloading' | 'failed'
  percent?: number
  message?: string
  models: Array<{ name: string; license: string }>
}

// Где живёт кнопка макроса: в строке генерации или в окне помощника.
// Слоты нумеруются независимо в каждой области.
export type MacroScope = 'canvas' | 'assistant'

export interface Macro {
  id: string
  name: string
  graph: unknown
  createdAt: number
  updatedAt: number
  revision: number
  // слот-кнопка (0..8) внутри своей области
  slot?: number
  // старые макросы без поля — канвасные
  scope?: MacroScope
  /** Командная или личная библиотека на CanAI Cloud. У локальных макросов поля нет. */
  cloudScope?: 'team' | 'personal'
  /** Опубликована ТЕКУЩАЯ версия. «На полке ли» — см. `onCloudShelf`, не это поле. */
  published?: boolean
  /** Какая версия общего макроса у команды; null — снят с полки. Прежний сервер поля не присылал. */
  publishedVersionId?: string | null
  versionId?: string
  checksum?: string
}

export interface CloudMacroSubmission {
  id: string
  name: string
  note: string
  state: 'pending' | 'accepted' | 'rejected'
  createdAt: number
  updatedAt: number
}

export interface CloudAssistantSubmission {
  id: string
  name: string
  note: string
  state: 'pending' | 'accepted' | 'rejected'
  createdAt: number
  updatedAt: number
}

export interface ProjectMeta {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  preview?: { src: string; kind: 'image' | 'video' } | null
  thumb?: string | null
}

export interface TrashedProjectMeta extends ProjectMeta {
  preview?: { src: string; kind: 'image' | 'video' } | null
  itemCount?: number
  trashedAt: number
}

export interface ProjectVersion {
  id: string
  createdAt: number
  items?: number
  preview?: string
}

export type EditProjectStatus = 'active' | 'trashed' | 'missing'
export type ExternalEditState = 'waiting' | 'ready' | 'applied' | 'broken'

export interface PublicEditSession {
  id: string
  projectId: string
  boardSource?: 'cloud'
  boardName?: string
  sourceItemId: string
  sourceName: string
  fileName: string
  url: string
  createdAt: number
  expiresAt: number
  lastMtime: number
  appliedMtime: number
  placedItemId: string | null
  state: ExternalEditState
  error?: string
  projectName: string | null
  projectStatus: EditProjectStatus
}

export interface StartEditSessionInput {
  src: string
  projectId: string
  sourceItemId: string
  sourceName: string
  /** Командная доска: локального индекса досок, где её искать, не существует. */
  boardSource?: 'local' | 'cloud'
  boardName?: string
}

/** Одна запись ожидания задач (см. server/src/jobWait.ts). */
export interface JobWaitEntry {
  id: string
  /** Отметка состояния: присылаем её обратно, и сервер ждёт, пока она сменится. */
  version: string
  job?: Job
  /** Задачи нет и не будет — то же, что 404 при поимённом опросе. */
  missing?: true
  failure?: { status: number; error: string }
}

export interface AssistantDoc {
  id: string
  name: string
  chars: number
}

export interface AssistantPreset {
  id: string
  name: string
  instructions: string
  modelId: string
  docs: AssistantDoc[]
  slot: number
}

export interface AssistantsState {
  presets: AssistantPreset[]
  activeId: string | null
}

export interface CloudAssistantProfile {
  id: string
  scope: 'team' | 'personal'
  versionId: string
  version: number
  name: string
  instructions: string
  modelId: string
  /** Опубликована ТЕКУЩАЯ версия. «На полке ли» — см. `onCloudShelf`, не это поле. */
  published: boolean
  /** Какая версия общего помощника у команды; null — снят с полки. Прежний сервер поля не присылал. */
  publishedVersionId?: string | null
  createdAt: number
  updatedAt: number
}

export interface CloudAssistantsState {
  items: CloudAssistantProfile[]
  activeId: string | null
}

export interface CloudMacroQuote {
  quoteHash: string
  amountMicro: number
  amountUsd: number
  needsConfirmation: boolean
  guaranteed: boolean
  meteredUncapped?: boolean
  /** General team confirmation threshold in micro-dollars; `0` disables it. */
  confirmAboveMicro?: number
  pricingMode?: PricingMode
  nodeAmounts: Record<string, number>
  nodeRevisions: Record<string, { contract: string; tariff: string }>
}

export interface GenerationSubmitOptions {
  /** Стабильный ключ preflight и последующего платного submit. */
  idempotencyKey?: string
  quoteId?: string
  quoteHash?: string
  quoteConfirmed?: boolean
}

/** Text-only canvas action preparation. It never carries a media model or
 * launch parameters; the reviewed result is sent to the existing generator. */
export interface CanvasActionPreparationInput {
  projectRef: ProjectRef
  prompt: string
  refs: Extract<GenRef, { kind: 'image' }>[]
  /** `null` is the explicit Universal profile; omitted uses the active one. */
  assistantId?: string | null
  profileVersionId?: string | null
  idempotencyKey?: string
  quoteId?: string
  quoteHash?: string
  quoteConfirmed?: boolean
}

export interface CanvasActionPreparationProfile {
  id: string | null
  versionId: string | null
  modelId: string
}

export interface CanvasActionPreparationStart {
  jobId: string
  status: Job['status']
  idempotencyKey: string
  profile: CanvasActionPreparationProfile
  quote: GenerationQuote | null
}

export interface CanvasActionPreparationStatus extends CanvasActionPreparationStart {
  progressText?: string
  error?: string
  result?: { text: string }
  chargedAmountUsd?: number | null
}

export type GenerationTarget = import('./spaces/canvas/generationLaunches').GenerationCanvasTarget

export interface McpSessionInfo {
  id: string
  clientName: string
  createdAt: number
  lastSeen: number
}

export interface McpStatusInfo {
  enabled: boolean
  allowGeneration: boolean
  endpointUrl: string
  port: number
  stdioScriptPath: string
  nodeExecutable: string
  skillPath?: string
  dataDir?: string | null
  authToken?: string
  toolCount: number
  activeSessions: McpSessionInfo[]
}
