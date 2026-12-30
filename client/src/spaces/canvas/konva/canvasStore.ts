import type { JobResult } from '../../../types'
import type { GenerationLaunchBase, GenerationLaunchMeta } from '../generationLaunches'
import { uid } from './canvasLayout'
import { History, type CanvasSnapshot } from './history'
import { sanitizeArchive, toArchived, toCanvasItem } from './archive'
import type {
  ArchivedItem,
  CanvasCamera,
  CanvasDoc,
  CanvasInkData,
  CanvasItem,
  ItemKind,
  Placeholder,
  PinnedAsset,
  SketchStroke,
} from './types'
import { cloneInkData } from './inkPalette'
import { readingOrder } from './readingOrder'
import { EMPTY_DOC } from './types'
import { notify, showToast } from '../toastBus'
import { cancelGeneration, getGenerationTasks, type GenerationRetryDescriptor } from '../generationRegistry'
import { pendingRemoval } from './pendingRemoval'
import { forgetCardRetry } from './transientCardRetry'
import { requestMediaImportCancel } from '../mediaImportCancelBus'
import { itemAabb } from './geometry'
import { clampScale } from './cameraOps'
import {
  alignSelection as computeAlignment,
  arrangeSelection as computeArrangement,
  type SelectionAlignment,
} from './selectionGeometry'
import { reportOnboardingSuccess } from '../onboardingEvents'
import {
  assessSeries,
  fitSeriesCamera,
  type Rect,
} from './generationSeriesGeometry'
import type { GenerationSeriesEntry } from './generationSeriesRevealModel'
import { quantizeScale } from './cameraScale'
import type { MediaImportResult, MediaImportTask, MediaLinkPreview, MediaProvider } from '../mediaImportTypes'
import {
  patchWithInverse,
  type CanvasMutation,
  type CanvasMutationEnvelope,
  type CanvasMutationPort,
} from './canvasMutations'
import type { BoardCollaborationPort } from './canvasStoreEditionAdapter'
import {
  sameIdList,
  type ArrangePreviewState,
  type CanvasMutationState,
  type CanvasStoreInternals,
  type GenerationResultLookup,
  type ResolveJobOptions,
} from './canvasStoreState'
import { applyRemoteMutationImpl, emitMutationStateDiffImpl } from './canvasStoreMutations'
import {
  alignSelectionImpl,
  arrangeSelectionImpl,
  finalizeArrangePreviewImpl,
  updateArrangePreviewImpl,
} from './canvasStoreArrange'
import {
  applyLinkPreviewImpl,
  cancelMediaImportPendingImpl,
  completeMediaImportImpl,
  failLinkPreviewImpl,
  placeLinkImpl,
  reserveMediaImportImpl,
  updateMediaImportProgressImpl,
} from './canvasStoreMediaImport'
import {
  addPendingRowImpl,
  addTransientUploadPendingImpl,
  attachAudioDetailsImpl,
  completeLocalWorkImpl,
  completePendingResultImpl,
  dismissPendingByIdImpl,
  failPendingByIdImpl,
  failPendingByJobImpl,
  resolveJobImpl,
  restartPendingImpl,
  setPendingJobImpl,
  updatePendingImpl,
  updatePendingJobIdImpl,
} from './canvasStorePendingJobs'
import {
  addImportedAtImpl,
  addImportedRectImpl,
  autoFitTextImpl,
  nextPositionImpl,
  placeExternalEditImageImpl,
  placeImageNearImpl,
  placeMediaImpl,
  placeResultImpl,
  placeTextImpl,
  placeVideoPiecesImpl,
  updateImageItemImpl,
} from './canvasStorePlacement'

export type { GenerationResultLookup, ResolveJobOptions } from './canvasStoreState'

function persistableRetry(
  retry: GenerationRetryDescriptor | undefined,
): GenerationRetryDescriptor | undefined {
  if (!retry) return undefined
  const refsArePortable = retry.refs.every((ref) => (
    ref.kind === 'text' || Boolean(ref.src?.startsWith('/media/'))
  ))
  return refsArePortable ? retry : undefined
}

function normalizeHandledGenerationLaunchIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (let index = value.length - 1; index >= 0 && ids.length < 100; index--) {
    const id = value[index]
    if (typeof id !== 'string' || id.length === 0 || id.length > 100 || seen.has(id)) continue
    seen.add(id)
    ids.unshift(id)
  }
  return ids
}

/**
 * Копия объекта на новом месте. Что копия уносит с собой, решается здесь —
 * одно правило на вставку, дублирование и перенос с Alt. Сеанс правки во
 * внешнем редакторе остаётся у исходника: копию в Фотошопе никто не открывал.
 */
function cloneCanvasItem(item: CanvasItem): CanvasItem {
  return {
    ...item,
    ...(item.ink ? { ink: cloneInkData(item.ink) } : {}),
  }
}

function pastedCopy(item: CanvasItem, x: number, y: number): CanvasItem {
  const copy = {
    ...cloneCanvasItem(item),
    id: uid(),
    x,
    y,
  }
  delete copy.externalEditSessionId
  return copy
}

// Стор холста — императивный «редактор» вместо tldraw. Компоненты читают его
// через useSyncExternalStore (см. hooks.ts). Контент и камера — раздельные
// подписки: пан/зум не дёргает промпт-бар и т.п.
export class CanvasStore implements CanvasMutationPort {
  private items: CanvasItem[] = []
  private selected = new Set<string>()
  private camera: CanvasCamera = { x: 0, y: 0, scale: 1 }
  private savedCamera: CanvasCamera = { x: 0, y: 0, scale: 1 }
  private strokes: SketchStroke[] = []
  private strokeRedo: SketchStroke[] = []
  private assets: PinnedAsset[] = []
  private archive: ArchivedItem[] = []
  private pending: Placeholder[] = []
  private handledGenerationLaunchIds: string[] = []
  private history = new History()
  private taskChangeLocks = 0
  /** Brief gate while a flushed board participates in a combined commit. */
  lockTaskChanges(): () => void {
    this.taskChangeLocks++
    let released = false
    return () => { if (!released) { released = true; this.taskChangeLocks-- } }
  }
  /** Ephemeral arrange coordinates. They are rendered, but never serialized or published. */
  private arrangePreview: ArrangePreviewState | null = null

  private container = { w: 1200, h: 800 }
  private generationSafeViewport: Rect = { x: 0, y: 0, w: 1200, h: 800 }
  private hasExplicitGenerationSafeViewport = false
  private lastRect: { x: number; y: number; w: number; h: number } | null = null

  private guides: number[][] = [] // направляющие выравнивания (мировые [x1,y1,x2,y2])
  private guidesRafId: number | null = null
  private generationFocus: string[] = []
  private onboardingFocus: string[] = []
  private onboardingFocusTimer: number | null = null
  private itemFocus: { id: string; startedAt: number; durationMs: number } | null = null
  private itemFocusTimer: ReturnType<typeof setTimeout> | null = null

  private contentListeners = new Set<() => void>()
  private documentListeners = new Set<() => void>()
  private cameraListeners = new Set<() => void>()
  private viewportListeners = new Set<() => void>()
  private decorationScaleListeners = new Set<() => void>()
  private manualCameraListeners = new Set<() => void>()
  private guidesListeners = new Set<() => void>()
  private generationFocusListeners = new Set<() => void>()
  private onboardingFocusListeners = new Set<() => void>()
  private itemFocusListeners = new Set<() => void>()
  private mutationListeners = new Set<(event: CanvasMutationEnvelope) => void>()
  /** Куда складываются правки внутри collectMutations (null — отправлять сразу). */
  private mutationCollector: Array<{ mutation: CanvasMutation; inverse: CanvasMutation | null }> | null = null
  private collaboration: BoardCollaborationPort | null = null
  private collaborationUnsubscribe: (() => void) | null = null
  private collaborationListeners = new Set<() => void>()
  contentVersion = 0
  cameraVersion = 0
  private decorationScale = quantizeScale(this.camera.scale)
  manualCameraVersion = 0
  guidesVersion = 0
  generationFocusVersion = 0
  onboardingFocusVersion = 0
  itemFocusVersion = 0
  collaborationVersion = 0
  private readonly internals: CanvasStoreInternals = (() => {
    const store = this
    return {
      get items() { return store.items },
      set items(value) { store.items = value },
      get archive() { return store.archive },
      set archive(value) { store.archive = value },
      get assets() { return store.assets },
      set assets(value) { store.assets = value },
      get pending() { return store.pending },
      set pending(value) { store.pending = value },
      get selected() { return store.selected },
      set selected(value) { store.selected = value },
      get freshIds() { return store.freshIds },
      get audioDetailsRequested() { return store.audioDetailsRequested },
      get handledGenerationLaunchIds() { return store.handledGenerationLaunchIds },
      set handledGenerationLaunchIds(value) { store.handledGenerationLaunchIds = value },
      get lastRect() { return store.lastRect },
      set lastRect(value) { store.lastRect = value },
      get arrangePreview() { return store.arrangePreview },
      set arrangePreview(value) { store.arrangePreview = value },
      get camera() { return store.camera },
      get container() { return store.container },
      get taskChangeLocks() { return store.taskChangeLocks },
      getItem: (id) => this.getItem(id),
      getSelectableItems: () => this.getSelectableItems(),
      getViewportCenter: () => this.getViewportCenter(),
      bbox: (ids) => this.bbox(ids),
      ensureVisible: (r) => this.ensureVisible(r),
      ensureGenerationBoundsVisible: (r) => this.ensureGenerationBoundsVisible(r),
      centerOn: (wx, wy) => this.centerOn(wx, wy),
      canMutateItems: (ids) => this.canMutateItems(ids),
      capture: (pendingIds) => this.capture(pendingIds),
      notifyContent: (documentChanged) => this.notifyContent(documentChanged),
      commitMutation: (mutation, inverse, recordUndo) => this.commitMutation(mutation, inverse, recordUndo),
      collectMutations: (work) => this.collectMutations(work),
      commitMutationBatch: (batch) => this.commitMutationBatch(batch),
      mutationState: () => this.mutationState(),
      commitMutationStateDiff: (before) => this.commitMutationStateDiff(before),
      addItem: (item, opts) => this.addItem(item, opts),
      updateItem: (id, patch, captureHistory) => this.updateItem(id, patch, captureHistory),
      setSelection: (ids) => this.setSelection(ids),
      completePendingResult: (pendingId, jobId, item, options) => this.completePendingResult(pendingId, jobId, item, options),
      attachAudioDetails: (itemId, src) => this.attachAudioDetails(itemId, src),
      failPendingById: (id, error) => this.failPendingById(id, error),
      updatePending: (id, patch, options) => this.updatePending(id, patch, options),
      updateMediaImportProgress: (task) => this.updateMediaImportProgress(task),
      placeMedia: (media, at) => this.placeMedia(media, at),
      placeText: (text, at, sourceJobId) => this.placeText(text, at, sourceJobId),
      addImportedRect: (file, rect, select) => this.addImportedRect(file, rect, select),
      noteArrangeRemoteConflict: (mutation) => this.noteArrangeRemoteConflict(mutation),
    }
  })()

