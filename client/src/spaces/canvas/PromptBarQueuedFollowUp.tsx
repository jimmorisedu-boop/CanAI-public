import { useT } from '../../i18n/context.js'
import type { QueuedFollowUp } from './promptChatTypes'

export function PromptBarQueuedFollowUp({
  item,
  totalCount,
  onEdit,
  onRemove,
}: {
  item: QueuedFollowUp
  totalCount: number
  onEdit(): void
  onRemove(): void
}) {
  const t = useT()
  return (
    <div className="codex-queued-strip" role="status">
      <span className="codex-queued-label">{t('Queued follow-up')}</span>
      <span className="codex-queued-text">{item.text}</span>
      {totalCount > 1 && (
        <span className="codex-queued-count">+{totalCount - 1}</span>
      )}
      <div className="codex-queued-actions">
        <button type="button" onClick={onEdit}>{t('Edit')}</button>
        <button type="button" onClick={onRemove}>{t('Remove')}</button>
      </div>
    </div>
  )
}
