import { useCallback } from 'react'
import { api } from '../api'
import type { CanvasStore } from '../spaces/canvas/konva/canvasStore'
import type { CanvasItem, PinnedAsset } from '../spaces/canvas/konva/types'
import {
  CloudExportConfirmationError,
  CloudExportNotReadyError,
  downloadItems,
  downloadMarkedAsZip,
  type CloudExportContext,
} from '../spaces/canvas/konva/zipExport'
import { runWithBoardLease } from '../spaces/canvas/konva/boardLeaseActions'
import { useCatalogModels } from '../spaces/canvas/genOptions'
import { assetToRef } from '../spaces/canvas/konva/assetRef'
import { requestAddPromptAsset } from '../spaces/canvas/promptAssetBus'
import { notify } from '../spaces/canvas/notifications'
import { setTimelineTarget } from '../spaces/canvas/timeline/timelineBus'
import { viewportBounds } from './boardGestures'
import { actionNeedsMutationLease, type InspectorAction } from './inspectorModel'
import type { TabletEditor } from './TabletOverlays'
import { tabletSystemMessage } from './tabletSystemMessage'
import { useLocale, useT } from '../i18n/context.js'
import { PLURAL_UNITS, pluralWord } from '../i18n/plural.js'
import type { ProjectRef } from '../types'
import { buildBoardItemLink } from '../projects/itemLink'
import { copyText } from '../ui/ids'

export function boardExportItems(items: CanvasItem[]): CanvasItem[] {
  return items.filter((item) => item.kind !== 'link' && item.kind !== 'ink')
}

// Что делают кнопки инспектора и меню объекта.
//
// Отдельным модулем, потому что кнопок два набора (инспектор справа и меню по
// долгому нажатию), а действие за ними ОДНО. Разложить его по обоим экранам
// значит однажды починить только в одном.

