import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { ArchiveBar } from './archive/ArchiveBar'
import { AssetBar } from './AssetBar'
import { onCanvasPlace } from './canvasBus'
import { setActiveCanvasStore } from './activeCanvasStore'
import { registerTaskChangeBoard } from './taskChangeBoardBridge'
import { CanvasOnboarding } from './CanvasOnboarding'
import { useCanvasOverlayLayout } from './useCanvasOverlayLayout'
import { TimelineOverlay } from './timeline/TimelineOverlay'
import { useTimelineSession } from './timeline/useTimelineSession'
import { onTimelinePresentation } from './timeline/timelineBus'
import { closeCompare } from './compare/compareBus'
import { ComparePickerBar } from './compare/ComparePickerBar'
const CompareViewer = lazy(() => import('./compare/CompareViewer').then((m) => ({ default: m.CompareViewer })))
import { useCompareSession } from './compare/useCompareSession'
import { setCropTarget } from './cropBus'
import { CanvasStore } from './konva/canvasStore'
import { KonvaCanvas } from './konva/KonvaCanvas'
import { bakeSketchToNewImage } from './konva/sketchExport'
import { adoptResultForBoard, boardMediaUploader, setBoardUploadTarget } from './konva/boardUploader'
import { setExportBoardName } from './konva/zipExport'
import { PromptBar } from './PromptBar'
import { promptChatStore } from './promptChatStore'
import { initProjectSync, restoreProjectGenerationTasks, type ProjectLoadState, type ProjectSyncHandle } from './projectSync'
import { getSketchTarget, onSketchTarget, setSketchTarget } from './sketchBus'
import { downloadProjectSnapshot, type ProjectConflictSnapshot } from './projectConflict'
import { ProjectConflictState } from './ProjectConflictState'
import { BoardHandoffState, BoardPassiveStrip, isSameComputer } from './continuity/BoardHandoffState'
import { isSameDevice } from './continuity/deviceIdentity'
import { DECIDED_MAX_MS, startBoardOwnership, type BoardOwnershipSession } from './continuity/boardOwnership'
import { api } from '../../api'
import type { BoardHolder, ProjectRef } from '../../types'
import { projectKey } from '../../projects/projectRef'
import { OperationState } from '../../ui/OperationState'
import { notify } from './notifications'
import { ImportQueuePanel } from './ImportQueuePanel'
import { registerGenerationFocusSink } from './generationFocusBus'
import { openArchive } from './archive/archiveBus'
import { onboardingStore, retryOnboardingOnBoardOpen } from './onboardingStore'
import { browserExternalEditRegistry } from './externalEditRegistry'
import { deliverExternalEditSession } from './externalEditApply'
import { registerMediaImportSink } from './mediaImportRegistry'
import { mediaLinkController, refreshUnsettledLinkPreviews, registerMediaLinkRetryHandler } from './konva/mediaLinkController'
import { useT } from '../../i18n/context.js'
import { registerDesktopUpdateGuard } from '../../settings/desktopUpdateGuards'
import { flushLocalUpdateSave } from '../../settings/desktopUpdateSaveGuards'
import { BoardLoadingShader } from '../../ui/shaders'


const GENERATION_FOCUS_MS = 2200
function isTypingTarget(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement ? target : null
  return Boolean(element && (element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName)))
}

