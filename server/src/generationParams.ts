export const SHORT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/

// принимаем только примитивные значения параметров, ограничиваем число полей
export function parseParams(raw: unknown, extended = false): Record<string, unknown> | null {
  if (raw == null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw as Record<string, unknown>)
  // Сервер команды разрешает до 48 динамических полей и 6 полей канона.
  if (entries.length > (extended ? 54 : 30)) return null
  const out: Record<string, unknown> = {}
  // `params.model` is a provider input (e.g. Krea berry/jam), independent
  // of the top-level catalog ID. validateModelParams checks its allowed values.
  const reserved = new Set(['prompt', 'image_url', 'image_urls', 'video_url', 'video_urls', 'audio_url', 'audio_urls', 'num_images'])
  for (const [k, v] of entries) {
    const field = extended && k.startsWith('custom__') ? k.slice('custom__'.length) : k
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field)) return null
    if (['__proto__', 'constructor', 'prototype'].includes(field)) return null
    if (reserved.has(k)) {
      if (k === 'num_images' && v === 1) continue
      return null
    }
    if (typeof v === 'string' && v.length > 8000) return null
    if (typeof v === 'number' && (!Number.isFinite(v) || Math.abs(v) > 1_000_000_000)) return null
    if (!['string', 'number', 'boolean'].includes(typeof v)) return null
    out[k] = v
  }
  return out
}