export function useBoardActions({
  store,
  projectId,
  projectRef,
  cloudExport,
  viewport,
  setEditor,
  setBusyNote,
  onUndo,
}: {
  store: CanvasStore
  projectId: string
  projectRef?: ProjectRef
  cloudExport?: CloudExportContext
  viewport(): { w: number; h: number }
  setEditor(editor: TabletEditor): void
  setBusyNote(note: string | null): void
  onUndo(): void
}) {
  const t = useT()
  const locale = useLocale()
  const { models } = useCatalogModels()

  const modelNameOf = useCallback(
    (item: CanvasItem) => models.find((model) => model.id === item.modelId)?.name,
    [models],
  )

  const centerOfView = useCallback(() => {
    const bounds = viewportBounds(store.getCamera(), viewport(), 0)
    return { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 }
  }, [store, viewport])

  const addTextInView = useCallback(() => {
    const id = store.placeText('', centerOfView())
    store.setSelection([id])
    setEditor({ kind: 'text', itemId: id })
  }, [store, centerOfView, setEditor])

  const useAssetAsReference = useCallback((asset: PinnedAsset) => {
    // Ассет уходит референсом в промпт — ровно как нажатие по слоту на
    // компьютере. Полка для того и нужна: держать под рукой то, из чего
    // генерируешь, не выискивая это на доске.
    requestAddPromptAsset(assetToRef(asset))
  }, [])

  const exportMarked = useCallback(async (boardName: string) => {
    setBusyNote(t('Building archive…'))
    try {
      const result = await downloadMarkedAsZip(store.getItems(), projectRef ?? { source: 'local', id: projectId }, undefined, cloudExport)
      setBusyNote(null)
      if (result.ok === 0) {
        notify({ kind: 'error', message: t('Could not build archive') })
        return
      }
      notify({
        kind: 'success',
        message: t('In archive {0} {1}  of {2}', {
          0: result.ok,
          1: pluralWord(locale, result.ok, PLURAL_UNITS.file),
          2: boardName,
        }),
      })
    } catch (error) {
      setBusyNote(null)
      notify({
        kind: 'error',
        message: error instanceof CloudExportNotReadyError
          ? t(error.message)
          : error instanceof CloudExportConfirmationError
            ? t(error.message)
            : tabletSystemMessage(error, t('Could not build archive')),
      })
    }
  }, [store, projectId, projectRef, cloudExport, setBusyNote, t])

  const exportBoard = useCallback(async (boardName: string, selectedOnly = false) => {
    const items = boardExportItems(store.getItems().filter((item) => !selectedOnly || store.getSelectedIds().has(item.id)))
    if (items.length === 0) {
      notify({ kind: 'info', message: t('There is nothing to export on the board yet') })
      return
    }
    setBusyNote(t('Collecting files…'))
    try {
      const result = await downloadItems(items)
      if (result.cancelled) return
      if (result.failed > 0) {
        notify({ kind: 'error', message: t('Could not download: {0}', { 0: result.failed }) })
      } else {
        notify({ kind: 'success', message: t('Export “{0}” ready', { 0: boardName }) })
      }
    } catch (error) {
      notify({ kind: 'error', message: tabletSystemMessage(error, t('Could not export board')) })
    } finally {
      setBusyNote(null)
    }
  }, [store, setBusyNote, t])

  const run = useCallback((action: InspectorAction, items: CanvasItem[]) => {
    const ids = items.map((item) => item.id)
    const first = items[0]
    if (!first) return
    if (actionNeedsMutationLease(action) && !store.canMutateItems(ids)) {
      notify({ kind: 'info', message: t('Another participant is editing this object') })
      return
    }

    switch (action) {
      case 'sketch':
        setEditor({ kind: 'sketch', itemId: first.id })
        return
      case 'crop':
        setEditor({ kind: 'crop', itemId: first.id })
        return
      case 'clip':
        // ⚠️ Цель ставим ЗДЕСЬ, в обработчике, а не внутри режима. Сеанс
        // таймлайна читает её при первом рендере и дальше только слушает
        // изменения — установка после монтирования приходила в пустоту, и
        // режим молча не открывался (поймано прогоном 26.08.2026).
        setTimelineTarget(first.id)
        setEditor({ kind: 'clip', itemId: first.id })
        return
      case 'compare':
        setEditor({ kind: 'compare', baseId: first.id, candidateIds: items.slice(1).map((item) => item.id) })
        return
      case 'edit-text':
        setEditor({ kind: 'text', itemId: first.id })
        return
      case 'extract-audio':
        setTimelineTarget(first.id)
        setEditor({ kind: 'clip', itemId: first.id, tool: 'audio' })
        return
      case 'duplicate':
        store.setSelection(ids)
        store.duplicateSelected()
        return
      case 'pin': {
        if (first.kind === 'ink' || first.kind === 'link') return
        const slot = nextFreeSlot(store)
        store.pinAsset({
          slot,
          kind: first.kind === 'video' ? 'video' : first.kind === 'audio' ? 'audio' : first.kind === 'text' ? 'text' : 'image',
          src: first.src,
          assetId: first.assetId,
          mime: first.mime,
          text: first.text,
          name: first.name,
          width: first.naturalWidth,
          height: first.naturalHeight,
        })
        notify({ kind: 'success', message: t('Added to assets') })
        return
      }
      case 'front':
        runWithBoardLease(store, ids, () => store.bringToFront(ids))
        return
      case 'back':
        runWithBoardLease(store, ids, () => store.sendToBack(ids))
        return
      case 'download':
        setBusyNote(t('Preparing files…'))
        void downloadItems(items)
          .then((result) => {
            setBusyNote(null)
            if (result.failed > 0) {
              notify({ kind: 'error', message: t('Could not download: {0}', { 0: result.failed }) })
            }
          })
          .catch((error: unknown) => {
            setBusyNote(null)
            notify({ kind: 'error', message: tabletSystemMessage(error, t('Could not download')) })
          })
        return
      case 'copy-link': {
        if (projectRef?.source !== 'cloud' || typeof window === 'undefined') return
        const url = buildBoardItemLink(window.location.origin, projectId, first.id)
        if (!url) {
          notify({ kind: 'error', message: t('Could not copy link') })
          return
        }
        void copyText(url).then((ok) => {
          notify(ok
            ? { kind: 'success', message: t('Link copied') }
            : { kind: 'error', message: t('Could not copy link') })
        })
        return
      }
      case 'archive':
        // ⚠️ Об успехе сообщаем ТОЛЬКО после настоящей правки: без аренды стор
        // молча возвращался, а «В архив: 1 объект» уже было сказано.
        runWithBoardLease(store, ids, () => {
          const moved = store.archiveItems(ids)
          if (moved === 0) return
          notify({
            kind: 'success',
            message: t('Archive: {0} {1}', { 0: moved, 1: pluralWord(locale, moved, PLURAL_UNITS.object) }),
            action: { label: t('Undo'), run: onUndo },
          })
        })
        return
      case 'delete':
        runWithBoardLease(store, ids, () => {
          store.removeItems(ids)
          notify({
            kind: 'success',
            message: t('Deleted: {0} {1}', { 0: ids.length, 1: pluralWord(locale, ids.length, PLURAL_UNITS.object) }),
            action: { label: t('Undo'), run: onUndo },
          })
        })
        return
    }
  }, [store, projectId, projectRef, setEditor, setBusyNote, onUndo, t])

  return { run, addTextInView, useAssetAsReference, exportMarked, exportBoard, modelNameOf, api }
}

/** Первый свободный слот полки: занятый перезаписывать нельзя. */
function nextFreeSlot(store: CanvasStore): number {
  const taken = new Set(store.getAssets().map((asset) => asset.slot))
  for (let slot = 0; slot < 8; slot += 1) if (!taken.has(slot)) return slot
  // Полка заполнена — кладём в последний: это лучше, чем молча не сделать
  // ничего в ответ на нажатие.
  return 7
}
