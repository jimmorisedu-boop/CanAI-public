import React, { useEffect, useId, useRef, useState } from 'react'
import { IconExport, IconDownload } from '../../../ui/icons'
import { showErrorToast, showToast } from '../toastBus'
import type { CanvasItem } from './types'
import {
  CloudExportConfirmationError,
  CloudExportNotReadyError,
  downloadMarkedAsZip,
  type CloudExportContext,
} from './zipExport'
import { groupsFromLegacyItems } from '../exportGroups'
import { createExportTarget, registerExportOnboardingTarget, showOnboardingTarget } from '../onboardingTargets'
import type { ProjectRef } from '../../../types'
import { useT } from '../../../i18n/context.js'


// Кнопка в правом верхнем углу канваса: собирает ВСЕ помеченные цифрой
// объекты доски (не только выделенные — метки живут на самих объектах) в
// один ZIP с папками по типам медиа; номера меток входят в имена файлов.
// Скачивание неактивно, пока меток нет.
export function ExportButton({
  items,
  project,
  cloudExport,
}: {
  items: CanvasItem[]
  project: ProjectRef
  cloudExport?: CloudExportContext
}) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const tooltipId = useId()
  const markedCount = items.filter((i) => i.mark != null && i.kind !== 'link' && i.kind !== 'ink').length
  const groups = groupsFromLegacyItems(items)

  useEffect(() => registerExportOnboardingTarget(createExportTarget({
    focus: () => buttonRef.current?.focus({ preventScroll: true }),
    pulse: () => showOnboardingTarget(buttonRef.current, {
      message: t('Build a ZIP archive from the marked objects here.'),
    }),
  })), [t])

  useEffect(() => {
    if (!open) return
    const handleClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      window.requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: true }))
    }
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  async function run(): Promise<void> {
    if (busy || markedCount === 0) return
    setBusy(true)
    try {
      const { ok, failed, groups } = await downloadMarkedAsZip(items, project, undefined, cloudExport)
      if (ok === 0) showErrorToast(t('No files available for export'))
      else if (failed > 0) showToast(t('Exported {0}of {1} to {2} folders — some files are unavailable', { 0: ok, 1: ok + failed, 2: groups }))
    } catch (error) {
      showErrorToast(error instanceof CloudExportNotReadyError
        ? t(error.message)
        : error instanceof CloudExportConfirmationError
          ? t(error.message)
          : t('Failed to build export'))
    } finally {
      setBusy(false)
    }
  }

  return (
    // Кнопка только иконкой: подпись «Экспорт» живёт в aria-label. Родного
    // title здесь быть НЕ должно — рядом своя подсказка про горячие клавиши,
    // и две всплывашки на одном наведении спорили бы друг с другом.
    <div className="export-control" ref={containerRef}>
      <button
        ref={buttonRef}
        type="button"
        className="tab canvas-export-btn icon-btn"
        aria-label={t('Group export')}
        aria-describedby={open ? undefined : tooltipId}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <IconExport size={16} />
      </button>
      {!open && (
        <div id={tooltipId} className="export-hotkey-tooltip" role="tooltip">
          <strong>{t('Export groups')}</strong>
          <span>
            {t('Select objects and enter a number from 1–999. Group numbers appear in filenames; ZIP folders follow media type. 0 removes the label.')}
          </span>
        </div>
      )}
      {open && (
        <section className="export-panel" aria-label={t('Export groups')}>
          <header><strong>{t('Export groups')}</strong><small>{markedCount}  {t('objects')}</small></header>
          {groups.length === 0 ? (
            <p>{t('Select objects and enter a group number. The ZIP includes all marked objects, organized by media type.')}</p>
          ) : (
            <div className="export-group-list">
              {groups.map((group) => (
                <div key={group.id} className="export-group-row">
                  <span>{group.name}</span><small>{group.itemIds.length}</small>
                </div>
              ))}
            </div>
          )}
          <div className="export-panel-actions">
            <button type="button" disabled={busy || !markedCount} onClick={() => void run()}>
              <IconDownload size={14} />  {t('Download ZIP')}
            </button>
          </div>
        </section>
      )}
    </div>
  )
}