  // ── подписки ────────────────────────────────────────────
  subscribeContent = (l: () => void): (() => void) => {
    this.contentListeners.add(l)
    return () => this.contentListeners.delete(l)
  }
  subscribeDocument = (l: () => void): (() => void) => {
    this.documentListeners.add(l)
    return () => this.documentListeners.delete(l)
  }
  subscribeCamera = (l: () => void): (() => void) => {
    this.cameraListeners.add(l)
    return () => this.cameraListeners.delete(l)
  }
  subscribeViewport = (l: () => void): (() => void) => {
    this.viewportListeners.add(l)
    return () => this.viewportListeners.delete(l)
  }
  subscribeDecorationScale = (l: () => void): (() => void) => {
    this.decorationScaleListeners.add(l)
    return () => this.decorationScaleListeners.delete(l)
  }
  subscribeManualCamera = (l: () => void): (() => void) => {
    this.manualCameraListeners.add(l)
    return () => this.manualCameraListeners.delete(l)
  }
  subscribeGuides = (l: () => void): (() => void) => {
    this.guidesListeners.add(l)
    return () => this.guidesListeners.delete(l)
  }
  subscribeGenerationFocus = (l: () => void): (() => void) => {
    this.generationFocusListeners.add(l)
    return () => this.generationFocusListeners.delete(l)
  }
  subscribeOnboardingFocus = (l: () => void): (() => void) => {
    this.onboardingFocusListeners.add(l)
    return () => this.onboardingFocusListeners.delete(l)
  }
  subscribeItemFocus = (l: () => void): (() => void) => {
    this.itemFocusListeners.add(l)
    return () => this.itemFocusListeners.delete(l)
  }
  subscribeMutations = (listener: (event: CanvasMutationEnvelope) => void): (() => void) => {
    this.mutationListeners.add(listener)
    return () => this.mutationListeners.delete(listener)
  }
  subscribeCollaboration = (listener: () => void): (() => void) => {
    this.collaborationListeners.add(listener)
    return () => this.collaborationListeners.delete(listener)
  }
  getContentVersion = (): number => this.contentVersion
  getCameraVersion = (): number => this.cameraVersion
  getDecorationScale = (): number => this.decorationScale
  getManualCameraVersion = (): number => this.manualCameraVersion
  getGuidesVersion = (): number => this.guidesVersion
  getGenerationFocusVersion = (): number => this.generationFocusVersion
  getOnboardingFocusVersion = (): number => this.onboardingFocusVersion
  getItemFocusVersion = (): number => this.itemFocusVersion
  getCollaborationVersion = (): number => this.collaborationVersion

  setCollaboration(port: BoardCollaborationPort | null): void {
    this.collaborationUnsubscribe?.()
    this.collaborationUnsubscribe = null
    this.collaboration = port
    if (port) {
      this.collaborationUnsubscribe = port.subscribe(() => {
        this.collaborationVersion++
        this.collaborationListeners.forEach((listener) => listener())
      })
      // A selection may have been made while the board was still local/loading.
      // Reconcile it only after the controller is attached; the local selection
      // remains a view/reference focus until the server confirms ownership.
      if (this.selected.size > 0) void port.requestSelection([...this.selected])
    }
    this.collaborationVersion++
    this.collaborationListeners.forEach((listener) => listener())
  }

  getCollaboration = (): BoardCollaborationPort | null => this.collaboration

  canMutateItems(ids: readonly string[]): boolean {
    if (this.taskChangeLocks > 0) return false
    const unique = [...new Set(ids)].filter(Boolean)
    return unique.length === 0 || !this.collaboration || this.collaboration.canMutate(unique)
  }

  /** Показывать ли объект выделенным. Это вид, а не право — см. looksMutable. */
  looksEditable(ids: readonly string[]): boolean {
    const unique = [...new Set(ids)].filter(Boolean)
    if (unique.length === 0 || !this.collaboration) return true
    return this.collaboration.looksMutable?.(unique) ?? this.collaboration.canMutate(unique)
  }

  async withSelection(
    ids: readonly string[],
    work: () => void | Promise<void>,
  ): Promise<boolean> {
    if (!this.collaboration) {
      await work()
      return true
    }
    return this.collaboration.withSelection(ids, work)
  }

  private notifyContent(documentChanged = true): void {
    this.contentVersion++
    this.contentListeners.forEach((l) => l())
    if (documentChanged) this.documentListeners.forEach((l) => l())
  }
  private notifyViewport(): void {
    this.viewportListeners.forEach((l) => l())
  }
  private notifyCamera(): void {
    this.cameraVersion++
    this.cameraListeners.forEach((l) => l())
    this.notifyViewport()
    const decorationScale = quantizeScale(this.camera.scale)
    if (decorationScale !== this.decorationScale) {
      this.decorationScale = decorationScale
      this.decorationScaleListeners.forEach((l) => l())
    }
  }
  noteManualCameraInteraction(): void {
    this.manualCameraVersion++
    this.manualCameraListeners.forEach((l) => l())
  }
  private notifyGuides(): void {
    this.guidesVersion++
    this.guidesListeners.forEach((l) => l())
  }
  private notifyGenerationFocus(): void {
    this.generationFocusVersion++
    this.generationFocusListeners.forEach((l) => l())
  }
  private notifyOnboardingFocus(): void {
    this.onboardingFocusVersion++
    this.onboardingFocusListeners.forEach((l) => l())
  }
  private notifyItemFocus(): void {
    this.itemFocusVersion++
    this.itemFocusListeners.forEach((l) => l())
  }

  private commitMutation(mutation: CanvasMutation, inverse: CanvasMutation | null, recordUndo = true): void {
    if (this.mutationCollector && recordUndo) {
      this.mutationCollector.push({ mutation, inverse })
      return
    }
    const event: CanvasMutationEnvelope = {
      origin: 'local', mutation, inverse,
      ...(recordUndo ? {} : { recordUndo: false }),
    }
    this.mutationListeners.forEach((listener) => listener(event))
  }

  /**
   * Всё, что правит `work`, уходит ОДНОЙ пачкой: одна правка на сервер команды
   * и один шаг отмены.
   *
   * ⚠️ Раньше групповое удаление, вставка, дублирование и метки отдавали по
   * правке на объект: на сетевой доске удаление 300 объектов было 301
   * сообщением и 300 шагами Ctrl+Z (находка С-3 аудита 24.09.2026) — хотя
   * групповой перенос давно уходил пачкой.
   */
  private collectMutations(work: () => void): void {
    const outer = this.mutationCollector
    const collected: Array<{ mutation: CanvasMutation; inverse: CanvasMutation | null }> = []
    this.mutationCollector = collected
    try {
      work()
    } finally {
      this.mutationCollector = outer
    }
    if (outer) outer.push(...collected)
    else this.commitMutationBatch(collected)
  }

  private commitMutationBatch(batch: ReadonlyArray<{
    mutation: CanvasMutation
    inverse: CanvasMutation | null
  }>): void {
    if (this.mutationCollector) {
      this.mutationCollector.push(...batch)
      return
    }
    if (batch.length === 0) return
    if (batch.length === 1) {
      this.commitMutation(batch[0]!.mutation, batch[0]!.inverse)
      return
    }
    const first = batch[0]!
    const event: CanvasMutationEnvelope = {
      origin: 'local', mutation: first.mutation, inverse: first.inverse, batch,
    }
    this.mutationListeners.forEach((listener) => listener(event))
  }

  private mutationState(): CanvasMutationState {
    return {
      items: [...this.items],
      archive: [...this.archive],
      assets: [...this.assets],
      pending: this.pending.filter((pending) => !pending.transient),
      handledGenerationLaunchIds: [...this.handledGenerationLaunchIds],
    }
  }

  /** Разница «до/после» одной правки стора — одной пачкой (см. collectMutations). */
  private commitMutationStateDiff(before: CanvasMutationState): void {
    this.collectMutations(() => this.emitMutationStateDiff(before))
  }

  private emitMutationStateDiff(before: CanvasMutationState): void {
    emitMutationStateDiffImpl(this.internals, before)
  }

  private applyRemoteMutation(mutation: CanvasMutation): void {
    applyRemoteMutationImpl(this.internals, mutation)
  }

  applyRemote(mutation: CanvasMutation): void {
    this.applyRemoteMutation(mutation)
    this.notifyContent()
  }

  applyRemoteBatch(mutations: readonly CanvasMutation[]): void {
    if (mutations.length === 0) return
    for (const mutation of mutations) this.applyRemoteMutation(mutation)
    this.notifyContent()
  }

