import React, { useEffect, useMemo, useState } from 'react'
import type { DownloadExternalLinksAction } from '../../../../packages/prompt-chat/actions.js'
import { useT } from '../../i18n/context'
import { InlineNotice } from '../../ui/InlineNotice'
import { downloadFolderExternalLinks, type FolderExternalLinkDownloadResult } from './folderActionClient'
import { requestPromptChatDrop } from './promptChatDropBus'

function defaultSelection(action: DownloadExternalLinksAction): Set<string> {
  const missing = action.links.filter(link => !link.alreadyInFolder).map(link => link.id)
  return new Set(missing.length ? missing : action.links.map(link => link.id))
}

export function FolderExternalLinksCard({ action, projectId }: {
  action: DownloadExternalLinksAction
  projectId: string
}) {
  const t = useT()
  const linksKey = useMemo(() => action.links.map(link => `${link.id}:${link.alreadyInFolder ?? ''}`).join('|'), [action.links])
  const [selected, setSelected] = useState<Set<string>>(() => defaultSelection(action))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [results, setResults] = useState<FolderExternalLinkDownloadResult[] | null>(null)
  const [analyzed, setAnalyzed] = useState(false)

  useEffect(() => {
    setSelected(defaultSelection(action))
    setResults(null)
    setError(null)
    setAnalyzed(false)
  }, [linksKey])

  const toggle = (id: string) => {
    setSelected(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function download(): Promise<void> {
    if (busy || selected.size === 0) return
    setBusy(true)
    setError(null)
    try {
      const ids = action.links.filter(link => selected.has(link.id)).map(link => link.id)
      const response = await downloadFolderExternalLinks(projectId, ids)
      setResults(response.results)
      if (!response.ok && response.results.every(item => item.status === 'error')) {
        setError(response.results.map(item => item.error).filter(Boolean).join('; ') || t('Could not download external links'))
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not download external links'))
    } finally {
      setBusy(false)
    }
  }

  const savedCount = results?.reduce((total, item) => total + item.savedFiles.length, 0) ?? 0
  const hasFilesInFolder = Boolean(results?.some(item => item.savedFiles.length > 0 || (item.skippedFiles?.length ?? 0) > 0))
  const byId = useMemo(() => new Map((results ?? []).map(item => [item.id, item])), [results])

  return (
    <section className="assistant-project-action assistant-external-links" aria-label={action.title}>
      <div className="assistant-project-action-head">
        <h3>{action.title}</h3>
      </div>
      <p className="assistant-project-action-notice">
        {t('Choose which external links to download into the project folder (CanAI/External/).')}
      </p>
      <ul className="assistant-external-links-list">
        {action.links.map(link => {
          const itemResult = byId.get(link.id)
          const location = [link.host, link.sourcePath, link.slide !== undefined ? t('Slide {0}', { 0: link.slide }) : undefined]
            .filter(Boolean)
            .join(' · ')
          return (
            <li key={link.id} className="assistant-external-link-row">
              <label className="assistant-external-link-choice">
                <input
                  type="checkbox"
                  checked={selected.has(link.id)}
                  disabled={busy}
                  onChange={() => toggle(link.id)}
                />
                <span className="assistant-external-link-body">
                  <span className="assistant-external-link-title">{link.label}</span>
                  <span className="assistant-external-link-meta">{location}</span>
                  {link.alreadyInFolder && !itemResult && (
                    <span className="assistant-external-link-badge">{t('Already in folder: {0}', { 0: link.alreadyInFolder })}</span>
                  )}
                  {itemResult && itemResult.savedFiles.length > 0 && (
                    <span className="assistant-external-link-badge ok">
                      {t('Downloaded ({0}): {1}', { 0: itemResult.savedFiles.length, 1: itemResult.savedFiles.slice(0, 3).join(', ') + (itemResult.savedFiles.length > 3 ? '…' : '') })}
                    </span>
                  )}
                  {itemResult && itemResult.savedFiles.length === 0 && (itemResult.skippedFiles?.length ?? 0) > 0 && (
                    <span className="assistant-external-link-badge">{t('Already in folder: {0}', { 0: itemResult.skippedFiles![0]! })}</span>
                  )}
                  {itemResult?.error && (
                    <span className="assistant-external-link-badge error">{itemResult.error}</span>
                  )}
                </span>
              </label>
            </li>
          )
        })}
      </ul>
      {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
      <div className="assistant-project-action-controls">
        <button
          type="button"
          className="ui-btn primary"
          disabled={busy || selected.size === 0}
          onClick={() => void download()}
        >
          {busy ? t('Downloading to folder…') : results ? t('Download selected again') : t('Yes, download to folder')}
        </button>
        {hasFilesInFolder && (
          <button
            type="button"
            className="ui-btn quiet"
            disabled={busy || analyzed}
            onClick={() => {
              const sent = requestPromptChatDrop({ kind: 'send', text: t('Analyze the newly downloaded files in the project folder.') })
              if (sent) setAnalyzed(true)
              else setError(t('Assistant input is currently unavailable'))
            }}
          >
            {savedCount > 0 ? t('Analyze downloaded files ({0})', { 0: savedCount }) : t('Analyze downloaded files')}
          </button>
        )}
      </div>
    </section>
  )
}
