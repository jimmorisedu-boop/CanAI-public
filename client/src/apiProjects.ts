import type { MacroRunState } from './spaces/canvas/macroRunClient'
import type {
  AppendHistoryMessagesInput,
  AppendHistoryMessagesResult,
  BeginTurnInput,
  BeginTurnResult,
  ConversationPage,
  ConversationPatch,
  PromptChatEstimate,
  PromptChatIndexEnvelope,
  PromptChatMetaV2,
  PromptChatSummary,
  RecordUserMessageInput,
  RecordUserMessageResult,
} from './spaces/canvas/promptChatTypes'
import type {
  AssistantDoc,
  AssistantPreset,
  AssistantsState,
  Macro,
  MacroScope,
  ProjectMeta,
  ProjectVersion,
  TrashedProjectMeta,
} from './apiTypes'
import { post, request } from './apiTransport'

export const projectsApi = {
  // ── доски (проекты) ───────────────────────────────────────
  listProjects: () => request<{ projects: ProjectMeta[] }>('/api/projects', { cache: 'no-store' }),

  createProject: (name?: string, initialSnapshot?: unknown) =>
    post<{ project: ProjectMeta }>('/api/projects', { name, initialSnapshot }),

  updateProject: (id: string, patch: { name?: string; pinned?: boolean }) =>
    request<{ project: ProjectMeta }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  renameProject: (id: string, name: string) => projectsApi.updateProject(id, { name }),

  deleteProject: (id: string) =>
    request<{ ok: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),

  listProjectTrash: () => request<{ projects: TrashedProjectMeta[] }>('/api/project-trash'),

  // Очистить корзину целиком: по одной доске шесть десятков не удалишь.
  emptyProjectTrash: () =>
    request<{ deleted: number }>('/api/project-trash', { method: 'DELETE' }),

  restoreTrashedProject: (id: string) =>
    post<{ project: ProjectMeta }>(`/api/project-trash/${encodeURIComponent(id)}/restore`, {}),

  deleteTrashedProject: (id: string) =>
    request<{ ok: boolean }>(`/api/project-trash/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listProjectVersions: (id: string) =>
    request<{ versions: ProjectVersion[] }>(`/api/projects/${encodeURIComponent(id)}/versions`),

  restoreProjectVersion: (id: string, version: string) =>
    post<{ project: ProjectMeta }>(
      `/api/projects/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/restore`,
      {},
    ),

  loadProject: (projectId: string) =>
    request<{ snapshot: unknown; revision: number; missingMedia?: string[] }>(
      `/api/project?project=${encodeURIComponent(projectId)}`,
      { cache: 'no-store' },
    ),

  saveProject: (projectId: string, snapshot: unknown, expectedRevision: number, conflictKey?: string) =>
    post<{ ok: boolean; revision: number }>(`/api/project?project=${encodeURIComponent(projectId)}`, {
      snapshot,
      expectedRevision,
      conflictKey,
    }),

  // Макросы исполняет СЕРВЕР: браузер просит начать и потом смотрит. Уходить
  // со страницы можно в любой момент — прогон от неё не зависит.
  macroPlan: (macroId: string) =>
    request<{ deliveringNodeIds: string[] }>(`/api/macros/${encodeURIComponent(macroId)}/plan`),

  startMacroRun: (
    macroId: string,
    input: { requestId: string; project: string; refs: unknown; snapshot?: unknown; placeholderIds: string[] },
  ) => post<{ run: MacroRunState }>(`/api/macros/${encodeURIComponent(macroId)}/run`, input),

  listMacroRuns: (projectId?: string) =>
    request<{ runs: MacroRunState[] }>(
      `/api/macro-runs${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`,
    ),

  cancelMacroRun: (runId: string) =>
    post<{ ok: boolean }>(`/api/macro-runs/${encodeURIComponent(runId)}/cancel`, {}),

  listPromptChats: (projectId: string) =>
    request<PromptChatIndexEnvelope>(
      `/api/prompt-chats?project=${encodeURIComponent(projectId)}`,
    ),

  setPromptChatPreferences: (projectId: string, patch: { boardMemoryEnabled: boolean }) =>
    request<PromptChatIndexEnvelope>(
      `/api/prompt-chats/preferences?project=${encodeURIComponent(projectId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    ),

  createPromptChat: (projectId: string, requestId: string) =>
    post<{ conversation: PromptChatMetaV2 }>(
      `/api/prompt-chats?project=${encodeURIComponent(projectId)}`,
      { requestId },
    ),

  loadPromptChatPage: (
    projectId: string,
    conversationId: string,
    before?: string,
  ) =>
    request<ConversationPage>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}?project=${encodeURIComponent(projectId)}&limit=50${before ? `&before=${encodeURIComponent(before)}` : ''}`,
    ),

  patchPromptChat: (
    projectId: string,
    conversationId: string,
    requestId: string,
    patch: ConversationPatch,
  ) =>
    request<{ meta: PromptChatMetaV2 }>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}?project=${encodeURIComponent(projectId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, ...patch }),
      },
    ),

  activatePromptChat: (
    projectId: string,
    conversationId: string,
    requestId: string,
  ) =>
    post<{ meta: PromptChatMetaV2 }>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/activate?project=${encodeURIComponent(projectId)}`,
      { requestId },
    ),

  estimatePromptChatMessage: (
    projectId: string,
    conversationId: string,
    text: string,
    attachments: BeginTurnInput['attachments'],
    boardMemoryEnabled?: boolean,
    projectContextEnabled?: boolean,
    projectMemoryEnabled?: boolean,
    generationTarget?: BeginTurnInput['generationTarget'],
    workspaceAgent?: boolean,
    packageRefinement?: BeginTurnInput['packageRefinement'],
    assistantMode?: import('./spaces/canvas/promptChatTypes').AssistantMode,
    effort?: import('./spaces/canvas/promptChatTypes').AssistantEffort,
    folderContextEnabled?: boolean,
  ) =>
    post<PromptChatEstimate>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/estimate?project=${encodeURIComponent(projectId)}`,
      { text, attachments, ...(boardMemoryEnabled === undefined ? {} : { boardMemoryEnabled }), ...(projectContextEnabled === undefined ? {} : { projectContextEnabled }), ...(folderContextEnabled === false ? { folderContextEnabled: false } : {}), ...(projectMemoryEnabled === undefined ? {} : { projectMemoryEnabled }), ...(generationTarget ? { generationTarget } : {}), ...(workspaceAgent ? { workspaceAgent: true } : {}), ...(packageRefinement ? { packageRefinement } : {}), ...(assistantMode ? { assistantMode } : {}), ...(effort ? { effort } : {}) },
    ),

  sendPromptChatMessage: (
    projectId: string,
    conversationId: string,
    input: BeginTurnInput,
  ) =>
    post<BeginTurnResult>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/messages?project=${encodeURIComponent(projectId)}`,
      input,
    ),

  recordPromptChatMessage: (
    projectId: string,
    conversationId: string,
    input: RecordUserMessageInput,
  ) =>
    post<RecordUserMessageResult>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/history?project=${encodeURIComponent(projectId)}`,
      input,
    ),

  appendPromptChatHistoryMessages: (
    projectId: string,
    conversationId: string,
    input: AppendHistoryMessagesInput,
  ) =>
    post<AppendHistoryMessagesResult>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/history/events?project=${encodeURIComponent(projectId)}`,
      input,
    ),

  rebuildPromptChatContext: (
    projectId: string,
    conversationId: string,
    input?: import('../../packages/prompt-chat/memory').RebuildChatMemoryInput,
  ) =>
    post<import('../../packages/prompt-chat/memory').RebuildChatMemoryResult>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/context/rebuild?project=${encodeURIComponent(projectId)}`,
      input ?? {},
    ),

  trashPromptChat: (
    projectId: string,
    conversationId: string,
    requestId: string,
  ) =>
    request<{ ok: true }>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}?project=${encodeURIComponent(projectId)}`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId }),
      },
    ),

  listPromptChatTrash: (projectId: string) =>
    request<{ conversations: PromptChatSummary[] }>(
      `/api/prompt-chats/trash?project=${encodeURIComponent(projectId)}`,
    ),

  restorePromptChat: (
    projectId: string,
    conversationId: string,
    requestId: string,
  ) =>
    post<{ conversation: PromptChatMetaV2 }>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/restore?project=${encodeURIComponent(projectId)}`,
      { requestId },
    ),

  deletePromptChatPermanent: (
    projectId: string,
    conversationId: string,
    requestId: string,
  ) =>
    request<{ ok: true }>(
      `/api/prompt-chats/${encodeURIComponent(conversationId)}/permanent?project=${encodeURIComponent(projectId)}`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId }),
      },
    ),

  // Номера для экспорта: сервер выдаёт и ЗАПОМИНАЕТ их, поэтому повторный
  // экспорт той же метки продолжает нумерацию, а не начинает с единицы.
  reserveExportNumbers: (project: string, groups: Array<{ mark: number; count: number }>) =>
    post<{ board: string; starts: Record<string, number> }>(
      '/api/exports/reserve',
      { project, groups },
    ),

  // нодовые workflow (workflow-draft — легаси, клиент им больше не пользуется)
  // Помощники: пресет = имя + инструкции + модель + документы знаний.
  // Включён ровно один (или ни одного) — кнопки в окне помощника переключают.
  listAssistants: () => request<AssistantsState>('/api/assistants'),
  saveAssistant: (input: { id?: string | null; name: string; instructions: string; modelId: string }) =>
    post<{ preset: AssistantPreset }>('/api/assistants', input),
  // Копия делается НА СЕРВЕРЕ: вместе с пресетом надо скопировать файлы
  // документов, а они лежат на диске — клиент их не видит.
  duplicateAssistant: (id: string) =>
    post<{ preset: AssistantPreset }>(`/api/assistants/${encodeURIComponent(id)}/duplicate`, {}),
  deleteAssistant: (id: string) =>
    request<{ ok: boolean }>(`/api/assistants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Файл обмена: помощник целиком, с текстами документов знаний (их клиент
  // иначе не видит — только имя и длину).
  exportAssistant: (id: string) =>
    request<{ name: string; instructions: string; modelId: string; docs: Array<{ name: string; text: string }> }>(
      `/api/assistants/${encodeURIComponent(id)}/export`,
    ),
  // `notes` — что при приёме пришлось урезать (инструкции, лишние документы):
  // молча обрезанный помощник выглядел бы «тем же самым, только поглупевшим».
  importAssistant: (input: { name: string; instructions: string; modelId: string; docs: Array<{ name: string; text: string }> }) =>
    post<{ preset: AssistantPreset; notes?: string[] }>('/api/assistants/import', input),
  setActiveAssistant: (id: string | null) => post<AssistantsState>('/api/assistants/active', { id }),
  addAssistantDoc: (presetId: string, name: string, text: string) =>
    request<{ doc: AssistantDoc }>(`/api/assistants/${encodeURIComponent(presetId)}/docs`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'x-file-name': encodeURIComponent(name) },
      body: text,
    }),
  removeAssistantDoc: (presetId: string, docId: string) =>
    request<{ ok: boolean }>(
      `/api/assistants/${encodeURIComponent(presetId)}/docs/${encodeURIComponent(docId)}`,
      { method: 'DELETE' },
    ),

  listMacros: () => request<{ macros: Macro[] }>('/api/macros'),
  saveMacro: (
    name: string,
    graph: unknown,
    id?: string,
    slot?: number,
    baseRevision?: number,
    scope: MacroScope = 'canvas',
  ) => post<{ macro: Macro }>('/api/macros', { name, graph, id, slot, baseRevision, scope }),
  // порядок кнопок области целиком: слот = позиция в списке, одной записью
  reorderMacros: (scope: MacroScope, ids: string[]) =>
    post<{ macros: Macro[] }>('/api/macros/order', { scope, ids }),
  deleteMacro: (id: string, baseRevision: number) =>
    request<{ ok: boolean }>(`/api/macros/${id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRevision }),
    }),
}
