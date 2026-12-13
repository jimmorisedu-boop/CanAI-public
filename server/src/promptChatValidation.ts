import { parseAssistantActions } from '../../packages/prompt-chat/actions.js'
import { isWorkspaceChatTaskView } from '../../packages/workspace-tasks/contract.js'
// Проверки данных диалога: что считается сообщением, вложением, черновиком,
// корректным индексом и мета-записью. Вынесено из promptChatStorage — там это
// лежало вперемешку с работой с диском и самим репозиторием на 1035 строк.
//
// Здесь же живёт запрет на inline media: он относится к адресным полям
// вложений/референсов, а не к обычному тексту сообщения.  Вопрос вроде
// «что означает литерал data: в коде?» должен оставаться обычной историей.
import {
  EMPTY_PROMPT_CHAT_CONTEXT,
  type PromptChatAttachment,
  type PromptChatContextV1,
  type PromptChatDraft,
  type PromptChatIndexV2,
  type PromptChatMessageV2,
  type PromptChatMetaV2,
  type PromptChatCommandName,
  type PromptChatRequestReceipt,
  type PromptChatSummary,
  SHAPE_ID_RE,
} from './promptChatTypes.js'

export const ID_RE = /^[A-Za-z0-9_-]{1,80}$/
// Tool receipts include both durable task and execution IDs. They use the
// protocol's longer opaque operation identifier, not a chat-message ID.
const OPERATION_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/
export const MAX_TEXT = 12_000
// The shared prompt-chat parser keeps at most ten suggestions.  V2 storage
// must accept that same package, otherwise a valid answer disappears on append.
const MAX_PROMPTS = 10
const MAX_GENERATION_ACTIONS = 16
const MAX_ANCILLARY_ACTIONS = 6

export function emptyIndex(): PromptChatIndexV2 {
  return {
    version: 2,
    revision: 0,
    activeConversationId: null,
    conversations: [],
    hasTrash: false,
    boardMemoryEnabled: true,
  }
}

export function assertSafeId(value: string, label: string): void {
  if (!ID_RE.test(value)) throw new Error(`prompt-chat: invalid ${label}`)
}

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

const MEDIA_FIELD_NAMES = new Set([
  'src', 'sources', 'source', 'ref', 'refs', 'url', 'urls',
  'mediasrc', 'mediaurl', 'previewsrc', 'sourcesrc',
  'imageurl', 'imageurls', 'videourl', 'videourls', 'audiourl', 'audiourls',
  'image_url', 'image_urls', 'video_url', 'video_urls', 'audio_url', 'audio_urls',
])

const INLINE_MEDIA_FIELD_RE = /(?:data:|;base64,)/iu

/**
 * Reject inline media only when it is carried by a media/source field.
 * Ordinary user text is intentionally not inspected: `data:` and `;base64,`
 * are useful literals in code, YAML and HTTP explanations.
 */
export function containsInlineData(value: unknown): boolean {
  const active = new WeakSet<object>()
  const visit = (current: unknown, mediaField = false): boolean => {
    if (typeof current === 'string') return mediaField && INLINE_MEDIA_FIELD_RE.test(current)
    if (!current || typeof current !== 'object') return false
    if (active.has(current)) return true
    active.add(current)
    try {
      if (Array.isArray(current)) return current.some((item) => visit(item, mediaField))
      return Object.entries(current).some(([key, item]) => (
        visit(item, MEDIA_FIELD_NAMES.has(key.toLowerCase()))
      ))
    } finally {
      active.delete(current)
    }
  }
  return visit(value)
}

