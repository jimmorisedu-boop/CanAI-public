import { api, ApiError } from '../../api'
import { DELIVERY_IMAGE_DIMENSIONS_FAILED } from './konva/mediaProbe'
import { isLostLocalLaunch, isOrphanedLaunch, LOST_LOCAL_LAUNCH, ORPHANED_LAUNCH } from './pendingLaunchState'
import type { CanvasStore } from './konva/canvasStore'
import { zoomToFit } from './konva/cameraOps'
import type { CanvasDoc } from './konva/types'
import { createSaveStatusScope, type SaveStatusScope } from './saveStatusBus'
import {
  restoreGenerationTask,
  trackGeneration,
  type GenerationRegistry,
  type RestoredGenerationTask,
} from './generationRegistry'
import {
  createProjectConflictSnapshot,
  parseProjectConflictError,
  type ProjectConflictSnapshot,
} from './projectConflict'
import { trackMediaImport } from './mediaImportRegistry'
import type { MediaImportTask } from './mediaImportTypes'
import { newId } from '../../ui/ids'
import {
  browserProjectRecoveryStorage,
  type ProjectRecoveryRecord,
  type ProjectRecoveryStorage,
} from './projectRecoveryStorage'
import { recoveryWorthSending, sameSnapshotContent } from './snapshotIdentity'
import { localSnapshotMediaError, missingLocalMediaError } from './localSnapshotValidation'
import { canvasVersion } from '../../../../packages/workspace-changes/canvas'
import type { TaskChangeBoardRunner } from './taskChangeBoardBridge'
import { subscribeProjectEvents as defaultSubscribeProjectEvents, type ProjectLiveEvent } from './projectLiveEvents'

export type { ProjectLiveEvent } from './projectLiveEvents'

const SAVE_DEBOUNCE_MS = 800
// камера сохраняется ЛЕНИВЕЕ контента: каждый тик колеса/панорамы планировал
// полный снапшот через 800 мс — на больших досках это лишняя работа впустую
const CAMERA_DEBOUNCE_MS = 5000
// при смене доски/размонтировании ждём запись; сеть может мигнуть — несколько попыток
const FINAL_FLUSH_ATTEMPTS = 5
const FINAL_FLUSH_RETRY_MS = 400

const MAX_MCP_REBASE_RETRIES = 5
const MCP_REBASE_BACKOFF_MS = [150, 300, 600, 1000, 1500] as const
const MCP_WAIT_REBASE_DELAY_MS = [0, 30, 60, 100, 150] as const
const EXTERNAL_SYNC_RETRY_MS = [500, 1500, 3000, 5000, 8000] as const

function isMcpRebaseConflict(error: unknown): boolean {
  return error instanceof Error
    && (error as { status?: unknown }).status === 409
    && (error as { code?: unknown }).code === 'BOARD_UPDATED_BY_MCP'
}

function emptyCanvasDoc(camera: CanvasDoc['camera'] = { x: 0, y: 0, scale: 1 }): CanvasDoc {
  return { version: 1, items: [], camera }
}

function isCanvasDocPayload(value: unknown): value is CanvasDoc {
  return Boolean(value && typeof value === 'object' && Array.isArray((value as CanvasDoc).items))
}

function permanentLocalSnapshotError(error: unknown): Error | null {
  if (!(error instanceof ApiError) || error.status !== 400) return null
  if (error.code !== 'MISSING_MEDIA' && error.code !== 'INVALID_SNAPSHOT') return null
  return new Error(
    error.message || "The snapshot contains inaccessible media files. Download the JSON and return the original files.",
  )
}

type ProjectGenerationRegistry = Pick<
  GenerationRegistry,
  'trackGeneration' | 'restoreGenerationTask'
>

const browserGenerationRegistry: ProjectGenerationRegistry = {
  trackGeneration,
  restoreGenerationTask,
}

export function restoreProjectGenerationTasks(
  store: CanvasStore,
  projectId: string,
  registry: ProjectGenerationRegistry = browserGenerationRegistry,
  options: { repairLocalFailures?: boolean; now?: number } = {},
): void {
  const target = { kind: 'canvas' as const, projectId }
  const mediaImports = new Map<string, MediaImportTask>()
  const now = options.now ?? Date.now()
  for (const pending of store.getPending()) {
    // Карточку без номера задачи никто не завершит: запустившая её вкладка
    // закрылась раньше, чем номер пришёл. Красим её сбоем, чтобы её можно было
    // убрать; на планшете — только показом (см. BoardItemView), как и у
    // потерянного местного запуска ниже.
    if (isOrphanedLaunch(pending, now)) {
      if (options.repairLocalFailures !== false) store.failPendingById(pending.id, ORPHANED_LAUNCH)
      continue
    }
    if (!pending.jobId || pending.jobId.startsWith('macro:')) continue
    // Скачивание по ссылке приносит только картинки и видео: со звуком его
    // карточка работать не умеет, а заглушка звука сюда попасть может только
    // от генерации — там свой путь восстановления, ниже.
    if (pending.taskType === 'media-import' && (pending.kind === 'image' || pending.kind === 'video') && pending.sourceLinkId && pending.importEntryId) {
      const link = store.getItem(pending.sourceLinkId)?.link
      if (!link) continue
      const existing = mediaImports.get(pending.jobId) ?? {
        id: pending.jobId,
        sourceUrl: link.normalizedUrl || link.url,
        provider: link.provider,
        status: 'downloading',
        createdAt: pending.startedAt,
        updatedAt: pending.startedAt,
        items: [],
      }
      existing.items.push({
        id: pending.importEntryId,
        kind: pending.kind,
        title: pending.label,
        aspectRatio: pending.w / pending.h,
        status: pending.status === 'loading' ? 'downloading' : 'error',
        downloadedBytes: pending.downloadedBytes ?? 0,
        totalBytes: pending.totalBytes,
        percent: pending.percent,
        stage: pending.stage,
        error: pending.error,
      })
      mediaImports.set(pending.jobId, existing)
      continue
    }
    if (isLostLocalLaunch(pending)) {
      // local: создаётся только для неудавшегося запуска. Старые версии могли
      // сохранить идентификатор отдельно от ошибки. Облачную чужую карточку
      // показываем как сбой, не отправляя системную правку от другого устройства.
      if (options.repairLocalFailures !== false) store.failPendingByJob(pending.jobId, LOST_LOCAL_LAUNCH)
      registry.restoreGenerationTask({ jobId: pending.jobId, jobKind: pending.kind, target,
        state: 'error', error: LOST_LOCAL_LAUNCH, launch: pending.launch, createdAt: pending.startedAt })
      continue
    }
    if (pending.status === 'loading' || pending.error === DELIVERY_IMAGE_DIMENSIONS_FAILED) {
      if (!pending.jobId.startsWith('local:')) {
        registry.trackGeneration(
          // Карточка известна — пусть задача помнит её номер (см. GenerationTarget).
          { ...target, placeholderId: pending.id },
          pending.jobId,
          pending.kind,
          pending.retry,
          pending.launch,
        )
      }
      continue
    }
    const task: RestoredGenerationTask = {
      jobId: pending.jobId,
      jobKind: pending.kind,
      target,
      state: pending.error === 'Cancelled' || pending.error === 'отменено' ? 'cancelled' : 'error',
      error: pending.error,
      retry: pending.retry,
      launch: pending.launch,
      createdAt: pending.startedAt,
    }
    registry.restoreGenerationTask(task)
  }

  for (const task of mediaImports.values()) {
    if (!task.items.some((item) => item.status === 'downloading')) {
      task.status = 'error'
      task.error = "Failed to download media"
    }
    const linkId = store.getPending().find((pending) => pending.jobId === task.id)?.sourceLinkId
    if (linkId) trackMediaImport(projectId, linkId, task)
  }

  for (const item of [...store.getItems(), ...store.getArchive()]) {
    if (item.kind === 'link' || item.kind === 'ink') continue
    if (!item.sourceJobId || item.sourceJobId.startsWith('local:')) continue
    const legacyMacroName = item.sourceJobId.startsWith('macro-')
      ? /^(?:Macro|Макрос):\s*(.+)$/u.exec(item.prompt ?? '')?.[1] : undefined
    registry.restoreGenerationTask({
      jobId: item.sourceJobId,
      jobKind: item.kind,
      target,
      state: 'done',
      launch: item.sourceLaunch ?? (legacyMacroName ? {
        launchId: `macro_${item.sourceJobId}`, projectId, promptPreview: legacyMacroName,
        modelName: 'Macro', variantCount: 1, variantIndex: 1, createdAt: 0,
      } : undefined),
      createdAt: item.sourceLaunch?.createdAt ?? 0,
    })
  }
}

export type ProjectLoadState = 'loading' | 'ready' | 'error' | 'conflict-saving' | 'conflict'

const activeProjectFlushers = new Map<string, () => Promise<{ revision: number }>>()

