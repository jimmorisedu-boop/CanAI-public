import { useEffect, useMemo, useRef, useState } from 'react'
import { computeSequenceLayout } from '../../../../../packages/sequence-export/model.js'
import { buildPremiereXml } from '../../../../../packages/sequence-export/premiereXml.js'
import { buildCmx3600Edl } from '../../../../../packages/sequence-export/edl.js'
import { api } from '../../../api'
import { useLocale, useT } from '../../../i18n/context.js'
import { formatCount, PLURAL_UNITS } from '../../../i18n/plural.js'
import type { ProjectRef } from '../../../types'
import { useDialogFocus } from '../../../ui/dialogFocus'
import {
  IconCaretDown,
  IconCaretUp,
  IconClose,
  IconCombine,
  IconDownload,
  IconMute,
  IconSound,
} from '../../../ui/icons'
import { MediaPlaybackControls } from '../../../ui/MediaPlaybackControls'
import { systemErrorMessage } from '../../../ui/systemMessage'
import { adoptForBoard } from '../konva/boardUploader'
import type { CanvasStore } from '../konva/canvasStore'
import type { CanvasItem } from '../konva/types'
import { showToast } from '../toastBus'
import {
  applyProbedVideoFacts,
  buildInitialSequenceDraft,
  downloadPremiereZipPackage,
  downloadTextFile,
  draftToAssembleRequest,
  draftToSequenceSpec,
  moveDraftItem,
  removeDraftItem,
  safeExportSlug,
  updateDraftAudioTrack,
  updateDraftVideoClip,
  type SequenceDraft,
} from './sequenceModel'

const PROBE_CONCURRENCY = 3

function formatDurationSeconds(seconds: number, secUnit = 'sec'): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const mins = Math.floor(safe / 60)
  const secs = safe - mins * 60
  return mins > 0 ? `${mins}:${secs.toFixed(1).padStart(4, '0')}` : `${secs.toFixed(1)} ${secUnit}`
}

function localizedInitialSequenceDraft(items: CanvasItem[], t: ReturnType<typeof useT>): SequenceDraft {
  const draft = buildInitialSequenceDraft(items)
  const firstClip = draft.clips[0]
  return {
    ...draft,
    name: draft.clips.length === 1 && firstClip
      ? t('{0} — mix', { 0: firstClip.name })
      : t('Assembled sequence'),
  }
}