const INLINE_MEDIA_URL_RE = /data:[^\s"'<>]*;base64,[A-Za-z0-9+/=]+/iu

/** Strict whole-value check used for structured compaction responses. */
export function containsInlineMediaUrl(value: unknown): boolean {
  const active = new WeakSet<object>()
  const visit = (current: unknown): boolean => {
    if (typeof current === 'string') return INLINE_MEDIA_URL_RE.test(current)
    if (!current || typeof current !== 'object') return false
    if (active.has(current)) return true
    active.add(current)
    try {
      return Array.isArray(current)
        ? current.some(visit)
        : Object.values(current).some(visit)
    } finally {
      active.delete(current)
    }
  }
  return visit(value)
}

export function isAttachment(value: unknown): value is PromptChatAttachment {
  if (!value || typeof value !== 'object') return false
  const raw = value as Partial<PromptChatAttachment>
  return typeof raw.shapeId === 'string'
    && SHAPE_ID_RE.test(raw.shapeId)
    && (raw.kind === 'image' || raw.kind === 'video' || raw.kind === 'text' || raw.kind === 'audio')
    && typeof raw.label === 'string'
    && raw.label.length <= 500
    && (raw.kind !== 'audio' || typeof raw.src === 'string')
    && (raw.src === undefined || (
      typeof raw.src === 'string'
      && raw.src.startsWith('/media/')
      && !raw.src.includes('..')
      && raw.src.length <= 2_000
    ))
    && (raw.text === undefined || (typeof raw.text === 'string' && raw.text.length <= 8_000))
    && (raw.width === undefined || (Number.isFinite(raw.width) && raw.width >= 0))
    && (raw.height === undefined || (Number.isFinite(raw.height) && raw.height >= 0))
}

export function isMessage(value: unknown): value is PromptChatMessageV2 {
  if (!value || typeof value !== 'object' || containsInlineData(value)) return false
  const raw = value as Partial<PromptChatMessageV2>
  if (
    typeof raw.id !== 'string'
    || !ID_RE.test(raw.id)
    || (raw.role !== 'user' && raw.role !== 'assistant')
    || typeof raw.text !== 'string'
    || raw.text.length > MAX_TEXT
    || typeof raw.createdAt !== 'number'
    || !Number.isFinite(raw.createdAt)
    || raw.createdAt < 0
  ) return false
  if (raw.boardMemoryEnabled !== undefined && typeof raw.boardMemoryEnabled !== 'boolean') return false
  if (raw.assistantMode !== undefined && raw.assistantMode !== 'act' && raw.assistantMode !== 'plan') return false
  if (raw.effort !== undefined && raw.effort !== 'low' && raw.effort !== 'medium' && raw.effort !== 'high') return false
  if (raw.completedAt !== undefined && (typeof raw.completedAt !== 'number' || !Number.isFinite(raw.completedAt) || raw.completedAt < 0)) return false
  if (raw.workspaceAgent !== undefined && typeof raw.workspaceAgent !== 'boolean') return false
  if (raw.workspaceChecksEnabled !== undefined && typeof raw.workspaceChecksEnabled !== 'boolean') return false
  if (raw.workspaceTask !== undefined && !isWorkspaceChatTaskView(raw.workspaceTask)) return false
  if (raw.agentTaskId !== undefined && (typeof raw.agentTaskId !== 'string' || !ID_RE.test(raw.agentTaskId))) return false
  if (raw.progressText !== undefined && (typeof raw.progressText !== 'string' || raw.progressText.length > 500)) return false
  if (raw.workspaceOperations !== undefined && (
    !Array.isArray(raw.workspaceOperations)
    || raw.workspaceOperations.length > 64
    || !raw.workspaceOperations.every((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const operation = value as Record<string, unknown>
      return typeof operation.operationId === 'string'
        && OPERATION_ID_RE.test(operation.operationId)
        && (operation.changeId === undefined || (typeof operation.changeId === 'string' && ID_RE.test(operation.changeId)))
        && typeof operation.tool === 'string'
        && (operation.tool.startsWith('workspace.') || operation.tool === 'artifact.publish' || operation.tool === 'canvas.create_results')
        && (operation.path === undefined || typeof operation.path === 'string')
        && (operation.targetPath === undefined || typeof operation.targetPath === 'string')
        && (operation.status === 'started' || operation.status === 'done' || operation.status === 'error')
        && (operation.error === undefined || typeof operation.error === 'string')
        && (operation.checksum === undefined || typeof operation.checksum === 'string')
        && (operation.bytes === undefined || (typeof operation.bytes === 'number' && Number.isSafeInteger(operation.bytes) && operation.bytes >= 0))
    })
  )) return false
  if (
    raw.status !== undefined
    && !['submitting', 'queued', 'running', 'done', 'error', 'cancelled'].includes(raw.status)
  ) return false
  if (raw.requestId !== undefined && (typeof raw.requestId !== 'string' || !ID_RE.test(raw.requestId))) {
    return false
  }
  if (raw.reply !== undefined && (typeof raw.reply !== 'string' || raw.reply.length > MAX_TEXT)) return false
  if (raw.truncated !== undefined && typeof raw.truncated !== 'boolean') return false
  if (raw.attachments !== undefined && (
    !Array.isArray(raw.attachments)
    || raw.attachments.length > 8
    || !raw.attachments.every(isAttachment)
  )) return false
  if (raw.prompts !== undefined && (
    !Array.isArray(raw.prompts)
    || raw.prompts.length > MAX_PROMPTS
    || !raw.prompts.every((item) => (
      item
      && typeof item === 'object'
      && typeof item.title === 'string'
      && item.title.length <= 200
      && typeof item.prompt === 'string'
      && item.prompt.length <= MAX_TEXT
      && Boolean(item.prompt.trim())
    ))
  )) return false
  if (raw.actions !== undefined) {
    if (!Array.isArray(raw.actions) || raw.actions.length > MAX_GENERATION_ACTIONS + MAX_ANCILLARY_ACTIONS) return false
    let generationActions = 0
    let ancillaryActions = 0
    for (const action of raw.actions) {
      if (action && typeof action === 'object' && !Array.isArray(action) && (action as { kind?: unknown }).kind === 'prepare-generation') generationActions++
      else ancillaryActions++
    }
    if (generationActions > MAX_GENERATION_ACTIONS || ancillaryActions > MAX_ANCILLARY_ACTIONS
      || parseAssistantActions(raw.actions).length !== raw.actions.length) return false
  }
  if (raw.referenceNotes !== undefined && (
    !Array.isArray(raw.referenceNotes)
    || raw.referenceNotes.length > 8
    || !raw.referenceNotes.every((note) => typeof note === 'string' && note.length <= 200)
  )) return false
  return true
}

export function assertMessages(messages: PromptChatMessageV2[]): void {
  if (containsInlineData(messages)) {
    throw new Error('prompt-chat: base64 and data: forbidden')
  }
  if (!Array.isArray(messages) || !messages.every(isMessage)) {
    throw new Error('prompt-chat: invalid message format')
  }
}

export function isDraft(value: unknown): value is PromptChatDraft {
  if (!value || typeof value !== 'object' || containsInlineData(value)) return false
  const raw = value as Partial<PromptChatDraft>
  return typeof raw.text === 'string'
    && raw.text.length <= MAX_TEXT
    && Array.isArray(raw.attachments)
    && raw.attachments.length <= 8
    && raw.attachments.every(isAttachment)
    && Number.isInteger(raw.selectionStart)
    && Number.isInteger(raw.selectionEnd)
    && raw.selectionStart! >= 0
    && raw.selectionEnd! >= raw.selectionStart!
    && raw.selectionEnd! <= raw.text.length
}

export function validateIndex(value: unknown): PromptChatIndexV2 {
  if (!value || typeof value !== 'object') throw new Error('prompt-chat: corrupted index.json')
  const raw = value as Partial<PromptChatIndexV2>
  const validSummary = (value: unknown): value is PromptChatSummary => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const summary = value as Partial<PromptChatSummary>
    return typeof summary.id === 'string'
      && ID_RE.test(summary.id)
      && typeof summary.title === 'string'
      && summary.title.length <= 200
      && typeof summary.createdAt === 'number'
      && Number.isFinite(summary.createdAt)
      && typeof summary.updatedAt === 'number'
      && Number.isFinite(summary.updatedAt)
      && typeof summary.preview === 'string'
      && summary.preview.length <= 200
      && (summary.attention === 'idle' || summary.attention === 'running' || summary.attention === 'unread' || summary.attention === 'error')
  }
  if (
    raw.version !== 2
    || !Number.isInteger(raw.revision)
    || raw.revision! < 0
    || (raw.activeConversationId !== null && (
      typeof raw.activeConversationId !== 'string' || !ID_RE.test(raw.activeConversationId)
    ))
    || !Array.isArray(raw.conversations)
    || !raw.conversations.every(validSummary)
    || typeof raw.hasTrash !== 'boolean'
    || (raw.boardMemoryEnabled !== undefined && typeof raw.boardMemoryEnabled !== 'boolean')
  ) throw new Error('prompt-chat: corrupted index.json')
  return raw as PromptChatIndexV2
}

