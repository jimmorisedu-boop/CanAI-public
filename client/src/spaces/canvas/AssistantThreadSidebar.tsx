import React, { useMemo, useState } from 'react'
import { useT } from '../../i18n/context'
import type { PromptChatSummary } from './promptChatTypes'
import { filterAndGroupThreads, formatRelativeThreadTime, type ThreadRecencyBucket } from './assistantThreadGroups'
import { unpinStudioAsset, useStudioKit } from './studioKitStore'

export interface AssistantThreadSidebarProps {
  conversations: readonly PromptChatSummary[]
  activeId: string | null
  search: string
  onSearchChange(value: string): void
  onSelect(conversationId: string): void
  onCreate(): void
  onTrash?(conversationId: string): void
  onOpenTrash?(): void
  projectId?: string
  onAttachKitItem?(itemId: string): void
  onRevealKitItem?(itemId: string): void
  projectTitle?: string
  folderName?: string | null
  folderConnected?: boolean
}

function bucketLabel(bucket: ThreadRecencyBucket, t: (key: string) => string): string {
  switch (bucket) {
    case 'today': return t('Today')
    case 'yesterday': return t('Yesterday')
    case 'week': return t('Previous 7 days')
    case 'older': return t('Older')
  }
}

export function AssistantThreadSidebar({
  conversations,
  activeId,
  search,
  onSearchChange,
  onSelect,
  onCreate,
  onTrash,
  onOpenTrash,
  projectId,
  onAttachKitItem,
  onRevealKitItem,
  projectTitle,
  folderName,
  folderConnected,
}: AssistantThreadSidebarProps) {
  const t = useT()
  const [kitOpen, setKitOpen] = useState(true)
  const studioKit = useStudioKit(projectId ?? '')
  const groups = useMemo(
    () => filterAndGroupThreads(conversations, search),
    [conversations, search],
  )

  return (
    <aside className="codex-thread-sidebar" aria-label={t('Threads')}>
      <div className="codex-sidebar-top">
        <div className="codex-sidebar-brand">
          <span className="codex-sidebar-project">{projectTitle || t('Current board')}</span>
          {folderConnected && folderName && (
            <span className="codex-sidebar-folder" title={folderName}>{folderName}</span>
          )}
        </div>
        <button
          type="button"
          className="codex-new-thread-btn"
          onClick={onCreate}
        >
          <span aria-hidden="true">+</span>
          <span>{t('New thread')}</span>
        </button>
      </div>

      <div className="codex-sidebar-search-wrap">
        <input
          type="search"
          className="codex-sidebar-search"
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder={t('Search threads…')}
          aria-label={t('Search threads…')}
        />
      </div>

      <div className="codex-sidebar-groups" role="list">
        {groups.length === 0 ? (
          <div className="codex-sidebar-empty">{t('No matching threads')}</div>
        ) : groups.map((group) => (
          <section key={group.bucket} className="codex-sidebar-group">
            <div className="codex-sidebar-group-title">{bucketLabel(group.bucket, t)}</div>
            {group.items.map((item) => {
              const isActive = item.id === activeId
              return (
                <div
                  key={item.id}
                  role="listitem"
                  className={`codex-thread-row${isActive ? ' is-active' : ''}`}
                >
                  <button
                    type="button"
                    className="codex-thread-select"
                    onClick={() => onSelect(item.id)}
                    aria-current={isActive ? 'true' : undefined}
                  >
                    <span className={`codex-thread-dot is-${item.attention}`} aria-hidden="true" />
                    <span className="codex-thread-text">
                      <span className="codex-thread-title">{item.title === 'New chat' ? t('New chat') : item.title}</span>
                      {item.preview && (
                        <span className="codex-thread-preview">{item.preview}</span>
                      )}
                    </span>
                    <span className="codex-thread-time">{formatRelativeThreadTime(item.updatedAt)}</span>
                  </button>
                  {onTrash && (
                    <button
                      type="button"
                      className="codex-thread-trash"
                      onClick={() => onTrash(item.id)}
                      title={t('Delete')}
                      aria-label={`${t('Delete')} ${item.title === 'New chat' ? t('New chat') : item.title}`}
                    >
                      ×
                    </button>
                  )}
                </div>
              )
            })}
          </section>
        ))}
      </div>

      {projectId && studioKit.length > 0 && (
        <section className="codex-studio-kit" aria-label={t('Studio Kit')}>
          <button
            type="button"
            className="codex-studio-kit-head"
            aria-expanded={kitOpen}
            onClick={() => setKitOpen((open) => !open)}
          >
            <span>{t('Studio Kit')}</span>
            <span className="codex-studio-kit-count">{studioKit.length}</span>
          </button>
          {kitOpen && (
            <ul className="codex-studio-kit-list">
              {studioKit.map((asset) => (
                <li key={asset.id} className="codex-studio-kit-row">
                  <button
                    type="button"
                    className="codex-studio-kit-chip"
                    title={t('Attach @{0} to composer', { 0: asset.alias })}
                    onClick={() => onAttachKitItem?.(asset.itemId)}
                  >
                    @{asset.alias}
                  </button>
                  {onRevealKitItem && (
                    <button
                      type="button"
                      className="codex-studio-kit-reveal"
                      title={t('Show on board')}
                      aria-label={t('Show on board')}
                      onClick={() => onRevealKitItem(asset.itemId)}
                    >
                      ⌖
                    </button>
                  )}
                  <button
                    type="button"
                    className="codex-studio-kit-unpin"
                    title={t('Unpin')}
                    aria-label={t('Unpin @{0}', { 0: asset.alias })}
                    onClick={() => unpinStudioAsset(projectId, asset.itemId)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {onOpenTrash && (
        <div className="codex-sidebar-foot">
          <button type="button" className="codex-sidebar-trash-btn" onClick={onOpenTrash}>
            {t('Trash')}
          </button>
        </div>
      )}
    </aside>
  )
}
