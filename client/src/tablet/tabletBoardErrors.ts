import { ApiError, isLocalServiceUnavailable } from '../api'
import { t as translate } from '../i18n/translate.js'
import type { getSaveStatus } from '../spaces/canvas/saveStatusBus'
import { tabletSystemMessage } from './tabletSystemMessage'

export const SAVE_NOTE: Record<ReturnType<typeof getSaveStatus>, string> = {
  idle: 'saved',
  saving: 'saving…',
  saved: 'saved',
  error: 'NOT SAVING',
}

export type TabletBoardLoadErrorKind = 'auth' | 'network' | 'unknown'

export interface TabletBoardLoadFailure {
  kind: TabletBoardLoadErrorKind
  title: string
  detail: string
  retryLabel: string
}

/** Переводит технический отказ открытия в следующий понятный шаг. */
export function classifyTabletBoardLoadError(error: unknown): TabletBoardLoadFailure {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const metadata = error && typeof error === 'object' ? error as { status?: unknown; code?: unknown } : null
  const status = error instanceof ApiError
    ? error.status
    : typeof metadata?.status === 'number' ? metadata.status : undefined
  const code = error instanceof ApiError
    ? error.code
    : typeof metadata?.code === 'string' ? metadata.code : undefined
  const displayMessage = tabletSystemMessage(error, translate('The server could not open the saved board. Try again.'), code)
  const auth = status === 401 || status === 403
    || /AUTH|UNAUTHORIZED|FORBIDDEN|SESSION|LOGIN/u.test(code ?? '')
    || /требуется вход|сеанс входа|доступ отозван|нет прав|войдите|sign[- ]in required|login required|session expired|access revoked|no permission|permission denied/iu.test(message)
  if (auth) {
    return {
      kind: 'auth',
      title: translate('Sign-in required'),
      detail: translate('The session expired or access to this board was revoked. Return to the board list, sign in again, and retry.'),
      retryLabel: translate('Retry after signing in'),
    }
  }

  const network = isLocalServiceUnavailable(error)
    || (status !== undefined && (status === 408 || status === 429 || status >= 500))
    || /сеть|соедин|недоступ|таймаут|timeout|network|fetch|offline|временн|unavailable|connection|timed[- ]out/iu.test(message)
  if (network) {
    return {
      kind: 'network',
      title: translate('Could not open board'),
      detail: translate('Check the connection to your computer and try again.'),
      retryLabel: translate('Retry'),
    }
  }

  return {
    kind: 'unknown',
    title: translate('Board did not load'),
    detail: message.trim() ? displayMessage : translate('The server could not open the saved board. Try again.'),
    retryLabel: translate('Retry'),
  }
}
