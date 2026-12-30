import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../../api'
import { useT } from '../../../i18n/context.js'
import { t as translate } from '../../../i18n/translate.js'
import type { ProjectRef } from '../../../types'
import { notify } from '../notifications'
import { showErrorToast, showToast } from '../toastBus'
import { runWithBoardLease } from './boardLeaseActions'
import { boardMediaUploader } from './boardUploader'
import type { CanvasStore } from './canvasStore'
import { itemAabb } from './geometry'
import type { CanvasItem } from './types'

export type VoiceRecorderState = 'idle' | 'connecting' | 'recording' | 'processing'

export interface VoiceAudioDevice {
  deviceId: string
  label: string
}

export interface VoiceModelProgress {
  state: 'idle' | 'ready' | 'missing' | 'downloading' | 'failed'
  percent: number
  message?: string
}

const MIC_STORAGE_KEY = 'canai:voiceMicDeviceId'
const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
] as const

const VU_BAR_COUNT = 12
const ZERO_VU_LEVELS: number[] = Array.from({ length: VU_BAR_COUNT }, () => 0)

let modelProgress: VoiceModelProgress = { state: 'idle', percent: 0 }
const modelListeners = new Set<() => void>()
const pendingTranscriptions = new Map<string, { blob: Blob; store: CanvasStore }>()
let pollTimer: number | null = null
let pollingInFlight = false

export function getVoiceModelProgress(): VoiceModelProgress {
  return modelProgress
}

export function subscribeVoiceModelProgress(listener: () => void): () => void {
  modelListeners.add(listener)
  return () => {
    modelListeners.delete(listener)
  }
}

function setVoiceModelProgress(next: VoiceModelProgress): void {
  if (
    modelProgress.state === next.state
    && modelProgress.percent === next.percent
    && modelProgress.message === next.message
  ) {
    return
  }
  modelProgress = next
  for (const listener of modelListeners) listener()
}

function stopModelPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

async function flushPendingTranscriptions(useFallback: boolean): Promise<void> {
  const entries = Array.from(pendingTranscriptions.entries())
  pendingTranscriptions.clear()
  for (const [itemId, { blob, store }] of entries) {
    const existing = store.getItem(itemId)
    if (!existing) continue
    store.updateItem(itemId, { voiceTranscriptStatus: 'transcribing' }, false)
    try {
      const res = await api.transcribeVoiceNote(blob, { fallback: useFallback })
      const text = res.text?.trim() ?? ''
      if (res.engine === 'silent') {
        store.updateItem(itemId, { voiceTranscriptStatus: 'silent', voiceTranscript: undefined }, false)
      } else if (text) {
        store.updateItem(itemId, { voiceTranscript: text, voiceTranscriptStatus: undefined }, false)
      } else {
        store.updateItem(itemId, { voiceTranscriptStatus: 'failed' }, false)
      }
    } catch {
      store.updateItem(itemId, { voiceTranscriptStatus: 'failed' }, false)
    }
  }
}

function ensureModelPolling(): void {
  if (typeof window === 'undefined' || pollTimer !== null) return
  const tick = async () => {
    if (pollingInFlight) return
    pollingInFlight = true
    try {
      const status = await api.voiceNoteStatus()
      setVoiceModelProgress({
        state: status.state,
        percent: status.percent ?? (status.state === 'ready' ? 100 : 0),
        message: status.message,
      })
      if (status.state === 'ready') {
        stopModelPolling()
        await flushPendingTranscriptions(false)
      } else if (status.state === 'failed') {
        stopModelPolling()
        await flushPendingTranscriptions(Boolean(status.fallbackAvailable))
      } else if (status.state === 'missing' && pendingTranscriptions.size === 0) {
        stopModelPolling()
      }
    } catch {
      // ignore transient poll failures
    } finally {
      pollingInFlight = false
    }
  }
  void tick()
  pollTimer = window.setInterval(() => { void tick() }, 800)
}

