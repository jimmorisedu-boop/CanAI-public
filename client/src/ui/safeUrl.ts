/**
 * Runtime URL validation helpers for clickable links, external opens, and agent media URLs.
 * Rejects executable/scriptable schemes (`javascript:`, `data:`, `vbscript:`, `file:`)
 * and protocol-relative (`//evil.com`) redirects.
 */

const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/u
const EXPLICIT_SCHEME_RE = /^[a-z][a-z\d+.-]*:/iu
const SAFE_RELATIVE_RE = /^(?:\/(?!\/)|\.\.?\/|#)/u

export function safeExternalHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const href = value.trim()
  if (!href || CONTROL_OR_SPACE_RE.test(href) || href.startsWith('//')) return null
  try {
    const parsed = new URL(href)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

export function safeHref(value: unknown, opts?: { allowMailto?: boolean }): string | null {
  if (typeof value !== 'string') return null
  const href = value.trim()
  if (!href || CONTROL_OR_SPACE_RE.test(href) || href.startsWith('//')) return null
  if (/^(?:https?:|mailto:)/iu.test(href)) {
    try {
      const parsed = new URL(href)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return href
      if (opts?.allowMailto && parsed.protocol === 'mailto:') return href
      return null
    } catch {
      return null
    }
  }
  if (EXPLICIT_SCHEME_RE.test(href)) return null
  return SAFE_RELATIVE_RE.test(href) ? href : null
}
