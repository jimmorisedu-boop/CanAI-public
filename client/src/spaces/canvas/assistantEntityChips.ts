import { safeFolderReferencePath } from '../../../../packages/prompt-chat/actions.js'
import type { ProjectContextSource } from './promptChatTypes'

export type StudioEntityTarget =
  | { kind: 'board'; id: string; label: string; aliases?: readonly string[] }
  | { kind: 'file'; path: string; label: string; imageChecksum?: string }

export function folderImageChecksum(source: ProjectContextSource): string | undefined {
  if (source.scope === 'folder' && safeFolderReferencePath(source.title)
    && /\.(?:png|jpe?g|webp|gif)$/iu.test(source.title) && /^[a-f0-9]{64}$/u.test(source.checksum)) return source.checksum
}

export function folderFileEntities(sources: readonly ProjectContextSource[]): StudioEntityTarget[] {
  const files = new Map<string, Extract<StudioEntityTarget, { kind: 'file' }>>()
  for (const source of sources) {
    if (source.scope !== 'folder' || !source.title) continue
    const previous = files.get(source.title)
    if (!previous) files.set(source.title, { kind: 'file', path: source.title, label: source.title, imageChecksum: folderImageChecksum(source) })
    else if (previous.imageChecksum !== source.checksum) previous.imageChecksum = undefined
  }
  return [...files.values()]
}

export type EntityChipSegment =
  | { kind: 'text'; text: string }
  | { kind: 'entity'; matchText: string; entity: StudioEntityTarget }

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

interface CandidateMatch {
  token: string
  entity: StudioEntityTarget
}

function collectTokens(entities: readonly StudioEntityTarget[]): CandidateMatch[] {
  const seen = new Map<string, CandidateMatch>()
  const fileBySuffix = new Map<string, Extract<StudioEntityTarget, {kind: 'file'}> | null>()
  const add = (raw: string, entity: StudioEntityTarget) => {
    const token = raw.trim()
    if (token.length < 3 || seen.has(token)) return
    seen.set(token, { token, entity })
  }
  for (const entity of entities) {
    if (entity.kind === 'board') {
      if (entity.id.trim().length >= 4) add(entity.id, entity)
      if (entity.label.trim().length >= 3) add(`@${entity.label.trim()}`, entity)
      for (const alias of entity.aliases ?? []) {
        const clean = alias.trim()
        if (clean.length >= 2) add(clean.startsWith('@') ? clean : `@${clean}`, entity)
      }
    } else {
      const parts = entity.path.split('/')
      for (let i = 0; i < parts.length; i++) {
        const suffix = parts.slice(i).join('/')
        if (i > 0 && !suffix.includes('.')) continue
        const existing = fileBySuffix.get(suffix)
        if (existing === undefined) fileBySuffix.set(suffix, entity)
        else if (existing?.path !== entity.path) fileBySuffix.set(suffix, null)
      }
    }
  }
  for (const [suffix, file] of fileBySuffix) if (file) add(suffix, file)
  return [...seen.values()].sort((a, b) => b.token.length - a.token.length)
}

function isBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true
  return /[\s()[\]{}<>,.;:!?'"`«»—–/]/u.test(ch)
}

function isUrlPrefix(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 80), index)
  return /https?:\/\/[^\s]*$/iu.test(before) || /\]\([^\s)]*$/u.test(before)
}

export function splitEntityChipSegments(
  text: string,
  entities: readonly StudioEntityTarget[],
): EntityChipSegment[] {
  if (!text || entities.length === 0) return text ? [{ kind: 'text', text }] : []
  const candidates = collectTokens(entities)
  if (candidates.length === 0) return [{ kind: 'text', text }]

  const pattern = new RegExp(candidates.map((item) => escapeRegex(item.token)).join('|'), 'gu')
  const segments: EntityChipSegment[] = []
  let cursor = 0

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? -1
    const matched = match[0]
    if (index < cursor || !matched) continue
    if (isUrlPrefix(text, index)) continue
    const prev = index > 0 ? text[index - 1] : undefined
    const next = text[index + matched.length]
    const startsWithAt = matched.startsWith('@')
    if (!startsWithAt && !isBoundaryChar(prev)) continue
    if (startsWithAt && prev && !/[\s([{"'«—]/u.test(prev)) continue
    if (!isBoundaryChar(next)) continue

    const entry = candidates.find((candidate) => candidate.token === matched)
    if (!entry) continue
    // A known filename inside a different, unverified path cannot identify this source.
    if (entry.entity.kind === 'file' && (prev === '/' || prev === '\\')) continue

    if (index > cursor) segments.push({ kind: 'text', text: text.slice(cursor, index) })
    segments.push({ kind: 'entity', matchText: matched, entity: entry.entity })
    cursor = index + matched.length
  }

  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) })
  return segments.length ? segments : [{ kind: 'text', text }]
}