export function pickRecordingMimeType(
  isTypeSupported: ((mime: string) => boolean) | undefined,
): string {
  if (!isTypeSupported) return 'audio/webm'
  for (const mime of PREFERRED_MIME_TYPES) {
    if (isTypeSupported(mime)) return mime
  }
  return 'audio/webm'
}

export function formatVoiceTimer(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${m}:${String(rem).padStart(2, '0')}`
}

export function resolveFiniteDuration(
  rawDuration: number | undefined,
  fallbackDuration: number | undefined,
): number {
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
    return rawDuration
  }
  if (typeof fallbackDuration === 'number' && Number.isFinite(fallbackDuration) && fallbackDuration > 0) {
    return fallbackDuration
  }
  return 0
}

export function computePeaksFromFloat32(samples: Float32Array, count = 48): number[] {
  if (samples.length === 0 || count <= 0) return []
  const bars: number[] = []
  const step = Math.max(1, Math.floor(samples.length / count))
  let globalMax = 0
  const raw: number[] = []
  for (let i = 0; i < count; i += 1) {
    const start = Math.min(samples.length - 1, Math.floor((i * samples.length) / count))
    const end = Math.min(samples.length, start + step)
    let peak = 0
    for (let j = start; j < end; j += 1) {
      const a = Math.abs(samples[j]!)
      if (a > peak) peak = a
    }
    raw.push(peak)
    if (peak > globalMax) globalMax = peak
  }
  // Keep very silent tracks visibly flat rather than stretching noise to 100%
  const norm = Math.max(globalMax, 0.02)
  for (const v of raw) {
    bars.push(Math.max(4, Math.min(100, Math.round((v / norm) * 100))))
  }
  return bars
}

function resampleLevels(levels: readonly number[], count = 48): number[] {
  if (levels.length === 0) return []
  const out: number[] = []
  for (let i = 0; i < count; i += 1) {
    const idx = Math.min(levels.length - 1, Math.floor((i * levels.length) / count))
    out.push(Math.max(4, Math.min(100, Math.round((levels[idx] ?? 0) * 100))))
  }
  return out
}

async function decodeBlobPeaks(blob: Blob, fallbackLevels: readonly number[]): Promise<number[]> {
  if (typeof window === 'undefined') return resampleLevels(fallbackLevels)
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctx) return resampleLevels(fallbackLevels)
  let ctx: AudioContext | null = null
  try {
    ctx = new Ctx()
    const buf = await blob.arrayBuffer()
    const decoded = await ctx.decodeAudioData(buf)
    const ch = decoded.getChannelData(0)
    return computePeaksFromFloat32(ch, 48)
  } catch {
    return resampleLevels(fallbackLevels)
  } finally {
    await ctx?.close().catch(() => undefined)
  }
}

function readStoredMicId(): string {
  try {
    return window.localStorage.getItem(MIC_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

function writeStoredMicId(deviceId: string): void {
  try {
    if (deviceId) window.localStorage.setItem(MIC_STORAGE_KEY, deviceId)
    else window.localStorage.removeItem(MIC_STORAGE_KEY)
  } catch {
    // ignore storage errors
  }
}

export function computeVoiceNotePlacement(
  selectedItems: readonly CanvasItem[],
  viewportCenter: { x: number; y: number },
  hasTranscript: boolean,
  existingItems: readonly CanvasItem[] = [],
): { x: number; y: number; w: number; h: number; targetItemId?: string } {
  const w = 340
  const h = hasTranscript ? 132 : 92
  if (selectedItems.length > 0) {
    const boxes = selectedItems.map(itemAabb)
    const right = Math.max(...boxes.map((b) => b.x + b.w))
    const top = Math.min(...boxes.map((b) => b.y))
    const targetItemId = selectedItems[0]!.id
    const attachedNotes = existingItems.filter((it) => it.isVoiceNote && it.targetItemId === targetItemId)
    const maxBottom = attachedNotes.length > 0
      ? Math.max(...attachedNotes.map((it) => {
          const b = itemAabb(it)
          return b.y + b.h
        }))
      : null
    return {
      x: Math.round(right + 28),
      y: maxBottom !== null ? Math.round(maxBottom + 12) : Math.round(top),
      w,
      h,
      targetItemId,
    }
  }
  return {
    x: Math.round(viewportCenter.x - w / 2),
    y: Math.round(viewportCenter.y - h / 2),
    w,
    h,
  }
}

export function computeVoiceAttachmentConnector(
  target: CanvasItem,
  note: CanvasItem,
): [number, number, number, number] {
  const tb = itemAabb(target)
  const nb = itemAabb(note)
  const tcx = tb.x + tb.w / 2
  const tcy = tb.y + tb.h / 2
  const ncx = nb.x + nb.w / 2
  const ncy = nb.y + nb.h / 2
  if (nb.x >= tb.x + tb.w) return [tb.x + tb.w, tcy, nb.x, ncy]
  if (nb.x + nb.w <= tb.x) return [tb.x, tcy, nb.x + nb.w, ncy]
  if (nb.y >= tb.y + tb.h) return [tcx, tb.y + tb.h, ncx, nb.y]
  if (nb.y + nb.h <= tb.y) return [tcx, tb.y, ncx, nb.y + nb.h]
  return [tcx, tcy, ncx, ncy]
}

export function isBoardNoteItem(
  item: Pick<CanvasItem, 'kind' | 'isVoiceNote'> | undefined,
): boolean {
  return Boolean(item && (item.kind === 'ink' || item.isVoiceNote))
}

export function attachedVoiceNoteIds(
  items: readonly CanvasItem[],
  targetIds: Iterable<string>,
): string[] {
  const targets = targetIds instanceof Set ? targetIds : new Set(targetIds)
  if (targets.size === 0) return []
  return items
    .filter((item) => item.isVoiceNote && item.targetItemId && targets.has(item.targetItemId) && !targets.has(item.id))
    .map((item) => item.id)
}

export function deleteVoiceNote(store: CanvasStore, id: string): void {
  if (!store.getItem(id)) return
  runWithBoardLease(store, [id], () => {
    if (!store.getItem(id)) return
    store.removeItems([id])
    notify({
      kind: 'info',
      message: translate('Voice note deleted'),
      action: { label: translate('Cancel'), run: () => store.undo() },
    })
  })
}

export function buildVoiceNoteItem(input: {
  x: number
  y: number
  w: number
  h: number
  src: string
  mime: string
  duration?: number
  peaks?: number[]
  transcript?: string
  voiceTranscriptStatus?: CanvasItem['voiceTranscriptStatus']
  targetItemId?: string
  assetId?: string
  assetRevision?: number
  assetChecksum?: string
}): Omit<CanvasItem, 'id'> {
  const transcript = input.transcript?.trim() ?? ''
  return {
    kind: 'audio',
    x: input.x,
    y: input.y,
    w: input.w,
    h: input.h,
    src: input.src,
    mime: input.mime,
    name: 'Voice note',
    isVoiceNote: true,
    ...(input.duration !== undefined && Number.isFinite(input.duration) ? { duration: input.duration } : {}),
    ...(input.peaks && input.peaks.length > 0 ? { peaks: input.peaks } : {}),
    ...(transcript ? { voiceTranscript: transcript } : {}),
    ...(input.voiceTranscriptStatus ? { voiceTranscriptStatus: input.voiceTranscriptStatus } : {}),
    ...(input.targetItemId ? { targetItemId: input.targetItemId } : {}),
    ...(input.assetId ? { assetId: input.assetId } : {}),
    ...(input.assetRevision !== undefined ? { assetRevision: input.assetRevision } : {}),
    ...(input.assetChecksum ? { assetChecksum: input.assetChecksum } : {}),
  }
}

export function useVoiceNoteRecorder({
  store,
  projectRef,
  getViewportCenter,
}: {
  store: CanvasStore
  projectRef: ProjectRef
  getViewportCenter: () => { x: number; y: number }
}) {
  const t = useT()
  const [state, setState] = useState<VoiceRecorderState>('idle')
  const stateRef = useRef<VoiceRecorderState>('idle')
  const setRecorderState = useCallback((next: VoiceRecorderState) => {
    stateRef.current = next
    setState(next)
  }, [])

  const [elapsedSec, setElapsedSec] = useState(0)
  const [levels, setLevels] = useState<number[]>(ZERO_VU_LEVELS)
  const [devices, setDevices] = useState<VoiceAudioDevice[]>([])
  const [activeDeviceId, setActiveDeviceId] = useState<string>(() => (typeof window !== 'undefined' ? readStoredMicId() : ''))
  const [activeDeviceLabel, setActiveDeviceLabel] = useState<string>('')
  const [noSignalWarning, setNoSignalWarning] = useState(false)
  const [holdMode, setHoldMode] = useState(false)
  const [attachedLabel, setAttachedLabel] = useState<string | null>(null)

  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const rafRef = useRef<number | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const liveLevelsRef = useRef<number[]>([])
  const timerRef = useRef<number | null>(null)
  const targetItemsRef = useRef<CanvasItem[]>([])
  const startedAtRef = useRef<number>(0)
  const lastSignalAtRef = useRef<number>(0)
  const discardOnStopRef = useRef<boolean>(false)
  const pendingReleaseOnConnectRef = useRef<boolean>(false)

  const cleanupMedia = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined)
      audioCtxRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop()
      streamRef.current = null
    }
    recorderRef.current = null
  }, [])

  useEffect(() => cleanupMedia, [cleanupMedia])

  const beginStream = useCallback(async (preferredDeviceId: string) => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      showErrorToast(t('Microphone recording is unavailable in this browser'))
      pendingReleaseOnConnectRef.current = false
      setHoldMode(false)
      setAttachedLabel(null)
      setRecorderState('idle')
      return
    }
    setRecorderState('connecting')
    setNoSignalWarning(false)
    setLevels(ZERO_VU_LEVELS)

    // Probe model status silently while mic opens
    void api.voiceNoteStatus().then((st) => {
      setVoiceModelProgress({
        state: st.state,
        percent: st.percent ?? (st.state === 'ready' ? 100 : 0),
        message: st.message,
      })
      if (st.state === 'downloading') ensureModelPolling()
    }).catch(() => undefined)

    try {
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: preferredDeviceId ? { deviceId: { exact: preferredDeviceId } } : true,
        })
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      }

      if (pendingReleaseOnConnectRef.current) {
        for (const track of stream.getTracks()) track.stop()
        pendingReleaseOnConnectRef.current = false
        setHoldMode(false)
        setAttachedLabel(null)
        setRecorderState('idle')
        return
      }

      const track = stream.getAudioTracks()[0]
      const settingsId = track?.getSettings?.().deviceId || preferredDeviceId || ''
      setActiveDeviceId(settingsId)
      setActiveDeviceLabel(track?.label || t('Default microphone'))

      if (navigator.mediaDevices.enumerateDevices) {
        void navigator.mediaDevices.enumerateDevices().then((all) => {
          const mics = all
            .filter((d) => d.kind === 'audioinput')
            .map((d, idx) => ({
              deviceId: d.deviceId,
              label: d.label || `${t('Default microphone')} #${idx + 1}`,
            }))
          if (mics.length > 0) setDevices(mics)
        }).catch(() => undefined)
      }

      const mime = pickRecordingMimeType((m) => MediaRecorder.isTypeSupported(m))
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
      chunksRef.current = []
      liveLevelsRef.current = []
      discardOnStopRef.current = false
      streamRef.current = stream
      recorderRef.current = recorder

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data)
      }

      // Live Web Audio AnalyserNode for VU bars + silent-mic detector
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (Ctx) {
        try {
          const ctx = new Ctx()
          audioCtxRef.current = ctx
          const source = ctx.createMediaStreamSource(stream)
          const analyser = ctx.createAnalyser()
          analyser.fftSize = 256
          analyser.smoothingTimeConstant = 0.6
          source.connect(analyser)
          const timeData = new Uint8Array(analyser.fftSize)
          let lastUiTick = 0

          const sampleMeter = (now: number) => {
            if (!audioCtxRef.current) return
            if (now - lastUiTick >= 65) {
              lastUiTick = now
              analyser.getByteTimeDomainData(timeData)
              let peak = 0
              for (let i = 0; i < timeData.length; i += 1) {
                const v = Math.abs(timeData[i]! - 128) / 128
                if (v > peak) peak = v
              }
              const boosted = Math.min(1, peak * 3.5)
              liveLevelsRef.current.push(boosted)
              if (peak >= 0.012) {
                lastSignalAtRef.current = Date.now()
                setNoSignalWarning(false)
              } else if (Date.now() - startedAtRef.current >= 2000 && Date.now() - lastSignalAtRef.current >= 2000) {
                setNoSignalWarning(true)
              }
              setLevels((prev) => [...prev.slice(1), boosted])
            }
            rafRef.current = window.requestAnimationFrame(sampleMeter)
          }
          rafRef.current = window.requestAnimationFrame(sampleMeter)
        } catch {
          // AudioContext optional for fallback environments
        }
      }

      startedAtRef.current = Date.now()
      lastSignalAtRef.current = Date.now()
      setElapsedSec(0)
      setRecorderState('recording')
      recorder.start(250)
      timerRef.current = window.setInterval(() => {
        setElapsedSec(Math.floor((Date.now() - startedAtRef.current) / 1000))
      }, 500)
    } catch (err) {
      cleanupMedia()
      pendingReleaseOnConnectRef.current = false
      setHoldMode(false)
      setAttachedLabel(null)
      setRecorderState('idle')
      showErrorToast(err instanceof Error ? err.message : t('Could not access microphone'))
    }
  }, [cleanupMedia, setRecorderState, t])

  const start = useCallback(async (explicitTargetId?: string, options?: { hold?: boolean }) => {
    if (stateRef.current !== 'idle') return
    pendingReleaseOnConnectRef.current = false
    const selectedIds: string[] = explicitTargetId
      ? [explicitTargetId]
      : Array.from(store.getSelectedIds())
    const items = store.getItems()
    targetItemsRef.current = selectedIds
      .map((id) => items.find((it) => it.id === id))
      .filter((it): it is CanvasItem => Boolean(it && !it.isVoiceNote && it.kind !== 'ink'))

    setHoldMode(Boolean(options?.hold))
    setAttachedLabel(
      targetItemsRef.current.length > 0
        ? (targetItemsRef.current[0]!.name?.trim() || '')
        : null,
    )

    await beginStream(activeDeviceId)
  }, [activeDeviceId, beginStream, store])

  const cancel = useCallback(() => {
    pendingReleaseOnConnectRef.current = false
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      discardOnStopRef.current = true
      recorder.onstop = null
      try {
        recorder.stop()
      } catch {
        // ignore stop errors
      }
    }
    cleanupMedia()
    setLevels(ZERO_VU_LEVELS)
    setNoSignalWarning(false)
    setElapsedSec(0)
    setHoldMode(false)
    setAttachedLabel(null)
    setRecorderState('idle')
  }, [cleanupMedia, setRecorderState])

  const switchDevice = useCallback(async (deviceId: string) => {
    writeStoredMicId(deviceId)
    setActiveDeviceId(deviceId)
    if (stateRef.current !== 'recording' && stateRef.current !== 'connecting') return
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      discardOnStopRef.current = true
      recorder.onstop = null
      try {
        recorder.stop()
      } catch {
        // ignore
      }
    }
    cleanupMedia()
    await beginStream(deviceId)
  }, [beginStream, cleanupMedia])

  const stop = useCallback(async () => {
    const recorder = recorderRef.current
    if (!recorder || stateRef.current !== 'recording') return
    pendingReleaseOnConnectRef.current = false
    setHoldMode(false)
    setRecorderState('processing')
    const rawDuration = Math.max(0.2, Math.round(((Date.now() - startedAtRef.current) / 1000) * 10) / 10)
    const capturedLevels = liveLevelsRef.current.slice()

    const blob = await new Promise<Blob>((resolve) => {
      recorder.onstop = () => {
        const mime = recorder.mimeType || 'audio/webm'
        resolve(new Blob(chunksRef.current, { type: mime }))
      }
      recorder.stop()
    })
    cleanupMedia()
    setLevels(ZERO_VU_LEVELS)
    setNoSignalWarning(false)

    if (discardOnStopRef.current || blob.size === 0) {
      discardOnStopRef.current = false
      setAttachedLabel(null)
      setRecorderState('idle')
      return
    }

    const ext = blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm'
    const file = new File([blob], `voice-note-${Date.now()}.${ext}`, { type: blob.type || 'audio/webm' })
    const upload = boardMediaUploader(projectRef)

    try {
      const [uploaded, transcriptRes, peaks] = await Promise.all([
        upload(file),
        api.transcribeVoiceNote(blob).catch(() => null),
        decodeBlobPeaks(blob, capturedLevels),
      ])

      if (transcriptRes?.modelState) {
        setVoiceModelProgress({
          state: transcriptRes.modelState.state,
          percent: transcriptRes.modelState.percent ?? (transcriptRes.modelState.state === 'ready' ? 100 : 0),
          message: transcriptRes.modelState.message,
        })
      }

      const transcript = transcriptRes?.text?.trim() ?? ''
      const engine = transcriptRes?.engine
      const status: CanvasItem['voiceTranscriptStatus'] = engine === 'downloading'
        ? 'downloading'
        : engine === 'silent'
          ? 'silent'
          : engine === 'unavailable' && !transcript
            ? 'failed'
            : undefined
      const needsSubLine = Boolean(transcript) || Boolean(status)
      const duration = resolveFiniteDuration(transcriptRes?.duration, rawDuration)
      const placement = computeVoiceNotePlacement(
        targetItemsRef.current,
        getViewportCenter(),
        needsSubLine,
        store.getItems(),
      )
      const item = buildVoiceNoteItem({
        ...placement,
        src: uploaded.url,
        mime: uploaded.mime,
        duration,
        peaks,
        transcript,
        voiceTranscriptStatus: status,
        assetId: uploaded.assetId,
        assetRevision: uploaded.assetRevision,
        assetChecksum: uploaded.assetChecksum,
      })
      const createdId = store.addItem(item, { select: true, fresh: true })
      if (createdId) {
        store.revealItems([createdId])
        if (status === 'downloading') {
          pendingTranscriptions.set(createdId, { blob, store })
          ensureModelPolling()
        }
      }

      if (status === 'downloading') {
        showToast(t('Voice note saved — downloading GigaAM model in background'))
      } else if (status === 'silent') {
        showErrorToast(t('No sound recorded — check microphone'))
      } else {
        showToast(t('Voice note added'))
      }
    } catch (err) {
      showErrorToast(err instanceof Error ? err.message : t('Failed to save voice note'))
    } finally {
      setHoldMode(false)
      setAttachedLabel(null)
      setRecorderState('idle')
      setElapsedSec(0)
    }
  }, [cleanupMedia, getViewportCenter, projectRef, setRecorderState, store, t])

  const releaseHold = useCallback(() => {
    if (stateRef.current === 'connecting') {
      pendingReleaseOnConnectRef.current = true
      return
    }
    if (stateRef.current === 'recording') {
      void stop()
    }
  }, [stop])

  const toggle = useCallback((explicitTargetId?: string) => {
    if (stateRef.current === 'idle') void start(explicitTargetId)
    else if (stateRef.current === 'recording') void stop()
  }, [start, stop])

  return {
    state,
    elapsedSec,
    levels,
    devices,
    activeDeviceId,
    activeDeviceLabel,
    noSignalWarning,
    holdMode,
    attachedLabel,
    start,
    stop,
    cancel,
    switchDevice,
    toggle,
    releaseHold,
  }
}
