import { useT } from '../../../i18n/context.js'
import { IconLLM } from '../../../ui/icons'
import { requestAssistantInvoke } from '../assistantInvokeBus'
import { openCompareViewer } from '../compare/compareBus'
import { getActiveStudioKitProject, pinStudioAsset } from '../studioKitStore'
import { showToast } from '../toastBus'
import { itemToRef, type SelectionRef } from './selection'
import type { CanvasItem } from './types'

export interface AssistantSelectionMenuProps {
  items: CanvasItem[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onBeforeAction?: () => void
}

/** Shared non-dialog "Ask Assistant" dropdown menu for both ItemToolbar and SelectionToolbar. */
export function AssistantSelectionMenu({
  items,
  open,
  onOpenChange,
  onBeforeAction,
}: AssistantSelectionMenuProps) {
  const t = useT()
  const selectionRefs = items
    .map((item) => itemToRef(item))
    .filter((ref): ref is SelectionRef => ref !== null)
    .slice(0, 8)
  const visualItems = items.filter(
    (item) => (item.kind === 'image' || item.kind === 'video') && Boolean(item.src),
  )
  const pinnableItems = items
    .filter((item) => ['image', 'video', 'audio', 'text'].includes(item.kind))
    .slice(0, 8)

  function invokeSelection(options: {
    text?: string
    assistantMode?: 'act' | 'plan'
    autoSend?: boolean
    focusComposer?: boolean
  }) {
    onBeforeAction?.()
    onOpenChange(false)
    requestAssistantInvoke({
      ...options,
      refs: selectionRefs,
    })
  }

  return (
    <div className="codex-selection-assistant-wrap">
      <button
        type="button"
        className={`konva-tool-btn codex-selection-ask-btn${open ? ' is-open' : ''}`}
        title={t('Ask Assistant')}
        aria-label={t('Ask Assistant')}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!items.length}
        onClick={() => onOpenChange(!open)}
      >
        <IconLLM size={16} />
      </button>
      {open && (
        <div className="codex-selection-menu" role="menu" aria-label={t('Assistant selection actions')}>
          <button type="button" role="menuitem" onClick={() => invokeSelection({ focusComposer: true })}>
            {t('Ask about selection…')}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => invokeSelection({
              text: t('Create a cohesive series matching @1 style and composition.'),
              assistantMode: 'act',
              focusComposer: true,
            })}
          >
            {t('Create series in this style')}
          </button>
          {visualItems.length >= 1 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => invokeSelection({
                text: t('Review these attached results against the brief: highlight strengths, list defects, and suggest fixes.'),
                assistantMode: 'act',
                autoSend: true,
              })}
            >
              {t('Check results against brief')}
            </button>
          )}
          {visualItems.length >= 2 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onBeforeAction?.()
                onOpenChange(false)
                openCompareViewer(
                  visualItems[0]!.id,
                  visualItems.slice(1).map((item) => item.id),
                )
              }}
            >
              {t('Compare variants')}
            </button>
          )}
          {visualItems.length >= 1 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => invokeSelection({
                text: t('Plan a video sequence using these frames as keyframes, with durations and model suggestions.'),
                assistantMode: 'plan',
                focusComposer: true,
              })}
            >
              {t('Plan video from frames')}
            </button>
          )}
          {pinnableItems.length >= 1 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetProject = getActiveStudioKitProject() ?? 'default'
                const aliases: string[] = []
                for (const entry of pinnableItems) {
                  const pinLabel = entry.name || entry.text?.slice(0, 24) || entry.kind
                  const next = pinStudioAsset(targetProject, {
                    itemId: entry.id,
                    kind: entry.kind as 'image' | 'video' | 'audio' | 'text',
                    label: pinLabel,
                    src: entry.src,
                  })
                  const added = next.find((row) => row.itemId === entry.id)
                  if (added) aliases.push(added.alias)
                }
                onOpenChange(false)
                if (aliases.length > 0) {
                  showToast(t('Pinned @{0} to Studio Kit', { 0: aliases.join(', @') }))
                }
              }}
            >
              {t('Pin to Studio Kit')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
