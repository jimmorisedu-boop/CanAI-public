import React from 'react'
import { useLocale } from '../../i18n/context'
import { systemMessage } from '../../ui/systemMessage'

/** File preparation belongs to the chat, outside the scrollable transcript. */
export function AssistantPreparationProgress({ message }: { message?: string }) {
  useLocale()
  if (!message) return null
  return (
    <div className="assistant-preparation-progress" role="status" aria-live="polite" aria-atomic="true">
      <span className="assistant-preparation-spinner" aria-hidden="true" />
      <span className="assistant-preparation-message">{systemMessage(message)}</span>
    </div>
  )
}