export async function flushActiveLocalProject(projectId: string): Promise<void> {
  const flush = activeProjectFlushers.get(projectId)
  if (flush) await flush()
}

export interface ProjectSyncHandle {
  runTaskChange?: TaskChangeBoardRunner
  flushAndWait(): Promise<{ revision: number }>
  retryConflictRecovery(): Promise<ProjectConflictSnapshot>
  /**
   * Return an invalid local snapshot to the editable canvas. The durable
   * recovery record stays in place until a repaired document is confirmed by
   * the server, so choosing this action can never discard the JSON-only copy.
   */
  resumeInvalidSnapshot(): void
  /**
   * Dismiss a transient MCP rebase wall and continue watching/editing live on
   * the canvas while auto-rebasing local edits in the background.
   */
  resumeMcpRebase(): void
  dispose(): Promise<void>
}

// Один CanvasStore переживает смену доски и повторное открытие. Ответ старой
// async-загрузки поэтому нельзя отличить по самому store: нумеруем попытки и
// разрешаем им применять документ/состояние только пока они остаются текущими.
const projectLoadEpochs = new WeakMap<object, number>()

function nextProjectLoadEpoch(store: object): number {
  const epoch = (projectLoadEpochs.get(store) ?? 0) + 1
  projectLoadEpochs.set(store, epoch)
  return epoch
}

const STALE_PROJECT_LOAD_ERROR = new Error("Board load is stale")

function clearSavedRecovery(
  storage: ProjectRecoveryStorage,
  projectId: string,
  snapshot?: CanvasDoc,
  expectedRecord?: { updatedAt: number; snapshot: CanvasDoc },
) {
  const pending = storage.load(projectId)
  // A newer recovery record can belong to another tab. Keep it even when this
  // tab has just confirmed its own copy. Match both the timestamp and the
  // snapshot that this attempt actually wrote: two tabs can observe the same
  // Date.now() tick, and a timestamp alone would let one clear the other's
  // record. The latest snapshot may differ (for example after a camera-only
  // edit), so it is intentionally not used for this ownership check.
  if (pending && expectedRecord && (
    pending.updatedAt !== expectedRecord.updatedAt
    || JSON.stringify(pending.snapshot) !== JSON.stringify(expectedRecord.snapshot)
  )) {
    return { cleared: true, durable: true }
  }
  // Другая вкладка могла оставить более свежую правку, пока ждали ответ.
  // Удаляем только тот снимок, сохранение которого действительно подтверждено.
  if (pending && !expectedRecord && snapshot && JSON.stringify(pending.snapshot) !== JSON.stringify(snapshot)) {
    return { cleared: true, durable: true }
  }
  return storage.clear(projectId)
}

function staleProjectSyncHandle(saveStatusScope?: SaveStatusScope): ProjectSyncHandle {
  saveStatusScope?.dispose()
  return {
    flushAndWait: () => Promise.reject(STALE_PROJECT_LOAD_ERROR),
    retryConflictRecovery: () => Promise.reject(STALE_PROJECT_LOAD_ERROR),
    resumeInvalidSnapshot: () => {},
    resumeMcpRebase: () => {},
    dispose: async () => {},
  }
}

export interface ProjectSyncDeps {
  loadProject(projectId: string): ReturnType<typeof api.loadProject>
  saveProject(
    projectId: string,
    snapshot: CanvasDoc,
    revision: number,
    conflictKey: string,
  ): ReturnType<typeof api.saveProject>
  subscribeProjectEvents?(
    projectId: string,
    onEvent: (event: ProjectLiveEvent) => void,
  ): () => void
  schedule?(callback: () => void, delayMs: number): unknown
  unschedule?(timer: unknown): void
  sleep?(delayMs: number): Promise<void>
  onHidden?(callback: () => void): () => void
  createConflictKey?(): string
  recoveryStorage?: ProjectRecoveryStorage
}

function mergeByKey<T>(
  baseList: readonly T[],
  nowList: readonly T[],
  remoteList: readonly T[],
  keyOf: (entry: T) => string,
): T[] {
  const baseMap = new Map(baseList.map((entry) => [keyOf(entry), entry]))
  const nowMap = new Map(nowList.map((entry) => [keyOf(entry), entry]))
  const remoteMap = new Map(remoteList.map((entry) => [keyOf(entry), entry]))
  const keys = new Set([...remoteMap.keys(), ...nowMap.keys()])
  const merged: T[] = []
  for (const key of keys) {
    const picked = canvasVersion(baseMap.get(key)) === canvasVersion(nowMap.get(key))
      ? remoteMap.get(key)
      : nowMap.get(key)
    if (picked !== undefined) merged.push(picked)
  }
  return merged
}

function mergeExternalCanvasDoc(
  base: CanvasDoc,
  current: CanvasDoc,
  server: CanvasDoc,
): CanvasDoc {
  const launchIds: string[] = []
  const seen = new Set<string>()
  for (const id of [...(current.handledGenerationLaunchIds ?? []), ...(server.handledGenerationLaunchIds ?? [])]) {
    if (typeof id !== 'string' || seen.has(id)) continue
    seen.add(id)
    launchIds.push(id)
  }
  let items = mergeByKey(base.items ?? [], current.items ?? [], server.items ?? [], (item) => item.id)
  const baseJobIds = new Set((base.items ?? []).map((item) => item.sourceJobId).filter((id): id is string => Boolean(id)))
  const serverIds = new Set((server.items ?? []).map((item) => item.id))
  const currentIds = new Set((current.items ?? []).map((item) => item.id))
  const currentCountByJob = new Map<string, number>()
  for (const item of current.items ?? []) {
    if (item.sourceJobId) currentCountByJob.set(item.sourceJobId, (currentCountByJob.get(item.sourceJobId) ?? 0) + 1)
  }
  const serverJobs = new Set(
    (server.items ?? [])
      .map((item) => item.sourceJobId)
      .filter((jid): jid is string => typeof jid === 'string' && jid.length > 0 && !baseJobIds.has(jid)),
  )
  items = items.filter((item) => {
    const jid = item.sourceJobId
    if (!jid || !serverJobs.has(jid)) return true
    if (serverIds.has(item.id)) return true
    return !(currentIds.has(item.id) && currentCountByJob.get(jid) === 1)
  })
  return {
    version: 1,
    items,
    camera: current.camera,
    assets: mergeByKey(base.assets ?? [], current.assets ?? [], server.assets ?? [], (asset) => String(asset.slot)),
    archive: mergeByKey(base.archive ?? [], current.archive ?? [], server.archive ?? [], (item) => item.id),
    pending: mergeByKey(base.pending ?? [], current.pending ?? [], server.pending ?? [], (entry) => entry.id),
    ...(launchIds.length > 0 ? { handledGenerationLaunchIds: launchIds.slice(-100) } : {}),
  }
}

type SaveWaiter = {
  targetVersion: number
  resolve(value: { revision: number }): void
  reject(error: Error): void
}

async function migrateInlineMedia(snapshot: unknown): Promise<{ snapshot: unknown; changed: boolean }> {
  if (!snapshot || typeof snapshot !== 'object') return { snapshot, changed: false }
  const doc = snapshot as CanvasDoc
  if (!Array.isArray(doc.items)) return { snapshot, changed: false }
  let changed = false
  const items = doc.items.map((item) => ({ ...item }))
  const assets = Array.isArray(doc.assets) ? doc.assets.map((asset) => ({ ...asset })) : undefined
  // Архив тоже переносим: без этого его старый base64 было некому превратить в
  // файл, и sanitizeArchive выбрасывал запись при загрузке — заархивированная
  // картинка исчезала, хотя архив обещан как «снят с холста, но НЕ потерян».
  const archive = Array.isArray(doc.archive) ? doc.archive.map((entry) => ({ ...entry })) : undefined

  const isInline = (src?: string): boolean =>
    Boolean(src?.startsWith('data:image/') || src?.startsWith('data:video/'))

  for (const collection of [items, assets ?? [], archive ?? []]) {
    for (const entry of collection as Array<{ src?: string; mime?: string }>) {
      if (!isInline(entry.src)) continue
      const uploaded = await api.uploadAsset(entry.src!)
      entry.src = uploaded.url
      entry.mime = uploaded.mime
      changed = true
    }
  }

  return { snapshot: changed ? { ...doc, items, assets, archive } : snapshot, changed }
}

