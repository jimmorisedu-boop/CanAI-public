import Konva from 'konva'
import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Group, Line, Rect, Text as KonvaText } from 'react-konva'
import { useT } from '../../../i18n/context.js'
import { MarkBadge } from './MarkBadge'
import { CANVAS_MONO_FONT, CANVAS_SANS_FONT } from './fonts'
import { AUDIO_ITEM_MIN_WIDTH, audioTitle, formatDuration } from './audioMeta'
import { nextAudioTime, timeFromWaveRatio } from './audioSeek'
import { getCompareSession } from '../compare/compareBus'
import { onTimelineTarget, timelineBlocksCanvas } from '../timeline/timelineBus'
import { createCanvasVideoPlaybackCommands, type CanvasVideoPlaybackCommands } from './videoPlaybackCoordinator'
import {
  deleteVoiceNote,
  getVoiceModelProgress,
  resolveFiniteDuration,
  subscribeVoiceModelProgress,
} from './voiceNoteRecorder'
import {
  onCanvasItemDragMove,
  onCanvasItemDragStart,
  onDragEnd,
  onTransformEnd,
  onTransformPreview,
  selectOnClick,
  useArrival,
  useThemeColors,
  type ItemProps,
  type KEvent,
} from './itemHelpers'

// Звук на холсте — плашка, а не прямоугольник с картинкой: у дорожки нет
// кадра, который можно показать. Волну считает сервер один раз при импорте
// (audioPeaks.ts): декодировать весь файл в памяти вкладки ради картинки
// высотой в три десятка пикселей — плохая сделка. По волне можно кликать,
// а стрелками перематывать, когда плашка выделена.

const PAD = 14
const ICON = 30
const WAVE_HEIGHT = 22
/** Скругление плашки звука — одно на её тело и на кольцо выделения. */
const AUDIO_CARD_RADIUS = 10

function playIconPoints(cx: number, cy: number, size: number): number[] {
  const h = size / 2
  return [cx - h * 0.62, cy - h, cx - h * 0.62, cy + h, cx + h * 0.8, cy]
}

