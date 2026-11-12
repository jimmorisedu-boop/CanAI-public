import { boardItemIdentity } from '../../../../packages/project-context/board.js'
import type { BoardActionReference } from '../../../../packages/prompt-chat/actions.js'
import type { ProjectContextSource } from './promptChatTypes'
import { itemToRef, type SelectionRef } from './konva/selection'
import type { CanvasItem } from './konva/types'

export const BOARD_REFERENCE_CHANGED = 'Board reference changed or is unavailable. Ask Assistant to review the current board.'
type BoardLookup = { getItem(id: string): CanvasItem | undefined; getItems?(): readonly CanvasItem[] }
/** The response saw this file: it was attached to the question, or it is the board's own
 *  export in the project folder (`References/<assetId>-<hash>.png`). */
function sawAsset(assetId: string, sources: readonly ProjectContextSource[], frozenAssets: readonly string[]): boolean {
  if (frozenAssets.includes(assetId)) return true
  return sources.some(source => {
    if (source.scope !== 'folder') return false
    const name = source.title.split('/').at(-1) ?? ''
    return name.startsWith(`${assetId}-`) || name.startsWith(`${assetId}.`)
  })
}
/** No fetches or mutations. A response can nominate only what it was shown: its frozen
 *  board sources, or a file it saw. ⚠️ Models also name a card by its file number
 *  (`ast_…`) when the board list was not supplied; that file is matched to its card. */
export function resolveBoardReferences(references: readonly BoardActionReference[], sources: readonly ProjectContextSource[], store?: BoardLookup, frozenAssets: readonly string[] = []): SelectionRef[] {
  return references.map(ref => {
    const item = store?.getItem(ref.itemId) ?? store?.getItems?.().find(candidate => candidate.assetId === ref.itemId)
    const identity = item && boardItemIdentity(item)
    const receipts = item ? sources.filter(source => source.scope === 'board' && source.materialId === item.id) : []
    const vouched = receipts.length ? receipts.every(source => source.checksum === identity)
      : typeof item?.assetId === 'string' && sawAsset(item.assetId, sources, frozenAssets)
    if (!item || item.kind !== ref.kind || !identity || !vouched) throw new Error(BOARD_REFERENCE_CHANGED)
    const resolved = itemToRef(item) ?? (item.kind === 'audio' && item.src ? { shapeId: item.id, kind: 'audio' as const, label: item.name || 'audio', src: item.src, assetId: item.assetId, mime: item.mime } : null)
    if (!resolved) throw new Error(BOARD_REFERENCE_CHANGED)
    return resolved
  })
}
