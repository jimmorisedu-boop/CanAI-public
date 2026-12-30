import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  IconArchive,
  IconCompare,
  IconCopy,
  IconCrop,
  IconDownload,
  IconFit,
  IconImage,
  IconLink,
  IconOpenExternal,
  IconPaste,
  IconClose,
  IconSelectAll,
  IconSketch,
  IconSound,
  IconTimeline,
  IconStop,
  IconText,
  IconToBack,
  IconToFront,
  IconTrash,
  IconVideo,
} from '../../../ui/icons'
import { requestImageEdit } from '../editorBus'
import { openCompareViewer, startComparePicking } from '../compare/compareBus'
import { setCropTarget } from '../cropBus'
import { setSketchTarget } from '../sketchBus'
import { showErrorToast, showToast } from '../toastBus'
import type { CanvasStore } from './canvasStore'
import { cancelGeneration } from '../generationRegistry'
import { requestMediaImportCancel } from '../mediaImportCancelBus'
import { archiveSelection, archiveTargets } from './archiveSelection'
import { LEASE_REFUSED, runWithBoardLease } from './boardLeaseActions'
import { copySelected, hasClipboard, paste } from './clipboard'
import { extractAudioFromItem } from './extractAudio'
import { setTimelineTarget } from '../timeline/timelineBus'
import { zoomToFit } from './cameraOps'
import { downloadItemsAsZip } from './zipExport'
import { api } from '../../../api'
import { canvasItemFileName } from './mediaFileName'
import { useT } from '../../../i18n/context.js'
import { placeContextMenu, type ContextMenuPlacement } from './contextMenuPlacement'

const useMenuLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
const MENU_INSET = 8

export function dismissContextMenuOnEscape(
  event: Pick<KeyboardEvent, 'key' | 'preventDefault' | 'stopPropagation'>,
  onClose: () => void,
  focusTarget: Pick<HTMLElement, 'focus'> | null,
): boolean {
  if (event.key !== 'Escape') return false
  event.preventDefault()
  event.stopPropagation()
  onClose()
  focusTarget?.focus({ preventScroll: true })
  return true
}


export interface MenuState {
  x: number // экранные координаты внутри .konva-wrap
  y: number
  itemId: string | null // null = меню пустого места
  world: { x: number; y: number } // мировые координаты клика (куда добавлять)
}

