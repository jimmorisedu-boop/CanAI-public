import type { StudioKitAsset } from './studioKitStore'

export interface MentionCandidate {
  id: string
  kind: 'kit' | 'file' | 'board' | 'macro'
  label: string
  insertText: string
  detail?: string
  itemId?: string
}

export function collectMentionCandidates(input: {
  studioKit?: readonly StudioKitAsset[]
  files?: readonly { path: string; detail?: string }[]
  boardItems?: readonly { id: string; kind: string; name?: string; text?: string }[]
  macros?: readonly { id: string; name: string; scope?: string }[]
}): MentionCandidate[] {
  const candidates: MentionCandidate[] = []
  for (const asset of input.studioKit ?? []) {
    candidates.push({
      id: `kit:${asset.id}`,
      kind: 'kit',
      label: `@${asset.alias}`,
      insertText: `@${asset.alias}`,
      detail: asset.label,
      itemId: asset.itemId,
    })
  }
  for (const file of input.files ?? []) {
    candidates.push({
      id: `file:${file.path}`,
      kind: 'file',
      label: file.path,
      insertText: file.path,
      detail: file.detail ?? 'Project file',
    })
  }
  for (const item of input.boardItems ?? []) {
    const title = (item.name || item.text || '').trim().replace(/\s+/gu, ' ').slice(0, 48)
    const label = title || item.id
    candidates.push({
      id: `board:${item.id}`,
      kind: 'board',
      label,
      insertText: title || item.id,
      detail: item.kind,
      itemId: item.id,
    })
  }
  for (const macro of input.macros ?? []) {
    const cleanName = macro.name.trim()
    if (!cleanName) continue
    candidates.push({
      id: `macro:${macro.id}`,
      kind: 'macro',
      label: `@macro:${cleanName}`,
      insertText: `@macro:${cleanName}`,
      detail: macro.scope === 'assistant' ? 'Assistant macro' : 'Canvas macro',
    })
  }
  return candidates
}

export interface MentionTrigger {
  start: number
  end: number
  query: string
}

export function detectMentionTrigger(text: string, cursor: number): MentionTrigger | null {
  const safeCursor = Math.max(0, Math.min(text.length, cursor))
  const before = text.slice(0, safeCursor)
  const atIndex = before.lastIndexOf('@')
  if (atIndex < 0) return null
  if (atIndex > 0 && !/\s/u.test(before[atIndex - 1] ?? '')) return null
  const query = before.slice(atIndex + 1)
  if (/[\s\r\n]/u.test(query)) return null
  return { start: atIndex, end: safeCursor, query }
}

export function rankMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  limit = 8,
): MentionCandidate[] {
  const normalized = query.trim().toLowerCase()
  const deduped: MentionCandidate[] = []
  const seen = new Set<string>()
  for (const item of candidates) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    deduped.push(item)
  }
  if (!normalized) return deduped.slice(0, limit)
  const prefix: MentionCandidate[] = []
  const substring: MentionCandidate[] = []
  for (const item of deduped) {
    const label = item.label.toLowerCase()
    const hay = `${label} ${item.insertText.toLowerCase()} ${item.detail?.toLowerCase() ?? ''}`
    if (label.startsWith(normalized) || (item.kind === 'kit' && item.label.slice(1).toLowerCase().startsWith(normalized))) prefix.push(item)
    else if (hay.includes(normalized)) substring.push(item)
  }
  return [...prefix, ...substring].slice(0, limit)
}

export function applyMentionInsertion(
  text: string,
  trigger: MentionTrigger,
  candidate: MentionCandidate,
): { text: string; cursor: number } {
  const insertion = `${candidate.insertText} `
  const nextText = text.slice(0, trigger.start) + insertion + text.slice(trigger.end)
  return {
    text: nextText,
    cursor: trigger.start + insertion.length,
  }
}
