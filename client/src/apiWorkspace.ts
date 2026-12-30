import type {
  BoardHolder,
  RemoteAccessInfo,
  ServerStatus,
  SessionDraft,
} from './types'
import type { OnboardingDocument, OnboardingPatch } from './spaces/canvas/onboardingModel'
import type { WorkspaceChangeAction, WorkspaceFileChangeView } from '../../packages/workspace-changes/contract.js'
import type { WorkspaceTaskChangesView } from '../../packages/workspace-changes/taskContract.js'
import type { WorkspaceCheckRunView } from '../../packages/workspace-checks/contract.js'
import type { WorkspaceBudgetQuote, WorkspaceChatTaskView } from '../../packages/workspace-tasks/contract.js'
import type {
  ComponentInfo,
  FaceModelsResponse,
  McpStatusInfo,
  ProblemReportRequest,
  PublicEditSession,
  StartEditSessionInput,
} from './apiTypes'
import {
  post,
  request,
  sessionDraftPost,
  setOptimiseLargeImages,
} from './apiTransport'
import { editionWorkspaceChangePath, editionWorkspaceTaskPath } from './apiEditionAdapter'

export const workspaceApi = {
  workspacePackageCycle: (projectId: string, conversationId: string, messageId: string) =>
    request<{ cycle: import('../../packages/workspace-drafts/cycle').PackageCycleView | null }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'cycle').replace('/workspace-task/', '/draft/'),
    ),

  controlWorkspacePackageCycle: (
    projectId: string,
    conversationId: string,
    messageId: string,
    action: 'pause' | 'resume' | 'stop',
    requestId: string,
  ) =>
    post<{ cycle: import('../../packages/workspace-drafts/cycle').PackageCycleView | null }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'cycle/' + action).replace('/workspace-task/', '/draft/'),
      { requestId },
    ),

  workspacePackageQuality: (projectId: string, conversationId: string, messageId: string) =>
    request<{ quality: import('../../packages/workspace-drafts/quality').PackageQualityView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'quality').replace('/workspace-task/', '/draft/'),
    ),

  checkWorkspacePackage: (
    projectId: string,
    conversationId: string,
    messageId: string,
    action: 'local' | 'start' | 'resume',
    body: Record<string, unknown> = {},
  ) =>
    post<{ quality: import('../../packages/workspace-drafts/quality').PackageQualityView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'quality/' + action).replace('/workspace-task/', '/draft/'),
      body,
    ),

  quoteWorkspacePackage: (projectId: string, conversationId: string, messageId: string, requirements: string) =>
    post<{ quote: import('../../packages/workspace-drafts/quality').PackageQualityQuote }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'quality/quote').replace('/workspace-task/', '/draft/'),
      { requirements },
    ),

  workspaceDraft: (projectId: string, conversationId: string, messageId: string) =>
    request<{ draft: import('../../packages/workspace-drafts/contract').WorkspaceDraftView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId).replace('/workspace-task?', '/draft?'),
    ),

  updateWorkspaceDraft: (
    projectId: string,
    conversationId: string,
    messageId: string,
    action: 'apply' | 'discard' | 'keep' | 'verify' | 'stop-checks' | 'include-material' | 'exclude-material' | 'choose-material-version' | 'adopt-refinement',
    requestId: string,
    expectedRevision?: number,
    path?: string,
  ) =>
    post<{ draft: import('../../packages/workspace-drafts/contract').WorkspaceDraftView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, action).replace('/workspace-task/', '/draft/'),
      { requestId, expectedRevision, path },
    ),

  promptChatWorkspaceCommands: (projectId: string, conversationId: string, messageId: string) =>
    request<{ runs: import('../../packages/workspace-exec/contract').WorkspaceRunView[] }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId).replace('/workspace-task?', '/commands?'),
    ),

  stopPromptChatWorkspaceCommand: (projectId: string, conversationId: string, messageId: string, runId: string) =>
    request<{ runs: import('../../packages/workspace-exec/contract').WorkspaceRunView[] }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, `${encodeURIComponent(runId)}/stop`).replace('/workspace-task/', '/commands/'),
      { method: 'POST', body: '{}' },
    ),

  workspaceProjectChecks: (projectId: string, conversationId: string, messageId: string) =>
    request<{ runs: WorkspaceCheckRunView[] }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId).replace('/workspace-task?', '/project-checks?'),
    ),

  workspaceTaskChanges: (projectId: string, conversationId: string, messageId: string) =>
    request<{ changes: WorkspaceTaskChangesView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId).replace('/workspace-task?', '/task-changes?'),
    ),

  revertWorkspaceTaskChanges: (
    projectId: string,
    conversationId: string,
    messageId: string,
    action: WorkspaceChangeAction,
    requestId: string,
    expectedRevision?: number,
    itemId?: string,
  ) =>
    post<{ changes: WorkspaceTaskChangesView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, action).replace('/workspace-task/', '/task-changes/'),
      { requestId, expectedRevision, ...(itemId ? { itemId } : {}) },
    ),

  workspaceTask: (projectId: string, conversationId: string, messageId: string) => {
    return request<{ task: WorkspaceChatTaskView }>(editionWorkspaceTaskPath(projectId, conversationId, messageId))
  },

  workspaceTaskStreamUrl: (projectId: string, conversationId: string, messageId: string) => {
    return editionWorkspaceTaskPath(projectId, conversationId, messageId, 'stream')
  },

  controlWorkspaceTask: (
    projectId: string,
    conversationId: string,
    messageId: string,
    action: 'pause' | 'resume' | 'cancel',
    requestId: string,
  ) => {
    return post<{ task: WorkspaceChatTaskView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, action),
      { requestId },
    )
  },

  decideWorkspaceTaskReview: (
    projectId: string,
    conversationId: string,
    messageId: string,
    reviewId: string,
    input: {
      requestId: string
      expectedRevision: number
      revision: number
      decision: 'approved' | 'rejected'
      comment: string
      answers: Record<string, unknown>
    },
  ) =>
    post<{ task: WorkspaceChatTaskView }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'reviews/' + encodeURIComponent(reviewId) + '/decision'),
      input,
    ),

  estimateWorkspaceBudget: (projectId: string, conversationId: string, messageId: string, requestId: string, additionalCalls = 8) =>
    post<{ quote: WorkspaceBudgetQuote }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'budget/estimate'),
      { requestId, additionalCalls },
    ),

  extendWorkspaceBudget: (
    projectId: string,
    conversationId: string,
    messageId: string,
    requestId: string,
    quoteId: string,
    confirmedCostUsd: number,
  ) =>
    post<{ task: WorkspaceChatTaskView; resumed: true; quote: WorkspaceBudgetQuote }>(
      editionWorkspaceTaskPath(projectId, conversationId, messageId, 'budget/extend'),
      { requestId, quoteId, confirmedCostUsd },
    ),

  workspaceFileChange: (projectId: string, conversationId: string, messageId: string, operationId: string) =>
    request<{ change: WorkspaceFileChangeView }>(editionWorkspaceChangePath(projectId, conversationId, messageId, operationId)),

  revertWorkspaceFileChange: (
    projectId: string,
    conversationId: string,
    messageId: string,
    operationId: string,
    action: WorkspaceChangeAction,
    requestId: string,
  ) => {
    const path = editionWorkspaceChangePath(projectId, conversationId, messageId, operationId)
    const query = path.indexOf('?')
    return post<{ change: WorkspaceFileChangeView }>(`${path.slice(0, query)}/${action}${path.slice(query)}`, { requestId })
  },

  status: () => request<ServerStatus>('/api/status'),

  getFalBalance: () => request<{ balance: number | null; currency?: string; error?: string }>('/api/fal-balance'),

  getFalHistory: (cursor?: string) =>
    request<{
      events: Array<{ id: string; endpoint: string; cost: number; time: string }>
      nextCursor: string | null
      hasMore: boolean
      error?: string
    }>(`/api/fal-history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),

  getOnboarding: async (): Promise<OnboardingDocument> => {
    const { onboarding } = await request<{ onboarding: OnboardingDocument }>('/api/onboarding')
    return onboarding
  },

  patchOnboarding: async (patch: OnboardingPatch): Promise<OnboardingDocument> => {
    const { onboarding } = await request<{ onboarding: OnboardingDocument }>('/api/onboarding', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
    return onboarding
  },

  // Доступ с планшета настраивается ТОЛЬКО отсюда, с компьютера: сам планшет
  // этих ручек не видит (см. server/src/remoteAllowlist.ts).
  remoteAccess: () => request<RemoteAccessInfo>('/api/remote-access'),

  setRemotePin: (pin: string) => post<RemoteAccessInfo>('/api/remote-access/pin', { pin }),

  setRemoteEnabled: (enabled: boolean) => post<RemoteAccessInfo>('/api/remote-access', { enabled }),

  revokeRemoteDevices: () => post<RemoteAccessInfo>('/api/remote-access/revoke', {}),

  // Непрерывность сеанса между устройствами: черновик промпта и владение
  // доской. Обе ручки маленькие и обе про одно — начал на компьютере,
  // продолжил на планшете.
  loadSessionDraft: (projectId: string) =>
    request<{ draft: SessionDraft | null; device?: string; updatedAt?: number }>(
      `/api/session-draft?project=${encodeURIComponent(projectId)}`,
    ),

  saveSessionDraft: (projectId: string, draft: SessionDraft, device: string) =>
    request<{ ok: boolean; draft?: SessionDraft | null; updatedAt?: number }>(
      `/api/session-draft?project=${encodeURIComponent(projectId)}`,
      sessionDraftPost(draft, device),
    ),

  boardPresence: (projectId?: string) =>
    request<{ holder?: BoardHolder | null; boards?: Array<{ projectId: string; holder: BoardHolder }> }>(
      `/api/board-presence${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`,
    ),

  boardPresenceAction: (
    projectId: string,
    clientId: string,
    device: string,
    action: 'claim' | 'heartbeat' | 'release' | 'viewport',
    visible = true,
    /** Занимать ли свободную доску. Вкладка браузера без замка доски только отмечается. */
    claimFree = true,
    viewport?: { x: number; y: number; w: number; h: number } | null,
  ) =>
    post<{ holder: BoardHolder | null; mine: boolean }>('/api/board-presence', {
      project: projectId,
      clientId,
      device,
      action,
      visible,
      ...(claimFree ? {} : { claimFree: false }),
      ...(viewport ? { viewport } : {}),
    }),

  getSettings: async () => {
    const settings = await request<{
      externalEditorPath: string | null
      /** Система, на которой работает приложение: подсказки путей у Windows и
       *  macOS разные. Поле новое — старый сервер его не пришлёт. */
      platform?: string
      falKeySet: boolean
      optimiseLargeImages: boolean
      confirmCostAboveUsd: number
      assistantModelId: string
      assistantSystemPrompt: string
      shareLanAccess?: boolean
      faceThreshold?: number
      /** Вход на площадки для импорта по ссылке. Поля новые — старый сервер
       *  их не пришлёт, и тогда вход просто не настроен. */
      extractorCookiesMode?: 'none' | 'app' | 'file'
      extractorCookiesFile?: string | null
      /** Дневной лимит оплачиваемых локальных генераций с планшета, 0 = выключено. */
      tabletDailyGenerationLimit?: number
      /** Дневной лимит подтверждённых ПЛАТНЫХ решений агентов с планшета, 0 = выключено. */
      tabletApproveDailyLimit?: number
      mcpEnabled?: boolean
      mcpAllowGeneration?: boolean
    }>('/api/settings')
    setOptimiseLargeImages(settings.optimiseLargeImages)
    return settings
  },

  // «Сообщить о проблеме» (5.9): жалоба с журналами или отчёт файлом.
  sendProblemReport: (input: ProblemReportRequest) =>
    post<{ id: string }>('/api/diagnostics/report', { ...input, mode: 'send' }, 90_000),
  problemReportBundle: (input: ProblemReportRequest) =>
    post<{ report: unknown }>('/api/diagnostics/report', { ...input, mode: 'bundle' }),

  saveSettings: async (
    externalEditorPath: string | null,
    falKey?: string | null,
    optimise?: boolean,
    confirmCostAboveUsd?: number,
    assistantModelId?: string,
    assistantSystemPrompt?: string,
    shareLanAccess?: boolean,
    faceThreshold?: number,
    /** Вход на площадки — одним объектом: позиционных доводов тут и так много,
     *  и перепутать три подряд строки было бы слишком легко. */
    extractorCookies?: { mode: 'none' | 'app' | 'file'; file: string | null },
    /** Дневной лимит оплачиваемых локальных генераций с планшета, 0 = выключено. */
    tabletDailyGenerationLimit?: number,
    /** Дневной лимит подтверждённых ПЛАТНЫХ решений агентов с планшета, 0 = выключено. */
    tabletApproveDailyLimit?: number,
  ) => {
    const result = await post<{ ok: boolean }>('/api/settings', {
      externalEditorPath,
      falKey,
      optimiseLargeImages: optimise,
      confirmCostAboveUsd,
      assistantModelId,
      assistantSystemPrompt,
      shareLanAccess,
      faceThreshold,
      extractorCookiesMode: extractorCookies?.mode,
      extractorCookiesFile: extractorCookies?.file,
      tabletDailyGenerationLimit,
      tabletApproveDailyLimit,
    })
    if (typeof optimise === 'boolean') setOptimiseLargeImages(optimise)
    return result
  },

  // Частичная правка настроек БЕЗ секретов: порог сходства лиц, порог
  // подтверждения цены, модель помощника. Ею пользуется планшет — ключ fal
  // туда не пускают по построению, а рабочие пороги править надо.
  patchSettings: async (patch: {
    confirmCostAboveUsd?: number
    faceThreshold?: number
    optimiseLargeImages?: boolean
    assistantModelId?: string
  }) => {
    const result = await request<{ ok: boolean }>('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (typeof patch.optimiseLargeImages === 'boolean') setOptimiseLargeImages(patch.optimiseLargeImages)
    return result
  },

  // Модели сравнения лиц: состояние и загрузка по кнопке (файлы отдаёт сервер
  // из runtime/face-models, считает браузер).
  // Опись портативных компонентов: только смотрит, ничего не качает.
  components: () => request<{ components: ComponentInfo[] }>('/api/components'),
  faceModelsState: () => request<FaceModelsResponse>('/api/face-models'),
  prepareFaceModels: () => post<FaceModelsResponse>('/api/face-models/prepare', {}),

  browseEditor: () => post<{ path: string }>('/api/settings/editor/browse', {}),
  browseCookiesFile: () => post<{ path: string }>('/api/settings/cookies/browse', {}),

  /** Вход на площадку прямо с карточки ссылки — см. server/loginBrowser.ts. */
  extractorLogin: () => request<{
    available: boolean
    signedIn: boolean
    mode: string
    browser?: import('./settings/extractorLoginState').LoginBrowserState
  }>('/api/extractor-login'),
  prepareLoginBrowser: () => post<{
    browser?: import('./settings/extractorLoginState').LoginBrowserState
  }>('/api/extractor-login/prepare', {}),
  openExtractorLogin: (provider: string) => post<{ ok: boolean }>('/api/extractor-login/open', { provider }),
  forgetExtractorLogin: () => post<{ ok: boolean }>('/api/extractor-login/forget', {}),
  testEditor: (path: string) => post<{ ok: boolean; message: string }>('/api/settings/editor/test', { path }),

  listEditSessions: async () =>
    (await request<{ sessions: PublicEditSession[] }>('/api/edit-sessions')).sessions,

  startEditSession: (input: StartEditSessionInput) =>
    post<PublicEditSession>('/api/edit-sessions', input),

  acknowledgeEditSession: (
    id: string,
    input: { appliedMtime: number; placedItemId: string },
  ) => request<{ session: PublicEditSession }>(`/api/edit-sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }),

  stopEditSession: (id: string) =>
    request<{ ok: true }>(`/api/edit-sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  editSessionMtime: (id: string) => request<{ mtime: number }>(`/api/edit-sessions/${id}`),

  mcpStatus: () => request<McpStatusInfo>('/api/mcp/status'),
  updateMcpSettings: (patch: { enabled?: boolean; allowGeneration?: boolean }) =>
    request<McpStatusInfo>('/api/mcp/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  clearMcpSessions: () => request<McpStatusInfo>('/api/mcp/sessions', { method: 'DELETE' }),
}
