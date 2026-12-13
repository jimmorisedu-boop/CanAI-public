import { salvageReply } from './envelope.js'

export interface JobProgressStep {
  label: string
  status: 'active' | 'done'
  startedAt: number
}

export const MAX_STREAMING_PREVIEW_CHARS = 12_000
export const MAX_PROGRESS_STEPS = 12

const MAX_SCAN = 200_000

export function appendProgressStep(
  steps: readonly JobProgressStep[] | undefined,
  label: string,
  now = Date.now(),
): JobProgressStep[] {
  const existing = steps ? [...steps] : []
  const trimmed = label.trim()
  if (!trimmed) return existing
  const last = existing[existing.length - 1]
  if (last && last.label === trimmed && last.status === 'active') return existing
  const updated = existing.map((step): JobProgressStep => (
    step.status === 'done' ? step : { ...step, status: 'done' }
  ))
  updated.push({ label: trimmed, status: 'active', startedAt: now })
  return updated.length > MAX_PROGRESS_STEPS
    ? updated.slice(-MAX_PROGRESS_STEPS)
    : updated
}

export function accumulateStreamChunk(previous: string, chunkText: string): string {
  if (!chunkText) return previous
  if (!previous || chunkText.startsWith(previous)) return chunkText
  return `${previous}${chunkText}`
}

function sanitizeStreamingText(value: string): string {
  return value
    .replace(/data:[^\s"'<>]+/gi, '[inline data removed]')
    .trim()
    .slice(0, MAX_STREAMING_PREVIEW_CHARS)
}

export function extractStreamingPreview(raw: string): string {
  const trimmedStart = raw.trimStart().slice(0, MAX_SCAN)
  if (!trimmedStart) return ''
  const looksLikeEnvelope = trimmedStart.startsWith('{')
    || /^```(?:json\b|[ \t]*(?:\r?\n|$)|[a-z]{0,4}$)/i.test(trimmedStart)
  if (looksLikeEnvelope) {
    const unfenced = trimmedStart.startsWith('{')
      ? trimmedStart
      : trimmedStart.replace(/^```(?:json\b)?\s*/i, '')
    const salvaged = salvageReply(trimmedStart) ?? (unfenced.startsWith('{') ? salvageReply(unfenced) : null)
    return salvaged ? sanitizeStreamingText(salvaged) : ''
  }
  const trailingEnvelope = /(?:^|\n)\s*(?:```json\b|```[a-z]{0,4}$|\{\s*"reply"\s*:)/i.exec(trimmedStart)
  const visible = trailingEnvelope ? trimmedStart.slice(0, trailingEnvelope.index) : trimmedStart
  return sanitizeStreamingText(visible)
}
