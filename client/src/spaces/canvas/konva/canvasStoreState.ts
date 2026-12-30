import type { CanvasMutation } from './canvasMutations'
import type { MediaImportTask } from '../mediaImportTypes'
import type {
  ArchivedItem,
  CanvasCamera,
  CanvasItem,
  Placeholder,
  PinnedAsset,
} from './types'

export interface GenerationResultLookup {
  canvasIds: string[]
  archivedIds: string[]
  pendingJobIds: string[]
  missingJobIds: string[]
}

export interface ResolveJobOptions {
  /** Номер той же работы у сервера команды — чтобы узнать объект, поставленный им. */
  cloudJobId?: string
  /**
   * Промпт и модель объекта, которому НЕ нашлось карточки: у карточки они
   * свои, а без неё — что скажет вызывающий. ⚠️ Прежде здесь всегда стояло
   * «Макрос: <имя>», и результат обычной генерации по двойному клику клал в
   * строку промпта слово «Макрос» (жалоба 30.09.2026). Макрос теперь говорит
   * это о себе сам.
   */
  prompt?: string
  modelId?: string
}

export interface CanvasMutationState {
  items: CanvasItem[]
  archive: ArchivedItem[]
  assets: PinnedAsset[]
  pending: Placeholder[]
  handledGenerationLaunchIds: string[]
}

export interface ArrangePreviewState {
  ids: string[]
  /** Geometry captured before the first preview change. */
  source: CanvasItem[]
  pendingHeights: Map<string, number>
  positions: Map<string, { x: number; y: number }>
  /** A peer changed this object's position while the session was open. */
  conflictedIds: Set<string>
}

export function sameIdList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/** Ход скачивания по ссылке, который живёт только на своём экране (пункт 3.8). */
export const LOCAL_PROGRESS_KEYS = new Set(['downloadedBytes', 'totalBytes', 'percent'])

export interface CanvasStoreInternals {
  items: CanvasItem[]
  archive: ArchivedItem[]
  assets: PinnedAsset[]
  pending: Placeholder[]
  selected: Set<string>
  readonly freshIds: Set<string>
  readonly audioDetailsRequested: Set<string>
  handledGenerationLaunchIds: string[]
  lastRect: { x: number; y: number; w: number; h: number } | null
  arrangePreview: ArrangePreviewState | null
  readonly camera: CanvasCamera
  readonly container: { w: number; h: number }
  readonly taskChangeLocks: number

  getItem(id: string): CanvasItem | undefined
  getSelectableItems(): Array<CanvasItem | Placeholder>
  getViewportCenter(): { x: number; y: number }
  bbox(ids: string[]): { x: number; y: number; w: number; h: number } | null
  ensureVisible(r: { x: number; y: number; w: number; h: number }): void
  ensureGenerationBoundsVisible(r: { x: number; y: number; w: number; h: number }): void
  centerOn(wx: number, wy: number): void
  canMutateItems(ids: readonly string[]): boolean
  capture(pendingIds?: readonly string[]): void
  notifyContent(documentChanged?: boolean): void
  commitMutation(mutation: CanvasMutation, inverse: CanvasMutation | null, recordUndo?: boolean): void
  collectMutations(work: () => void): void
  commitMutationBatch(batch: ReadonlyArray<{ mutation: CanvasMutation; inverse: CanvasMutation | null }>): void
  mutationState(): CanvasMutationState
  commitMutationStateDiff(before: CanvasMutationState): void
  addItem(
    item: Omit<CanvasItem, 'id'> & { id?: string },
    opts?: { select?: boolean; fresh?: boolean; captureHistory?: boolean },
  ): string
  updateItem(id: string, patch: Partial<CanvasItem>, captureHistory?: boolean): void
  setSelection(ids: string[]): void
  completePendingResult(
    pendingId: string,
    jobId: string | undefined,
    item: CanvasItem,
    options: { notify: boolean; publish: boolean; fresh: boolean },
  ): boolean
  attachAudioDetails(itemId: string, src: string): Promise<void>
  failPendingById(id: string, error: string): boolean
  updatePending(id: string, patch: Partial<Placeholder>, options?: { system?: boolean }): void
  updateMediaImportProgress(task: MediaImportTask): void
  placeMedia(
    media: {
      kind: 'image' | 'video' | 'audio'
      src: string
      assetId?: string
      assetRevision?: number
      assetChecksum?: string
      mime: string
      name: string
      naturalW: number
      naturalH: number
      prompt?: string
      modelId?: string
      duration?: number
      peaks?: number[]
      externalEditSessionId?: string
      sourceJobId?: string
    },
    at?: { x: number; y: number },
  ): string
  placeText(text: string, at?: { x: number; y: number }, sourceJobId?: string): string
  addImportedRect(
    file: {
      kind: 'image' | 'video' | 'audio'
      src: string
      mime: string
      name: string
      naturalW: number
      naturalH: number
      duration?: number
      assetId?: string
      assetRevision?: number
      assetChecksum?: string
    },
    rect: { x: number; y: number; w: number; h: number },
    select?: boolean,
  ): string
  noteArrangeRemoteConflict(mutation: CanvasMutation): void
}
