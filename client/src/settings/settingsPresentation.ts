export type FalConnectionState = 'loading' | 'disconnected' | 'connected' | 'unverified'

export interface FalConnectionPresentation {
  label: string
  tone: 'neutral' | 'success' | 'warning'
}

export function falConnectionPresentation(state: FalConnectionState): FalConnectionPresentation {
  switch (state) {
    case 'loading': return { label: t('Checking settings…'), tone: 'neutral' }
    case 'disconnected': return { label: t('Not connected'), tone: 'neutral' }
    case 'connected': return { label: t('Connected'), tone: 'success' }
    case 'unverified': return {
      label: t('Key saved, but the connection could not be checked'),
      tone: 'warning',
    }
  }
}

export function editorDisplayName(editorPath: string): string {
  const trimmed = editorPath.trim()
  if (!trimmed) return t('No program selected')

  const filename = trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? trimmed
  return filename.replace(/\.(?:exe|app)$/i, '') || filename
}
import { t } from '../i18n/translate.js'