  // ── чтение ──────────────────────────────────────────────
  getItems = (): CanvasItem[] => this.items
  /**
   * Items with an active arrange preview applied to their render coordinates.
   * The underlying `items` array remains durable until the panel is closed.
   */
  getRenderableItems = (): CanvasItem[] => {
    const preview = this.arrangePreview
    if (!preview) return this.items
    let changed = false
    const renderable = this.items.map((item) => {
      const position = this.arrangeRenderPosition(item)
      if (!position || preview.conflictedIds.has(item.id)) return item
      if (item.x === position.x && item.y === position.y) return item
      changed = true
      return { ...item, ...position }
    })
    return changed ? renderable : this.items
  }
  private arrangeRenderPosition(item: CanvasItem): { x: number; y: number } | undefined {
    const preview = this.arrangePreview
    const position = preview?.positions.get(item.id)
    if (!position || preview?.conflictedIds.has(item.id)) return undefined
    const height = preview?.pendingHeights.get(item.id)
    return height === undefined ? position : { x: position.x, y: position.y + height - item.h }
  }
  getRenderablePending = (): Placeholder[] => {
    if (!this.arrangePreview) return this.pending
    return this.pending.map(item => {
      const position = this.arrangeRenderPosition(item)
      return position ? { ...item, ...position } : item
    })
  }
  getRenderableSelectedEntries = (): CanvasItem[] => {
    const byId = new Map<string, CanvasItem>([...this.getRenderableItems(), ...this.getRenderablePending()].map(item => [item.id, item]))
    return [...this.selected].flatMap(id => { const item = byId.get(id); return item ? [item] : [] })
  }
  getSelectableItems = (): Array<CanvasItem | Placeholder> => [...this.items, ...this.pending]
  getItem = (id: string): CanvasItem | undefined => this.items.find((i) => i.id === id)
  getSelectedIds = (): Set<string> => this.selected
  getSelection = (): string[] => [...this.selected]
  getSelectedItems = (): CanvasItem[] => Array.from(this.selected).map((id) => this.getItem(id)).filter((i): i is CanvasItem => !!i)
  getRenderableSelectedItems = (): CanvasItem[] => {
    const byId = new Map(this.getRenderableItems().map((item) => [item.id, item]))
    return Array.from(this.selected).map((id) => byId.get(id)).filter((i): i is CanvasItem => !!i)
  }
  getCamera = (): CanvasCamera => this.camera
  getContainerSize = (): { w: number; h: number } => ({ ...this.container })
  getGenerationFocus = (): string[] => this.generationFocus
  getOnboardingFocus = (): string[] => this.onboardingFocus
  getItemFocus = (): { id: string; startedAt: number; durationMs: number } | null => this.itemFocus
  getStrokes = (): SketchStroke[] => this.strokes
  getHandledGenerationLaunchIds = (): string[] => [...this.handledGenerationLaunchIds]
  getGenerationSeriesEntries(launchId: string): GenerationSeriesEntry[] {
    const itemEntries: GenerationSeriesEntry[] = this.items
      .filter((item) => item.sourceLaunch?.launchId === launchId)
      .map((item) => ({
        id: item.id,
        jobId: item.sourceJobId,
        phase: 'item',
        bounds: itemAabb(item),
      }))
    const pendingEntries: GenerationSeriesEntry[] = this.pending
      .filter((item) => item.launch?.launchId === launchId)
      .map((item) => ({
        id: item.id,
        jobId: item.jobId,
        phase: 'pending',
        pendingStatus: item.status,
        bounds: { x: item.x, y: item.y, w: item.w, h: item.h },
      }))
    return [...itemEntries, ...pendingEntries]
  }
  getGenerationSeriesTargetCamera(launchId: string): CanvasCamera | null {
    const entries = this.getGenerationSeriesEntries(launchId)
    if (entries.length === 0 || entries.some(({ bounds }) => (
      ![bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite)
      || bounds.w <= 0
      || bounds.h <= 0
    ))) return null

    const assessment = assessSeries(entries, this.camera, this.generationSafeViewport)
    if (!assessment) return null
    return fitSeriesCamera(this.camera, assessment.bounds, this.generationSafeViewport)
  }
  hasHandledGenerationLaunch(launchId: string): boolean {
    return this.handledGenerationLaunchIds.includes(launchId)
  }
  markGenerationLaunchHandled(launchId: string): boolean {
    if (!launchId || launchId.length > 100 || this.hasHandledGenerationLaunch(launchId)) return false
    const previous = [...this.handledGenerationLaunchIds]
    this.handledGenerationLaunchIds = [...this.handledGenerationLaunchIds, launchId].slice(-100)
    this.notifyContent()
    this.commitMutation(
      {
        type: 'board.patch', objectId: 'board',
        payload: { values: { handledGenerationLaunchIds: [...this.handledGenerationLaunchIds] }, unset: [] },
      },
      {
        type: 'board.patch', objectId: 'board',
        payload: { values: { handledGenerationLaunchIds: previous }, unset: [] },
      },
    )
    return true
  }
  // заглушки генерации (pending) не в items, но это уже не «пустой» канвас —
  // онбординг-подсказка должна уступить место крутящейся карточке результата
  isEmpty = (): boolean => this.items.length === 0 && this.pending.length === 0

  // направляющие выравнивания — временные, вне истории и сериализации.
  // onDragMove шлёт их на КАЖДЫЙ сырой pointermove (чаще, чем экран рисует
  // кадры) — уведомление подписчиков (а с ним пересчёт культинга по всем
  // объектам в KonvaCanvas) троттлим до одного раза за rAF, как камеру в
  // updateCameraThrottled; сама this.guides обновляется сразу (без задержки).
  getGuides = (): number[][] => this.guides
  setGuides(g: number[][]): void {
    if (g.length === 0 && this.guides.length === 0) return
    this.guides = g
    if (this.guidesRafId !== null) return
    this.guidesRafId = requestAnimationFrame(() => {
      this.guidesRafId = null
      this.notifyGuides()
    })
  }

  setContainerSize(w: number, h: number): void {
    if (w <= 0 || h <= 0) return
    const changed = this.container.w !== w || this.container.h !== h
    this.container = { w, h }
    if (!this.hasExplicitGenerationSafeViewport) {
      this.generationSafeViewport = { x: 0, y: 0, w, h }
    }
    if (changed) this.notifyViewport()
  }

  setGenerationSafeViewport(viewport: Rect): void {
    this.generationSafeViewport = { ...viewport }
    this.hasExplicitGenerationSafeViewport = true
  }

  resizeViewportPreservingCenter(w: number, h: number): void {
    if (w <= 0 || h <= 0) return
    const center = this.getViewportCenter()
    this.container = { w, h }
    if (!this.hasExplicitGenerationSafeViewport) {
      this.generationSafeViewport = { x: 0, y: 0, w, h }
    }
    this.centerOn(center.x, center.y)
  }

  // ── камера ──────────────────────────────────────────────
  setCamera(cam: CanvasCamera): void {
    this.camera = { ...cam }
    this.savedCamera = { ...cam }
    this.notifyCamera()
  }

  findGenerationResults(jobIds: string[]): GenerationResultLookup {
    const result: GenerationResultLookup = {
      canvasIds: [],
      archivedIds: [],
      pendingJobIds: [],
      missingJobIds: [],
    }
    const seen = new Set<string>()
    for (const jobId of jobIds) {
      if (seen.has(jobId)) continue
      seen.add(jobId)
      const item = this.items.find((candidate) => candidate.sourceJobId === jobId)
      if (item) {
        result.canvasIds.push(item.id)
        continue
      }
      const archived = this.archive.find((candidate) => candidate.sourceJobId === jobId)
      if (archived) {
        result.archivedIds.push(archived.id)
        continue
      }
      if (this.pending.some((candidate) => candidate.jobId === jobId)) {
        result.pendingJobIds.push(jobId)
        continue
      }
      result.missingJobIds.push(jobId)
    }
    return result
  }