export const AudioItem = memo(function AudioItem({ item, store, draggable, selected, visible = true }: ItemProps) {
  const groupRef = useRef<Konva.Group>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const playbackRef = useRef<CanvasVideoPlaybackCommands | null>(null)
  const listenersCleanupRef = useRef<(() => void) | null>(null)
  const durationRef = useRef(item.duration)
  durationRef.current = item.duration
  const t = useT()
  const modelProgress = useSyncExternalStore(subscribeVoiceModelProgress, getVoiceModelProgress)
  const tc = useThemeColors()
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [hovered, setHovered] = useState(false)
  const [closeHovered, setCloseHovered] = useState(false)
  useArrival(store, item.id, () => groupRef.current, true)

  function releaseAudioElement(): void {
    listenersCleanupRef.current?.()
    listenersCleanupRef.current = null
    playbackRef.current?.release()
    playbackRef.current = null
    const el = audioRef.current
    audioRef.current = null
    if (!el) return
    el.pause()
    el.removeAttribute('src')
    el.load()
  }

  // Элемент создаём лениво — доска может держать сотню дорожек, и заводить на
  // каждую <audio> при монтировании значит держать сотню открытых потоков.
  useEffect(() => {
    // сменился файл (например, объект вернули из архива) или размонтируем — старое воспроизведение освобождаем полностью
    setPlaying(false)
    setProgress(0)
    return () => {
      releaseAudioElement()
    }
  }, [item.src, store, item.id])

  useEffect(() => {
    if (!visible) playbackRef.current?.pause()
  }, [visible])

  useEffect(() => {
    if (!playing) return
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') playbackRef.current?.pause()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [playing])

  useEffect(() => onTimelineTarget((target) => {
    if (target) playbackRef.current?.pause()
  }), [])

  /** Элемент создаётся лениво: доска может держать сотню дорожек, и заводить
   *  <audio> на каждую при монтировании значит держать сотню потоков. */
  function ensureAudio(): HTMLAudioElement | null {
    if (!item.src) return null
    let el = audioRef.current
    if (!el) {
      el = new Audio(item.src)
      el.muted = false
      el.volume = 1
      const playback = createCanvasVideoPlaybackCommands(store, item.id, el, {
        setPlaying,
        setCurrentTime(value) {
          const total = resolveFiniteDuration(el?.duration, durationRef.current)
          setProgress(total > 0 ? Math.min(1, value / total) : 0)
        },
        redraw() {
          groupRef.current?.getLayer()?.batchDraw()
        },
      })
      const onTimeUpdate = () => {
        const total = resolveFiniteDuration(el?.duration, durationRef.current)
        setProgress(total > 0 ? Math.min(1, (el?.currentTime ?? 0) / total) : 0)
      }
      const onEnded = () => {
        playback.finish()
        setProgress(0)
      }
      const onError = () => {
        playback.finish()
      }
      el.addEventListener('timeupdate', onTimeUpdate)
      el.addEventListener('ended', onEnded)
      el.addEventListener('error', onError)
      audioRef.current = el
      playbackRef.current = playback
      listenersCleanupRef.current = () => {
        el?.removeEventListener('timeupdate', onTimeUpdate)
        el?.removeEventListener('ended', onEnded)
        el?.removeEventListener('error', onError)
      }
    }
    return el
  }

  /** Перемотка: и клик по волне, и стрелки приходят сюда. Если звук ещё не
   *  играл, элемент создаётся здесь же — перемотать можно до запуска. */
  function seekTo(time: number): void {
    const el = ensureAudio()
    if (!el) return
    const total = resolveFiniteDuration(el.duration, item.duration)
    el.currentTime = time
    setProgress(total > 0 ? Math.min(1, time / total) : 0)
  }

  // Стрелки перематывают выделенную дорожку. Слушатель обычный (не capture) и
  // молчит при открытых режимах, которые сами работают с клавишами, — иначе
  // повторилась бы история с видео, съедавшим стрелки у таймлайна.
  useEffect(() => {
    if (!selected || !visible || !item.src) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      const target = e.target as HTMLElement | null
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return
      if (document.querySelector('.settings-backdrop, [role="dialog"][aria-modal="true"]')) return
      if (getCompareSession() || timelineBlocksCanvas()) return
      e.preventDefault()
      const el = ensureAudio()
      if (!el) return
      seekTo(nextAudioTime({
        current: el.currentTime,
        duration: resolveFiniteDuration(el.duration, item.duration),
        direction: e.key === 'ArrowLeft' ? -1 : 1,
        shiftKey: e.shiftKey,
      }))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, visible, item.src, item.duration])

  /** Клик по волне: доля ширины дорожки → время. Позицию берём у сцены и
   *  переводим в координаты плашки — она может быть повёрнута и растянута. */
  function seekFromWave(e: KEvent): void {
    e.cancelBubble = true
    if (e.evt && e.evt.button !== undefined && e.evt.button !== 0) return
    store.select(item.id, e.evt.shiftKey)
    const node = groupRef.current
    const pos = node?.getStage()?.getPointerPosition()
    if (!node || !pos) return
    const local = node.getAbsoluteTransform().copy().invert().point(pos)
    const ratio = (local.x - textX) / Math.max(1, textW)
    seekTo(timeFromWaveRatio(ratio, resolveFiniteDuration(audioRef.current?.duration, item.duration)))
  }

  function togglePlay(e: KEvent): void {
    e.cancelBubble = true
    if (e.evt && e.evt.button !== undefined && e.evt.button !== 0) return
    store.select(item.id, e.evt.shiftKey)
    const el = ensureAudio()
    if (!el) return
    if (playing) {
      playbackRef.current?.pause()
      return
    }
    playbackRef.current?.start()
  }

  const w = Math.max(AUDIO_ITEM_MIN_WIDTH, item.w)
  const h = item.h
  const transcriptText = item.voiceTranscript?.trim() || ''
  const downloadPct = Math.max(0, Math.min(99, modelProgress.percent))
  const statusLine = item.voiceTranscriptStatus === 'downloading'
    ? t('Waiting for GigaAM model: {0}%', { 0: downloadPct })
    : item.voiceTranscriptStatus === 'transcribing'
      ? t('Transcribing voice note…')
      : item.voiceTranscriptStatus === 'silent'
        ? t('No sound recorded — check microphone')
        : item.voiceTranscriptStatus === 'failed'
          ? t('Could not transcribe voice note')
          : transcriptText
  const showSubLine = Boolean(statusLine) && h >= 112
  const iconCx = PAD + ICON / 2
  const iconCy = showSubLine ? PAD + 26 : h / 2
  const textX = PAD + ICON + 12
  const textW = Math.max(20, w - textX - PAD)
  const isVoiceNote = Boolean(item.isVoiceNote)
  const titleW = isVoiceNote ? Math.max(20, textW - (item.mark != null ? 52 : 26)) : textW
  const showCloseBtn = isVoiceNote && draggable && (hovered || Boolean(selected))
  const closeBtnX = item.mark != null ? w - 50 : w - 28
  const barY = showSubLine ? PAD + 52 : h - PAD - 4

  return (
    <Group
      ref={groupRef}
      id={item.id}
      // Размер и скругление — для кольца выделения (SelectionRings).
      selectionFrame={{ w, h, radius: AUDIO_CARD_RADIUS }}
      name="canvas-item"
      x={item.x}
      y={item.y}
      rotation={item.rotation}
      draggable={draggable}
      onDragStart={(e) => onCanvasItemDragStart(store, item.id, e)}
      onDragMove={(e) => onCanvasItemDragMove(store, item.id, e)}
      onDragEnd={(e) => onDragEnd(store, item.id, e)}
      onTransform={() => groupRef.current && onTransformPreview(store, item.id, groupRef.current)}
      onTransformEnd={() => groupRef.current && onTransformEnd(store, item.id, groupRef.current)}
      onClick={(e) => selectOnClick(store, item.id, e)}
      onTap={(e) => selectOnClick(store, item.id, e as unknown as KEvent)}
      onMouseEnter={isVoiceNote ? () => setHovered(true) : undefined}
      onMouseLeave={isVoiceNote ? () => { setHovered(false); setCloseHovered(false) } : undefined}
    >
      <Rect
        width={w}
        height={h}
        fill={tc.textBg}
        // Выделение показывает кольцо (SelectionRings) — своя рамка карточки
        // при выделении не краснеет, иначе вышла бы двойная красная линия.
        stroke={tc.textBorder}
        strokeWidth={1}
        strokeScaleEnabled={false}
        cornerRadius={AUDIO_CARD_RADIUS}
        perfectDrawEnabled={false}
      />

      <Group onClick={togglePlay} onTap={togglePlay}>
        <Rect
          x={PAD}
          y={iconCy - ICON / 2}
          width={ICON}
          height={ICON}
          fill={playing ? tc.spinnerColor : 'transparent'}
          stroke={playing ? tc.spinnerColor : tc.textBorder}
          strokeWidth={1}
          cornerRadius={ICON / 2}
          perfectDrawEnabled={false}
        />
        {playing ? (
          <>
            <Rect x={iconCx - 5} y={iconCy - 6} width={3.5} height={12} fill={tc.textBg} cornerRadius={1} />
            <Rect x={iconCx + 1.5} y={iconCy - 6} width={3.5} height={12} fill={tc.textBg} cornerRadius={1} />
          </>
        ) : (
          <Line points={playIconPoints(iconCx + 1, iconCy, 13)} closed fill={tc.textColor} perfectDrawEnabled={false} />
        )}
      </Group>

      <KonvaText
        x={textX}
        y={PAD}
        width={titleW}
        text={audioTitle(item.name)}
        fontSize={14}
        fontFamily={CANVAS_SANS_FONT}
        fontStyle="500"
        fill={tc.textColor}
        ellipsis
        wrap="none"
        listening={false}
      />
      <KonvaText
        x={textX}
        y={PAD + 19}
        text={formatDuration(item.duration)}
        fontSize={12}
        fontFamily={CANVAS_MONO_FONT}
        fill={tc.timerColor}
        listening={false}
      />

      {/* Прозрачная полоса поверх волны ловит клики: сами столбики не
          слушают события, иначе попадать пришлось бы точно в столбик, а
          между ними — промах. Захватывает и подпись длительности сверху,
          чтобы область была пальцу по размеру. */}
      <Rect
        x={textX}
        y={barY - WAVE_HEIGHT / 2 - 4}
        width={textW}
        height={WAVE_HEIGHT + 12}
        fill="transparent"
        onClick={seekFromWave}
        onTap={seekFromWave}
        onMouseEnter={(e) => { const c = e.target.getStage()?.container(); if (c) c.style.cursor = 'pointer' }}
        onMouseLeave={(e) => { const c = e.target.getStage()?.container(); if (c) c.style.cursor = '' }}
      />

      {/* Волна вместо полосы, когда сервер успел её посчитать. Проигранная
          часть красится акцентом — это и есть индикатор позиции, отдельная
          полоска рядом с волной была бы вторым способом сказать то же самое. */}
      {item.peaks && item.peaks.length > 0 ? (
        <Group listening={false}>
          {item.peaks.map((peak, index) => {
            const step = textW / item.peaks!.length
            const height = Math.max(1.5, (peak / 100) * (WAVE_HEIGHT - 2))
            return (
              <Rect
                key={index}
                x={textX + index * step}
                y={barY + 3 - height / 2}
                width={Math.max(1, step - 1)}
                height={height}
                fill={index / item.peaks!.length <= progress ? tc.spinnerColor : tc.textBorder}
                cornerRadius={0.5}
                perfectDrawEnabled={false}
              />
            )
          })}
        </Group>
      ) : (
        <>
          <Rect x={textX} y={barY} width={textW} height={3} fill={tc.textBorder} cornerRadius={1.5} listening={false} />
          {progress > 0 && (
            <Rect
              x={textX}
              y={barY}
              width={textW * progress}
              height={3}
              fill={tc.spinnerColor}
              cornerRadius={1.5}
              listening={false}
            />
          )}
        </>
      )}

      {showSubLine && (
        <>
          <KonvaText
            x={PAD}
            y={barY + 14}
            width={w - PAD * 2}
            height={Math.max(18, h - (barY + 14) - 8)}
            text={statusLine}
            fontSize={12}
            lineHeight={1.25}
            fontFamily={CANVAS_SANS_FONT}
            fill={item.voiceTranscriptStatus === 'silent' ? '#e5484d' : tc.textColor}
            opacity={item.voiceTranscriptStatus ? 0.92 : 0.84}
            wrap="word"
            ellipsis
            listening={false}
          />
          {item.voiceTranscriptStatus === 'downloading' && (
            <>
              <Rect
                x={PAD}
                y={h - 10}
                width={w - PAD * 2}
                height={3}
                fill={tc.textBorder}
                cornerRadius={1.5}
                listening={false}
              />
              <Rect
                x={PAD}
                y={h - 10}
                width={Math.max(6, ((w - PAD * 2) * downloadPct) / 100)}
                height={3}
                fill={tc.spinnerColor}
                cornerRadius={1.5}
                listening={false}
              />
            </>
          )}
        </>
      )}

      {showCloseBtn && (
        <Group
          x={closeBtnX}
          y={8}
          onMouseDown={(e) => { e.cancelBubble = true }}
          onTouchStart={(e) => { e.cancelBubble = true }}
          onClick={(e) => {
            e.cancelBubble = true
            if (e.evt && e.evt.button !== undefined && e.evt.button !== 0) return
            playbackRef.current?.pause()
            deleteVoiceNote(store, item.id)
          }}
          onTap={(e) => {
            e.cancelBubble = true
            playbackRef.current?.pause()
            deleteVoiceNote(store, item.id)
          }}
          onMouseEnter={(e) => {
            setCloseHovered(true)
            const c = e.target.getStage()?.container()
            if (c) c.style.cursor = 'pointer'
          }}
          onMouseLeave={(e) => {
            setCloseHovered(false)
            const c = e.target.getStage()?.container()
            if (c) c.style.cursor = ''
          }}
        >
          <Rect
            width={22}
            height={22}
            cornerRadius={11}
            fill={closeHovered ? 'rgba(229,72,77,0.16)' : 'transparent'}
            stroke={closeHovered ? '#e5484d' : 'transparent'}
            strokeWidth={1}
            perfectDrawEnabled={false}
          />
          <Line
            points={[7, 7, 15, 15]}
            stroke={closeHovered ? '#e5484d' : tc.timerColor}
            strokeWidth={1.6}
            lineCap="round"
            listening={false}
          />
          <Line
            points={[15, 7, 7, 15]}
            stroke={closeHovered ? '#e5484d' : tc.timerColor}
            strokeWidth={1.6}
            lineCap="round"
            listening={false}
          />
        </Group>
      )}

      {item.mark != null && <MarkBadge mark={item.mark} store={store} itemW={w} />}
    </Group>
  )
})
