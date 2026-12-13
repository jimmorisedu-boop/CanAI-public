import { useEffect, useState } from 'react'
import {
  IconArchive, IconCompare, IconDownload, IconAlignLeft, IconAlignCenterX, IconAlignRight,
  IconAlignTop, IconAlignCenterY, IconAlignBottom, IconArrangeRow, IconArrangeColumn, IconGrid, IconCombine,
} from '../../../ui/icons'
import { openCompareViewer } from '../compare/compareBus'
import { useDismissOnOutsidePointer } from '../../../ui/dismissOnOutside'
import { useT } from '../../../i18n/context.js'
import { hits } from '../../../ui/hotkeys'
import { showErrorToast, showToast } from '../toastBus'
import { canAssembleSelection } from '../sequence/sequenceModel'
import type { CanvasItem } from './types'
import { downloadItemsAsZip } from './zipExport'
import type { CanvasStore } from './canvasStore'
import { defaultGridColumns } from './mediaGridLayout'
import { archiveSelection } from './archiveSelection'
import { useCanvasAnchor } from './useCanvasAnchor'
import { itemAabb } from './geometry'
import type { SelectionAlignment, SelectionArrangement } from './selectionGeometry'
import { AssistantSelectionMenu } from './AssistantSelectionMenu'

type SelectionAction = { kind: 'align'; value: SelectionAlignment } | { kind: 'layout'; value: SelectionArrangement }
const ALIGNMENTS = [
  { value: 'left', hint: 'Align left edges', Icon: IconAlignLeft },
  { value: 'center-x', hint: 'Align horizontal centres', Icon: IconAlignCenterX },
  { value: 'right', hint: 'Align right edges', Icon: IconAlignRight },
  { value: 'top', hint: 'Align top edges', Icon: IconAlignTop },
  { value: 'center-y', hint: 'Align vertical centres', Icon: IconAlignCenterY },
  { value: 'bottom', hint: 'Align bottom edges', Icon: IconAlignBottom },
] as const
const ARRANGEMENTS = [
  { value: 'row', label: 'Row', Icon: IconArrangeRow },
  { value: 'column', label: 'Column', Icon: IconArrangeColumn },
  { value: 'grid', label: 'Grid', Icon: IconGrid },
] as const