export function validateMeta(value: unknown): PromptChatMetaV2 {
  if (!value || typeof value !== 'object' || containsInlineData(value)) {
    throw new Error('prompt-chat: corrupted meta.json')
  }
  const raw = value as Partial<PromptChatMetaV2>
  if (
    raw.version !== 2
    || !Number.isInteger(raw.revision)
    || raw.revision! < 0
    || typeof raw.id !== 'string'
    || !ID_RE.test(raw.id)
    || typeof raw.projectId !== 'string'
    || !ID_RE.test(raw.projectId)
    || typeof raw.title !== 'string'
    || raw.title.length > 200
    || typeof raw.selectedModelId !== 'string'
    || !ID_RE.test(raw.selectedModelId)
    || typeof raw.createdAt !== 'number'
    || !Number.isFinite(raw.createdAt)
    || typeof raw.updatedAt !== 'number'
    || !Number.isFinite(raw.updatedAt)
    || !isDraft(raw.draft)
    || !Array.isArray(raw.activeJobIds)
    || !raw.activeJobIds.every((id) => typeof id === 'string' && ID_RE.test(id))
    || (raw.lastReadAssistantMessageId !== undefined && (
      typeof raw.lastReadAssistantMessageId !== 'string'
      || !ID_RE.test(raw.lastReadAssistantMessageId)
    ))
  ) throw new Error('prompt-chat: corrupted meta.json')
  return raw as PromptChatMetaV2
}