  focusGenerationResults(jobIds: string[]): GenerationResultLookup {
    const result = this.findGenerationResults(jobIds)
    // Результата может ещё не быть — тогда показываем заглушку: человек нажал
    // «показать», чтобы увидеть, ГДЕ считается, и найти кнопку «Стоп».
    const focused = this.items.filter((item) => result.canvasIds.includes(item.id))
    const focusedCards = focused.length === 0 && result.pendingJobIds.length > 0
      ? this.pending.filter((card) => card.jobId != null && result.pendingJobIds.includes(card.jobId))
      : []
    if (focused.length > 0 || focusedCards.length > 0) {
      const boxes = [
        ...focused.map(itemAabb),
        ...focusedCards.map((card) => ({ x: card.x, y: card.y, w: card.w, h: card.h })),
      ]
      const minX = Math.min(...boxes.map((box) => box.x))
      const minY = Math.min(...boxes.map((box) => box.y))
      const maxX = Math.max(...boxes.map((box) => box.x + box.w))
      const maxY = Math.max(...boxes.map((box) => box.y + box.h))
      const target = fitSeriesCamera(
        this.camera,
        { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
        this.generationSafeViewport,
      )
      if (target) {
        // Явный переход из центра задач остаётся transient: он показывает
        // результат сейчас, но не переписывает сохранённую камеру проекта.
        this.camera = target
        this.notifyCamera()
      }
      const launchIds = new Set(focused.flatMap((item) => (
        item.sourceLaunch?.launchId ? [item.sourceLaunch.launchId] : []
      )))
      for (const launchId of launchIds) this.markGenerationLaunchHandled(launchId)
      this.generationFocus = [...result.canvasIds]
      this.notifyGenerationFocus()
    } else {
      this.clearGenerationFocus()
    }
    return result
  }

  clearGenerationFocus(): void {
    if (this.generationFocus.length === 0) return
    this.generationFocus = []
    this.notifyGenerationFocus()
  }

  getViewportCenter(): { x: number; y: number } {
    const { x, y, scale } = this.camera
    return {
      x: (this.container.w / 2 - x) / scale,
      y: (this.container.h / 2 - y) / scale,
    }
  }

  getViewportWorldBounds(): { x: number; y: number; w: number; h: number } | null {
    const { w, h } = this.container
    const { x, y, scale } = this.camera
    if (w < 2 || h < 2 || !Number.isFinite(scale) || scale <= 0) return null
    return {
      x: x === 0 ? 0 : -x / scale,
      y: y === 0 ? 0 : -y / scale,
      w: w / scale,
      h: h / scale,
    }
  }

  private centerOn(wx: number, wy: number): void {
    const s = this.camera.scale
    this.setCamera({ x: this.container.w / 2 - wx * s, y: this.container.h / 2 - wy * s, scale: s })
  }

  focusObject(id: string): void {
    const item = this.getItem(id) ?? this.pending.find((pending) => pending.id === id)
    if (!item) return
    this.centerOn(item.x + item.w / 2, item.y + item.h / 2)
  }

  revealItems(ids: string[]): void {
    const existing = ids.filter((id) => Boolean(this.getItem(id)))
    if (existing.length === 0) return
    this.setSelection(existing)
    const bounds = this.bbox(existing)
    if (bounds) this.centerOn(bounds.x + bounds.w / 2, bounds.y + bounds.h / 2)
  }

  // Подсветка из обучения только показывает объект: не меняет выделение,
  // документ, историю или пользовательские действия.
  focusOnboardingItem(id: string, durationMs = 2200): void {
    if (!this.getItem(id)) return
    this.focusObject(id)
    if (this.onboardingFocusTimer !== null) window.clearTimeout(this.onboardingFocusTimer)
    this.onboardingFocus = [id]
    this.notifyOnboardingFocus()
    const timer = window.setTimeout(() => {
      if (this.onboardingFocusTimer === timer && this.onboardingFocus.length === 1 && this.onboardingFocus[0] === id) {
        this.onboardingFocus = []
        this.onboardingFocusTimer = null
        this.notifyOnboardingFocus()
      }
    }, durationMs)
    this.onboardingFocusTimer = timer
  }

  clearItemFocus(): void {
    if (this.itemFocusTimer !== null) {
      globalThis.clearTimeout(this.itemFocusTimer)
      this.itemFocusTimer = null
    }
    if (this.itemFocus === null) return
    this.itemFocus = null
    this.notifyItemFocus()
  }

  /**
   * Centers and comfortably frames a specific item (for deep links) and shows a
   * temporary highlight pulse without altering the current selection or history.
   */
  focusLinkedItem(id: string, durationMs = 2800): 'focused' | 'archived' | 'missing' {
    const item = this.getItem(id)
    if (!item) {
      return this.archive.some((entry) => entry.id === id) ? 'archived' : 'missing'
    }
    const bounds = itemAabb(item)
    const vp = this.generationSafeViewport.w > 0 && this.generationSafeViewport.h > 0
      ? this.generationSafeViewport
      : { x: 0, y: 0, w: this.container.w, h: this.container.h }
    if (bounds.w > 0 && bounds.h > 0 && vp.w > 0 && vp.h > 0) {
      const pad = Math.min(110, Math.floor(Math.min(vp.w, vp.h) * 0.14))
      const availableW = Math.max(1, vp.w - pad * 2)
      const availableH = Math.max(1, vp.h - pad * 2)
      const scale = clampScale(Math.min(availableW / bounds.w, availableH / bounds.h, 1.25))
      this.setCamera({
        scale,
        x: vp.x + vp.w / 2 - (bounds.x + bounds.w / 2) * scale,
        y: vp.y + vp.h / 2 - (bounds.y + bounds.h / 2) * scale,
      })
    } else {
      this.centerOn(bounds.x + bounds.w / 2, bounds.y + bounds.h / 2)
    }
    if (this.itemFocusTimer !== null) {
      globalThis.clearTimeout(this.itemFocusTimer)
      this.itemFocusTimer = null
    }
    this.itemFocus = { id, startedAt: Date.now(), durationMs }
    this.notifyItemFocus()
    if (durationMs > 0) {
      const timer = globalThis.setTimeout(() => {
        if (this.itemFocusTimer === timer) {
          this.itemFocusTimer = null
          this.itemFocus = null
          this.notifyItemFocus()
        }
      }, durationMs)
      this.itemFocusTimer = timer
    }
    return 'focused'
  }

  // общий bounding box набора объектов (по id) в мировых координатах
  private bbox(ids: string[]): { x: number; y: number; w: number; h: number } | null {
    const set = new Set(ids)
    const rects = this.items.filter((i) => set.has(i.id))
    if (rects.length === 0) return null
    const minX = Math.min(...rects.map((r) => r.x))
    const minY = Math.min(...rects.map((r) => r.y))
    const maxX = Math.max(...rects.map((r) => r.x + r.w))
    const maxY = Math.max(...rects.map((r) => r.y + r.h))
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
  }

  // если прямоугольник вне видимой области — мягко подвинем камеру к его центру
  private ensureVisible(r: { x: number; y: number; w: number; h: number }): void {
    const s = this.camera.scale
    const sx = r.x * s + this.camera.x
    const sy = r.y * s + this.camera.y
    const outside = sx < 0 || sy < 0 || sx + r.w * s > this.container.w || sy + r.h * s > this.container.h
    if (outside) this.centerOn(r.x + r.w / 2, r.y + r.h / 2)
  }

  private ensureGenerationBoundsVisible(r: { x: number; y: number; w: number; h: number }): void {
    const viewport = this.generationSafeViewport
    const screen = {
      x: r.x * this.camera.scale + this.camera.x,
      y: r.y * this.camera.scale + this.camera.y,
      w: r.w * this.camera.scale,
      h: r.h * this.camera.scale,
    }
    const fits = screen.x >= viewport.x
      && screen.y >= viewport.y
      && screen.x + screen.w <= viewport.x + viewport.w
      && screen.y + screen.h <= viewport.y + viewport.h
    if (fits) return

    const target = fitSeriesCamera(this.camera, r, viewport, 16)
    if (target) {
      this.setCamera(target)
      return
    }
    this.ensureVisible(r)
  }

  // свежепоявившиеся объекты (результат генерации/редактора): CanvasItems один
  // раз проигрывает «приземление». Вне истории и сериализации.
  private freshIds = new Set<string>()
  /** Agent receipts are one-way: replaying a task must not resurrect a result
   * the user already undid or deleted from this open board. */
  private deliveredAgentResultIds = new Set<string>()
  /** Звук, для которого длительность и волну уже досчитывают (см. resolveJob). */
  private readonly audioDetailsRequested = new Set<string>()
  takeFresh = (id: string): boolean => this.freshIds.delete(id)

  // ── мутации (каждая жестовая операция = один шаг истории) ──
  // captureHistory=false — когда ряд объектов кладётся одним действием и
  // отменяться должен тоже целиком (см. placeVideoPieces): снимок берётся
  // один раз снаружи, иначе Ctrl+Z снимал бы нарезку по одному куску.
  addItem(
    item: Omit<CanvasItem, 'id'> & { id?: string },
    opts: { select?: boolean; fresh?: boolean; captureHistory?: boolean } = {},
  ): string {
    if (this.taskChangeLocks > 0) return ''
    if (opts.captureHistory !== false) this.capture()
    const id = item.id ?? uid()
    const added = {
      ...item,
      ...(item.ink ? { ink: cloneInkData(item.ink) } : {}),
      id,
    } as CanvasItem
    this.items = [...this.items, added]
    if (opts.select) {
      this.selected = new Set([id])
      if (this.collaboration) void this.collaboration.requestSelection([id])
    }
    if (opts.fresh) this.freshIds.add(id)
    this.lastRect = { x: item.x, y: item.y, w: item.w, h: item.h }
    this.notifyContent()
    this.commitMutation(
      { type: 'item.add', objectId: id, payload: added },
      { type: 'item.delete', objectId: id, payload: {} },
    )
    return id
  }

  addInkItem(item: Omit<CanvasItem, 'id'>): string {
    return this.addItem(item, { select: false, fresh: false, captureHistory: true })
  }

  updateInkStyle(
    ids: readonly string[],
    patch: Partial<Pick<CanvasInkData, 'color' | 'size'>>,
    captureHistory = true,
  ): void {
    const idSet = new Set(ids)
    const changes: Array<{ id: string; patch: Partial<CanvasItem> }> = []
    for (const item of this.items) {
      if (!idSet.has(item.id) || item.kind !== 'ink' || !item.ink) continue
      const nextInk: CanvasInkData = {
        ...cloneInkData(item.ink),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        ...(patch.size !== undefined ? { size: patch.size } : {}),
      }
      changes.push({ id: item.id, patch: { ink: nextInk } })
    }
    if (changes.length > 0) {
      this.updateItems(changes, captureHistory)
    }
  }

  /**
   * Apply a Host-staged local agent result without selecting it or moving the
   * camera. The normal project save is the durable receipt; Host promotes the
   * pending slot to canvasItems only after that save. Replayed pending snapshots
   * are harmless and one delivery is one undo/autosave batch.
   */
  placeAgentResults(
    taskId: string,
    results: ReadonlyArray<{ slotId: string; itemId: string; revision: number; artifactId: string; x?: number; y?: number; snapshot?: Record<string, unknown> }>,
    artifacts: ReadonlyArray<{
      artifactId: string
      revision: number
      kind: 'image' | 'video' | 'audio' | 'text' | 'document' | 'plan'
      caption: string
      mimeType: string
      mediaSrc: string
      text?: string
      width?: number
      height?: number
      durationMs?: number
    }>,
  ): string[] {
    const artifactByKey = new Map(artifacts.map((artifact) => [`${artifact.artifactId}:${artifact.revision}`, artifact]))
    const pending = results.filter((result) => !this.getItem(result.itemId) && !this.deliveredAgentResultIds.has(result.itemId))
      .map((result) => ({ result, artifact: artifactByKey.get(`${result.artifactId}:${result.revision}`) }))
      .filter((entry): entry is { result: (typeof results)[number]; artifact: (typeof artifacts)[number] } => Boolean(entry.artifact))
    if (pending.length === 0 || !this.canMutateItems(pending.map(({ result }) => result.itemId))) return []

    this.capture()
    const addedIds: string[] = []
    this.collectMutations(() => {
      for (const { result, artifact } of pending) {
        const textResult = artifact.kind === 'text' || artifact.kind === 'document' || artifact.kind === 'plan'
        let width = 520
        let height = 320
        let naturalWidth: number | undefined
        let naturalHeight: number | undefined
        let duration: number | undefined

        if (textResult) {
          width = 520
          height = Math.max(120, Math.min(600, (artifact.text?.split('\n').length ?? 4) * 24 + 50))
        } else if (artifact.kind === 'audio') {
          width = 320
          height = 96
          duration = artifact.durationMs ? artifact.durationMs / 1000 : undefined
        } else {
          width = 440
          const hasDims = typeof artifact.width === 'number' && typeof artifact.height === 'number' && artifact.width > 0 && artifact.height > 0
          height = hasDims ? Math.round((artifact.height! / artifact.width!) * 440) : 440
          naturalWidth = artifact.width ?? 440
          naturalHeight = artifact.height ?? 440
          duration = (artifact.kind === 'video' && artifact.durationMs) ? artifact.durationMs / 1000 : undefined
        }

        const position = typeof result.x === 'number' && Number.isFinite(result.x) && Math.abs(result.x) <= 10_000_000
          && typeof result.y === 'number' && Number.isFinite(result.y) && Math.abs(result.y) <= 10_000_000
          ? { x: result.x, y: result.y } : this.nextPosition(width, height)
        const item = textResult
          ? {
              id: result.itemId,
              kind: 'text' as const,
              x: position.x,
              y: position.y,
              w: width,
              h: height,
              text: artifact.text ?? artifact.caption,
              name: artifact.caption,
              fontSize: 15,
              prompt: `Agent ${taskId}`,
            }
          : {
              id: result.itemId,
              kind: (artifact.kind === 'video' ? 'video' : artifact.kind === 'audio' ? 'audio' : 'image') as 'image' | 'video' | 'audio',
              x: position.x,
              y: position.y,
              w: width,
              h: height,
              src: artifact.mediaSrc,
              mime: artifact.mimeType,
              name: artifact.caption,
              naturalWidth: naturalWidth ?? width,
              naturalHeight: naturalHeight ?? height,
              ...(duration !== undefined ? { duration } : {}),
              prompt: `Agent ${taskId}`,
            }
        this.addItem(result.snapshot ? result.snapshot as unknown as CanvasItem : item, { captureHistory: false, fresh: true, select: false })
        this.deliveredAgentResultIds.add(result.itemId)
        addedIds.push(result.itemId)
      }
    })
    return addedIds
  }

  updateItem(id: string, patch: Partial<CanvasItem>, captureHistory = true): void {
    const current = this.getItem(id)
    if (!current) return
    if (!this.canMutateItems([id])) return
    if (captureHistory) {
      this.capture()
    }
    this.items = this.items.map((i) => (i.id === id ? { ...i, ...patch } : i))
    this.notifyContent()
    const patches = patchWithInverse(current, patch)
    this.commitMutation(
      { type: 'item.patch', objectId: id, payload: patches.forward },
      { type: 'item.patch', objectId: id, payload: patches.inverse },
    )
  }

  /**
   * Поменять несколько объектов ОДНИМ шагом: одна правка и один Ctrl+Z.
   *
   * ⚠️ Изменение размера группы раньше звало `updateItem` на каждый объект:
   * трансформер завершает жест по объекту за раз, и каждое завершение
   * становилось своим шагом отмены — и на своей доске, и на сетевой.
   */
  updateItems(changes: ReadonlyArray<{ id: string; patch: Partial<CanvasItem> }>, captureHistory = true): void {
    const present = changes.filter(({ id }) => this.getItem(id))
    if (present.length === 0) return
    if (!this.canMutateItems(present.map(({ id }) => id))) return
    if (captureHistory) this.capture()
    const before = new Map(this.items.map((item) => [item.id, item]))
    const byId = new Map(present.map(({ id, patch }) => [id, patch]))
    this.items = this.items.map((item) => {
      const patch = byId.get(item.id)
      return patch ? { ...item, ...patch } : item
    })
    this.notifyContent()
    this.commitMutationBatch(present.map(({ id, patch }) => {
      const patches = patchWithInverse(before.get(id)!, patch)
      return {
        mutation: { type: 'item.patch', objectId: id, payload: patches.forward } as CanvasMutation,
        inverse: { type: 'item.patch', objectId: id, payload: patches.inverse } as CanvasMutation,
      }
    }))
  }

  updatePositions(positions: Array<{ id: string; x: number; y: number }>): void {
    if (!this.canMutateItems(positions.map(({ id }) => id))) return
    const byId = new Map(positions.map((position) => [position.id, position]))
    const movesItems = this.items.some((item) => byId.has(item.id))
    const movesPending = this.pending.some((item) => byId.has(item.id))
    if (!movesItems && !movesPending) return
    if (movesItems) this.capture()
    const previousItems = new Map(this.items.map((item) => [item.id, item]))
    const previousPending = new Map(this.pending.map((item) => [item.id, item]))
    this.items = this.items.map((item) => {
      const next = byId.get(item.id)
      return next ? { ...item, x: next.x, y: next.y } : item
    })
    this.pending = this.pending.map((item) => {
      const next = byId.get(item.id)
      return next ? { ...item, x: next.x, y: next.y } : item
    })
    this.notifyContent()
    const batch: Array<{ mutation: CanvasMutation; inverse: CanvasMutation | null }> = []
    for (const position of positions) {
      const item = previousItems.get(position.id)
      if (item) {
        const patches = patchWithInverse(item, { x: position.x, y: position.y })
        batch.push({
          mutation: { type: 'item.patch', objectId: item.id, payload: patches.forward },
          inverse: { type: 'item.patch', objectId: item.id, payload: patches.inverse },
        })
        continue
      }
      const pending = previousPending.get(position.id)
      if (pending && !pending.transient) {
        const patches = patchWithInverse(pending, { x: position.x, y: position.y })
        batch.push({
          mutation: { type: 'pending.patch', objectId: pending.id, payload: patches.forward },
          inverse: { type: 'pending.patch', objectId: pending.id, payload: patches.inverse },
        })
      }
    }
    this.commitMutationBatch(batch)
  }

  removeItems(ids: string[]): void {
    const set = new Set(ids)
    if (![...set].some((id) => this.selected.has(id) || this.getItem(id) || this.pending.some((p) => p.id === id))) return
    if (!this.canMutateItems([...set])) return

    const runningJobs: string[] = []
    const runningImports: string[] = []
    // Карточку убираем всегда, кроме той, за которой стоит живая работа
    // (правила — в pendingRemoval: своя работа и карточка законченной задачи
    // убираются сразу, идущая генерация и скачивание — только через «Стоп»).
    const tasks = getGenerationTasks()
    const now = Date.now()
    const removedCards: Placeholder[] = []
    let stillRunning = false
    for (const p of this.pending.filter((candidate) => set.has(candidate.id))) {
      const verdict = pendingRemoval(p, now, (jobId) => tasks.find((task) => task.jobId === jobId)?.state)
      if (verdict === 'remove') {
        removedCards.push(p)
        continue
      }
      stillRunning = true
      if (verdict === 'running-import') runningImports.push(p.jobId!)
      else if (verdict === 'running-generation') runningJobs.push(p.jobId!)
    }
    if (removedCards.length > 0) {
      const gone = new Set(removedCards.map((card) => card.id))
      this.pending = this.pending.filter((card) => !gone.has(card.id))
      for (const id of gone) forgetCardRetry(id)
    }

    // Раньше здесь советовали «Подождите, пока догенерируется» — и это была
    // неправда: остановить можно, кнопка есть и на карточке, и в шапке.
    // Сообщение учило, что деньги не остановить.
    if (stillRunning) {
      notify({
        kind: 'info',
        message: runningImports.length > 0
          ? 'Download is still in progress'
          : runningJobs.length > 0 ? 'Generation is still in progress' : 'Generation is starting',
        ...(runningJobs.length > 0 || runningImports.length > 0
          ? {
              action: {
                label: 'Stop',
                run: () => {
                  for (const jobId of runningJobs) void cancelGeneration(jobId).catch(() => {})
                  for (const taskId of runningImports) requestMediaImportCancel(taskId)
                },
              },
            }
          : {}),
      })
    }

    this.collectMutations(() => {
      const hasRegularItems = [...set].some((id) => this.getItem(id))
      if (hasRegularItems) {
        const removed = this.items.filter((item) => set.has(item.id))
        const beforeImports = this.activeLinkImportIds(this.items)
        this.capture()
        this.items = this.items.filter((i) => !set.has(i.id))
        this.cancelRemovedLinkImports(beforeImports, this.activeLinkImportIds(this.items))
        for (const item of removed) {
          this.commitMutation(
            { type: 'item.delete', objectId: item.id, payload: {} },
            { type: 'item.add', objectId: item.id, payload: item },
          )
        }
      }

      // Карточка своей работы живёт только здесь — наружу о ней нечего сообщать.
      for (const item of removedCards.filter((candidate) => !candidate.transient)) {
        this.commitMutation(
          { type: 'pending.delete', objectId: item.id, payload: {} },
          { type: 'pending.add', objectId: item.id, payload: item },
        )
      }
    })

    this.selected = new Set(
      [...this.selected].filter(
        (id) => this.getItem(id) || this.pending.some((p) => p.id === id && p.status === 'loading')
      )
    )
    this.notifyContent()
  }

  removeSelected(): void {
    if (this.selected.size === 0) return
    this.removeItems([...this.selected])
  }

  // ── история ─────────────────────────────────────────────
  // Снапшот = холст + архив: отправка в архив переносит объект между ними,
  // и оба состояния обязаны откатываться одним Ctrl+Z (см. history.ts).
  private snapshot(): CanvasSnapshot {
    return { items: this.items, archive: this.archive,
      pendingPositions: this.pending.map(({ id, x, y, h, transient }) => ({ id, x, y, h, retainResult: !transient })) }
  }

  private capture(pendingIds: readonly string[] = []): void {
    const snapshot = this.snapshot()
    const wanted = new Set(pendingIds)
    snapshot.pendingPositions = snapshot.pendingPositions?.filter(position => wanted.has(position.id))
    this.history.capture(snapshot)
  }

  private applySnapshot(state: CanvasSnapshot): void {
    this.arrangePreview = null
    const mutationBefore = this.mutationState()
    const beforeImports = this.activeLinkImportIds(this.items)
    const positions = new Map(state.pendingPositions?.map(position => [position.id, position]) ?? [])
    const results = this.items.filter(item => positions.get(item.id)?.retainResult
      && !state.items.some(source => source.id === item.id) && !state.archive.some(source => source.id === item.id))
    this.items = [...state.items, ...results.map(item => {
      const position = positions.get(item.id)!
      return { ...item, x: position.x, y: position.y + position.h - item.h }
    })]
    this.pending = this.pending.map(item => {
      const position = positions.get(item.id)
      return position ? { ...item, x: position.x, y: position.y + position.h - item.h } : item
    })
    this.archive = state.archive
    const selectable = new Set([...this.items, ...this.pending].map(item => item.id))
    this.selected = new Set([...this.selected].filter(id => selectable.has(id)))
    this.cancelRemovedLinkImports(beforeImports, this.activeLinkImportIds(this.items))
    this.notifyContent()
    this.commitMutationStateDiff(mutationBefore)
  }

  private activeLinkImportIds(items: CanvasItem[]): Set<string> {
    return new Set(items
      .filter((item) => item.kind === 'link' && item.link?.activeImportId)
      .map((item) => item.link!.activeImportId!))
  }

  private cancelRemovedLinkImports(before: Set<string>, after: Set<string>): void {
    for (const taskId of before) if (!after.has(taskId)) requestMediaImportCancel(taskId)
  }

  /**
   * A preview is intentionally local-only, so a peer's position update must
   * win over the still-open draft. Mark only the affected object as conflicted
   * and let the rest of the session continue to preview/finalize normally.
   */
  private noteArrangeRemoteConflict(mutation: CanvasMutation): void {
    const preview = this.arrangePreview
    if (!preview) return
    const id = mutation.objectId === 'board-order' || mutation.objectId === 'board'
      ? null
      : mutation.objectId
    if (!id || !preview.ids.includes(id)) return
    const positionChanged = mutation.type === 'item.add'
      || mutation.type === 'pending.add' || mutation.type === 'pending.delete'
      || mutation.type === 'item.delete'
      || mutation.type === 'archive.add'
      || mutation.type === 'archive.restore'
      || ((mutation.type === 'item.patch' || mutation.type === 'pending.patch') && (
        Object.prototype.hasOwnProperty.call(mutation.payload.values, 'x')
        || Object.prototype.hasOwnProperty.call(mutation.payload.values, 'y')
        || Object.prototype.hasOwnProperty.call(mutation.payload.values, 'w')
        || Object.prototype.hasOwnProperty.call(mutation.payload.values, 'h')
        || mutation.payload.unset.includes('x')
        || mutation.payload.unset.includes('y')
      ))
    if (positionChanged) preview.conflictedIds.add(id)
  }

  // Есть ли что отменять. На компьютере это знание не нужно (Ctrl+Z сам
  // объяснит, что история пуста), а на планшете отмена — КНОПКА: погашенная
  // кнопка сразу говорит, что шагов назад больше нет, и не надо жать наугад.
  canUndo = (): boolean => this.history.canUndo
  canRedo = (): boolean => this.history.canRedo

  // Ctrl+Z раньше срабатывал молча: на большой доске отменённый шаг мог
  // оказаться за кадром, и было не понять, случилось ли вообще что-нибудь —
  // а на пустой истории тем более. Теперь шаг называется вслух.
  undo(): boolean {
    if (this.taskChangeLocks > 0) return false
    this.finalizeArrangePreview()
    // ⚠️ Спрашиваем looksEditable, а не canMutateItems: своя аренда истекает
    // молча, и по ней Ctrl+Z переставал работать вовсе (см. boardLeaseActions).
    // Аренду на нужные объекты тут всё равно не взять — отмена применяет
    // ЦЕЛЫЙ снимок, а не то, что выделено. Отказать вправе сервер: правку он
    // проверяет сам, а «занято» доска повторит с новой арендой.
    if (this.collaboration && !this.looksEditable([...this.selected])) return false
    const current = this.snapshot()
    const prev = this.history.undo(current)
    if (!prev) {
      notify({ kind: 'info', message: 'There\'s nothing left to undo', replaceKey: 'history' })
      return false
    }
    this.applySnapshot(prev)
    // Об удачной отмене не сообщаем: холст сам показал результат, а всплывашка
    // на каждое Ctrl+Z была одним из главных источников шума. Молчим только
    // когда получилось — «отменять больше нечего» по-прежнему объясняется.
    reportOnboardingSuccess('recovery')
    return true
  }

  redo(): void {
    if (this.taskChangeLocks > 0) return
    this.finalizeArrangePreview()
    if (this.collaboration && !this.looksEditable([...this.selected])) return
    const current = this.snapshot()
    const next = this.history.redo(current)
    if (!next) {
      notify({ kind: 'info', message: 'Nothing else to restore', replaceKey: 'history' })
      return
    }
    this.applySnapshot(next)
  }

  // ── порядок слоёв (последний в массиве рисуется сверху) ──
  bringToFront(ids: string[]): void {
    const set = new Set(ids)
    if (!this.items.some((i) => set.has(i.id))) return
    if (!this.canMutateItems(ids)) return
    const previousOrder = this.items.map((item) => item.id)
    this.capture()
    const rest = this.items.filter((i) => !set.has(i.id))
    const top = this.items.filter((i) => set.has(i.id))
    this.items = [...rest, ...top]
    this.notifyContent()
    this.commitMutation(
      { type: 'item.order', objectId: 'board-order', payload: { ids: this.items.map((item) => item.id), movedIds: ids } },
      { type: 'item.order', objectId: 'board-order', payload: { ids: previousOrder, movedIds: ids } },
    )
  }

  sendToBack(ids: string[]): void {
    const set = new Set(ids)
    if (!this.items.some((i) => set.has(i.id))) return
    if (!this.canMutateItems(ids)) return
    const previousOrder = this.items.map((item) => item.id)
    this.capture()
    const rest = this.items.filter((i) => !set.has(i.id))
    const bottom = this.items.filter((i) => set.has(i.id))
    this.items = [...bottom, ...rest]
    this.notifyContent()
    this.commitMutation(
      { type: 'item.order', objectId: 'board-order', payload: { ids: this.items.map((item) => item.id), movedIds: ids } },
      { type: 'item.order', objectId: 'board-order', payload: { ids: previousOrder, movedIds: ids } },
    )
  }

  // ── метки группового экспорта ────────────────────────────
  // captureHistory=false для промежуточных цифр одного ввода (напр. «1» затем
  // «2» → «12»): иначе каждая цифра была бы отдельным шагом undo — тот же
  // приём, что и у живого ресайза текста (onTransform/onTransformEnd).
  setMarks(ids: string[], mark: number | undefined, captureHistory = true): void {
    const set = new Set(ids)
    const changed = this.items.filter((item) => set.has(item.id) && item.kind !== 'ink')
    if (changed.length === 0) return
    const changedIds = changed.map((item) => item.id)
    if (!this.canMutateItems(changedIds)) return
    if (captureHistory) this.capture()
    const changedSet = new Set(changedIds)
    this.items = this.items.map((i) => (changedSet.has(i.id) ? { ...i, mark } : i))
    this.notifyContent()
    this.collectMutations(() => {
      for (const item of changed) {
        const patches = patchWithInverse(item, { mark })
        this.commitMutation(
          { type: 'item.patch', objectId: item.id, payload: patches.forward },
          { type: 'item.patch', objectId: item.id, payload: patches.inverse },
        )
      }
    })
  }

  // ── дублирование/вставка ────────────────────────────────
  // копии в указанное место (или центр вьюпорта) со смещением от оригинала; вставленное становится выделением
  pasteItems(
    source: CanvasItem[],
    targetWorld?: { x: number; y: number },
    viewportSize?: { w: number; h: number },
  ): string[] {
    return this.insertPasted(this.layoutPaste(source, targetWorld, viewportSize))
  }

  /**
   * Где встанут копии вставки — без самой вставки.
   *
   * ⚠️ Вставка с другой доски кладёт объекты не разом: файл каждого сперва
   * переезжает на доску назначения, а на его месте стоит карточка. Место
   * считается ОДИН раз для всей группы — иначе взаимное расположение
   * объектов зависело бы от того, чей файл доехал первым.
   */
  layoutPaste(
    source: CanvasItem[],
    targetWorld?: { x: number; y: number },
    viewportSize?: { w: number; h: number },
  ): CanvasItem[] {
    if (source.length === 0) return []
    const minX = Math.min(...source.map((i) => i.x))
    const minY = Math.min(...source.map((i) => i.y))
    const maxX = Math.max(...source.map((i) => i.x + i.w))
    const maxY = Math.max(...source.map((i) => i.y + i.h))
    const groupW = maxX - minX
    const groupH = maxY - minY

    let destX: number
    let destY: number

    if (targetWorld) {
      destX = targetWorld.x
      destY = targetWorld.y
    } else {
      const c = this.getCamera()
      const vw = viewportSize?.w ?? (typeof window !== 'undefined' ? window.innerWidth : 1200)
      const vh = viewportSize?.h ?? (typeof window !== 'undefined' ? window.innerHeight : 800)
      const viewCenterX = (vw / 2 - c.x) / c.scale
      const viewCenterY = (vh / 2 - c.y) / c.scale
      destX = viewCenterX - groupW / 2
      destY = viewCenterY - groupH / 2
    }

    const exactOverlap = this.items.some((i) => Math.abs(i.x - destX) < 1 && Math.abs(i.y - destY) < 1)
    if (exactOverlap) {
      destX += 28
      destY += 28
    }

    return source.map((i) => pastedCopy(i, i.x - minX + destX, i.y - minY + destY))
  }

  /** Положить уже расставленные копии — одной правкой и одним шагом отмены. */
  insertPasted(copies: CanvasItem[], options: { select?: boolean } = {}): string[] {
    if (copies.length === 0) return []
    this.capture()
    this.items = [...this.items, ...copies]
    if (options.select !== false) {
      this.selected = new Set(copies.map((c) => c.id))
      if (this.collaboration) void this.collaboration.requestSelection([...this.selected])
    }
    const last = copies[copies.length - 1]
    this.lastRect = { x: last.x, y: last.y, w: last.w, h: last.h }
    this.notifyContent()
    this.collectMutations(() => {
      for (const copy of copies) {
        this.commitMutation(
          { type: 'item.add', objectId: copy.id, payload: copy },
          { type: 'item.delete', objectId: copy.id, payload: {} },
        )
      }
    })
    return copies.map((c) => c.id)
  }

  reuseDownloadedLinkItems(
    linkId: string,
    requestedEntryIds?: string[],
  ): { copiedEntryIds: string[]; missingEntryIds: string[] } {
    const linkItem = this.getItem(linkId)
    if (linkItem?.kind !== 'link' || !linkItem.link) {
      return { copiedEntryIds: [], missingEntryIds: [] }
    }
    const requested = requestedEntryIds ? new Set(requestedEntryIds) : null
    const eligible = linkItem.link.entries.filter((entry) => !requested || requested.has(entry.id))
    const reusable = eligible.flatMap((entry) => {
      const mappedId = linkItem.link?.downloadedItemIds?.[entry.id]
      const item = mappedId ? this.getItem(mappedId) : undefined
      return item && (item.kind === 'image' || item.kind === 'video') && item.src
        ? [{ entry, item }]
        : []
    })
    const reusableIds = new Set(reusable.map(({ entry }) => entry.id))
    const missingEntryIds = eligible
      .filter((entry) => !reusableIds.has(entry.id))
      .map((entry) => entry.id)
    if (reusable.length === 0) return { copiedEntryIds: [], missingEntryIds }

    const minX = Math.min(...reusable.map(({ item }) => item.x))
    const minY = Math.min(...reusable.map(({ item }) => item.y))
    const copyIds = this.pasteItems(
      reusable.map(({ item }) => item),
      { x: minX + 28, y: minY + 28 },
    )
    const currentLink = this.getItem(linkId)?.link
    if (currentLink) {
      const downloadedItemIds = { ...currentLink.downloadedItemIds }
      reusable.forEach(({ entry }, index) => {
        downloadedItemIds[entry.id] = copyIds[index]
      })
      this.updateItem(linkId, { link: { ...currentLink, downloadedItemIds } }, false)
    }
    return {
      copiedEntryIds: reusable.map(({ entry }) => entry.id),
      missingEntryIds,
    }
  }

  duplicateSelected(): void {
    const sel = this.getSelectedItems()
    if (sel.length === 0) return
    const minX = Math.min(...sel.map((i) => i.x))
    const minY = Math.min(...sel.map((i) => i.y))
    this.pasteItems(sel, { x: minX + 28, y: minY + 28 })
  }

  /**
   * Копии объектов со сдвигом — перенос с зажатым Alt (см. altDragCopy).
   *
   * Исходники не трогаем вовсе. Копии встают ОДНОЙ правкой и одним шагом
   * отмены, в том же порядке слоёв, что исходники, и становятся выделением.
   * Карточки генерации сюда не попадают: копии у них не бывает.
   */
  duplicateWithOffset(ids: readonly string[], dx: number, dy: number): string[] {
    const wanted = new Set(ids)
    const source = this.items.filter((item) => wanted.has(item.id))
    return this.insertPasted(source.map((item) => pastedCopy(item, item.x + dx, item.y + dy)))
  }

  selectAll(): void {
    // Порядок — «как читают»: из него берутся номера референсов @1/@2, и
    // человек ждёт, что первым будет левый верхний, а не тот, что появился
    // на доске раньше всех (см. readingOrder).
    this.setSelection(readingOrder(this.getSelectableItems()).map((i) => i.id))
  }

  // ── выделение ───────────────────────────────────────────
  setSelection(ids: string[]): void {
    const current = [...this.selected]
    if (!sameIdList(current, ids) && this.arrangePreview) this.finalizeArrangePreview()
    const next = new Set(ids)
    if (next.size === this.selected.size && [...next].every((id) => this.selected.has(id))) {
      if (this.collaboration && !this.canMutateItems(ids)) void this.collaboration.requestSelection(ids)
      return
    }
    this.selected = next
    this.notifyContent(false)
    if (this.collaboration) void this.collaboration.requestSelection([...next])
  }

  /** Align all selected objects by one edge or centre in one undo step. */
  alignSelection(ids: string[], alignment: SelectionAlignment): void {
    alignSelectionImpl(this.internals, ids, alignment)
  }

  arrangeInRow(ids: string[], options: { gap: number }): void {
    arrangeSelectionImpl(this.internals, ids, 'row', options)
  }

  arrangeInColumn(ids: string[], options: { gap: number }): void {
    arrangeSelectionImpl(this.internals, ids, 'column', options)
  }

  arrangeInGrid(ids: string[], options: { columns: number; gap: number }): void {
    arrangeSelectionImpl(this.internals, ids, 'grid', options)
  }

  previewAlignSelection(ids: string[], alignment: SelectionAlignment): boolean {
    return updateArrangePreviewImpl(this.internals, ids, (source) => computeAlignment(source, alignment), true)
  }

  previewArrangeInRow(ids: string[], options: { gap: number }): boolean {
    return updateArrangePreviewImpl(this.internals, ids, (source) => computeArrangement(source, 'row', options))
  }

  previewArrangeInColumn(ids: string[], options: { gap: number }): boolean {
    return updateArrangePreviewImpl(this.internals, ids, (source) => computeArrangement(source, 'column', options))
  }

  previewArrangeInGrid(ids: string[], options: { columns: number; gap: number }): boolean {
    return updateArrangePreviewImpl(this.internals, ids, (source) => computeArrangement(source, 'grid', options))
  }

  /** Persist the current draft as one history step and one mutation batch. */
  finalizeArrangePreview(): boolean {
    return finalizeArrangePreviewImpl(this.internals)
  }

  select(id: string, additive = false): void {
    if (additive) {
      const next = new Set(this.selected)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      this.setSelection([...next])
    } else {
      this.setSelection([id])
    }
  }

  clearSelection(): void {
    this.setSelection([])
  }

  // ── закреплённые ассеты (полка справа) — не в истории ────
  getAssets = (): PinnedAsset[] => this.assets
  getAsset = (slot: number): PinnedAsset | undefined => this.assets.find((a) => a.slot === slot)

  // ── заглушки будущих результатов (спиннеры на канвасе) ──
  getPending = (): Placeholder[] => this.pending

  placeLink(url: string, at?: { x: number; y: number }): string {
    return placeLinkImpl(this.internals, url, at)
  }

  applyLinkPreview(id: string, preview: MediaLinkPreview): void {
    applyLinkPreviewImpl(this.internals, id, preview)
  }

  failLinkPreview(
    id: string,
    error: string,
    options: {
      needsLogin?: boolean
      source?: { provider: MediaProvider; sourceLabel: string }
      transient?: boolean
    } = {},
  ): void {
    failLinkPreviewImpl(this.internals, id, error, options)
  }

  reserveMediaImport(linkId: string, task: MediaImportTask): string[] {
    return reserveMediaImportImpl(this.internals, linkId, task)
  }

  updateMediaImportProgress(task: MediaImportTask): void {
    updateMediaImportProgressImpl(this.internals, task)
  }

  async completeMediaImport(
    task: MediaImportTask,
    adoptResult?: (result: MediaImportResult) => Promise<MediaImportResult>,
  ): Promise<string[]> {
    return completeMediaImportImpl(this.internals, task, adoptResult)
  }

  cancelMediaImportPending(task: MediaImportTask): void {
    cancelMediaImportPendingImpl(this.internals, task)
  }

  addPendingRow(
    count: number,
    opts: {
      kind: Placeholder['kind']
      label: string
      anchorIds?: string[]
      aspect?: number
      prompt?: string
      modelId?: string
      referenceIds?: string[]
      usedReferences?: boolean
      launch?: GenerationLaunchBase
      retry?: GenerationRetryDescriptor
      transient?: boolean
      width?: number
    },
  ): string[] {
    return addPendingRowImpl(this.internals, count, opts)
  }

  addTransientUploadPending(
    rect: { x: number; y: number; w: number; h: number },
    kind: Placeholder['kind'],
    label: string,
    extra: Pick<Placeholder, 'previewSrc' | 'previewCrop' | 'rotation' | 'stage'> = {},
  ): string {
    return addTransientUploadPendingImpl(this.internals, rect, kind, label, extra)
  }

  completeLocalWork(cardId: string, item: Omit<CanvasItem, 'id' | 'x' | 'y' | 'w' | 'h'>): string | null {
    return completeLocalWorkImpl(this.internals, cardId, item)
  }

  setPendingJob(pendingId: string, jobId: string, launch?: GenerationLaunchMeta): void {
    setPendingJobImpl(this.internals, pendingId, jobId, launch)
  }

  updatePendingJobId(oldJobId: string, newJobId: string, placeholderId?: string): void {
    updatePendingJobIdImpl(this.internals, oldJobId, newJobId, placeholderId)
  }

  updatePending(id: string, patch: Partial<Placeholder>, options: { system?: boolean } = {}): void {
    updatePendingImpl(this.internals, id, patch, options)
  }

  restartPending(id: string, jobId: string): void {
    restartPendingImpl(this.internals, id, jobId)
  }

  dismissPendingById(id: string): void {
    dismissPendingByIdImpl(this.internals, id)
  }

  failPendingByJob(jobId: string, error: string, placeholderId?: string, cloudJobId?: string): boolean {
    return failPendingByJobImpl(this.internals, jobId, error, placeholderId, cloudJobId)
  }

  failPendingById(id: string, error: string): boolean {
    return failPendingByIdImpl(this.internals, id, error)
  }

  private completePendingResult(
    pendingId: string,
    jobId: string | undefined,
    item: CanvasItem,
    options: { notify: boolean; publish: boolean; fresh: boolean },
  ): boolean {
    return completePendingResultImpl(this.internals, pendingId, jobId, item, options)
  }

  private async attachAudioDetails(itemId: string, src: string): Promise<void> {
    await attachAudioDetailsImpl(this.internals, itemId, src)
  }

  async resolveJob(jobId: string, result: JobResult, name: string, options: ResolveJobOptions = {}): Promise<void> {
    await resolveJobImpl(this.internals, jobId, result, name, options)
  }

  pinAsset(asset: PinnedAsset): void {
    const previous = this.assets.find((candidate) => candidate.slot === asset.slot)
    this.assets = [...this.assets.filter((a) => a.slot !== asset.slot), asset]
    this.notifyContent()
    this.commitMutation(
      { type: 'asset.pin', objectId: `asset-slot-${asset.slot}`, payload: asset },
      previous
        ? { type: 'asset.pin', objectId: `asset-slot-${asset.slot}`, payload: previous }
        : { type: 'asset.unpin', objectId: `asset-slot-${asset.slot}`, payload: { slot: asset.slot } },
    )
    reportOnboardingSuccess('save-for-later')
  }

  unpinAsset(slot: number): void {
    const previous = this.assets.find((asset) => asset.slot === slot)
    if (!previous) return
    this.assets = this.assets.filter((a) => a.slot !== slot)
    this.notifyContent()
    this.commitMutation(
      { type: 'asset.unpin', objectId: `asset-slot-${slot}`, payload: { slot } },
      { type: 'asset.pin', objectId: `asset-slot-${slot}`, payload: previous },
    )
  }

  // ── архив доски (материал убран с холста, но не потерян) ──
  getArchive = (): ArchivedItem[] => this.archive
  getArchivedItem = (id: string): ArchivedItem | undefined => this.archive.find((a) => a.id === id)
  getArchivedItems = (ids: string[]): ArchivedItem[] => {
    const set = new Set(ids)
    return this.archive.filter((a) => set.has(a.id))
  }

  // Убрать объекты с холста в архив. Один шаг истории — Ctrl+Z возвращает всё
  // обратно (архив входит в снапшот, см. history.ts).
  archiveItems(ids: string[]): number {
    const set = new Set(ids)
    const moving = this.items.filter((i) => set.has(i.id) && i.kind !== 'ink')
    if (moving.length === 0) return 0
    const movingSet = new Set(moving.map((item) => item.id))
    if (!this.canMutateItems(moving.map((item) => item.id))) return 0
    const beforeImports = this.activeLinkImportIds(this.items)
    this.capture()
    const at = Date.now()
    this.items = this.items.filter((i) => !movingSet.has(i.id))
    const archived = moving.map((item) => toArchived(
      item.kind === 'link' && item.link
        ? { ...item, link: { ...item.link, activeImportId: undefined } }
        : item,
      at,
    ))
    this.archive = [...this.archive, ...archived]
    this.cancelRemovedLinkImports(beforeImports, this.activeLinkImportIds(this.items))
    this.selected = new Set([...this.selected].filter((id) => !movingSet.has(id)))
    this.notifyContent()
    this.commitMutationBatch(archived.map((entry, index) => ({
      mutation: { type: 'archive.add', objectId: entry.id, payload: entry } as CanvasMutation,
      inverse: { type: 'archive.restore', objectId: entry.id, payload: moving[index]! } as CanvasMutation,
    })))
    reportOnboardingSuccess('save-for-later')
    return moving.length
  }

  // Вернуть на холст: объект встаёт туда, откуда его забрали (занято — сдвиг
  // вправо, как у обычного результата), становится выделением и подсвечивается.
  restoreArchived(ids: string[]): string[] {
    const set = new Set(ids)
    const back = this.archive.filter((a) => set.has(a.id))
    if (back.length === 0) return []
    if (!this.canMutateItems(back.map((item) => item.id))) return []
    this.capture()
    this.archive = this.archive.filter((a) => !set.has(a.id))
    const restoredIds: string[] = []
    const batch: Array<{ mutation: CanvasMutation; inverse: CanvasMutation }> = []
    for (const entry of back) {
      const item = toCanvasItem(entry)
      // id теоретически мог занять другой объект (дубль/вставка) — тогда новый
      const id = this.items.some((i) => i.id === item.id) ? uid() : item.id
      const { x, y } = this.nextPosition(item.w, item.h, { x: item.x, y: item.y })
      this.items = [...this.items, { ...item, id, x, y }]
      this.freshIds.add(id)
      restoredIds.push(id)
      const restored = { ...item, id, x, y }
      batch.push({
        mutation: { type: 'archive.restore', objectId: id, payload: restored },
        inverse: { type: 'archive.add', objectId: id, payload: { ...entry, id } },
      })
    }
    this.commitMutationBatch(batch)
    this.selected = new Set(restoredIds)
    if (this.collaboration) void this.collaboration.requestSelection(restoredIds)
    const box = this.bbox(restoredIds)
    if (box) this.ensureVisible(box)
    this.notifyContent()
    return restoredIds
  }

  // Удалить из архива насовсем (файл в media/ потом подберёт сборщик мусора).
  // Тоже шаг истории: случайное нажатие не должно стоить материала.
  removeArchived(ids: string[]): number {
    const set = new Set(ids)
    const doomed = this.archive.filter((a) => set.has(a.id))
    if (doomed.length === 0) return 0
    if (!this.canMutateItems(doomed.map((item) => item.id))) return 0
    this.capture()
    this.archive = this.archive.filter((a) => !set.has(a.id))
    this.notifyContent()
    this.commitMutationBatch(doomed.map((entry) => ({
      mutation: { type: 'archive.delete', objectId: entry.id, payload: {} } as CanvasMutation,
      inverse: { type: 'archive.add', objectId: entry.id, payload: entry } as CanvasMutation,
    })))
    return doomed.length
  }

  // ── сериализация ────────────────────────────────────────
  toDoc(): CanvasDoc {
    const pending = this.pending.filter(
      (p) => !p.transient && Boolean(p.jobId) && !p.jobId?.startsWith('macro:'),
    ).map((p) => ({ ...p, retry: persistableRetry(p.retry) }))
    return {
      version: 1,
      items: this.items,
      camera: this.savedCamera,
      assets: this.assets,
      archive: this.archive,
      pending,
      ...(this.handledGenerationLaunchIds.length > 0
        ? { handledGenerationLaunchIds: [...this.handledGenerationLaunchIds] }
        : {}),
    }
  }

  loadDoc(doc: CanvasDoc | null | undefined): void {
    this.arrangePreview = null
    if (doc && Array.isArray(doc.items)) {
      this.items = doc.items.map(cloneCanvasItem)
      this.camera = { ...(doc.camera ?? { x: 0, y: 0, scale: 1 }) }
      this.savedCamera = { ...this.camera }
      this.assets = Array.isArray(doc.assets) ? doc.assets.map((a) => ({ ...a })) : []
      this.archive = sanitizeArchive(doc.archive)
      this.pending = Array.isArray(doc.pending) ? doc.pending.map((p) => ({ ...p })) : []
      this.handledGenerationLaunchIds = normalizeHandledGenerationLaunchIds(doc.handledGenerationLaunchIds)
    } else {
      this.items = [...EMPTY_DOC.items]
      this.camera = { ...EMPTY_DOC.camera }
      this.savedCamera = { ...EMPTY_DOC.camera }
      this.assets = []
      this.archive = []
      this.pending = []
      this.handledGenerationLaunchIds = []
    }
    this.selected = new Set()
    this.strokes = []
    this.strokeRedo = []
    this.lastRect = null
    this.guides = []
    // «Свежесть» и отложенный фокус онбординга принадлежали ПРЕЖНЕЙ доске —
    // не тянем их на новую (анимация не стреляла бы, но состояние текло)
    this.freshIds.clear()
    this.deliveredAgentResultIds.clear()
    if (this.onboardingFocusTimer !== null) {
      window.clearTimeout(this.onboardingFocusTimer)
      this.onboardingFocusTimer = null
    }
    const hadGenerationFocus = this.generationFocus.length > 0
    this.generationFocus = []
    this.history.clear()
    this.notifyContent(false)
    this.notifyCamera()
    if (hadGenerationFocus) this.notifyGenerationFocus()
  }

  /**
   * Apply an externally updated board snapshot (e.g., from MCP or server)
   * without resetting local camera/selection or marking the store dirty.
   * Clears undo history when items or archive change.
   */
  applyExternalSnapshot(
    doc: CanvasDoc,
    options: { preserveCamera?: boolean; preserveSelection?: boolean; markNewFresh?: boolean } = {},
  ): void {
    this.arrangePreview = null
    const previousIds = new Set(this.items.map((item) => item.id))
    const nextItems = Array.isArray(doc.items) ? doc.items.map(cloneCanvasItem) : []
    const nextArchive = sanitizeArchive(doc.archive)
    const contentChanged = JSON.stringify(this.items) !== JSON.stringify(nextItems)
      || JSON.stringify(this.archive) !== JSON.stringify(nextArchive)
    this.items = nextItems
    this.assets = Array.isArray(doc.assets) ? doc.assets.map((asset) => ({ ...asset })) : []
    this.archive = nextArchive
    if (contentChanged) {
      this.history.clear()
    }
    const incomingPending = Array.isArray(doc.pending) ? doc.pending.map((entry) => ({ ...entry })) : []
    const incomingPendingIds = new Set(incomingPending.map((entry) => entry.id))
    const transientPending = this.pending.filter((entry) => entry.transient && !incomingPendingIds.has(entry.id))
    this.pending = [...incomingPending, ...transientPending]
    this.handledGenerationLaunchIds = normalizeHandledGenerationLaunchIds(doc.handledGenerationLaunchIds)

    if (options.preserveSelection !== false) {
      const validIds = new Set([
        ...nextItems.map((item) => item.id),
        ...this.pending.map((entry) => entry.id),
      ])
      this.selected = new Set([...this.selected].filter((id) => validIds.has(id)))
    } else {
      this.selected = new Set()
    }

    if (options.markNewFresh !== false) {
      for (const item of nextItems) {
        if (!previousIds.has(item.id)) this.freshIds.add(item.id)
      }
    }

    this.notifyContent(false)
    if (options.preserveCamera === false && doc.camera) {
      this.camera = { ...doc.camera }
      this.savedCamera = { ...doc.camera }
      this.notifyCamera()
    }
  }

  // ── скетч ───────────────────────────────────────────────
  startStroke(color: string, size: number, x: number, y: number, tool: 'draw' | 'erase' = 'draw'): void {
    this.strokeRedo = []
    this.strokes = [...this.strokes, { color, size, tool, points: [x, y] }]
    this.notifyContent(false)
  }
  extendStroke(x: number, y: number): void {
    if (this.strokes.length === 0) return
    const last = this.strokes[this.strokes.length - 1]
    const updated = { ...last, points: [...last.points, x, y] }
    this.strokes = [...this.strokes.slice(0, -1), updated]
    this.notifyContent(false)
  }
  clearStrokes(): void {
    if (this.strokes.length === 0 && this.strokeRedo.length === 0) return
    this.strokes = []
    this.strokeRedo = []
    this.notifyContent(false)
  }
  canUndoStroke(): boolean {
    return this.strokes.length > 0
  }
  canRedoStroke(): boolean {
    return this.strokeRedo.length > 0
  }
  undoStroke(): boolean {
    const stroke = this.strokes.at(-1)
    if (!stroke) return false
    this.strokes = this.strokes.slice(0, -1)
    this.strokeRedo = [...this.strokeRedo, stroke]
    this.notifyContent(false)
    return true
  }
  redoStroke(): boolean {
    const stroke = this.strokeRedo.at(-1)
    if (!stroke) return false
    this.strokeRedo = this.strokeRedo.slice(0, -1)
    this.strokes = [...this.strokes, stroke]
    this.notifyContent(false)
    return true
  }

  // ── размещение результатов ──────────────────────────────
  private nextPosition(w: number, h: number, startPos?: { x: number; y: number }): { x: number; y: number } {
    return nextPositionImpl(this.internals, w, h, startPos)
  }

  placeMedia(
    media: { kind: 'image' | 'video' | 'audio'; src: string; assetId?: string; assetRevision?: number; assetChecksum?: string; mime: string; name: string; naturalW: number; naturalH: number; prompt?: string; modelId?: string; duration?: number; peaks?: number[]; externalEditSessionId?: string; sourceJobId?: string },
    at?: { x: number; y: number },
  ): string {
    return placeMediaImpl(this.internals, media, at)
  }

  placeText(text: string, at?: { x: number; y: number }, sourceJobId?: string): string {
    return placeTextImpl(this.internals, text, at, sourceJobId)
  }

  autoFitText(id: string): void {
    autoFitTextImpl(this.internals, id)
  }

  async placeResult(result: JobResult, name: string): Promise<void> {
    await placeResultImpl(this.internals, result, name)
  }

  placeImageNear(
    anchorId: string,
    image: { assetId?: string; assetRevision?: number; assetChecksum?: string; url: string; mime: string; width: number; height: number },
    name: string,
  ): string {
    return placeImageNearImpl(this.internals, anchorId, image, name)
  }

  placeExternalEditImage(
    anchorId: string,
    image: { url: string; mime: string; width: number; height: number; assetId?: string; assetRevision?: number; assetChecksum?: string },
    name: string,
    sessionId: string,
  ): string {
    return placeExternalEditImageImpl(this.internals, anchorId, image, name, sessionId)
  }

  updateImageItem(
    id: string,
    image: { url: string; width: number; height: number; assetId?: string; assetRevision?: number; assetChecksum?: string },
  ): void {
    updateImageItemImpl(this.internals, id, image)
  }

  addImportedAt(
    file: { kind: 'image' | 'video'; src: string; mime: string; name: string; naturalW: number; naturalH: number },
    world: { x: number; y: number },
  ): string {
    return addImportedAtImpl(this.internals, file, world)
  }

  placeVideoPieces(
    source: CanvasItem,
    pieces: ReadonlyArray<{
      url: string; mime: string; duration: number; width?: number; height?: number
      assetId?: string; assetRevision?: number; assetChecksum?: string
      name?: string; referenceIds?: string[]
    }>,
  ): string[] {
    return placeVideoPiecesImpl(this.internals, source, pieces)
  }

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
    select = true,
    captureHistory = true,
  ): string {
    return addImportedRectImpl(this.internals, file, rect, select, captureHistory)
  }

  /** A batch import is one undo step and one collaboration transaction. */
  addImportedBatch(entries: ReadonlyArray<{
    file: Parameters<CanvasStore['addImportedRect']>[0]
    rect: { x: number; y: number; w: number; h: number }
  }>): string[] {
    if (entries.length === 0) return []
    this.capture()
    const ids: string[] = []
    this.collectMutations(() => {
      for (const entry of entries) ids.push(this.addImportedRect(entry.file, entry.rect, false, false))
    })
    return ids
  }
}

export type { ItemKind }
