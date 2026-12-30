import { useEffect } from 'react'
import { IconClose, IconCompare } from '../../../ui/icons'
import type { CanvasStore } from '../konva/canvasStore'
import type { CanvasItem } from '../konva/types'
import {
  closeCompare,
  confirmComparePicking,
  setCompareCandidates,
  type ComparePicking,
} from './compareBus'
import { descendantsOf } from './compareSelection'
import { useT } from '../../../i18n/context.js'


// Плашка режима набора. Живёт СВЕРХУ холста: пользователь в этот момент
// смотрит на объекты, а не на промпт-бар внизу. Держим её короткой — длинные
// имена файлов и пояснения раздували её на пол-экрана.

export function ComparePickerBar({
  store,
  session,
}: {
  store: CanvasStore
  session: ComparePicking
}) {
  const t = useT()
  const chosen = session.candidateIds
    .map((id) => store.getItem(id))
    .filter((item): item is CanvasItem => Boolean(item))

  const generations = descendantsOf(session.baselineId, store.getItems())
  const notYetTaken = generations.filter((id) => !session.candidateIds.includes(id))

  // Enter = кнопка «Сравнить»: набрал и поехали, не целясь мышью
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key !== 'Enter' || chosen.length === 0) return
      event.preventDefault()
      confirmComparePicking()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [chosen.length])

  return (
    <div className="compare-picker" role="status">
      <span className="compare-picker-icon" aria-hidden="true">
        <IconCompare size={15} />
      </span>

      <span className="compare-picker-text">
        {session.candidateIds.length === 0
          ? t('Choose what to compare')
          : t('Selected: {0}', { 0: session.candidateIds.length })}
      </span>

      {notYetTaken.length > 0 && (
        <button type="button"
          className="chip-btn"
          onClick={(event) => {
            event.currentTarget.blur()
            setCompareCandidates([...session.candidateIds, ...notYetTaken])
          }}
        >
          {t('All generations ({0})', { 0: notYetTaken.length })}
        </button>
      )}

      <button type="button"
        className="chip-btn primary"
        disabled={session.candidateIds.length === 0}
        title={t('Enter')}
        onClick={confirmComparePicking}
      >

        {t('Compare')}
      </button>

      <button type="button" className="icon-btn compare-dismiss" aria-label={t('Cancel comparison')} onClick={closeCompare}>
        <IconClose size={15} />
      </button>
    </div>
  )
}
