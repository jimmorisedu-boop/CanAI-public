// Ответ помощника, за которым некому следить: показываем его как ошибку.
// Правило одно на мост компьютера (server/src/cloudPromptChatView.ts) и на
// планшет (client/src/tablet/cloudPromptChatView.ts).
//
// ⚠️ Перенос личной доски в команду сохраняет у сообщения помощника статус
// «идёт» (queued/running; submitting при переносе становится queued), а хода
// (`turnId`) у него на сервере команды нет — тот, кто отвечал, остался на
// старом компьютере. Следить за таким сообщением некому, оно не закончится
// никогда: диалог вечно «помощник ещё отвечает», новый вопрос задать нельзя.
// Ответ, у которого есть ход, не трогаем — его доведёт сервер.

export const ORPHANED_ANSWER_ERROR =
  'No answer was received because the board was moved to the team server while the assistant was responding. Ask the question again.'

const IN_PROGRESS: readonly string[] = ['queued', 'running', 'submitting']

/** Preserve the original turn settings when projecting persisted network chat history. */
export function turnSettings(message: { assistantMode?: unknown; effort?: unknown }): {
  assistantMode?: 'act' | 'plan'
  effort?: 'low' | 'medium' | 'high'
} {
  const { assistantMode, effort } = message
  return {
    ...(assistantMode === 'act' || assistantMode === 'plan' ? { assistantMode } : {}),
    ...(effort === 'low' || effort === 'medium' || effort === 'high' ? { effort } : {}),
  }
}

/** Сообщение помощника «идёт», но хода на сервере у него нет — ждать нечего. */
export function isOrphanedAnswer(status: unknown, turnId: unknown): boolean {
  return typeof status === 'string' && IN_PROGRESS.includes(status) && !turnId
}

/** Read application-owned failure fields consistently on desktop and tablet. */
export function firstAssistantError(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = value.replace(/data:[^\s"'<>]+/giu, '[inline data removed]').trim().slice(0, 2_000)
    if (text) return text
  }
  return undefined
}
