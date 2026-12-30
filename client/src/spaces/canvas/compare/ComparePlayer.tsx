import { IconMute, IconPause, IconRun, IconSound } from '../../../ui/icons'
import { useT } from '../../../i18n/context.js'


// Полоса плеера — ОДНА на обе раскладки сравнения (рядом и наложение).
// Своей логики не держит: всё считает useComparePlayer, здесь только вид.

const RATES = [0.25, 0.5, 1]

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

export function ComparePlayer({
  playing,
  time,
  duration,
  rate,
  alternate,
  canAlternate,
  muted = false,
  onToggleMute,
  showOptions = true,
  onToggle,
  onSeek,
  onRate,
  onAlternate,
  extra,
}: {
  playing: boolean
  time: number
  duration: number
  rate: number
  alternate: boolean
  canAlternate: boolean
  muted?: boolean
  onToggleMute?: () => void
  showOptions?: boolean
  onToggle: () => void
  onSeek: (value: number) => void
  onRate: (value: number) => void
  onAlternate: (value: boolean) => void
  extra?: React.ReactNode
}) {
  const t = useT()
  return (
    <div className="compare-player">
      <button type="button"
        className="compare-play"
        aria-label={playing ? t('Pause') : t('Play')}
        title={playing ? t('Pause (Space)') : t('Play (Space)')}
        // не оставляем фокус на кнопке: следующий пробел ушёл бы в неё
        onClick={(event) => {
          event.currentTarget.blur()
          onToggle()
        }}
      >
        {playing ? <IconPause size={16} /> : <IconRun size={16} />}
      </button>
      {onToggleMute && (
        <button
          type="button"
          className="compare-mute"
          aria-label={muted ? t('Unmute') : t('Mute')}
          aria-pressed={muted}
          title={muted ? t('Unmute') : t('Mute')}
          onClick={(event) => {
            event.currentTarget.blur()
            onToggleMute()
          }}
        >
          {muted ? <IconMute size={16} /> : <IconSound size={16} />}
        </button>
      )}
      <span className="compare-time">{formatTime(time)}</span>
      <input
        className="compare-scrub"
        type="range"
        min={0}
        max={Math.max(duration, 0.01)}
        step={0.01}
        value={Math.min(time, duration)}
        onChange={(event) => onSeek(Number(event.target.value))}
        aria-label={t('Playback position')}
      />
      <span className="compare-time">{formatTime(duration)}</span>
      <div className="compare-player-options" id="compare-playback-options" hidden={!showOptions}>
        <div className="compare-rates">
          {RATES.map((value) => (
            <button type="button"
              key={value}
              className={`compare-rate ${rate === value ? 'on' : ''}`}
              onClick={() => onRate(value)}
            >
              {value}×
            </button>
          ))}
        </div>
        {canAlternate && (
          <label className="compare-alternate" title={t('Space switches between the videos, each from the beginning')}>
            <input type="checkbox" checked={alternate} onChange={(event) => onAlternate(event.target.checked)} />
            {t('in sequence')}
          </label>
        )}
      </div>
      {extra}
    </div>
  )
}
