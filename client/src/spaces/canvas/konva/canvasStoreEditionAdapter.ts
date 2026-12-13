import type { JobResult } from '../../../types'
import type { CanvasItem } from './types'

export type BoardCollaborationPort = {
  subscribe(listener: () => void): () => void
  getSnapshot(): { locks: Array<{ objectId: string }> }
  requestSelection(ids: readonly string[]): Promise<boolean>
  canMutate(ids: readonly string[]): boolean
  looksMutable?(ids: readonly string[]): boolean
  withSelection(ids: readonly string[], work: () => void | Promise<void>): Promise<boolean>
  setPreview(items: readonly unknown[] | null): void
  setCursor(point: { x: number; y: number } | null): void
  setVisible?(visible: boolean): void
  heldObjectIds?(): ReadonlySet<string>
}

export function editionFastGeneratedImageSize(
  _result: JobResult,
  _opts: { isVideo: boolean; isAudio: boolean; hasPending: boolean },
): { width: number; height: number } | null {
  return null
}

export function editionVerifyGeneratedImageSize(_params: {
  url: string
  natW: number
  natH: number
  pendingId: string
  sourceJobId: string | undefined
  completedItem: CanvasItem
  findCurrent: () => CanvasItem | undefined
  onCorrected: (patch: Partial<CanvasItem>) => void
}): void {}
