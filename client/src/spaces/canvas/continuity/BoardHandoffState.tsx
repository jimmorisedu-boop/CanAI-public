import React from 'react'
import { OperationState } from '../../../ui/OperationState'
import type { BoardHolder } from '../../../types'
import { isSameDevice } from './deviceIdentity'
import { useT } from '../../../i18n/context.js'
import { t } from '../../../i18n/translate.js'

// Доску открыли на другом устройстве.
//
// Экран заменяется целиком намеренно: пока за рулём другое устройство, правки
// здесь никуда не сохранятся, и оставить холст живым значило бы дать человеку
// работать в пустоту. Одно действие, одна кнопка — «вернуть сюда».

/**
 * Тот же ли это компьютер — «другая вкладка или окно здесь», а не другое
 * устройство. Свой браузер узнаётся по постоянному имени, а чужой браузер на
 * этом же компьютере — по отметке сервера `local`: он видит, что запрос
 * пришёл с этого компьютера, а не с планшета по сети.
 */
export function isSameComputer(holder: Pick<BoardHolder, 'clientId' | 'local'>): boolean {
  return holder.local === true || isSameDevice(holder.clientId)
}

/**
 * Заголовок карточки. Вторая вкладка того же браузера — это НЕ «другое
 * устройство»: сказать человеку «доска на устройстве Windows», когда он сидит
 * за этим самым Windows, значит заставить его искать несуществующий второй
 * компьютер.
 */
export function boardHandoffTitle(device: string, sameDevice: boolean): string {
  return sameDevice
    ? t('Board is open in another tab')
    : t('The board is currently on device “{0}”', { 0: device })
}

export function boardHandoffDetail(holder: BoardHolder, now: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - holder.since) / 60_000)
  const when = minutes < 1
    ? t('just now')
    : minutes < 60
      ? t('{0} min ago', { 0: minutes })
      : t('{0} h ago', { 0: Math.floor(minutes / 60) })
  return t('Opened {0}. While the board is open there, edits here are not saved; this is a snapshot from the handoff.', { 0: when })
}

export function BoardHandoffState({
  holder,
  returning,
  onReturn,
}: {
  holder: BoardHolder
  returning: boolean
  onReturn(): void
}) {
  const translate = useT()
  return (
    <OperationState
      tone="info"
      title={boardHandoffTitle(holder.device, isSameComputer(holder))}
      detail={boardHandoffDetail(holder)}
      action={{
        label: returning ? translate('Returning…') : translate('Return here'),
        onClick: onReturn,
        disabled: returning,
      }}
    />
  )
}

/**
 * Полоска пассивной вкладки: доска на экране, но редактируют её в соседней
 * вкладке этого браузера. Одна кнопка — «Работать здесь»; щелчок по самой доске
 * делает то же самое (см. CanvasSpace).
 */
export function BoardPassiveStrip({ takingOver, onWorkHere }: {
  takingOver: boolean
  onWorkHere(): void
}) {
  const translate = useT()
  return (
    <div className="board-passive-strip" role="status" data-board-passive-strip="">
      <span>
        <strong>{translate('Board is open in another tab')}</strong>
        {' '}
        {translate('Edits are saved in that tab. This tab shows the board as you left it.')}
      </span>
      <button type="button" disabled={takingOver} onClick={onWorkHere}>
        {takingOver ? translate('Returning…') : translate('Work here')}
      </button>
    </div>
  )
}