// Контекстное меню холста (правый клик) — как в Figma/Canva.
export function ContextMenu({
  store,
  menu,
  viewport,
  onAdd,
  onCopyItemLink,
  onClose,
}: {
  store: CanvasStore
  menu: MenuState
  viewport: { w: number; h: number }
  onAdd: (kind: 'image' | 'video' | 'text', world: { x: number; y: number }) => void
  onCopyItemLink?: (itemId: string) => void
  onClose: () => void
}) {
  const t = useT()
  const menuRef = useRef<HTMLDivElement>(null)
  const minimumMenuWidth = useRef<number | null>(null)
  const [placement, setPlacement] = useState<(ContextMenuPlacement & { key: string }) | null>(null)
  const placementKey = `${menu.x}:${menu.y}:${menu.itemId ?? ''}`
  const activePlacement = placement?.key === placementKey ? placement : null

  useMenuLayoutEffect(() => {
    const menuElement = menuRef.current
    if (!menuElement) return
    const owner = menuElement.closest<HTMLElement>('.konva-wrap')
      ?? (menuElement.offsetParent instanceof HTMLElement ? menuElement.offsetParent : menuElement.parentElement)
    if (!owner) return

    const measure = () => {
      const ownerRect = owner.getBoundingClientRect()
      const menuRect = menuElement.getBoundingClientRect()
      const scaleX = owner.clientWidth > 0 ? ownerRect.width / owner.clientWidth : 1
      const scaleY = owner.clientHeight > 0 ? ownerRect.height / owner.clientHeight : 1
      // The pop-in animation applies a temporary transform to the rendered
      // rectangle. Offset dimensions/position describe the layout box instead,
      // so the clamp does not drift by a few pixels while the animation settles.
      const layoutMenu = menuElement.offsetParent === owner
        ? {
            left: ownerRect.left + menuElement.offsetLeft * scaleX,
            top: ownerRect.top + menuElement.offsetTop * scaleY,
            width: menuElement.offsetWidth * scaleX,
            height: menuElement.offsetHeight * scaleY,
          }
        : menuRect
      if (minimumMenuWidth.current === null) {
        const cssMinimum = Number.parseFloat(window.getComputedStyle(menuElement).minWidth)
        const measuredWidth = Math.max(0, layoutMenu.width / scaleX)
        minimumMenuWidth.current = Math.max(
          measuredWidth,
          Number.isFinite(cssMinimum) && cssMinimum >= 0 ? cssMinimum : 0,
        )
      }
      const visualViewport = window.visualViewport
      const next = placeContextMenu({
        owner: ownerRect,
        menu: layoutMenu,
        visible: {
          left: visualViewport?.offsetLeft ?? 0,
          top: visualViewport?.offsetTop ?? 0,
          width: visualViewport?.width ?? window.innerWidth,
          height: visualViewport?.height ?? window.innerHeight,
        },
        scaleX,
        scaleY,
        inset: MENU_INSET,
        minMenuWidth: minimumMenuWidth.current ?? undefined,
      })
      setPlacement((previous) => {
        if (
          previous?.key === placementKey
          && previous.left === next.left
          && previous.top === next.top
          && previous.maxWidth === next.maxWidth
          && previous.maxHeight === next.maxHeight
          && previous.minWidth === next.minWidth
        ) return previous
        return { ...next, key: placementKey }
      })
    }

    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(owner)
    observer?.observe(menuElement)
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    window.visualViewport?.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('scroll', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
      window.visualViewport?.removeEventListener('resize', measure)
      window.visualViewport?.removeEventListener('scroll', measure)
    }
  }, [placementKey])

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const close = () => onClose()
    const onKeyDown = (event: KeyboardEvent) => {
      dismissContextMenuOnEscape(event, onClose, previousFocus)
    }
    window.addEventListener('click', close)
    window.addEventListener('contextmenu', close, { capture: true })
    window.addEventListener('keydown', onKeyDown, true)
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('contextmenu', close, { capture: true })
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [onClose])

  const item = menu.itemId ? store.getItem(menu.itemId) : null
  const pending = menu.itemId ? store.getPending().find((p) => p.id === menu.itemId) : null
  const hasTarget = Boolean(item || pending)

  function run(action: () => void): void {
    onClose()
    action()
  }

  // ⚠️ Действие, которое ПРАВИТ объект, само берёт аренду — как перетаскивание
  // (см. itemHelpers) и как кнопки карточки-заглушки. Гасить пункт из-за
  // недостающей аренды нельзя: она истекает молча, и человек оставался с
  // выделенной картинкой, у которой не работает ни «Удалить», ни Delete
  // (жалоба 09.09.2026 «почему я не могу удалить на сетевой доске»).
  function runOwned(ids: readonly string[], action: () => void | Promise<void>): void {
    onClose()
    runWithBoardLease(store, ids, action, LEASE_REFUSED)
  }

  function download(): void {
    if (!item?.src) return
    const a = document.createElement('a')
    a.href = item.src
    a.download = canvasItemFileName(item)
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  async function downloadSelectionZip(): Promise<void> {
    const { ok, failed } = await downloadItemsAsZip(store.getSelectedItems())
    if (ok === 0) showErrorToast(t('Failed to download the selection'))
    else if (failed > 0) showToast(t('Downloaded {0}of {1} — some files are unavailable', { 0: ok, 1: ok + failed }))
  }

  const selectedItems = store.getSelectedItems()
  const hasMultiSelection = selectedItems.length > 1
  const hasExportableSelection = selectedItems.some((i) => i.kind !== 'link' && i.kind !== 'ink')
  const hasArchivableSelection = (selectedItems.length > 1 ? selectedItems : item ? [item] : []).some((i) => i.kind !== 'ink')
  const hasMarkedSelection = selectedItems.some((i) => i.mark != null && i.kind !== 'ink')
  // Гасим только то, что и правда держит ЖИВОЙ коллега: у него объект помечен
  // «Занято: имя». Своя аренда тут ни при чём — её берёт само действие.
  const canMutateTarget = !menu.itemId || store.looksEditable([menu.itemId])
  const canMutateSelection = store.looksEditable([...store.getSelectedIds()])

  return (
    <div
      ref={menuRef}
      className="add-menu canvas-context-menu"
      style={{
        position: 'absolute',
        left: activePlacement?.left ?? menu.x,
        top: activePlacement?.top ?? menu.y,
        maxWidth: activePlacement?.maxWidth,
        maxHeight: activePlacement?.maxHeight,
        minWidth: activePlacement?.minWidth ?? undefined,
        overflowY: activePlacement ? 'auto' : undefined,
        overscrollBehavior: activePlacement ? 'contain' : undefined,
      }}
      onClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      {hasTarget ? (
        <>
          {item && (
            <>
              <button type="button" className="add-menu-item" onClick={() => run(() => copySelected(store))}>
                <IconCopy size={16} />
                <span className="mi-label">{t('Copy')}</span>
                <kbd>Ctrl+C</kbd>
              </button>
              {!hasMultiSelection && onCopyItemLink && (
                <button type="button" className="add-menu-item" onClick={() => run(() => onCopyItemLink(item.id))}>
                  <IconLink size={16} />
                  <span className="mi-label">{t('Copy link')}</span>
                </button>
              )}
              {item.kind === 'text' && (
                <button type="button" className="add-menu-item" disabled={!canMutateTarget} onClick={() => runOwned([item.id], () => store.autoFitText(item.id))}>
                  <IconFit size={16} />
                  <span className="mi-label">{t('Expand text')}</span>
                </button>
              )}
              {item.kind === 'image' && item.src && (
                <>
                  <button type="button"
                    className="add-menu-item"
                    disabled={!canMutateTarget}
                    onClick={() =>
                      runOwned([item.id], () => requestImageEdit({ shapeId: item.id, src: item.src!, name: item.name || 'image' }))
                    }
                  >
                    <IconOpenExternal size={16} />
                    <span className="mi-label">{t('Open in editor')}</span>
                    <kbd>F2</kbd>
                  </button>
                  <button type="button" className="add-menu-item" disabled={!canMutateTarget} onClick={() => runOwned([item.id], () => setSketchTarget(item.id))}>
                    <IconSketch size={16} />
                    <span className="mi-label">{t('Sketch overlay')}</span>
                  </button>
                  <button type="button" className="add-menu-item" disabled={!canMutateTarget} onClick={() => runOwned([item.id], () => setCropTarget(item.id))}>
                    <IconCrop size={16} />
                    <span className="mi-label">{t('Crop')}</span>
                  </button>
                </>
              )}
              {item.kind === 'video' && (
                <>
                  <button type="button" className="add-menu-item" disabled={!canMutateTarget} onClick={() => runOwned([item.id], () => setTimelineTarget(item.id))}>
                    <IconTimeline size={16} />
                    <span className="mi-label">{t('Clip editing')}</span>
                    <kbd>T</kbd>
                  </button>
                  <button type="button" className="add-menu-item" disabled={!canMutateTarget} onClick={() => runOwned([item.id], () => extractAudioFromItem(store, item.id))}>
                    <IconSound size={16} />
                    <span className="mi-label">{t('Separate audio')}</span>
                  </button>
                </>
              )}
              {(item.kind === 'image' || item.kind === 'video') && (
                /* исходник назначается тем, что с него начинают: щёлкнул
                   правой по той картинке, от которой пляшешь; если выделено 2+
                   медиа — открываем сравнение сразу */
                <button type="button"
                  className="add-menu-item"
                  onClick={() => run(() => {
                    const visuals = store.getSelectedItems().filter(
                      (entry) => (entry.kind === 'image' || entry.kind === 'video') && Boolean(entry.src),
                    )
                    if (visuals.length >= 2 && visuals.some((entry) => entry.id === item.id) && item.src) {
                      openCompareViewer(
                        item.id,
                        visuals.filter((entry) => entry.id !== item.id).map((entry) => entry.id),
                      )
                    } else {
                      startComparePicking(item.id)
                    }
                  })}
                >
                  <IconCompare size={16} />
                  <span className="mi-label">{t('Compare with…')}</span>
                  <kbd>Q</kbd>
                </button>
              )}
              {(item.kind === 'image' || item.kind === 'video' || item.kind === 'audio') && item.src && (
                <>
                  <button type="button" className="add-menu-item" onClick={() => run(download)}>
                    <IconDownload size={16} />
                    <span className="mi-label">{item.kind === 'audio' ? t('Download audio') : t('Download')}</span>
                  </button>
                  <button type="button"
                    className="add-menu-item"
                    onClick={() =>
                      run(() => api.revealFile(item.src!).catch((err) => showErrorToast(err.message || t('Error'))))
                    }
                  >
                    <IconOpenExternal size={16} />
                    <span className="mi-label">{t('Show in folder')}</span>
                  </button>
                </>
              )}
            </>
          )}
          {hasMultiSelection && hasExportableSelection && (
            <button type="button" className="add-menu-item" onClick={() => run(() => void downloadSelectionZip())}>
              <IconDownload size={16} />
              <span className="mi-label">{t('Download selection (ZIP)')}</span>
            </button>
          )}
          {hasMarkedSelection && (
            <button type="button"
              className="add-menu-item"
              disabled={!canMutateSelection}
              onClick={() => runOwned([...store.getSelectedIds()], () => store.setMarks([...store.getSelectedIds()], undefined))}
            >
              <IconClose size={16} />
              <span className="mi-label">{t('Remove label')}</span>
            </button>
          )}
          {/* Заглушка генерации — не объект: слои её не двигают, а «Удалить»
              для идущей ничего не делает. Показываем то, что действительно
              применимо, вместо трёх молчаливых пунктов. */}
          {item ? (
            <>
              <div className="add-menu-divider" />
              {/* до этого в архив можно было попасть ТОЛЬКО перетаскиванием на
                  плитку — жест, о котором нельзя догадаться (F-16) */}
              {hasArchivableSelection && (
                <button type="button" className="add-menu-item" disabled={!canMutateSelection} onClick={() => runOwned(archiveTargets(store, item.id), () => { archiveSelection(store, archiveTargets(store, item.id)) })}>
                  <IconArchive size={16} />
                  <span className="mi-label">{t('To Archive')}</span>
                  <kbd>Shift+Del</kbd>
                </button>
              )}
               <button type="button" className="add-menu-item" disabled={!canMutateSelection} onClick={() => runOwned([...store.getSelectedIds()], () => store.bringToFront([...store.getSelectedIds()]))}>
                <IconToFront size={16} />
                <span className="mi-label">{t('Bring to front')}</span>
              </button>
               <button type="button" className="add-menu-item" disabled={!canMutateSelection} onClick={() => runOwned([...store.getSelectedIds()], () => store.sendToBack([...store.getSelectedIds()]))}>
                <IconToBack size={16} />
                <span className="mi-label">{t('Send to back')}</span>
              </button>
              <div className="add-menu-divider" />
               <button type="button" className="add-menu-item danger" disabled={!canMutateSelection} onClick={() => runOwned([...store.getSelectedIds()], () => store.removeSelected())}>
                <IconTrash size={16} />
                <span className="mi-label">{t('Delete')}</span>
                <kbd>Del</kbd>
              </button>
            </>
          ) : pending?.status === 'loading' ? (
            <button type="button"
              className="add-menu-item danger"
              disabled={!pending.jobId || !canMutateTarget}
              onClick={() => run(() => {
                if (!pending.jobId) return
                if (pending.taskType === 'media-import') requestMediaImportCancel(pending.jobId)
                else void cancelGeneration(pending.jobId).catch(() => {})
              })}
            >
              <IconStop size={16} />
              <span className="mi-label">{pending.taskType === 'media-import' ? t('Stop download') : t('Stop generation')}</span>
            </button>
          ) : (
             <button type="button" className="add-menu-item danger" disabled={!canMutateTarget} onClick={() => runOwned([...store.getSelectedIds()], () => store.removeSelected())}>
              <IconTrash size={16} />
              <span className="mi-label">{t('Remove card')}</span>
              <kbd>Del</kbd>
            </button>
          )}
        </>
      ) : (
        <>
          <button type="button" className="add-menu-item" onClick={() => run(() => onAdd('image', menu.world))}>
            <IconImage size={16} />
            <span className="mi-label">{t('Add image')}</span>
          </button>
          <button type="button" className="add-menu-item" onClick={() => run(() => onAdd('video', menu.world))}>
            <IconVideo size={16} />
            <span className="mi-label">{t('Add video')}</span>
          </button>
          <button type="button" className="add-menu-item" onClick={() => run(() => onAdd('text', menu.world))}>
            <IconText size={16} />
            <span className="mi-label">{t('Add text')}</span>
          </button>
          <div className="add-menu-divider" />
          <button type="button" className="add-menu-item" disabled={!hasClipboard()} onClick={() => run(() => paste(store, menu.world, viewport))}>
            <IconPaste size={16} />
            <span className="mi-label">{t('Paste')}</span>
            <kbd>Ctrl+V</kbd>
          </button>
          <button type="button" className="add-menu-item" onClick={() => run(() => store.selectAll())}>
            <IconSelectAll size={16} />
            <span className="mi-label">{t('Select all')}</span>
            <kbd>Ctrl+A</kbd>
          </button>
          <button type="button" className="add-menu-item" onClick={() => run(() => zoomToFit(store, viewport))}>
            <IconFit size={16} />
            <span className="mi-label">{t('Show all')}</span>
            <kbd>Shift+1</kbd>
          </button>
        </>
      )}
    </div>
  )
}
