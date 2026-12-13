import { useEffect, useRef, type RefObject } from 'react'

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

function isVisibleFocusable(el: HTMLElement, root: HTMLElement): boolean {
  if (typeof el.matches === 'function' && el.matches('input[type="hidden"]')) return false
  if (el.hidden) return false
  if (typeof el.closest === 'function' && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let node: HTMLElement | null = el
    while (node) {
      const style = window.getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return false
      }
      if (node === root) break
      node = node.parentElement
    }
  }
  return true
}

export function getVisibleFocusable(dialog: HTMLElement): HTMLElement[] {
  if (typeof dialog.querySelectorAll !== 'function') {
    const one = dialog.querySelector?.<HTMLElement>(FOCUSABLE)
    return one && isVisibleFocusable(one, dialog) ? [one] : []
  }
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => isVisibleFocusable(el, dialog))
}

export function activateDialog(
  dialog: HTMLElement,
  previous: HTMLElement | null,
): () => void {
  const first = getVisibleFocusable(dialog)[0]
  // ⚠️ `preventScroll` обязателен. Обычный focus() ПРОКРУЧИВАЕТ прокручиваемого
  // предка к элементу, а первой кнопкой окна бывает та, что лежит в самом низу
  // длинного текста: в справке по горячим клавишам ею оказалась «Пройти
  // заново», и окно открывалось прокрученным на 951 px — то есть с конца
  // (замер 09.09.2026, отсюда жалоба на справку). Окно обязано открываться с
  // начала: фокус — про клавиатуру, а не про то, что человек увидит первым.
  ;(first ?? dialog).focus({ preventScroll: true })
  return () => previous?.focus({ preventScroll: true })
}

export function isTopmostDialog(dialog: HTMLElement): boolean {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return true
  const modals = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]')).filter(
    (el) => !el.hidden && (typeof el.closest !== 'function' || !el.closest('[hidden], [inert]')),
  )
  return modals.length === 0 || modals[modals.length - 1] === dialog
}

export function handleDialogEscape(
  dialog: HTMLElement,
  event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'preventDefault' | 'stopPropagation'>,
  onClose: () => void,
): boolean {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return false
  if (!isTopmostDialog(dialog)) return false
  event.preventDefault()
  event.stopPropagation()
  onClose()
  return true
}

export function useDialogFocus<T extends HTMLElement>(
  dialogRef: RefObject<T>,
  onClose: () => void,
): void {
  // Родитель часто передаёт inline-callback. Его новая ссылка не означает, что
  // диалог переоткрыли: перезапуск эффекта вернул бы фокус наружу, а затем снова
  // поставил бы его на первую кнопку внутри. В формах это отбирало фокус у поля
  // после каждого введённого символа. Ref сохраняет свежий обработчик Escape,
  // не перезапуская сам захват фокуса.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const previous = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    const restore = activateDialog(dialog, previous)

    const onDocumentKeyDown = (event: KeyboardEvent) => {
      handleDialogEscape(dialog, event, () => onCloseRef.current())
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return

      const focusable = getVisibleFocusable(dialog)
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || active === dialog || !focusable.includes(active as HTMLElement))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !focusable.includes(active as HTMLElement))) {
        event.preventDefault()
        first.focus()
      }
    }

    dialog.addEventListener('keydown', onKeyDown)
    document.addEventListener('keydown', onDocumentKeyDown)
    return () => {
      dialog.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keydown', onDocumentKeyDown)
      restore()
    }
  }, [dialogRef])
}

/**
 * Возвращает фокус в окно, когда он «провалился» в никуда.
 *
 * ⚠️ Действие, убравшее строку (удаление, перенос на общую полку), убирает и
 * кнопку, на которой стоял фокус: он уходит на body, а Escape слушает само
 * окно — и окно переставало закрываться клавишей. `signal` — то, смена чего
 * значит «список перерисован» (например, число строк и признак занятости).
 */
export function useDialogFocusKeeper<T extends HTMLElement>(dialogRef: RefObject<T>, signal: unknown): void {
  useEffect(() => {
    const dialog = dialogRef.current
    const active = document.activeElement
    if (dialog && (!active || active === document.body)) dialog.focus({ preventScroll: true })
  }, [dialogRef, signal])
}