export function SequenceAssemblyModal({
  items,
  store,
  projectRef,
  onClose,
}: {
  items: CanvasItem[]
  store: CanvasStore
  projectRef: ProjectRef | null
  onClose: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const secUnit = t('sec')
  const dialogRef = useRef<HTMLDivElement>(null)
  const previewVideoRef = useRef<HTMLVideoElement>(null)
  const [draft, setDraft] = useState<SequenceDraft>(() => localizedInitialSequenceDraft(items, t))
  const [busyMode, setBusyMode] = useState<'assemble' | 'zip' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [fieldHint, setFieldHint] = useState<string | null>(null)
  const [previewClipId, setPreviewClipId] = useState<string | null>(null)
  const itemSelectionKey = items.map((item) => item.id).join(',')

  useDialogFocus(dialogRef, () => {
    if (!busyMode) onClose()
  })

  useEffect(() => {
    setDraft(localizedInitialSequenceDraft(items, t))
    setError(null)
    setFieldHint(null)
    setPreviewClipId(null)
  }, [itemSelectionKey])

  useEffect(() => {
    let cancelled = false
    const videoTargets = items.filter(
      (item): item is CanvasItem & { src: string } => item.kind === 'video' && Boolean(item.src),
    )
    if (videoTargets.length === 0) return

    let cursor = 0
    const worker = async () => {
      while (!cancelled && cursor < videoTargets.length) {
        const current = videoTargets[cursor++]!
        try {
          const facts = await api.probeVideo(current.src)
          if (cancelled) return
          setDraft((prev) => applyProbedVideoFacts(prev, current.id, facts))
        } catch {
          if (cancelled) return
        }
      }
    }

    const runners = Array.from({ length: Math.min(PROBE_CONCURRENCY, videoTargets.length) }, () => worker())
    void Promise.all(runners)
    return () => {
      cancelled = true
    }
  }, [itemSelectionKey])

  const spec = useMemo(() => draftToSequenceSpec(draft), [draft])
  const layout = useMemo(() => computeSequenceLayout(spec), [spec])
  const hasAudioTracks = draft.audioTracks.length > 0
  const hasMixedSizes = useMemo(
    () => new Set(draft.clips.map((clip) => `${clip.width}x${clip.height}`)).size > 1,
    [draft.clips],
  )
  const previewClip = draft.clips.find((clip) => clip.id === previewClipId) ?? null
  const busy = busyMode !== null
  const canSubmit = draft.clips.length > 0 && !busy

  function exportPremiereXml(): void {
    const xml = buildPremiereXml(spec, { mediaBaseUrl: 'file://localhost/./media/' })
    downloadTextFile(xml, `${safeExportSlug(spec.name)}.xml`, 'application/xml;charset=utf-8')
  }

  function exportEdl(): void {
    const edl = buildCmx3600Edl(spec)
    downloadTextFile(edl, `${safeExportSlug(spec.name)}.edl`, 'text/plain;charset=utf-8')
  }

  async function exportPremierePackage(): Promise<void> {
    if (busy || draft.clips.length === 0) return
    setBusyMode('zip')
    setError(null)
    try {
      const result = await downloadPremiereZipPackage(spec)
      if (result.ok === 0) {
        setError(t('No media files were available for the NLE package'))
      } else if (result.failed > 0) {
        showToast(t('Exported NLE package ({0} of {1} files)', { 0: result.ok, 1: result.ok + result.failed }))
      }
    } catch (err) {
      setError(systemErrorMessage(err, t('Could not build NLE package')))
    } finally {
      setBusyMode(null)
    }
  }

  async function assembleMp4(): Promise<void> {
    if (!canSubmit) return
    const firstClipId = draft.clips[0]?.id
    const anchorItem = (firstClipId ? store.getItem(firstClipId) : undefined)
      ?? items.find((item) => item.kind === 'video')
    if (!anchorItem) {
      setError(t('Original video clip is no longer on the board'))
      return
    }

    setBusyMode('assemble')
    setError(null)
    try {
      const request = draftToAssembleRequest(draft)
      const assembled = await api.assembleVideo(request)
      const adopted = await adoptForBoard(
        { url: assembled.url, mime: assembled.mime },
        `${spec.name}.mp4`,
        projectRef,
      )
      const sourceIds = [...draft.clips.map((c) => c.id), ...draft.audioTracks.map((a) => a.id)]
      store.placeVideoPieces(anchorItem, [{
        ...adopted,
        duration: assembled.duration,
        width: assembled.width,
        height: assembled.height,
        name: spec.name,
        referenceIds: sourceIds,
      }])
      showToast(t('Video assembled ({0})', { 0: formatCount(locale, draft.clips.length, PLURAL_UNITS.clip) }))
      onClose()
    } catch (err) {
      setError(systemErrorMessage(err, t('Could not assemble video')))
    } finally {
      setBusyMode(null)
    }
  }

  return (
    <div
      className="modal-backdrop seq-assemble-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="modal-card seq-assemble-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('Assemble video')}
        tabIndex={-1}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="seq-assemble-header">
          <div className="seq-assemble-title-group">
            <h2 className="seq-assemble-heading">
              <IconCombine size={18} />
              <span>{t('Assemble video')}</span>
            </h2>
            <span className="seq-assemble-summary">
              {t('{0} · {1} · {2}×{3} · {4} fps', {
                0: formatCount(locale, draft.clips.length, PLURAL_UNITS.clip),
                1: formatDurationSeconds(layout.totalDurationSec, secUnit),
                2: spec.width,
                3: spec.height,
                4: spec.fps,
              })}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn seq-assemble-close"
            aria-label={t('Close')}
            disabled={busy}
            onClick={onClose}
          >
            <IconClose size={16} />
          </button>
        </div>

        <div className="seq-assemble-body">
          <label className="seq-assemble-name-row">
            <span>{t('Sequence name')}</span>
            <input
              type="text"
              className="seq-assemble-name-input"
              aria-label={t('Sequence name')}
              value={draft.name}
              disabled={busy}
              maxLength={80}
              onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
            />
          </label>

          <section className="seq-assemble-section" aria-label={t('Video clips')}>
            <div className="seq-assemble-section-title">{t('Video clips')}</div>
            {previewClip && (
              <div className="seq-assemble-preview" key={previewClip.id}>
                <div className="seq-assemble-preview-head">
                  <span>{previewClip.name}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('Close preview')}
                    aria-label={t('Close preview')}
                    onClick={() => setPreviewClipId(null)}
                  >
                    <IconClose size={14} />
                  </button>
                </div>
                <video
                  ref={previewVideoRef}
                  src={previewClip.src}
                  autoPlay
                  playsInline
                  className="seq-assemble-preview-player"
                />
                <MediaPlaybackControls mediaRef={previewVideoRef} />
              </div>
            )}
            <div className="seq-assemble-list">
              {draft.clips.map((clip, index) => (
                <div key={clip.id} className="seq-assemble-row">
                  <span className="seq-assemble-index">{index + 1}</span>
                  <button
                    type="button"
                    className={`seq-assemble-thumb-btn${previewClip?.id === clip.id ? ' is-active' : ''}`}
                    title={t('Preview clip')}
                    aria-label={t('Preview clip {0}', { 0: clip.name })}
                    aria-pressed={previewClip?.id === clip.id}
                    disabled={busy}
                    onClick={() => setPreviewClipId((current) => (current === clip.id ? null : clip.id))}
                  >
                    <video src={clip.src} muted playsInline preload="metadata" className="seq-assemble-thumb" />
                  </button>
                  <div className="seq-assemble-row-main">
                    <span className="seq-assemble-row-name" title={clip.name}>{clip.name}</span>
                    <span className="seq-assemble-row-meta">
                      {clip.width}×{clip.height} · {formatDurationSeconds(clip.outSec - clip.inSec, secUnit)}
                    </span>
                  </div>
                  <label className="seq-assemble-num">
                    <span>{t('In')}</span>
                    <input
                      type="number"
                      aria-label={`${clip.name} ${t('In')}`}
                      min={0}
                      max={Math.max(0, clip.sourceDuration - 0.1)}
                      step={0.1}
                      value={clip.inSec}
                      disabled={busy}
                      onChange={(event) => {
                        const raw = Number(event.target.value)
                        if (!Number.isFinite(raw) || raw < 0 || raw >= clip.outSec) {
                          setFieldHint(t('Trim In must stay between 0 and Out ({0})', { 0: clip.outSec.toFixed(1) }))
                        } else {
                          setFieldHint(null)
                        }
                        setDraft((prev) => updateDraftVideoClip(prev, clip.id, { inSec: raw }))
                      }}
                    />
                  </label>
                  <label className="seq-assemble-num">
                    <span>{t('Out')}</span>
                    <input
                      type="number"
                      aria-label={`${clip.name} ${t('Out')}`}
                      min={Math.min(clip.sourceDuration, clip.inSec + 0.1)}
                      max={clip.sourceDuration}
                      step={0.1}
                      value={clip.outSec}
                      disabled={busy}
                      onChange={(event) => {
                        const raw = Number(event.target.value)
                        if (!Number.isFinite(raw) || raw <= clip.inSec || raw > clip.sourceDuration) {
                          setFieldHint(t('Trim Out must be greater than In and at most {0}', { 0: clip.sourceDuration.toFixed(1) }))
                        } else {
                          setFieldHint(null)
                        }
                        setDraft((prev) => updateDraftVideoClip(prev, clip.id, { outSec: raw }))
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="icon-btn seq-assemble-icon-btn"
                    title={clip.muted ? t('Unmute clip audio') : t('Mute clip audio')}
                    aria-label={clip.muted ? t('Unmute clip audio') : t('Mute clip audio')}
                    aria-pressed={clip.muted}
                    disabled={busy || !clip.hasAudio || draft.audioMode === 'replace'}
                    onClick={() => setDraft((prev) => updateDraftVideoClip(prev, clip.id, { muted: !clip.muted }))}
                  >
                    {clip.muted || !clip.hasAudio ? <IconMute size={15} /> : <IconSound size={15} />}
                  </button>
                  <button
                    type="button"
                    className="icon-btn seq-assemble-icon-btn"
                    title={t('Move clip up')}
                    aria-label={t('Move clip up')}
                    disabled={busy || index === 0}
                    onClick={() => setDraft((prev) => ({ ...prev, clips: moveDraftItem(prev.clips, index, -1) }))}
                  >
                    <IconCaretUp size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn seq-assemble-icon-btn"
                    title={t('Move clip down')}
                    aria-label={t('Move clip down')}
                    disabled={busy || index === draft.clips.length - 1}
                    onClick={() => setDraft((prev) => ({ ...prev, clips: moveDraftItem(prev.clips, index, 1) }))}
                  >
                    <IconCaretDown size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn seq-assemble-icon-btn"
                    title={t('Remove clip')}
                    aria-label={t('Remove clip')}
                    disabled={busy || draft.clips.length <= 1}
                    onClick={() => setDraft((prev) => ({ ...prev, clips: removeDraftItem(prev.clips, index) }))}
                  >
                    <IconClose size={14} />
                  </button>
                </div>
              ))}
            </div>
          </section>

          {hasAudioTracks && (
            <section className="seq-assemble-section" aria-label={t('Audio tracks')}>
              <div className="seq-assemble-section-title">{t('Audio tracks')}</div>
              <div className="seq-assemble-list">
                {draft.audioTracks.map((track, index) => (
                  <div key={track.id} className="seq-assemble-row">
                    <span className="seq-assemble-index">A{index + 1}</span>
                    <div className="seq-assemble-row-main">
                      <span className="seq-assemble-row-name" title={track.name}>{track.name}</span>
                      <span className="seq-assemble-row-meta">
                        {formatDurationSeconds(track.outSec - track.inSec, secUnit)}
                      </span>
                    </div>
                    <label className="seq-assemble-num">
                      <span>{t('Offset')}</span>
                      <input
                        type="number"
                        aria-label={`${track.name} ${t('Offset')}`}
                        min={0}
                        step={0.1}
                        value={track.offsetSec}
                        disabled={busy}
                        onChange={(event) => setDraft((prev) => updateDraftAudioTrack(prev, track.id, { offsetSec: Number(event.target.value) }))}
                      />
                    </label>
                    <label className="seq-assemble-num">
                      <span>{t('In')}</span>
                      <input
                        type="number"
                        aria-label={`${track.name} ${t('In')}`}
                        min={0}
                        max={Math.max(0, track.sourceDuration - 0.1)}
                        step={0.1}
                        value={track.inSec}
                        disabled={busy}
                        onChange={(event) => {
                          const raw = Number(event.target.value)
                          if (!Number.isFinite(raw) || raw < 0 || raw >= track.outSec) {
                            setFieldHint(t('Trim In must stay between 0 and Out ({0})', { 0: track.outSec.toFixed(1) }))
                          } else {
                            setFieldHint(null)
                          }
                          setDraft((prev) => updateDraftAudioTrack(prev, track.id, { inSec: raw }))
                        }}
                      />
                    </label>
                    <label className="seq-assemble-num">
                      <span>{t('Out')}</span>
                      <input
                        type="number"
                        aria-label={`${track.name} ${t('Out')}`}
                        min={Math.min(track.sourceDuration, track.inSec + 0.1)}
                        max={track.sourceDuration}
                        step={0.1}
                        value={track.outSec}
                        disabled={busy}
                        onChange={(event) => {
                          const raw = Number(event.target.value)
                          if (!Number.isFinite(raw) || raw <= track.inSec || raw > track.sourceDuration) {
                            setFieldHint(t('Trim Out must be greater than In and at most {0}', { 0: track.sourceDuration.toFixed(1) }))
                          } else {
                            setFieldHint(null)
                          }
                          setDraft((prev) => updateDraftAudioTrack(prev, track.id, { outSec: raw }))
                        }}
                      />
                    </label>
                    <label className="seq-assemble-num">
                      <span>{t('Volume %')}</span>
                      <input
                        type="number"
                        aria-label={`${track.name} ${t('Volume %')}`}
                        min={0}
                        max={200}
                        step={10}
                        value={Math.round(track.volume * 100)}
                        disabled={busy}
                        onChange={(event) => setDraft((prev) => updateDraftAudioTrack(prev, track.id, { volume: Number(event.target.value) / 100 }))}
                      />
                    </label>
                    <button
                      type="button"
                      className="icon-btn seq-assemble-icon-btn"
                      title={t('Remove audio track')}
                      aria-label={t('Remove audio track')}
                      disabled={busy}
                      onClick={() => setDraft((prev) => {
                        const audioTracks = removeDraftItem(prev.audioTracks, index)
                        return {
                          ...prev,
                          audioTracks,
                          audioMode: audioTracks.length === 0 ? 'keep' : prev.audioMode,
                        }
                      })}
                    >
                      <IconClose size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="seq-assemble-settings">
            <label className="seq-assemble-field">
              <span>{t('Frame fit')}</span>
              <select
                aria-label={t('Frame fit')}
                value={draft.fit}
                disabled={busy}
                onChange={(event) => setDraft((prev) => ({ ...prev, fit: event.target.value as SequenceDraft['fit'] }))}
              >
                <option value="contain">{t('Contain')}</option>
                <option value="cover">{t('Cover')}</option>
              </select>
            </label>

            <label className="seq-assemble-field">
              <span>{t('Transition')}</span>
              <select
                aria-label={t('Transition')}
                value={draft.transition}
                disabled={busy || draft.clips.length < 2}
                onChange={(event) => setDraft((prev) => ({ ...prev, transition: event.target.value as SequenceDraft['transition'] }))}
              >
                <option value="cut">{t('Hard cut')}</option>
                <option value="crossfade">{t('Crossfade')}</option>
              </select>
            </label>

            {draft.transition === 'crossfade' && draft.clips.length >= 2 && (
              <label className="seq-assemble-field">
                <span>{t('Fade duration (s)')}</span>
                <input
                  type="number"
                  aria-label={t('Fade duration (s)')}
                  min={0.1}
                  max={1.5}
                  step={0.1}
                  value={draft.transitionDuration}
                  disabled={busy}
                  onChange={(event) => {
                    const raw = Number(event.target.value)
                    if (!Number.isFinite(raw) || raw < 0.1 || raw > 1.5) {
                      setFieldHint(t('Fade duration must stay between 0.1 and 1.5 sec'))
                    } else {
                      setFieldHint(null)
                    }
                    setDraft((prev) => ({
                      ...prev,
                      transitionDuration: Math.max(0.1, Math.min(1.5, Number.isFinite(raw) ? raw : 0.4)),
                    }))
                  }}
                />
              </label>
            )}

            {hasAudioTracks && (
              <label className="seq-assemble-field">
                <span>{t('Audio mode')}</span>
                <select
                  aria-label={t('Audio mode')}
                  value={draft.audioMode}
                  disabled={busy}
                  onChange={(event) => setDraft((prev) => ({ ...prev, audioMode: event.target.value as SequenceDraft['audioMode'] }))}
                >
                  <option value="mix">{t('Mix with tracks')}</option>
                  <option value="replace">{t('Replace with tracks')}</option>
                  <option value="keep">{t('Keep clip audio')}</option>
                </select>
              </label>
            )}
          </div>

          {hasMixedSizes && (
            <div className="seq-assemble-notice" role="status">
              {t('Mixed clip sizes — output will be normalized to {0}×{1} ({2}).', {
                0: spec.width,
                1: spec.height,
                2: draft.fit === 'cover' ? t('Cover') : t('Contain'),
              })}
            </div>
          )}

          {(fieldHint || error) && (
            <div className="seq-assemble-error" role="alert">
              {error ?? fieldHint}
            </div>
          )}
        </div>

        <div className="seq-assemble-footer">
          <div className="seq-assemble-nle-actions">
            <button
              type="button"
              className="ui-btn"
              disabled={!canSubmit}
              onClick={exportPremiereXml}
            >
              <IconDownload size={14} />
              <span>{t('Premiere XML')}</span>
            </button>
            <button
              type="button"
              className="ui-btn"
              disabled={!canSubmit}
              onClick={exportEdl}
            >
              <IconDownload size={14} />
              <span>{t('EDL')}</span>
            </button>
            <button
              type="button"
              className="ui-btn"
              disabled={!canSubmit}
              onClick={() => void exportPremierePackage()}
            >
              <IconDownload size={14} />
              <span>{busyMode === 'zip' ? t('Preparing package…') : t('NLE Package (ZIP)')}</span>
            </button>
          </div>
          <div className="seq-assemble-primary-actions">
            <button type="button" className="ui-btn" disabled={busy} onClick={onClose}>
              {t('Cancel')}
            </button>
            <button
              type="button"
              className="ui-btn primary"
              disabled={!canSubmit}
              onClick={() => void assembleMp4()}
            >
              {busyMode === 'assemble' ? t('Assembling…') : t('Assemble MP4')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
