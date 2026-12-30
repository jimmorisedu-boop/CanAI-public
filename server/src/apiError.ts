import type { Response } from 'express'
import { logNote } from './log.js'

export function sendApiError(
  res: Response,
  status: number,
  error: string,
  code?: string,
): void {
  res.status(status).json(code ? { error, code } : { error })
}

export function safeServerError(
  res: Response,
  err: unknown,
  fallbackMessage: string,
  code = 'INTERNAL_ERROR',
  scope = 'api',
): void {
  const detail = err instanceof Error ? err.message : String(err)
  logNote(scope, `${code}: ${detail}`)
  sendApiError(res, 500, fallbackMessage, code)
}
