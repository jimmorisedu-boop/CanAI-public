// Что делать видимой вкладке с ответом сервера на отметку, когда в браузере
// работают замки досок (boardTabLease). Чистая таблица решений: ни сети, ни
// состояния — только правило, поэтому его удобно проверять.
//
// Правило в две части:
//   • без замка вкладка только смотрит: свободную и чужую доску она не
//     занимает, а свою — взятую через «Вернуть сюда» или у зависшей — держит;
//   • с замком вкладка — единственная в этом браузере, кто может держать
//     доску, поэтому «чужая» от своей же вкладки для неё устаревание, а не
//     отказ.
//
// Исключение одно: нас сменили, когда мы УЖЕ были держателем. Значит, в
// соседней вкладке нажали «Вернуть сюда» — это новый почин человека, и
// спорить с ним не о чем.

import type { BoardHolder } from '../../../types'

export type BoardAnswerDecision =
  /** Ничего не менять: доску взяли без замка и держим. */
  | { kind: 'hold' }
  /** Показать то, что ответил сервер. */
  | { kind: 'state'; status: 'mine' | 'other' | 'unknown' }
  /** Доску надо забрать — знак перехвата. */
  | { kind: 'claim' }
  /** Уступить и доску, и замок. */
  | { kind: 'yield'; holder: BoardHolder }

export function decideBoardAnswer(input: {
  /** Сервер говорит, что доска у нас. */
  mine: boolean
  /** Кто держит доску, если не мы. */
  holderElsewhere: BoardHolder | null
  /** Сервер уже подтверждал, что доска у нас, и с тех пор не передумал. */
  confirmed: boolean
  leaseHeld: boolean
  sameBrowser(owner: string): boolean
  /** Сервер давно говорит «свободна», а замок всё у соседней вкладки. */
  silentTooLong: boolean
}): BoardAnswerDecision {
  if (!input.leaseHeld) {
    if (input.mine) return { kind: 'hold' }
    if (input.holderElsewhere) return { kind: 'state', status: 'other' }
    // Сервер говорит «свободна», а замок занят: вкладка с ним молчит.
    // Дольше срока держателя это не длится — значит, она зависла.
    return input.silentTooLong ? { kind: 'claim' } : { kind: 'state', status: 'unknown' }
  }
  if (input.mine) return { kind: 'state', status: 'mine' }
  const other = input.holderElsewhere
  if (!other) return { kind: 'claim' }
  // Планшет или второй браузер: нашего замка он не знает, и его не перехватывают.
  if (!input.sameBrowser(other.clientId)) return { kind: 'state', status: 'other' }
  if (input.confirmed) return { kind: 'yield', holder: other }
  // Сервер ещё помнит нашу вкладку, которой на экране уже нет: она спряталась
  // (её отметка ещё едет) или закрылась без прощания.
  return { kind: 'claim' }
}
