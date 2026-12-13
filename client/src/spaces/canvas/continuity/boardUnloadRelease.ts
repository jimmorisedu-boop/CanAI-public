import { deviceName } from './deviceIdentity'

// Прощание с сервером при уходе страницы.
//
// Уходящая страница обязана сказать «меня больше нет». Обычный fetch на
// выгрузке браузер обрывает, и сервер ещё три минуты считает доску открытой —
// всё это время он не ставит на неё результаты (поймано живым прогоном: макрос
// с планшета досчитался, а картинке было некуда встать). `keepalive` переживает
// выгрузку и, в отличие от sendBeacon, сохраняет заголовки — а значит и ключ
// запроса планшетной двери.
//
// ⚠️ Это НЕ нарушение запрета «не сохранять снапшот из pagehide»: тот запрет
// о состоянии документа, которым устаревшая вкладка однажды затёрла доску.
// Здесь не уезжает ничего, кроме факта ухода.

/** Подписаться на уход страницы; возвращённая функция подписку снимает. */
export function listenBoardUnloadRelease(
  projectId: string,
  /** Кто эта вкладка. Имени ещё нет — значит, мы и не отмечались. */
  owner: () => string | null,
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const release = () => {
    const clientId = owner()
    if (!clientId) return
    try {
      void fetch('/api/board-presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: projectId, clientId, device: deviceName(), action: 'release' }),
        keepalive: true,
      }).catch(() => {})
    } catch {
      // Страница уже уходит — обрабатывать тут нечего.
    }
  }
  window.addEventListener('pagehide', release)
  return () => window.removeEventListener('pagehide', release)
}