export function validateReceipts(value: unknown): PromptChatRequestReceipt[] {
  if (!value || typeof value !== 'object') throw new Error('prompt-chat: corrupted requests.json')
  const raw = value as { version?: unknown; receipts?: unknown }
  if (
    raw.version !== 1
    || !Array.isArray(raw.receipts)
    || raw.receipts.length > 128
    || !raw.receipts.every((receipt) => {
      if (!receipt || typeof receipt !== 'object' || containsInlineData(receipt)) return false
      const item = receipt as Partial<PromptChatRequestReceipt>
      return typeof item.scope === 'string'
        && item.scope.length <= 100
        && typeof item.requestId === 'string'
        && ID_RE.test(item.requestId)
        && ['create', 'activate', 'patch', 'record', 'append-history', 'send', 'trash', 'restore', 'permanent-delete'].includes(String(item.command))
        && typeof item.createdAt === 'number'
        && Number.isFinite(item.createdAt)
    })
  ) throw new Error('prompt-chat: corrupted requests.json')
  return raw.receipts as PromptChatRequestReceipt[]
}

export function validateContext(value: unknown): PromptChatContextV1 {
  if (!value || typeof value !== 'object' || containsInlineData(value)) {
    throw new Error('prompt-chat: corrupted context.json')
  }
  const raw = value as Partial<PromptChatContextV1>
  if (
    raw.version !== 1
    || !Number.isInteger(raw.revision)
    || raw.revision! < 0
    || (raw.summary !== null && (typeof raw.summary !== 'object' || Array.isArray(raw.summary)))
    || (raw.summaryThroughMessageId !== null && (
      typeof raw.summaryThroughMessageId !== 'string' || !ID_RE.test(raw.summaryThroughMessageId)
    ))
    || !Array.isArray(raw.checkpoints)
    || raw.checkpoints.length > 3
    || !raw.compaction
    || !['idle', 'queued', 'running', 'confirmation-required', 'error'].includes(raw.compaction.status)
  ) throw new Error('prompt-chat: corrupted context.json')
  if (raw.summaryMeta !== undefined && (
    !raw.summaryMeta
    || typeof raw.summaryMeta !== 'object'
    || (raw.summaryMeta.fromMessageId !== null && !ID_RE.test(raw.summaryMeta.fromMessageId))
    || !ID_RE.test(raw.summaryMeta.throughMessageId)
    || !Number.isFinite(raw.summaryMeta.createdAt)
    || !ID_RE.test(raw.summaryMeta.modelId)
  )) throw new Error('prompt-chat: corrupted context.json')
  return raw as PromptChatContextV1
}

export function previewOf(messages: PromptChatMessageV2[]): string {
  const last = messages.at(-1)
  if (!last) return ''
  const value = last.reply || last.text || last.prompts?.[0]?.prompt || ''
  return value.trim().replace(/\s+/g, ' ').slice(0, 200)
}

export function attentionOf(
  messages: PromptChatMessageV2[],
  lastReadAssistantMessageId?: string,
): PromptChatSummary['attention'] {
  const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
  if (lastAssistant?.status === 'queued' || lastAssistant?.status === 'running' || lastAssistant?.status === 'submitting') {
    return 'running'
  }
  if (lastAssistant?.status === 'error') return 'error'
  if (
    lastAssistant?.status === 'done'
    && lastAssistant.id !== lastReadAssistantMessageId
  ) return 'unread'
  return 'idle'
}