export function CanvasSpace({ projectRef, projectName, canEdit, canComment: _canComment, canManage: _canManage = false, visible = true, chatOpen, onChatOpenChange }: {
  projectRef: ProjectRef
  projectName: string
  canEdit: boolean
  canComment: boolean
  canManage?: boolean
  visible?: boolean
  chatOpen: boolean
  onChatOpenChange(open: boolean): void
}) {
  const t = useT()
  const projectId = projectRef.id
  const canvasOverlayRef = useCanvasOverlayLayout()
  const [store] = useState(() => new CanvasStore())
  const [loadState, setLoadState] = useState<ProjectLoadState>('loading')
  const [syncHandle, setSyncHandle] = useState<ProjectSyncHandle | null>(null)
  useEffect(() => {
    if (syncHandle?.runTaskChange) return registerTaskChangeBoard(projectId, syncHandle.runTaskChange)
  }, [projectId, syncHandle])
  const syncRef = useRef<ProjectSyncHandle | null>(null)
  syncRef.current = syncHandle
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [conflict, setConflict] = useState<ProjectConflictSnapshot | null>(null)
  const [conflictRetrying, setConflictRetrying] = useState(false)
  const [discardingCopy, setDiscardingCopy] = useState(false)
  const [sketching, setSketching] = useState(false)
  const [sketchBusy, setSketchBusy] = useState(false)
  const [timelinePeek, setTimelinePeek] = useState(false)
  const [handoff, setHandoff] = useState<BoardHolder | null>(null)
  // Доску держит вкладка ЭТОГО браузера: доска остаётся на экране только для просмотра, сверху — полоска «Работать здесь». Карточка спрашивала бы человека, за кем из его же вкладок идти.
  const [passive, setPassive] = useState<BoardHolder | null>(null)
  const [takingOver, setTakingOver] = useState(false)
  const [returningBoard, setReturningBoard] = useState(false)
  const [ownershipKey, setOwnershipKey] = useState<string | null>(null)
  // Доска загружена, а чья она, ещё не решено: до первого решения показывают загрузку, иначе открывшееся вторым окно мигает рабочим видом (живой прогон 11.12.2026).
  const [boardDecided, setBoardDecided] = useState(false)
  const boardOpening = loadState === 'ready' && !boardDecided
  const handoffRef = useRef<BoardHolder | null>(null)
  const passiveRef = useRef<BoardHolder | null>(null)
  const claimingRef = useRef(false)
  const ownershipRef = useRef<BoardOwnershipSession | null>(null)
  const [compareSession] = [useCompareSession()]
  const timelineSession = useTimelineSession(store)
  const [generationFocusTimer, setGenerationFocusTimer] = useState<number | null>(null)
  const boardUsable = loadState === 'ready' && !boardOpening && !handoff && !passive
  const ownershipStoreRef = useRef(store)
  ownershipStoreRef.current = store
  const ownershipReady = ownershipKey === projectId

  useEffect(() => {
    handoffRef.current = null
    passiveRef.current = null
    setHandoff(null)
    setPassive(null)
    setTakingOver(false)
    setOwnershipKey(null)
    setBoardDecided(false)
  }, [projectId])

  useEffect(() => onTimelinePresentation((value) => setTimelinePeek(value === 'canvas')), [])
  useEffect(() => { void promptChatStore.loadProject(projectKey(projectRef)) }, [projectId, projectRef.source])
  useEffect(() => { void retryOnboardingOnBoardOpen(onboardingStore) }, [projectId])
  useEffect(() => { setBoardUploadTarget(projectRef); return () => setBoardUploadTarget(null) }, [projectId, projectRef])
  useEffect(() => { setExportBoardName(projectName); return () => setExportBoardName('') }, [projectName])

  useEffect(() => {
    let active = true
    setLoadState('loading'); setSyncHandle(null); setConflict(null)
    void initProjectSync(store, projectId, (state) => {
      if (!active) return
      setLoadState(state)
      if (state === 'ready') setOwnershipKey(projectId)
    }, (next) => { if (active) setConflict(next) }, undefined, (error) => { if (active) { console.warn('[CanAI] board load failed', error); setLoadState('error') } }).then((handle) => {
      if (!active || handoffRef.current || passiveRef.current) { void handle.dispose().catch((error) => console.warn('[CanAI] failed to complete saving closed board:', error)); return }
      setSyncHandle(handle)
      restoreProjectGenerationTasks(store, projectId)
    }).catch((error) => { if (active) { console.warn('[CanAI] board load failed', error); setLoadState('error') } })
    const release = setActiveCanvasStore(store)
    return () => { active = false; release(); const handle = syncRef.current; if (handle) void handle.dispose().catch((error) => console.warn('[CanAI] failed to complete board saving:', error)); syncRef.current = null }
  }, [store, projectId, loadAttempt])

  useEffect(() => registerDesktopUpdateGuard(`canvas:${projectId}`, async () => {
    if (!syncHandle) return { ok: false, message: t('The local board is still loading. Wait until it is ready before updating.') }
    return flushLocalUpdateSave(syncHandle, t('The local board could not confirm its latest save. Try again before updating.'))
  }, 'save'), [projectId, syncHandle, t])

  useEffect(() => {
    if (!ownershipReady) return
    const session = startBoardOwnership(projectId, (state) => {
      if (state.status === 'other') {
        if (isSameDevice(state.holder.clientId)) {
          // Доска у вкладки этого браузера: новому держателю дописывают своё и глушат автосейв. Спрятанной вкладке полоску не показывают (иначе она мигала бы при каждом возвращении) — только ставшей видимой, если за замок не пустили.
          if (passiveRef.current?.clientId !== state.holder.clientId) {
            const handle = syncRef.current
            if (handle) { syncRef.current = null; void handle.dispose().catch(() => {}); setSyncHandle(null) }
            passiveRef.current = state.holder
          }
          if (document.visibilityState !== 'hidden') setPassive(state.holder)
          return
        }
        if (handoffRef.current?.clientId === state.holder.clientId) return
        // Дописываем несохранённое и глушим автосейв: писать в доску, которую правят в другом месте, значит плодить конфликтные копии.
        const handle = syncRef.current
        if (handle) { syncRef.current = null; void handle.dispose().catch(() => {}); setSyncHandle(null) }
        handoffRef.current = state.holder
        setHandoff(state.holder)
      } else if (state.status === 'stale') {
        setLoadAttempt((attempt) => attempt + 1)
      } else if (state.status === 'mine' && (handoffRef.current || passiveRef.current)) {
        // Доска вернулась сама. Если её держала вкладка этого же компьютера, об
        // этом молчим: «вернулась на это устройство» читается как происшествие,
        // а человек просто переключил вкладку.
        const returnedFrom = handoffRef.current ?? passiveRef.current
        handoffRef.current = null
        passiveRef.current = null
        setHandoff(null)
        setPassive(null)
        setTakingOver(false)
        if (!claimingRef.current && returnedFrom && !isSameComputer(returnedFrom)) notify({ kind: 'success', message: t('The board has returned to this device') })
        setLoadAttempt((attempt) => attempt + 1)
      }
    }, {
      // Прежде чем доска уйдёт той вкладке, что её ждёт, дописываем своё: иначе
      // та перечитает доску раньше, чем лягут последние правки, и её первая же
      // запись уедет в конфликтную копию. Спрятанная вкладка только дописывает
      // (остаётся открытой и продолжает сохранять); сменённая глушит автосейв.
      beforeRelease: async (reason) => {
        const handle = syncRef.current
        if (!handle) return
        if (reason === 'hidden') { await handle.flushAndWait(); return }
        syncRef.current = null
        setSyncHandle(null)
        await handle.dispose()
      },
      getViewport: () => ownershipStoreRef.current.getViewportWorldBounds(),
      subscribeViewport: (cb) => ownershipStoreRef.current.subscribeViewport(cb),
    })
    ownershipRef.current = session
    // Доску открывает первое решение о том, чья она; ждать его можно лишь ограниченно — холст не имеет права не появиться.
    let alive = true
    const show = () => { if (alive) setBoardDecided(true) }
    void session.decided.then(show)
    const cap = window.setTimeout(show, DECIDED_MAX_MS)
    return () => { alive = false; window.clearTimeout(cap); session.stop(); ownershipRef.current = null }
  }, [ownershipReady, projectId])

  // Человек вернулся в пассивное окно: просим рабочую вкладку уступить. Доску
  // она отдаст, когда допишет, — перечитывание и возврат интерактива делают
  // обычные пути «доска моя».
  const takeBoardHere = useCallback(async () => {
    const session = ownershipRef.current
    if (!session) return
    setTakingOver(true)
    try { await session.take() } finally { setTakingOver(false) }
  }, [])

  // В пассивном окне первый щелчок по доске — это «работать здесь», а не
  // выделение. Колесо и среднюю кнопку оставляем навигации.
  const workHereOnPointerDown = useCallback((event: { button: number; target: EventTarget | null; preventDefault(): void; stopPropagation(): void }) => {
    if (event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('[data-board-passive-strip]')) return
    event.preventDefault()
    event.stopPropagation()
    void takeBoardHere()
  }, [takeBoardHere])

  const returnBoardHere = useCallback(async () => {
    const session = ownershipRef.current
    if (!session) {
      notify({ kind: 'error', message: t('Failed to restore the board — the server did not respond') })
      return
    }
    setReturningBoard(true)
    claimingRef.current = true
    try {
      const state = await session.claim()
      if (state.status !== 'mine') {
        notify({ kind: 'error', message: t('Failed to restore the board — the server did not respond') })
        return
      }
      if (handoffRef.current) {
        handoffRef.current = null
        setHandoff(null)
        setLoadAttempt((attempt) => attempt + 1)
      }
    } finally {
      claimingRef.current = false
      setReturningBoard(false)
    }
  }, [t])

  useEffect(() => {
    if (!boardUsable || !syncHandle) return
    return browserExternalEditRegistry.registerSink(projectId, (session) => deliverExternalEditSession(store, session, syncHandle))
  }, [boardUsable, projectId, store, syncHandle])
  useEffect(() => {
    if (!boardUsable) return
    const existing = refreshUnsettledLinkPreviews(store).catch(() => {})
    void existing
  }, [boardUsable, store, projectId])
  useEffect(() => {
    if (!boardUsable) return
    const unregisterSink = registerMediaImportSink(projectId, async (task) => {
      if (task.status === 'completed' || task.status === 'error' || task.status === 'cancelled' || task.status === 'interrupted') await store.completeMediaImport(task)
      else store.updateMediaImportProgress(task)
    })
    const unregisterRetry = registerMediaLinkRetryHandler((linkId, entryIds) => { void mediaLinkController.retryFailedLinkEntries(store, projectId, linkId, entryIds).catch(() => {}) })
    return () => { unregisterSink(); unregisterRetry() }
  }, [boardUsable, projectId, store])
  useEffect(() => onCanvasPlace((result, name) => {
    if (!boardUsable) return
    void adoptResultForBoard(result, name, projectRef).then((ready) => store.placeResult(ready, name)).catch((error) => notify({ kind: 'error', message: error instanceof Error ? error.message : 'Could not place result' }))
  }), [boardUsable, projectRef, store])
  useEffect(() => {
    if (!boardUsable) return
    const unregister = registerGenerationFocusSink(projectId, (request) => {
      if (generationFocusTimer !== null) window.clearTimeout(generationFocusTimer)
      const result = store.focusGenerationResults(request.jobIds)
      if (result.canvasIds.length > 0) {
        const timer = window.setTimeout(() => store.clearGenerationFocus(), GENERATION_FOCUS_MS)
        setGenerationFocusTimer(timer)
      } else if (result.archivedIds.length > 0) notify({ kind: 'info', message: 'Result is in Archive', action: { label: 'Open archive', run: openArchive } })
      else if (result.pendingJobIds.length > 0) notify({ kind: 'info', message: 'Result is still being added to the board' })
      else notify({ kind: 'error', message: 'Result deleted or no longer available' })
    })
    return () => { unregister(); if (generationFocusTimer !== null) window.clearTimeout(generationFocusTimer); store.clearGenerationFocus() }
  }, [boardUsable, projectId, store])
  useEffect(() => { setCropTarget(null); store.clearStrokes(); setSketchTarget(null); closeCompare(); const unsubscribe = onSketchTarget((target) => setSketching(Boolean(target))); return () => { unsubscribe(); closeCompare() } }, [projectId, store])

  // Escape exits sketch mode without baking the current strokes. Keep the
  // guard here as well as on the action button: a pending upload must finish
  // before the target is cleared so the new local image is not orphaned.
  function cancelSketch(): void {
    if (sketchBusy) return
    store.clearStrokes()
    setSketchTarget(null)
  }

  useEffect(() => {
    if (!sketching || !visible) return
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelSketch()
        return
      }
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'z') { e.preventDefault(); e.shiftKey ? store.redoStroke() : store.undoStroke() }
      else if (key === 'y') { e.preventDefault(); store.redoStroke() }
    }
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey)
  }, [sketching, visible, sketchBusy, store])

  // Applying the sketch creates a new local image beside the source. A blank
  // sketch deliberately stays open so the user can draw before applying.
  async function finishSketch(): Promise<void> {
    const target = getSketchTarget()
    if (!target || sketchBusy) return
    setSketchBusy(true)
    try {
      const saved = await bakeSketchToNewImage(store, target, boardMediaUploader(projectRef))
      if (!saved) {
        notify({ kind: 'info', message: 'Draw at least one stroke inside the selected picture.' })
        return
      }
      store.clearStrokes()
      setSketchTarget(null)
    } catch (error) {
      notify({ kind: 'error', message: error instanceof Error ? error.message : 'Failed to save sketch' })
    } finally {
      setSketchBusy(false)
    }
  }
  const retryConflictRecovery = async () => { if (!syncHandle) return; setConflictRetrying(true); try { await syncHandle.retryConflictRecovery() } catch (cause) { notify({ kind: 'error', message: cause instanceof Error ? cause.message : 'Failed to save conflict copy' }) } finally { setConflictRetrying(false) } }
  const discardConflictCopy = async () => { const id = conflict?.recoveryProject?.id; if (!id) return; setDiscardingCopy(true); try { await api.deleteProject(id); window.location.reload() } catch (cause) { setDiscardingCopy(false); notify({ kind: 'error', message: cause instanceof Error ? cause.message : 'Failed to remove copy' }) } }
  const openConflictCopy = () => { const id = conflict?.recoveryProject?.id; if (id) window.location.assign(`?project=${encodeURIComponent(`local:${id}`)}`) }
  const boardLoaded = loadState === 'ready' && !boardOpening
  return <div ref={canvasOverlayRef} className={`canvas-space ${sketching ? 'sketching' : ''} ${timelineSession && !timelinePeek ? 'timeline' : ''}`} aria-label={t('Board "{0}"', { 0: projectName })} style={visible ? undefined : { display: 'none' }} onPointerDownCapture={passive ? workHereOnPointerDown : undefined}><div className="canvas-main">
    {boardLoaded && !handoff ? (passive ? <>{/* Только смотреть: readOnly снимает выделение, перенос, горячие клавиши, вставку и перетаскивание файлов. */}<KonvaCanvas store={store} projectId={projectId} projectRef={projectRef} readOnly sketching={false} sketchBusy={false} onSketchDone={() => {}} onSketchCancel={() => {}} visible={visible} /><BoardPassiveStrip takingOver={takingOver} onWorkHere={() => void takeBoardHere()} /></> : <><KonvaCanvas store={store} projectId={projectId} projectRef={projectRef} readOnly={!canEdit} sketching={sketching} sketchBusy={sketchBusy} onSketchDone={() => void finishSketch()} onSketchCancel={cancelSketch} visible={visible} /><>{canEdit && <CanvasOnboarding store={store} />}</>{timelineSession && <TimelineOverlay session={timelineSession} store={store} />}<PromptBar store={store} projectId={projectId} projectSource="local" projectName={projectName} ready chatOpen={chatOpen} onChatOpenChange={onChatOpenChange} /><ArchiveBar store={store} /><AssetBar store={store} />{compareSession?.phase === 'picking' && <ComparePickerBar store={store} session={compareSession} />}{compareSession?.phase === 'viewing' && <Suspense fallback={null}><CompareViewer store={store} session={compareSession} /></Suspense>}<ImportQueuePanel /></>) : loadState === 'loading' || boardOpening ? <div className="canvas-loading" role="status"><BoardLoadingShader /><span>{t('Loading board…')}</span></div> : null}
    {loadState === 'error' && <OperationState title={t('Board failed to load')} detail={t('The server is unavailable or the file cannot be read. An empty canvas will not be saved over the data.')} action={{ label: 'Retry', onClick: () => setLoadAttempt((attempt) => attempt + 1) }} />}
    {handoff && <BoardHandoffState holder={handoff} returning={returningBoard} onReturn={() => void returnBoardHere()} />}
    {(loadState === 'conflict-saving' || loadState === 'conflict') && <ProjectConflictState phase={loadState === 'conflict-saving' ? 'saving' : 'conflict'} conflict={conflict} retrying={conflictRetrying} discarding={discardingCopy} onOpenCopy={openConflictCopy} onUseServer={() => void discardConflictCopy()} onRetry={() => void retryConflictRecovery()} onRepair={() => syncHandle?.resumeInvalidSnapshot()} onResumeMcp={() => syncHandle?.resumeMcpRebase()} onDownload={() => conflict && downloadProjectSnapshot(conflict.local)} />}
  </div></div>
}