/** All arrangement controls live in the selection toolbar, including pending cards. */
export function SelectionToolbar({ items, entries = items, store, box, onAssemble }: {
  items: CanvasItem[]
  entries?: CanvasItem[]
  store: CanvasStore
  box: { x: number; y: number; right: number; bottom?: number }
  onAssemble?: () => void
}) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [assistantMenuOpen, setAssistantMenuOpen] = useState(false)
  const [action, setAction] = useState<SelectionAction>({ kind: 'layout', value: 'grid' })
  const [columns, setColumns] = useState(String(defaultGridColumns(entries.length)))
  const [gap, setGap] = useState('32')
  const [pinned, setPinned] = useState(false)
  const canAssemble = Boolean(onAssemble) && canAssembleSelection(items)
  const assembleVideoCount = items.filter((item) => item.kind === 'video' && Boolean(item.src)).length
  const visualItems = items.filter((item) => (item.kind === 'image' || item.kind === 'video') && Boolean(item.src))
  const canCompare = visualItems.length >= 2
  const archivableItems = items.filter((item) => item.kind !== 'ink')
  const exportableItems = items.filter((item) => item.kind !== 'link' && item.kind !== 'ink')
  const ids = entries.map(item => item.id)
  const selectionKey = ids.join(',')
  const canEdit = store.canMutateItems(ids)
  const anchorRef = useCanvasAnchor<HTMLDivElement>(store, ids,
    { x: (box.x + box.right) / 2, y: box.y, screenOffsetY: -44, bounds: entries.map(itemAabb) }, pinned || assistantMenuOpen)
  const finalize = () => { store.finalizeArrangePreview() }
  const closeMenus = () => { finalize(); setAssistantMenuOpen(false) }

  useEffect(() => {
    store.finalizeArrangePreview()
    setColumns(String(defaultGridColumns(entries.length))); setGap('32')
    setAction({ kind: 'layout', value: 'grid' }); setPinned(false); setAssistantMenuOpen(false)
  }, [selectionKey, store])
  useEffect(() => () => { store.finalizeArrangePreview() }, [store])
  useEffect(() => {
    const onUndoRedo = (event: KeyboardEvent) => {
      if (hits('canvas.undo', event) || hits('canvas.redo', event)) {
        setAction({ kind: 'layout', value: 'grid' })
      }
    }
    window.addEventListener('keydown', onUndoRedo, true)
    return () => window.removeEventListener('keydown', onUndoRedo, true)
  }, [])
  useDismissOnOutsidePointer(true, anchorRef, closeMenus)

  function preview(next: SelectionAction, nextColumns = columns, nextGap = gap) {
    if (!canEdit) return
    if (next.kind === 'align') { store.previewAlignSelection(ids, next.value); return }
    if (!nextGap.trim() || !Number.isFinite(Number(nextGap))) return
    const safeGap = Math.min(160, Math.max(0, Number(nextGap)))
    if (next.value === 'row') store.previewArrangeInRow(ids, { gap: safeGap })
    else if (next.value === 'column') store.previewArrangeInColumn(ids, { gap: safeGap })
    else if (nextColumns.trim() && Number.isFinite(Number(nextColumns))) {
      store.previewArrangeInGrid(ids, { gap: safeGap, columns: Math.min(entries.length, Math.max(1, Math.round(Number(nextColumns)))) })
    }
  }
  async function download() {
    if (busy || !items.length) return
    finalize(); setBusy(true)
    try {
      const { ok, failed } = await downloadItemsAsZip(items)
      if (!ok) showErrorToast(t('Failed to download the selection'))
      else if (failed) showToast(t('Downloaded {0} of {1} — some files are unavailable', { 0: ok, 1: ok + failed }))
    } catch { showErrorToast(t('Failed to download the selection')) }
    finally { setBusy(false) }
  }
  return <div ref={anchorRef} className="konva-item-toolbar selection-toolbar konva-anchored" role="toolbar" aria-label={t('Arrange selection')}
    onPointerEnter={() => setPinned(true)} onPointerLeave={() => { if (!anchorRef.current?.contains(document.activeElement)) setPinned(false) }}
    onPointerDown={event => event.stopPropagation()} onFocusCapture={() => setPinned(true)}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) { finalize(); setPinned(false) } }}
    onKeyDownCapture={event => {
      const input = event.target instanceof HTMLInputElement
      if (!input && (hits('canvas.undo', event.nativeEvent) || hits('canvas.redo', event.nativeEvent))) { finalize(); return }
      if (event.key === 'Enter' && input || event.key === 'Escape') {
        finalize(); setAssistantMenuOpen(false); event.preventDefault(); event.stopPropagation()
        if (event.key === 'Escape' && event.target instanceof HTMLElement) event.target.blur()
      }
    }}>
    {/* Один ряд: выравнивание, раскладка с её числами, затем действия. Числа не
        прячутся, а гаснут: иначе ширина панели менялась бы и кнопки уезжали из-под курсора. */}
    <div className="selection-tool-group" role="group" aria-label={t('Align selection')}>
      {ALIGNMENTS.map(({ value, hint, Icon }) => <button key={value} type="button" className="konva-tool-btn"
        title={t(hint)} aria-label={t(hint)} aria-pressed={action.kind === 'align' && action.value === value} disabled={!canEdit}
        onClick={() => { const next = { kind: 'align', value } as const; setAction(next); preview(next) }}><Icon size={16} /></button>)}
    </div>
    <span className="selection-toolbar-divider" aria-hidden="true" />
    <div className="selection-tool-group" role="group" aria-label={t('Layout selection')}>
      {ARRANGEMENTS.map(({ value, label, Icon }) => <button key={value} type="button" className="konva-tool-btn"
        title={t(label)} aria-label={t(label)} aria-pressed={action.kind === 'layout' && action.value === value} disabled={!canEdit}
        onClick={() => { const next = { kind: 'layout', value } as const; setAction(next); preview(next) }}><Icon size={16} /></button>)}
    </div>
    <label className="selection-number" title={t('Columns')}><span>{t('Columns')}</span><input type="number" aria-label={t('Columns')} min={1} max={entries.length} step={1} value={columns}
      disabled={!canEdit || action.kind !== 'layout' || action.value !== 'grid'}
      onChange={event => { setColumns(event.target.value); preview(action, event.target.value, gap) }} /></label>
    <label className="selection-number" title={t('Gap')}><span>{t('Gap')}</span><input type="number" aria-label={t('Gap')} min={0} max={160} step={4} value={gap}
      disabled={!canEdit || action.kind !== 'layout'} onChange={event => { setGap(event.target.value); preview(action, columns, event.target.value) }} /></label>
    <span className="selection-toolbar-divider" aria-hidden="true" />
    <button type="button" className="konva-tool-btn" title={t('Move selection to Archive ({0}) — Shift+Delete', { 0: archivableItems.length })}
      aria-label={t('Move selection to Archive')} disabled={!archivableItems.length || !store.canMutateItems(archivableItems.map(item => item.id))}
      onClick={() => { finalize(); setAssistantMenuOpen(false); archiveSelection(store, archivableItems.map(item => item.id)) }}><IconArchive size={16} /></button>
    <button type="button" className="konva-tool-btn" title={t('Download selection ({0}) as ZIP', { 0: exportableItems.length })}
      aria-label={t('Download selection as ZIP')} disabled={busy || !exportableItems.length} onClick={() => void download()}><IconDownload size={16} /></button>
    {canCompare && (
      <button
        type="button"
        className="konva-tool-btn"
        title={t('Compare selected')}
        aria-label={t('Compare')}
        onClick={() => {
          finalize()
          setAssistantMenuOpen(false)
          openCompareViewer(visualItems[0]!.id, visualItems.slice(1).map((item) => item.id))
        }}
      >
        <IconCompare size={16} />
      </button>
    )}
    {canAssemble && (
      <button
        type="button"
        className="konva-tool-btn"
        title={t('Assemble video ({0} clips)', { 0: assembleVideoCount })}
        aria-label={t('Assemble video')}
        onClick={() => { finalize(); setAssistantMenuOpen(false); onAssemble?.() }}
      >
        <IconCombine size={16} />
      </button>
    )}
    <span className="selection-toolbar-divider" aria-hidden="true" />
    <AssistantSelectionMenu
      items={items}
      open={assistantMenuOpen}
      onOpenChange={setAssistantMenuOpen}
      onBeforeAction={finalize}
    />
  </div>
}