// Основной холст доски хранится на сервере в data/projects/<id>/project.json
// (только ссылки /media/…, без base64). Браузерное recovery-хранилище держит
// только последний несохранённый снимок до подтверждения сервером.
export async function initProjectSync(
  store: CanvasStore,
  projectId: string,
  onLoadState?: (state: ProjectLoadState) => void,
  onConflict?: (conflict: ProjectConflictSnapshot | null) => void,
  deps: ProjectSyncDeps = {
    loadProject: (id) => api.loadProject(id),
    saveProject: (id, snapshot, revision, conflictKey) => api.saveProject(id, snapshot, revision, conflictKey),
  },
  onLoadError?: (error: unknown) => void,
): Promise<ProjectSyncHandle> {
  const loadEpoch = nextProjectLoadEpoch(store)
  const saveStatusScope = createSaveStatusScope()
  const isCurrentAttempt = () => projectLoadEpochs.get(store) === loadEpoch
  const reportLoadState = (state: ProjectLoadState): void => {
    if (isCurrentAttempt()) onLoadState?.(state)
  }
  const reportConflict = (conflict: ProjectConflictSnapshot | null): void => {
    if (isCurrentAttempt()) onConflict?.(conflict)
  }
  const reportLoadError = (error: unknown): void => {
    if (isCurrentAttempt()) onLoadError?.(error)
  }
  const updateSaveStatus = (status: Parameters<SaveStatusScope['set']>[0]): void => {
    if (isCurrentAttempt()) saveStatusScope.set(status)
  }
  const scheduleTimer = deps.schedule ?? ((callback, delayMs) => window.setTimeout(callback, delayMs))
  const unscheduleTimer = deps.unschedule ?? ((timer) => window.clearTimeout(timer as number))
  const wait = deps.sleep ?? ((delayMs) => new Promise<void>((resolve) => window.setTimeout(resolve, delayMs)))
  const recoveryStorage = deps.recoveryStorage ?? browserProjectRecoveryStorage
  const subscribeHidden = deps.onHidden ?? ((callback) => {
    const listener = () => {
      if (document.visibilityState === 'hidden') callback()
    }
    document.addEventListener('visibilitychange', listener)
    return () => document.removeEventListener('visibilitychange', listener)
  })
  const conflictKey = deps.createConflictKey?.() ?? newId()
  reportLoadState('loading')
  let revision = 0
  let bootstrapConflict: ProjectConflictSnapshot | null = null
  let bootstrapRecoveryAttempt: {
    revision: number
    conflictKey: string
    mode?: 'mcp-rebase'
    originalSnapshot?: CanvasDoc
    baseSnapshot?: CanvasDoc
  } | null = null
  let hadPendingRecovery = false
  try {
    const loaded = await deps.loadProject(projectId)
    if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
    revision = loaded.revision
    const migrated = await migrateInlineMedia(loaded.snapshot)
    if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
    if (migrated.changed) {
      const saved = await deps.saveProject(projectId, migrated.snapshot as CanvasDoc, revision, conflictKey)
      if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
      revision = saved.revision
    }
    let snapshotToLoad = migrated.snapshot as CanvasDoc | null
    const loadedSnapshotError = localSnapshotMediaError(snapshotToLoad)
      ?? missingLocalMediaError(loaded.missingMedia ?? [])
    if (loadedSnapshotError) {
      // Старый экспорт мог сохранить view-ссылки сетевой доски или ссылку на
      // уже отсутствующий способ хранения. Не заменяем такой документ пустым и
      // не пытаемся записать его обратно: JSON остаётся доступен для явного
      // восстановления после возвращения исходных файлов.
      bootstrapConflict = createProjectConflictSnapshot(
        snapshotToLoad ?? { version: 1, items: [], camera: { x: 0, y: 0, scale: 1 } },
        revision,
        null,
        'needs-retry',
        'invalid-snapshot',
      )
      updateSaveStatus('error')
      console.warn("[CanAI] local snapshot contains inaccessible media:", loadedSnapshotError)
    }
    let pendingRecovery: ProjectRecoveryRecord | null = null
    try {
      pendingRecovery = recoveryStorage.load(projectId)
    } catch (recoveryError) {
      // The default adapter contains its own fallback, but an injected adapter
      // may fail. Keep the server document visible and mark the save state.
      updateSaveStatus('error')
      console.warn("[CanAI] failed to read deferred board:", recoveryError)
    }
    if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
    // ⚠️ Отложенный снимок, совпадающий с серверным, восстанавливать НЕЧЕГО, а
    // отправка со старым номером ревизии рождает конфликтную копию на ровном
    // месте — и человек видит вторую доску, ничего для этого не сделав
    // (жалоба 18.09.2026, см. snapshotIdentity.ts).
    if (pendingRecovery && !recoveryWorthSending(pendingRecovery.snapshot, snapshotToLoad)) {
      const cleared = clearSavedRecovery(
        recoveryStorage,
        projectId,
        pendingRecovery.snapshot,
        { updatedAt: pendingRecovery.updatedAt, snapshot: pendingRecovery.snapshot },
      )
      if (!cleared.cleared) console.warn("[CanAI] failed to clear pending board:", cleared.error)
      pendingRecovery = null
    }
    if (
      pendingRecovery
      && pendingRecovery.baseSnapshot
      && sameSnapshotContent(pendingRecovery.snapshot, pendingRecovery.baseSnapshot)
    ) {
      // Camera-only recovery never needs to compete with active MCP writes on open:
      // adopt the local camera onto the loaded board and clear the slot cleanly.
      if (isCanvasDocPayload(snapshotToLoad)) {
        snapshotToLoad = { ...snapshotToLoad, camera: pendingRecovery.snapshot.camera }
      }
      const cleared = clearSavedRecovery(
        recoveryStorage,
        projectId,
        pendingRecovery.snapshot,
        { updatedAt: pendingRecovery.updatedAt, snapshot: pendingRecovery.snapshot },
      )
      if (!cleared.cleared) console.warn("[CanAI] failed to clear camera-only pending board:", cleared.error)
      pendingRecovery = null
    }
    hadPendingRecovery = pendingRecovery !== null
    const pendingRecoveryError = pendingRecovery
      ? localSnapshotMediaError(pendingRecovery.snapshot)
      : null
    if (pendingRecovery && !loadedSnapshotError && pendingRecoveryError) {
      // Recovery обязано оставаться durable, но отправлять заведомо
      // непереносимый снимок бессмысленно — сервер отвергнет его снова.
      bootstrapConflict = createProjectConflictSnapshot(
        pendingRecovery.snapshot,
        revision,
        null,
        'needs-retry',
        'invalid-snapshot',
      )
      updateSaveStatus('error')
      console.warn("[CanAI] deferred local snapshot contains inaccessible media:", pendingRecoveryError)
    } else if (pendingRecovery && !loadedSnapshotError) {
      try {
        // Use the revision from the failed attempt. If another device changed
        // the project meanwhile, the existing 409 path must reject this copy
        // instead of silently replacing the newer server document.
        // ⚠️ Досылаем под ключом ТОЙ вкладки, что писала снимок: если сервер
        // успел записать её последнюю правку и упал, не ответив, он узнает
        // свои же записи и не станет делать конфликтную копию.
        const saved = await deps.saveProject(
          projectId,
          pendingRecovery.snapshot,
          pendingRecovery.revision,
          pendingRecovery.conflictKey ?? conflictKey,
        )
        if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
        revision = saved.revision
        snapshotToLoad = structuredClone(pendingRecovery.snapshot)
        const cleared = clearSavedRecovery(
          recoveryStorage,
          projectId,
          pendingRecovery.snapshot,
          { updatedAt: pendingRecovery.updatedAt, snapshot: pendingRecovery.snapshot },
        )
        if (!cleared.cleared) {
          updateSaveStatus('error')
          console.warn("[CanAI] failed to clear pending board:", cleared.error)
        } else if (cleared.durable) {
          updateSaveStatus('saved')
        }
      } catch (recoveryError) {
        if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
        // Пока сервер не подтвердил отдельную копию, recovery остаётся.
        // После подтверждения повторная отправка создавала новую копию
        // при каждом входе, включая «Продолжить с последней версией».
        if (isMcpRebaseConflict(recoveryError)) {
          const fallbackRevision = revision
          let latestRevision = fallbackRevision
          let candidateDoc = pendingRecovery.snapshot
          let rebased = false
          let terminalError: unknown = null
          for (let attempt = 0; attempt < MAX_MCP_REBASE_RETRIES; attempt += 1) {
            try {
              const latest = await deps.loadProject(projectId)
              if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
              latestRevision = latest.revision
              const serverDoc = isCanvasDocPayload(latest.snapshot)
                ? latest.snapshot
                : emptyCanvasDoc(pendingRecovery.snapshot.camera)
              snapshotToLoad = serverDoc
              revision = latest.revision
              candidateDoc = mergeExternalCanvasDoc(
                pendingRecovery.baseSnapshot ?? emptyCanvasDoc(serverDoc.camera),
                pendingRecovery.snapshot,
                serverDoc,
              )
              const rebasedSave = await deps.saveProject(
                projectId,
                candidateDoc,
                latest.revision,
                pendingRecovery.conflictKey ?? conflictKey,
              )
              if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
              revision = rebasedSave.revision
              snapshotToLoad = structuredClone(candidateDoc)
              const cleared = clearSavedRecovery(
                recoveryStorage,
                projectId,
                pendingRecovery.snapshot,
                { updatedAt: pendingRecovery.updatedAt, snapshot: pendingRecovery.snapshot },
              )
              updateSaveStatus(cleared.cleared ? 'saved' : 'error')
              bootstrapRecoveryAttempt = null
              bootstrapConflict = null
              rebased = true
              break
            } catch (rebaseError) {
              if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
              terminalError = rebaseError
              if (isMcpRebaseConflict(rebaseError) && attempt + 1 < MAX_MCP_REBASE_RETRIES) {
                await wait(MCP_REBASE_BACKOFF_MS[attempt] ?? 1000)
                if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
                continue
              }
              break
            }
          }
          if (!rebased) {
            const parsedRebase = parseProjectConflictError(terminalError)
            if (parsedRebase?.recoveryProject) {
              bootstrapConflict = createProjectConflictSnapshot(
                candidateDoc,
                parsedRebase.serverRevision,
                parsedRebase.recoveryProject,
                'saved',
              )
              try {
                const cleared = clearSavedRecovery(
                  recoveryStorage,
                  projectId,
                  pendingRecovery.snapshot,
                  { updatedAt: pendingRecovery.updatedAt, snapshot: pendingRecovery.snapshot },
                )
                updateSaveStatus(cleared.cleared ? 'saved' : 'error')
              } catch {
                updateSaveStatus('error')
              }
            } else {
              bootstrapRecoveryAttempt = {
                revision: latestRevision,
                conflictKey: pendingRecovery.conflictKey ?? conflictKey,
                mode: 'mcp-rebase',
                originalSnapshot: pendingRecovery.snapshot,
                ...(pendingRecovery.baseSnapshot ? { baseSnapshot: pendingRecovery.baseSnapshot } : {}),
              }
              bootstrapConflict = createProjectConflictSnapshot(
                candidateDoc,
                latestRevision,
                null,
                'needs-retry',
                'mcp-rebase',
              )
              updateSaveStatus('error')
            }
          }
          console.warn("[CanAI] deferred board hit MCP update:", recoveryError)
        } else {
          const parsed = parseProjectConflictError(recoveryError)
          if (!parsed) {
            bootstrapRecoveryAttempt = {
              revision: pendingRecovery.revision,
              conflictKey: pendingRecovery.conflictKey ?? conflictKey,
              originalSnapshot: pendingRecovery.snapshot,
            }
          }
          bootstrapConflict = createProjectConflictSnapshot(
            pendingRecovery.snapshot,
            parsed?.serverRevision ?? revision,
            parsed?.recoveryProject ?? null,
            parsed?.recoveryProject ? 'saved' : 'needs-retry',
          )
          if (parsed?.recoveryProject) {
            try {
              const cleared = clearSavedRecovery(
                recoveryStorage,
                projectId,
                pendingRecovery.snapshot,
                { updatedAt: pendingRecovery.updatedAt, snapshot: pendingRecovery.snapshot },
              )
              updateSaveStatus(cleared.cleared ? 'saved' : 'error')
            } catch {
              updateSaveStatus('error')
            }
          } else {
            updateSaveStatus('error')
          }
          console.warn("[CanAI] failed to restore deferred board:", recoveryError)
        }
      }
    }
    if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
    // Пока загрузка не закончилась, CanvasSpace не монтирует интерактивный
    // холст, поэтому remote snapshot можно применить без гонки с вводом.
    store.loadDoc(snapshotToLoad)
    restoreProjectGenerationTasks(store, projectId)
  } catch (err) {
    if (!isCurrentAttempt()) return staleProjectSyncHandle(saveStatusScope)
    console.warn("[CanAI] failed to load board:", err)
    // доска НЕ загрузилась — автосейв не включаем: иначе первое же действие
    // пользователя записало бы почти пустой холст поверх настоящего project.json
    reportLoadState('error')
    reportLoadError(err)
    const loadError = err instanceof Error ? err : new Error("Failed to load board")
    saveStatusScope.dispose()
    return {
      flushAndWait: () => Promise.reject(loadError),
      retryConflictRecovery: () => Promise.reject(loadError),
      resumeInvalidSnapshot: () => {},
      resumeMcpRebase: () => {},
      dispose: async () => {},
    }
  }
  reportLoadState('ready')

  let timer: unknown
  let retryTimer: unknown
  let externalSyncRetryTimer: unknown
  let latestRemoteRevision = revision
  let externalSyncFailures = 0
  let changeVersion = 0
  let savedVersion = 0
  let contentChangeVersion = 0
  let savedContentVersion = 0
  let saving = false
  let externalSyncing = false
  let pendingExternalSync = false
  let pendingRebaseDelayMs: number | null = null
  let acceptingExternalViewport = false
  let pendingViewportAction: Extract<ProjectLiveEvent, { type: 'board.viewport' }>['action'] | null = null
  let mcpRebaseRetries = 0
  let taskChangeRunning = false
  let taskChangeAdmitted = false
  let acceptingTaskSnapshot = false
  let disposed = false
  let conflict = bootstrapConflict !== null
  let lastConfirmedDoc: CanvasDoc = structuredClone(store.toDoc())
  // после unmount ещё можно (и нужно) дописать последний снапшот
  let finalizing = false
  // снимок, снятый при dispose — store мог уже смениться/очиститься
  let frozenSnapshot: CanvasDoc | null = null
  const waiters = new Set<SaveWaiter>()
  let conflictError: Error | null = null
  let conflictSnapshot: ProjectConflictSnapshot | null = bootstrapConflict
  if (bootstrapConflict?.reason === 'invalid-snapshot') {
    conflictError = localSnapshotMediaError(bootstrapConflict.local)
      ?? new Error("The snapshot contains inaccessible media files")
  } else if (bootstrapConflict?.reason === 'mcp-rebase') {
    conflictError = new Error('External AI (MCP) updated the board while your changes were saving. Click Retry to merge and save your changes.')
  }
  let recoveryRecord: { updatedAt: number; snapshot: CanvasDoc } | null = null
  let recoveryStorageWarningShown = false
  if (bootstrapConflict) {
    reportConflict(bootstrapConflict)
    reportLoadState('conflict')
  }

  const persistRecoverySnapshot = (snapshot: CanvasDoc): void => {
    if (!isCurrentAttempt()) return
    try {
      // Keep a per-attempt marker so a confirmed conflict copy can remove the
      // exact recovery record this sync wrote, even when the latest snapshot
      // changed only in camera state while the request was in flight.
      const updatedAt = Math.max(Date.now(), (recoveryRecord?.updatedAt ?? 0) + 1)
      const persistedSnapshot = structuredClone(snapshot)
      const persistedBaseSnapshot = structuredClone(lastConfirmedDoc)
      const result = recoveryStorage.save({
        projectId,
        snapshot: persistedSnapshot,
        baseSnapshot: persistedBaseSnapshot,
        revision,
        updatedAt,
        conflictKey,
      })
      recoveryRecord = { updatedAt, snapshot: persistedSnapshot }
      if (!result.durable) {
        updateSaveStatus('error')
        if (!recoveryStorageWarningShown) {
          recoveryStorageWarningShown = true
          console.warn("[CanAI] the deferred board is stored only in memory:", result.error)
        }
      }
    } catch (error) {
      updateSaveStatus('error')
      if (!recoveryStorageWarningShown) {
        recoveryStorageWarningShown = true
        console.warn("[CanAI] failed to save pending board:", error)
      }
    }
  }

  const clearRecoverySnapshot = (confirmedSnapshot?: CanvasDoc): boolean => {
    if (!isCurrentAttempt()) return false
    try {
      const result = confirmedSnapshot || recoveryRecord !== null
        ? clearSavedRecovery(
          recoveryStorage,
          projectId,
          confirmedSnapshot,
          recoveryRecord ?? undefined,
        )
        : recoveryStorage.clear(projectId)
      if (!result.cleared) {
        updateSaveStatus('error')
        console.warn("[CanAI] failed to clear pending board:", result.error)
        return false
      }
      return true
    } catch (error) {
      updateSaveStatus('error')
      console.warn("[CanAI] failed to clear pending board:", error)
      return false
    }
  }

  // A server snapshot can itself contain stale local links (for example after
  // a manual media-folder move). Keep it in the same durable recovery slot as
  // an unsent edit before showing the conflict screen; the JSON button is then
  // backed by storage even if the tab is closed before the missing files are
  // restored.
  if (bootstrapConflict?.reason === 'invalid-snapshot' && !hadPendingRecovery) {
    persistRecoverySnapshot(bootstrapConflict.local)
  }

  const hasUnsavedContent = (): boolean => savedContentVersion < contentChangeVersion
  const hasUnsavedCameraOnly = (): boolean => savedVersion < changeVersion && !hasUnsavedContent()

  const resolveWaiters = () => {
    for (const waiter of [...waiters]) {
      if (waiter.targetVersion > savedVersion) continue
      waiters.delete(waiter)
      waiter.resolve({ revision })
    }
  }

  const rejectWaiters = (error: Error) => {
    for (const waiter of waiters) waiter.reject(error)
    waiters.clear()
  }

  const save = async (): Promise<void> => {
    if (!isCurrentAttempt() || saving || (externalSyncing && !disposed && !finalizing) || taskChangeRunning || conflict || savedVersion >= changeVersion) return
    saving = true
    try {
      while (isCurrentAttempt() && !conflict && savedVersion < changeVersion) {
        const targetVersion = changeVersion
        const targetContentVersion = contentChangeVersion
        const saveHadContentChanges = savedContentVersion < targetContentVersion
        const snapshot = frozenSnapshot ?? store.toDoc()
        updateSaveStatus('saving')
        persistRecoverySnapshot(snapshot)
        const localSnapshotError = localSnapshotMediaError(snapshot)
        if (localSnapshotError) {
          // Не гоняем один и тот же заведомо отвергаемый документ по сети:
          // recovery уже сохранён, а после возвращения файлов или удаления
          // битого объекта следующая мутация снова сможет пройти.
          conflict = true
          conflictError = localSnapshotError
          conflictSnapshot = createProjectConflictSnapshot(
            snapshot,
            revision,
            null,
            'needs-retry',
            'invalid-snapshot',
          )
          updateSaveStatus('error')
          rejectWaiters(localSnapshotError)
          reportConflict(conflictSnapshot)
          reportLoadState('conflict')
          return
        }
        try {
          const result = await deps.saveProject(projectId, snapshot, revision, conflictKey)
          if (!isCurrentAttempt()) {
            rejectWaiters(STALE_PROJECT_LOAD_ERROR)
            return
          }
          revision = result.revision
          savedVersion = targetVersion
          savedContentVersion = targetContentVersion
          mcpRebaseRetries = 0
          lastConfirmedDoc = structuredClone(snapshot)
          resolveWaiters()
        } catch (err) {
          if (!isCurrentAttempt()) {
            // A load for the same store may have superseded this sync while
            // the request was in flight. Do not leave callers waiting on a
            // receipt that can no longer be fulfilled by the stale handle.
            rejectWaiters(STALE_PROJECT_LOAD_ERROR)
            return
          }
          if (isMcpRebaseConflict(err)) {
            if (!saveHadContentChanges && !hasUnsavedContent()) {
              clearRecoverySnapshot(snapshot)
              if (disposed || finalizing || frozenSnapshot !== null) {
                for (let camAttempt = 0; camAttempt < 2; camAttempt += 1) {
                  const latest = await deps.loadProject(projectId).catch(() => null)
                  if (!isCurrentAttempt()) {
                    rejectWaiters(STALE_PROJECT_LOAD_ERROR)
                    return
                  }
                  if (!latest || !isCanvasDocPayload(latest.snapshot)) break
                  const mergedCam: CanvasDoc = { ...latest.snapshot, camera: snapshot.camera }
                  try {
                    const savedCam = await deps.saveProject(projectId, mergedCam, latest.revision, conflictKey)
                    if (!isCurrentAttempt()) {
                      rejectWaiters(STALE_PROJECT_LOAD_ERROR)
                      return
                    }
                    revision = savedCam.revision
                    savedVersion = targetVersion
                    savedContentVersion = targetContentVersion
                    lastConfirmedDoc = structuredClone(mergedCam)
                    if (savedVersion >= changeVersion) {
                      clearRecoverySnapshot(snapshot)
                      updateSaveStatus('saved')
                    }
                    resolveWaiters()
                    return
                  } catch (camErr) {
                    if (!isMcpRebaseConflict(camErr)) break
                    await wait(MCP_WAIT_REBASE_DELAY_MS[camAttempt + 1] ?? 100)
                  }
                }
                savedVersion = changeVersion
                savedContentVersion = contentChangeVersion
                clearRecoverySnapshot(snapshot)
                updateSaveStatus('saved')
                resolveWaiters()
                return
              }
              mcpRebaseRetries = 0
              pendingExternalSync = true
              updateSaveStatus('saved')
              if (waiters.size > 0) {
                pendingRebaseDelayMs = MCP_WAIT_REBASE_DELAY_MS[0]!
              } else {
                pendingRebaseDelayMs = null
                if (timer !== undefined) {
                  unscheduleTimer(timer)
                  timer = undefined
                }
                pendingDelay = CAMERA_DEBOUNCE_MS
                timer = scheduleTimer(() => {
                  timer = undefined
                  pendingDelay = Infinity
                  void save()
                }, CAMERA_DEBOUNCE_MS)
              }
              return
            }
            if (!disposed && !finalizing && frozenSnapshot === null && waiters.size === 0) {
              mcpRebaseRetries += 1
              pendingExternalSync = true
              pendingRebaseDelayMs = MCP_REBASE_BACKOFF_MS[Math.min(mcpRebaseRetries - 1, MCP_REBASE_BACKOFF_MS.length - 1)]!
              updateSaveStatus('saving')
              return
            }
            if (mcpRebaseRetries < MAX_MCP_REBASE_RETRIES) {
              mcpRebaseRetries += 1
              if (!disposed && !finalizing && frozenSnapshot === null) {
                pendingExternalSync = true
                pendingRebaseDelayMs = MCP_WAIT_REBASE_DELAY_MS[Math.min(mcpRebaseRetries - 1, MCP_WAIT_REBASE_DELAY_MS.length - 1)]!
                return
              }
              if (mcpRebaseRetries > 1) {
                await wait(MCP_WAIT_REBASE_DELAY_MS[Math.min(mcpRebaseRetries - 2, MCP_WAIT_REBASE_DELAY_MS.length - 1)]!)
                if (!isCurrentAttempt()) {
                  rejectWaiters(STALE_PROJECT_LOAD_ERROR)
                  return
                }
              }
              const loaded = await deps.loadProject(projectId).catch(() => null)
              if (!isCurrentAttempt()) {
                rejectWaiters(STALE_PROJECT_LOAD_ERROR)
                return
              }
              if (loaded && isCanvasDocPayload(loaded.snapshot)) {
                const merged = mergeExternalCanvasDoc(lastConfirmedDoc, snapshot, loaded.snapshot)
                revision = loaded.revision
                lastConfirmedDoc = structuredClone(loaded.snapshot)
                if (frozenSnapshot !== null) {
                  frozenSnapshot = merged
                } else {
                  store.applyExternalSnapshot(merged, {
                    preserveCamera: true,
                    preserveSelection: true,
                    markNewFresh: true,
                  })
                  restoreProjectGenerationTasks(store, projectId)
                }
                continue
              }
            }
          }
          console.warn("[CanAI] failed to save board:", err)
          updateSaveStatus('error')
          const permanentError = permanentLocalSnapshotError(err)
          if (permanentError) {
            // Сервер подтвердил, что в сохранении нет доступного файла. Это не
            // сетевой сбой и не конфликт вкладок: повтор без ремонта только
            // создаёт шум, поэтому оставляем durable recovery и показываем
            // честную причину рядом с кнопкой JSON.
            conflict = true
            conflictError = permanentError
            conflictSnapshot = createProjectConflictSnapshot(
              snapshot,
              revision,
              null,
              'needs-retry',
              'invalid-snapshot',
            )
            rejectWaiters(permanentError)
            reportConflict(conflictSnapshot)
            reportLoadState('conflict')
          } else if (isMcpRebaseConflict(err)) {
            const latestSnapshot = frozenSnapshot ?? store.toDoc()
            conflict = true
            conflictError = new Error('External AI (MCP) updated the board several times. Click Retry to merge and save your changes.')
            rejectWaiters(conflictError)
            conflictSnapshot = createProjectConflictSnapshot(
              latestSnapshot,
              revision,
              null,
              'needs-retry',
              'mcp-rebase',
            )
            reportConflict(conflictSnapshot)
            reportLoadState('conflict')
          } else if (err instanceof Error && 'status' in err && (err as { status?: number }).status === 409) {
            // Не перетираем более свежую вкладку. Автоповтор здесь опасен:
            // сервер уже сохранил отдельную ветку, теперь подтверждаем самый
            // свежий снимок этой вкладки и только после этого разрешаем уход.
            conflict = true
            conflictError = err
            rejectWaiters(err)
            reportLoadState('conflict-saving')
            const latestSnapshot = frozenSnapshot ?? store.toDoc()
            const parsed = parseProjectConflictError(err)
            if (!parsed) {
              conflictError = new Error("The server did not report the conflicting copy")
              conflictSnapshot = createProjectConflictSnapshot(
                latestSnapshot,
                revision,
                null,
                'needs-retry',
              )
            } else if (changeVersion > targetVersion) {
              try {
                const saved = await deps.saveProject(
                  parsed.recoveryProject.id,
                  latestSnapshot,
                  parsed.recoveryProject.revision,
                  conflictKey,
                )
                if (!isCurrentAttempt()) return
                conflictSnapshot = createProjectConflictSnapshot(
                  latestSnapshot,
                  parsed.serverRevision,
                  { ...parsed.recoveryProject, revision: saved.revision },
                  'saved',
                )
                updateSaveStatus('saved')
              } catch (recoveryError) {
                console.warn("[CanAI] failed to complete conflict copy:", recoveryError)
                conflictError = recoveryError instanceof Error
                  ? recoveryError
                  : new Error("Failed to complete conflict copy")
                conflictSnapshot = createProjectConflictSnapshot(
                  latestSnapshot,
                  parsed.serverRevision,
                  parsed.recoveryProject,
                  'needs-retry',
                )
              }
            } else {
              conflictSnapshot = createProjectConflictSnapshot(
                latestSnapshot,
                parsed.serverRevision,
                parsed.recoveryProject,
                'saved',
              )
              updateSaveStatus('saved')
            }
            if (conflictSnapshot.status === 'saved' && !clearRecoverySnapshot(conflictSnapshot.local)) {
              updateSaveStatus('error')
            }
            reportConflict(conflictSnapshot)
            reportLoadState('conflict')
          } else if (!disposed && !finalizing) {
            if (retryTimer !== undefined) unscheduleTimer(retryTimer)
            retryTimer = scheduleTimer(() => {
              retryTimer = undefined
              void save()
            }, 2000)
          }
          return
        }
      }
      if (savedVersion >= changeVersion) {
        if (clearRecoverySnapshot()) updateSaveStatus('saved')
      }
    } finally {
      saving = false
      if (pendingExternalSync && isCurrentAttempt() && !conflict && !disposed && !finalizing && !taskChangeRunning) {
        pendingExternalSync = false
        void syncFromServer()
      } else if (
        isCurrentAttempt()
        && !conflict
        && savedVersion < changeVersion
        && !retryTimer
        && (timer === undefined || waiters.size > 0)
        && !disposed
        && !finalizing
      ) {
        void save()
      }
    }
  }

  const applyViewportAction = (action: Extract<ProjectLiveEvent, { type: 'board.viewport' }>['action']): void => {
    acceptingExternalViewport = true
    try {
      if (action.kind === 'reveal') {
        store.revealItems(action.itemIds)
      } else if (action.kind === 'camera') {
        store.setCamera(action.camera)
      } else if (action.kind === 'fit') {
        const box = typeof store.getContainerSize === 'function' ? store.getContainerSize() : { w: 0, h: 0 }
        const viewport = box.w > 0 && box.h > 0
          ? box
          : (typeof window !== 'undefined' ? { w: window.innerWidth, h: window.innerHeight } : { w: 0, h: 0 })
        if (viewport.w > 0 && viewport.h > 0) {
          zoomToFit(store, viewport)
        } else {
          const ids = store.getItems().map((item) => item.id)
          if (ids.length > 0) store.revealItems(ids)
        }
      }
    } finally {
      acceptingExternalViewport = false
    }
  }

  const syncFromServer = async (): Promise<void> => {
    if (!isCurrentAttempt() || disposed || finalizing || conflict || taskChangeRunning) return
    if (externalSyncRetryTimer !== undefined) {
      unscheduleTimer(externalSyncRetryTimer)
      externalSyncRetryTimer = undefined
    }
    if (saving) {
      pendingExternalSync = true
      return
    }
    if (externalSyncing) {
      pendingExternalSync = true
      return
    }
    externalSyncing = true
    let loadSucceeded = false
    try {
      const loaded = await deps.loadProject(projectId)
      loadSucceeded = true
      externalSyncFailures = 0
      if (!isCurrentAttempt() || disposed || finalizing || conflict || taskChangeRunning) return
      latestRemoteRevision = Math.max(latestRemoteRevision, loaded.revision)
      if (loaded.revision > revision && loaded.snapshot) {
        const serverDoc = loaded.snapshot as CanvasDoc
        if (Array.isArray(serverDoc.items)) {
          if (!hasUnsavedContent()) {
            store.applyExternalSnapshot(serverDoc, {
              preserveCamera: true,
              preserveSelection: true,
              markNewFresh: true,
            })
            revision = loaded.revision
            lastConfirmedDoc = structuredClone(serverDoc)
            if (savedVersion >= changeVersion) clearRecoverySnapshot()
            restoreProjectGenerationTasks(store, projectId)
          } else {
            const current = store.toDoc()
            const merged = mergeExternalCanvasDoc(lastConfirmedDoc, current, serverDoc)
            store.applyExternalSnapshot(merged, {
              preserveCamera: true,
              preserveSelection: true,
              markNewFresh: true,
            })
            revision = loaded.revision
            lastConfirmedDoc = structuredClone(serverDoc)
            restoreProjectGenerationTasks(store, projectId)
          }
        }
      }
    } catch (error) {
      console.warn('[CanAI] failed to refresh board after remote update:', error)
    } finally {
      externalSyncing = false
      if (pendingExternalSync && isCurrentAttempt() && !disposed && !finalizing && !conflict && !taskChangeRunning) {
        pendingExternalSync = false
        void syncFromServer()
      } else {
        if (
          !loadSucceeded
          && isCurrentAttempt()
          && !disposed
          && !finalizing
          && !conflict
          && !taskChangeRunning
          && latestRemoteRevision > revision
          && externalSyncRetryTimer === undefined
          && externalSyncFailures < EXTERNAL_SYNC_RETRY_MS.length
        ) {
          const retryDelay = EXTERNAL_SYNC_RETRY_MS[externalSyncFailures]!
          externalSyncFailures += 1
          externalSyncRetryTimer = scheduleTimer(() => {
            externalSyncRetryTimer = undefined
            void syncFromServer()
          }, retryDelay)
        }
        const rebaseDelay = pendingRebaseDelayMs
        pendingRebaseDelayMs = null
        if (pendingViewportAction && isCurrentAttempt() && !disposed && !finalizing) {
          const deferredAction = pendingViewportAction
          pendingViewportAction = null
          applyViewportAction(deferredAction)
        }
        if (
          isCurrentAttempt()
          && !disposed
          && !finalizing
          && !conflict
          && !saving
          && !taskChangeRunning
          && savedVersion < changeVersion
          && timer === undefined
          && !retryTimer
        ) {
          if (hasUnsavedCameraOnly() && waiters.size === 0) {
            pendingDelay = CAMERA_DEBOUNCE_MS
            timer = scheduleTimer(() => {
              timer = undefined
              pendingDelay = Infinity
              void save()
            }, CAMERA_DEBOUNCE_MS)
          } else if (loadSucceeded) {
            if (rebaseDelay !== null && rebaseDelay > 0) {
              retryTimer = scheduleTimer(() => {
                retryTimer = undefined
                void save()
              }, rebaseDelay)
            } else {
              void save()
            }
          } else {
            retryTimer = scheduleTimer(() => {
              retryTimer = undefined
              void save()
            }, 2000)
          }
        }
      }
    }
  }
  const resumeInvalidSnapshot = (): void => {
    if (!isCurrentAttempt() || conflictSnapshot?.reason !== 'invalid-snapshot') return
    // Keep durable recovery and let the person repair/delete the stale item.
    // The next mutation is validated again before any network write.
    conflict = false
    conflictError = null
    conflictSnapshot = null
    reportConflict(null)
    reportLoadState('ready')
  }

  let pendingDelay = Infinity
  const schedule = (delay: number, kind: 'content' | 'camera' = 'content') => {
    if (acceptingTaskSnapshot) return
    if (!isCurrentAttempt() || disposed || finalizing) return
    if (conflict) {
      if (conflictSnapshot?.reason !== 'invalid-snapshot') return
      resumeInvalidSnapshot()
    }
    // Start durable recovery at the content mutation boundary. Camera writes
    // keep their slower debounce and are persisted before that save starts.
    if (delay <= SAVE_DEBOUNCE_MS) persistRecoverySnapshot(store.toDoc())
    changeVersion++
    if (kind === 'content') contentChangeVersion++
    // длинный (камерный) таймер не заменяет уже стоящий короткий (контентный):
    // сейв контента не должен откладываться из-за панорамы
    if (timer != null && pendingDelay <= delay) return
    if (timer !== undefined) unscheduleTimer(timer)
    pendingDelay = delay
    timer = scheduleTimer(() => {
      timer = undefined
      pendingDelay = Infinity
      void save()
    }, delay)
  }
  // несохранённое дописываем сразу, а не отменяем: раньше смена доски или
  // сворачивание вкладки молча теряли правки последних 800 мс
  const flush = () => {
    if (!isCurrentAttempt() || savedVersion >= changeVersion || conflict) return
    if (timer !== undefined) unscheduleTimer(timer)
    timer = undefined
    pendingDelay = Infinity
    if (retryTimer !== undefined) unscheduleTimer(retryTimer)
    retryTimer = undefined
    pendingRebaseDelayMs = null
    void save()
  }

  // Дожидаемся записи: React cleanup не await'ит, но мы возвращаем Promise
  // dispose, а CanvasSpace зовёт void dispose() / ждёт при быстром cleanup.
  const flushFinal = async (): Promise<void> => {
    if (!isCurrentAttempt() || conflict || savedVersion >= changeVersion) return
    finalizing = true
    mcpRebaseRetries = 0
    pendingRebaseDelayMs = null
    if (timer !== undefined) unscheduleTimer(timer)
    timer = undefined
    pendingDelay = Infinity
    if (retryTimer !== undefined) unscheduleTimer(retryTimer)
    retryTimer = undefined
    // фиксируем документ сейчас — после unmount store может уйти в другую доску
    if (savedVersion < changeVersion) {
      frozenSnapshot = store.toDoc()
    }
    for (let attempt = 0; attempt < FINAL_FLUSH_ATTEMPTS; attempt++) {
      if (!isCurrentAttempt() || conflict || savedVersion >= changeVersion) break
      // ждём текущий in-flight save, если он уже идёт
      if (saving) {
        await wait(FINAL_FLUSH_RETRY_MS)
        continue
      }
      await save()
      if (!isCurrentAttempt() || conflict || savedVersion >= changeVersion) break
      await wait(FINAL_FLUSH_RETRY_MS)
    }
  }

  const unsubscribeHidden = subscribeHidden(flush)
  const subscribeEvents = deps.subscribeProjectEvents ?? defaultSubscribeProjectEvents
  const unsubscribeEvents = subscribeEvents(projectId, (event) => {
    if (!isCurrentAttempt() || disposed || finalizing) return
    if (event.type === 'board.ready' || event.type === 'board.ping') {
      latestRemoteRevision = Math.max(latestRemoteRevision, event.revision)
      if (event.revision > revision) void syncFromServer()
      return
    }
    if (event.type === 'board.updated') {
      if (event.writer && event.writer === conflictKey) return
      latestRemoteRevision = Math.max(latestRemoteRevision, event.revision)
      if (event.revision <= revision) return
      void syncFromServer()
      return
    }
    if (event.type === 'board.sync-needed') {
      void syncFromServer()
      return
    }
    if (event.type === 'board.viewport') {
      if (event.action.kind === 'fit') {
        if (saving || externalSyncing || pendingExternalSync || latestRemoteRevision > revision) {
          pendingViewportAction = event.action
          if (!saving && !externalSyncing && latestRemoteRevision > revision) {
            void syncFromServer()
          }
          return
        }
      }
      if (event.action.kind === 'reveal') {
        const missingItem = event.action.itemIds.some((id) => !store.getItem(id))
        if (missingItem) {
          pendingViewportAction = event.action
          if (saving || externalSyncing) {
            pendingExternalSync = true
          } else {
            void syncFromServer()
          }
          return
        }
      }
      if (event.action.kind === 'camera' && typeof event.revision === 'number') {
        if (!saving && !externalSyncing && event.revision === revision + 1) {
          revision = event.revision
          lastConfirmedDoc = { ...lastConfirmedDoc, camera: { ...event.action.camera } }
          applyViewportAction(event.action)
          return
        }
        applyViewportAction(event.action)
        if (event.revision > revision) {
          if (saving || externalSyncing) pendingExternalSync = true
          else void syncFromServer()
        }
        return
      }
      applyViewportAction(event.action)
    }
  })

  const unsubContent = store.subscribeDocument(() => schedule(SAVE_DEBOUNCE_MS, 'content'))
  const unsubCamera = store.subscribeCamera(() => {
    if (!acceptingExternalViewport) schedule(CAMERA_DEBOUNCE_MS, 'camera')
  })

  const flushAndWait = (): Promise<{ revision: number }> => {
    if (!isCurrentAttempt()) return Promise.reject(STALE_PROJECT_LOAD_ERROR)
    if (conflict) return Promise.reject(conflictError ?? new Error("Board version conflict"))
    const targetVersion = changeVersion
    if (savedVersion >= targetVersion) return Promise.resolve({ revision })
    const receipt = new Promise<{ revision: number }>((resolve, reject) => {
      waiters.add({ targetVersion, resolve, reject })
    })
    mcpRebaseRetries = 0
    flush()
    return receipt
  }
  activeProjectFlushers.set(projectId, flushAndWait)

  const resumeMcpRebase = (): void => {
    if (!isCurrentAttempt() || disposed || finalizing || conflictSnapshot?.reason !== 'mcp-rebase') return
    const attempt = bootstrapRecoveryAttempt
    if (attempt) {
      const current = store.toDoc()
      const merged = mergeExternalCanvasDoc(
        attempt.baseSnapshot ?? emptyCanvasDoc(current.camera),
        attempt.originalSnapshot ?? conflictSnapshot.local,
        current,
      )
      acceptingExternalViewport = true
      try {
        store.loadDoc(merged)
      } finally {
        acceptingExternalViewport = false
      }
      restoreProjectGenerationTasks(store, projectId)
      changeVersion++
      contentChangeVersion++
      bootstrapRecoveryAttempt = null
    }
    conflict = false
    conflictError = null
    conflictSnapshot = null
    mcpRebaseRetries = 0
    pendingRebaseDelayMs = hasUnsavedContent() ? MCP_REBASE_BACKOFF_MS[0]! : null
    updateSaveStatus(hasUnsavedContent() ? 'saving' : 'saved')
    reportConflict(null)
    reportLoadState('ready')
    void syncFromServer()
  }

  const retryConflictRecovery = async (): Promise<ProjectConflictSnapshot> => {
    if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
    if (conflictSnapshot?.reason === 'invalid-snapshot') {
      const candidate = frozenSnapshot ?? store.toDoc()
      const localError = localSnapshotMediaError(candidate)
      if (localError) {
        conflictError = localError
        updateSaveStatus('error')
        throw localError
      }
      reportLoadState('conflict-saving')
      updateSaveStatus('saving')
      try {
        const saved = await deps.saveProject(projectId, candidate, revision, conflictKey)
        if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
        revision = saved.revision
        savedVersion = changeVersion
        savedContentVersion = contentChangeVersion
        lastConfirmedDoc = structuredClone(candidate)
        conflict = false
        conflictError = null
        const repaired = createProjectConflictSnapshot(candidate, revision, null, 'saved', 'invalid-snapshot')
        conflictSnapshot = null
        const cleared = clearRecoverySnapshot(candidate)
        updateSaveStatus(cleared ? 'saved' : 'error')
        reportConflict(null)
        reportLoadState('ready')
        return repaired
      } catch (error) {
        if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
        conflictError = error instanceof Error ? error : new Error("Failed to save the restored board")
        updateSaveStatus('error')
        reportLoadState('conflict')
        throw conflictError
      }
    }
    if (conflictSnapshot?.reason === 'mcp-rebase') {
      const attempt = bootstrapRecoveryAttempt
      const candidate = frozenSnapshot ?? (attempt ? (attempt.originalSnapshot ?? conflictSnapshot.local) : store.toDoc())
      reportLoadState('conflict-saving')
      updateSaveStatus('saving')
      mcpRebaseRetries = 0
      try {
        let merged = candidate
        let saved: { ok: boolean; revision: number } | null = null
        for (let retry = 0; retry < MAX_MCP_REBASE_RETRIES; retry += 1) {
          const loaded = await deps.loadProject(projectId)
          if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
          const serverDoc = isCanvasDocPayload(loaded.snapshot) ? loaded.snapshot : null
          merged = serverDoc
            ? mergeExternalCanvasDoc(
              attempt ? (attempt.baseSnapshot ?? emptyCanvasDoc(serverDoc.camera)) : lastConfirmedDoc,
              candidate,
              serverDoc,
            )
            : candidate
          try {
            saved = await deps.saveProject(
              projectId,
              merged,
              loaded.revision,
              attempt?.conflictKey ?? conflictKey,
            )
            if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
            break
          } catch (saveError) {
            if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
            if (isMcpRebaseConflict(saveError) && retry + 1 < MAX_MCP_REBASE_RETRIES) {
              await wait(MCP_REBASE_BACKOFF_MS[retry] ?? 500)
              if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
              continue
            }
            throw saveError
          }
        }
        if (!saved) throw new Error("Failed to save the restored board")
        revision = saved.revision
        savedVersion = changeVersion
        savedContentVersion = contentChangeVersion
        lastConfirmedDoc = structuredClone(merged)
        if (frozenSnapshot !== null) {
          frozenSnapshot = merged
        } else if (attempt) {
          acceptingExternalViewport = true
          try {
            store.loadDoc(merged)
          } finally {
            acceptingExternalViewport = false
          }
          restoreProjectGenerationTasks(store, projectId)
        } else {
          store.applyExternalSnapshot(merged, {
            preserveCamera: true,
            preserveSelection: true,
            markNewFresh: true,
          })
          restoreProjectGenerationTasks(store, projectId)
        }
        const cleared = attempt
          ? clearSavedRecovery(recoveryStorage, projectId, attempt.originalSnapshot).cleared
          : clearRecoverySnapshot(candidate)
        bootstrapRecoveryAttempt = null
        conflict = false
        conflictError = null
        conflictSnapshot = null
        updateSaveStatus(cleared ? 'saved' : 'error')
        reportConflict(null)
        reportLoadState('ready')
        return createProjectConflictSnapshot(merged, revision, null, 'saved')
      } catch (error) {
        if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
        const parsed = parseProjectConflictError(error)
        if (parsed?.recoveryProject) {
          conflictSnapshot = createProjectConflictSnapshot(
            candidate,
            parsed.serverRevision,
            parsed.recoveryProject,
            'needs-retry',
          )
          bootstrapRecoveryAttempt = null
        } else {
          conflictError = error instanceof Error ? error : new Error("Failed to save the restored board")
          updateSaveStatus('error')
          reportLoadState('conflict')
          throw conflictError
        }
      }
    }
    if (!conflictSnapshot?.recoveryProject) {
      if (conflictSnapshot && bootstrapRecoveryAttempt) {
        const localSnapshot = conflictSnapshot.local
        const attempt = bootstrapRecoveryAttempt
        reportLoadState('conflict-saving')
        updateSaveStatus('saving')
        let recoveredAsConflict = false
        try {
          const saved = await deps.saveProject(
            projectId,
            localSnapshot,
            attempt.revision,
            attempt.conflictKey,
          )
          if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
          revision = saved.revision
          lastConfirmedDoc = structuredClone(localSnapshot)
          const cleared = clearSavedRecovery(recoveryStorage, projectId, localSnapshot)
          bootstrapRecoveryAttempt = null
          conflict = false
          conflictError = null
          const repaired = createProjectConflictSnapshot(localSnapshot, revision, null, 'saved')
          conflictSnapshot = null
          store.loadDoc(repaired.local)
          updateSaveStatus(cleared.cleared ? 'saved' : 'error')
          reportConflict(null)
          reportLoadState('ready')
          return repaired
        } catch (error) {
          if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
          const parsed = parseProjectConflictError(error)
          if (parsed?.recoveryProject) {
            conflictSnapshot = createProjectConflictSnapshot(
              localSnapshot,
              parsed.serverRevision,
              parsed.recoveryProject,
              'needs-retry',
            )
            bootstrapRecoveryAttempt = null
            recoveredAsConflict = true
          } else {
            conflictError = error instanceof Error ? error : new Error("Failed to save the restored board")
            updateSaveStatus('error')
            reportLoadState('conflict')
            throw conflictError
          }
        }
        if (!recoveredAsConflict || !conflictSnapshot?.recoveryProject) {
          throw new Error("The server did not report the conflicting copy")
        }
      } else {
        throw new Error("The server did not report the conflicting copy")
      }
    }
    reportLoadState('conflict-saving')
    updateSaveStatus('saving')
    try {
      const saved = await deps.saveProject(
        conflictSnapshot.recoveryProject.id,
        conflictSnapshot.local,
        conflictSnapshot.recoveryProject.revision,
        conflictKey,
      )
      if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
      conflictSnapshot = createProjectConflictSnapshot(
        conflictSnapshot.local,
        conflictSnapshot.serverRevision,
        { ...conflictSnapshot.recoveryProject, revision: saved.revision },
        'saved',
      )
      conflictError = null
      updateSaveStatus(clearRecoverySnapshot(conflictSnapshot.local) ? 'saved' : 'error')
      reportConflict(conflictSnapshot)
      reportLoadState('conflict')
      return conflictSnapshot
    } catch (error) {
      if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
      conflictError = error instanceof Error ? error : new Error("Failed to complete conflict copy")
      updateSaveStatus('error')
      reportLoadState('conflict')
      throw conflictError
    }
  }

  const dispose = async (): Promise<void> => {
    unsubContent()
    unsubCamera()
    unsubscribeHidden()
    unsubscribeEvents()
    disposed = true
    if (activeProjectFlushers.get(projectId) === flushAndWait) {
      activeProjectFlushers.delete(projectId)
    }
    // Stop this handle from publishing a late status after a newer board has
    // taken over the global top-bar indicator. The final flush still runs.
    saveStatusScope.dispose()
    if (retryTimer !== undefined) unscheduleTimer(retryTimer)
    retryTimer = undefined
    if (externalSyncRetryTimer !== undefined) unscheduleTimer(externalSyncRetryTimer)
    externalSyncRetryTimer = undefined
    if (!isCurrentAttempt()) {
      if (timer !== undefined) unscheduleTimer(timer)
      timer = undefined
      pendingDelay = Infinity
      rejectWaiters(STALE_PROJECT_LOAD_ERROR)
      return
    }
    await flushFinal()
    if (conflict) {
      if (conflictSnapshot?.status === 'saved') return
      throw conflictError ?? new Error("Board version conflict")
    }
    if (savedVersion < changeVersion) {
      const recoverySnapshot = frozenSnapshot ?? store.toDoc()
      persistRecoverySnapshot(recoverySnapshot)
      const error = new Error("Failed to save the board after several attempts")
      rejectWaiters(error)
      throw error
    }
    resolveWaiters()
  }

  const runTaskChange: TaskChangeBoardRunner = async run => {
    if (taskChangeAdmitted) throw new Error('A task change is already in progress')
    taskChangeAdmitted = true
    const release = store.lockTaskChanges()
    try {
      const saved = await flushAndWait()
      taskChangeRunning = true
      const base = store.toDoc()
      const result = await run(saved.revision)
      if (!isCurrentAttempt()) throw STALE_PROJECT_LOAD_ERROR
      const board = result.changes.board
      if (board) {
        // File-only workspace actions on a never-saved local board legitimately
        // return `{ snapshot: null, revision }`: there is no canvas row to
        // reconcile yet. Keep the empty local store and advance the revision,
        // while still rejecting a null snapshot when the response claims that
        // canvas changes exist (or when its revision is malformed).
        const hasCanvasChanges = (result.changes.canvas?.length ?? 0) > 0
        const hasPersistedCanvasContent = base.items.length > 0
          || (base.archive?.length ?? 0) > 0
          || (base.assets?.length ?? 0) > 0
          || (base.pending?.length ?? 0) > 0
          || (base.handledGenerationLaunchIds?.length ?? 0) > 0
        if (board.snapshot === null && !hasPersistedCanvasContent && !hasCanvasChanges && Number.isSafeInteger(board.revision) && board.revision >= 0) {
          revision = board.revision
          // Do not mark the current version saved here. A remote delivery can
          // mutate the store while the task request is in flight; the finally
          // block must still observe that newer change and flush it normally.
          return result
        }
        const server = board.snapshot as CanvasDoc
        if (!server || !Array.isArray(server.items)) throw new Error('The server returned an invalid board')
        const current = store.toDoc()
        const before = new Map(base.items.map(item => [item.id, item]))
        const now = new Map(current.items.map(item => [item.id, item]))
        const remote = new Map(server.items.map(item => [item.id, item]))
        // An asynchronous delivery may finish while the HTTP request is in
        // flight. Keep every newer local edit; only unchanged objects adopt
        // the committed server version.
        const ids = new Set([...server.items.map(item => item.id), ...current.items.map(item => item.id)])
        const items = [...ids].flatMap(id => {
          const item = canvasVersion(before.get(id)) === canvasVersion(now.get(id)) ? remote.get(id) : now.get(id)
          return item ? [item] : []
        })
        revision = board.revision
        lastConfirmedDoc = structuredClone(server)
        if (canvasVersion(current.items) !== canvasVersion(items)) {
          acceptingTaskSnapshot = true
          try { store.loadDoc({ ...current, items }) } finally { acceptingTaskSnapshot = false }
        }
        savedVersion = changeVersion
        savedContentVersion = contentChangeVersion
        clearRecoverySnapshot()
        if (canvasVersion(store.toDoc()) !== canvasVersion(server)) schedule(SAVE_DEBOUNCE_MS)
      }
      return result
    } finally {
      taskChangeRunning = false
      taskChangeAdmitted = false
      release()
      if (savedVersion < changeVersion && !conflict) void save()
    }
  }

  return { flushAndWait, runTaskChange, retryConflictRecovery, resumeInvalidSnapshot, resumeMcpRebase, dispose }
}
