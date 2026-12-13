import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALL_ASSISTANT_KNOWLEDGE_CARDS, PROMPTBASE_KNOWLEDGE_REVISION } from './cards.js'

export type PromptBaseCategory = 'model' | 'technique' | 'antipattern' | 'lesson'
export type PromptBaseConfidence = 'verified' | 'probable' | 'unverified'
export type PromptBaseAuthority = 'canon' | 'supporting' | 'anecdote' | ''

export interface LivePromptBaseCard {
  id: string
  category: PromptBaseCategory
  permalink: string
  title: string
  summary: string
  tags: string[]
  models: string[]
  relatedSlugs: string[]
  sourcePath: string
  sourceSha256: string
  sourceConfidence: PromptBaseConfidence
  sourceAuthority: PromptBaseAuthority
  guidance: string
}

export interface LivePromptBaseSnapshot {
  revision: string
  cards: readonly LivePromptBaseCard[]
  modelCount: number
  loadedAt: number
}

export type PromptBaseKnowledgeMode = 'live' | 'cloud' | 'bundle' | 'bundled'

export interface PromptBaseKnowledgeStatus {
  mode: PromptBaseKnowledgeMode
  revision: string
  cards: number
  models: number
}

export interface PromptBaseBundlePayload {
  version: 1
  revision: string
  modelCount: number
  cards: LivePromptBaseCard[]
}

export interface ResolvedPromptBaseSnapshot {
  mode: 'live' | 'cloud' | 'bundle'
  snapshot: LivePromptBaseSnapshot
}

export type ExternalPromptBaseProvider = () => LivePromptBaseSnapshot | null

const ALLOWLISTED_DIRS: ReadonlyArray<{ dir: string; category: PromptBaseCategory }> = [
  { dir: 'models', category: 'model' },
  { dir: 'techniques', category: 'technique' },
  { dir: 'antipatterns', category: 'antipattern' },
  { dir: 'lessons', category: 'lesson' },
]

const ALLOWED_CATEGORIES = new Set<PromptBaseCategory>(['model', 'technique', 'antipattern', 'lesson'])
const SAFE_SOURCE_PATH_RE = /^(?:models|techniques|antipatterns|lessons)\/[a-z0-9._-]+\.md$/iu
const SAFE_REVISION_RE = /^[a-z0-9._:-]{3,64}$/iu
const SAFE_SHA256_RE = /^[a-f0-9]{64}$/iu
const MAX_FILES = 500
const MAX_FILE_BYTES = 128 * 1024
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024
const MAX_GUIDANCE_CHARS = 680
const DISABLED_ENV_VALUES = new Set(['off', 'none', '0', 'false'])

const cache = new Map<string, { fingerprint: string; snapshot: LivePromptBaseSnapshot }>()
let bundleCache: { fingerprint: string; snapshot: LivePromptBaseSnapshot } | null = null
let externalProvider: ExternalPromptBaseProvider | null = null

export function clearLivePromptBaseCache(): void {
  cache.clear()
  bundleCache = null
}

export function registerExternalPromptBaseProvider(provider: ExternalPromptBaseProvider | null): void {
  externalProvider = provider
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLocaleLowerCase() : value
}

function isInsideCanonicalRoot(canonicalRoot: string, candidate: string): boolean {
  const base = pathKey(canonicalRoot)
  const target = pathKey(candidate)
  if (base === target) return false
  const relative = path.relative(base, target)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function isRealDir(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

export function resolvePromptBaseDir(explicitDir?: string): string | null {
  const trimmedExplicit = explicitDir?.trim()
  if (trimmedExplicit) return path.resolve(trimmedExplicit)

  const envValue = process.env.CANAI_PROMPTBASE_DIR?.trim()
  if (envValue) {
    if (DISABLED_ENV_VALUES.has(envValue.toLowerCase())) return null
    return path.resolve(envValue)
  }

  // Keep unit/integration tests isolated from any developer PromptBase checkout
  // unless an explicit directory or CANAI_PROMPTBASE_DIR was provided.
  if (process.env.NODE_TEST_CONTEXT) return null

  const sibling = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'PromptBase')
  if (!isRealDir(sibling)) return null
  if (!isRealDir(path.join(sibling, 'models')) || !isRealDir(path.join(sibling, 'techniques')) || !isRealDir(path.join(sibling, 'antipatterns'))) {
    return null
  }
  return sibling
}

function unquoteScalar(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
      return trimmed.slice(1, -1).replace(/\\"/gu, '"').replace(/\\'/gu, '\'')
    }
  }
  return trimmed
}

function parseListItems(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/u, '').replace(/\]$/u, '')
  if (!inner.trim()) return []
  return inner
    .split(',')
    .map(item => unquoteScalar(item).toLowerCase())
    .filter(Boolean)
}

interface ParsedFrontmatter {
  scalars: Record<string, string>
  lists: Record<string, string[]>
  body: string
}

function parseFrontmatter(normalizedText: string): ParsedFrontmatter {
  const scalars: Record<string, string> = {}
  const lists: Record<string, string[]> = {}
  if (!normalizedText.startsWith('---\n')) {
    return { scalars, lists, body: normalizedText }
  }
  const endMarker = normalizedText.indexOf('\n---', 4)
  if (endMarker < 0) {
    return { scalars, lists, body: normalizedText }
  }
  const frontText = normalizedText.slice(4, endMarker)
  const afterEnd = endMarker + 4
  const body = normalizedText.slice(afterEnd).replace(/^\n+/u, '')

  let currentListKey: string | null = null
  for (const line of frontText.split('\n')) {
    const listItem = line.match(/^\s+-\s+(.+)$/u)
    if (listItem && currentListKey) {
      const cleaned = unquoteScalar(listItem[1]).toLowerCase()
      if (cleaned) lists[currentListKey].push(cleaned)
      continue
    }
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/u)
    if (!field) {
      currentListKey = null
      continue
    }
    const key = field[1]
    const rawValue = field[2].trim()
    if (rawValue === '') {
      currentListKey = key
      lists[key] = lists[key] ?? []
      continue
    }
    currentListKey = null
    if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      lists[key] = parseListItems(rawValue)
    } else {
      scalars[key] = unquoteScalar(rawValue)
    }
  }
  return { scalars, lists, body }
}

function normalizeConfidence(value: string | undefined): PromptBaseConfidence {
  const v = value?.trim().toLowerCase()
  if (v === 'verified' || v === 'probable' || v === 'unverified') return v
  return 'probable'
}

function normalizeAuthority(value: string | undefined): PromptBaseAuthority {
  const v = value?.trim().toLowerCase()
  if (v === 'canon' || v === 'supporting' || v === 'anecdote') return v
  return ''
}

function splitSections(body: string): Map<string, string> {
  const sections = new Map<string, string>()
  let currentHeading = ''
  let currentLines: string[] = []
  let inFence = false

  for (const line of body.split('\n')) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence
      currentLines.push(line)
      continue
    }
    const heading = !inFence ? line.match(/^##\s+(.+?)\s*$/u) : null
    if (heading) {
      if (currentHeading || currentLines.length) {
        sections.set(currentHeading.toLowerCase(), currentLines.join('\n').trim())
      }
      currentHeading = heading[1].trim()
      currentLines = []
      continue
    }
    currentLines.push(line)
  }
  if (currentHeading || currentLines.length) {
    sections.set(currentHeading.toLowerCase(), currentLines.join('\n').trim())
  }
  return sections
}

function extractRelatedSlugs(sections: Map<string, string>, selfPermalink: string): string[] {
  const slugs = new Set<string>()
  const targetSections = ['что работает', 'что не работает', 'связи']
  for (const name of targetSections) {
    const content = sections.get(name)
    if (!content) continue
    for (const match of content.matchAll(/\[\[([^\]|#\n]+)(?:[|#][^\]\n]+)?\]\]/gu)) {
      const slug = match[1].trim().toLowerCase()
      if (slug && slug !== selfPermalink) slugs.add(slug)
    }
  }
  return [...slugs]
}

function stripMarkdownNoise(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/\[\[([^\]|#\n]+)\|([^\]\n]+)\]\]/gu, '$2')
    .replace(/\[\[([^\]#\n]+)(?:#[^\]\n]+)?\]\]/gu, '$1')
    .replace(/\*\*([^*\n]+)\*\*/gu, '$1')
    .replace(/(?:^|\s)#[a-zа-яё0-9_-]+/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

function extractProseSentences(sectionBody: string, maxSentences = 2): string[] {
  const lines: string[] = []
  let inFence = false
  for (const rawLine of sectionBody.split('\n')) {
    if (/^\s*```/u.test(rawLine)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const trimmed = rawLine.trim()
    if (!trimmed) {
      lines.push('')
      continue
    }
    if (/^\|/u.test(trimmed) || /^[-*]\s+$/u.test(trimmed) || /^#+\s/u.test(trimmed)) continue
    lines.push(trimmed.replace(/^[-*]\s+/u, ''))
  }
  const cleaned = stripMarkdownNoise(lines.join(' '))
  if (!cleaned) return []
  const sentences = cleaned.split(/(?<=[.!?])\s+/u).filter(Boolean)
  return sentences.slice(0, maxSentences)
}

const OBSERVATION_PRIORITY = ['[rule]', '[limit]', '[fail]', '[tip]', '[quirk]', '[fact]'] as const

function extractTopObservations(sectionBody: string, maxItems = 6): string[] {
  const buckets = new Map<string, string[]>()
  for (const tag of OBSERVATION_PRIORITY) buckets.set(tag, [])
  const fallback: string[] = []

  for (const rawLine of sectionBody.split('\n')) {
    const trimmed = rawLine.trim().replace(/^[-*]\s+/u, '')
    if (!trimmed) continue
    const tagMatch = trimmed.match(/^(\[(?:rule|limit|fail|tip|quirk|fact)\])\s*(.+)$/iu)
    if (tagMatch) {
      const tag = tagMatch[1].toLowerCase()
      const text = stripMarkdownNoise(tagMatch[2])
      if (text) (buckets.get(tag) ?? fallback).push(`${tag} ${text}`)
    } else if (/^\[(?!unverified|anecdote)/iu.test(trimmed) || trimmed.length > 15) {
      const cleaned = stripMarkdownNoise(trimmed)
      if (cleaned) fallback.push(cleaned)
    }
  }

  const ordered: string[] = []
  for (const tag of OBSERVATION_PRIORITY) {
    for (const item of buckets.get(tag) ?? []) {
      ordered.push(item)
      if (ordered.length >= maxItems) return ordered
    }
  }
  for (const item of fallback) {
    ordered.push(item)
    if (ordered.length >= maxItems) break
  }
  return ordered
}

function truncateCleanly(text: string, limit: number): string {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit - 1)
  const lastSpace = cut.lastIndexOf(' ')
  const safeEnd = lastSpace > Math.floor(limit * 0.65) ? lastSpace : limit - 1
  return `${cut.slice(0, safeEnd).trimEnd()}…`
}

function buildGuidance(
  category: PromptBaseCategory,
  confidence: PromptBaseConfidence,
  summary: string,
  sections: Map<string, string>,
): string {
  const parts: string[] = []
  const pushPart = (candidate: string): void => {
    const clean = candidate.trim()
    if (!clean) return
    if (parts.some(existing => existing.includes(clean))) return
    parts.push(clean)
  }

  if (summary) {
    pushPart(confidence === 'unverified' ? `(unverified) ${summary}` : summary)
  } else if (confidence === 'unverified') {
    pushPart('(unverified)')
  }

  const proseSections = category === 'antipattern'
    ? ['что делать вместо', 'почему не работает', 'суть', 'кратко']
    : category === 'lesson'
      ? ['урок', 'вывод', 'суть', 'кратко']
      : ['суть', 'кратко']

  for (const heading of proseSections) {
    const body = sections.get(heading)
    if (!body) continue
    const sentences = extractProseSentences(body, 2)
    if (sentences.length) {
      pushPart(sentences.join(' '))
      break
    }
  }

  if (category === 'model') {
    const formula = sections.get('вендорская формула')
    if (formula) {
      const formulaLines = extractProseSentences(formula, 2)
      if (formulaLines.length) pushPart(`Формула: ${formulaLines.join(' ')}`)
    }
  }

  const observations = sections.get('наблюдения')
  if (observations) {
    for (const item of extractTopObservations(observations, 6)) {
      const nextText = [...parts, item].join(' | ')
      if (nextText.length > MAX_GUIDANCE_CHARS) {
        if (parts.length <= 1) pushPart(item)
        break
      }
      pushPart(item)
    }
  }

  return truncateCleanly(parts.join(' | '), MAX_GUIDANCE_CHARS)
}

export function parsePromptBaseMarkdown(
  sourcePath: string,
  category: PromptBaseCategory,
  rawText: string,
): LivePromptBaseCard | null {
  const normalized = rawText.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
  if (!normalized.trim()) return null

  const { scalars, lists, body } = parseFrontmatter(normalized)
  const fallbackPermalink = path.posix.basename(sourcePath, '.md').toLowerCase()
  const permalink = (scalars.permalink || fallbackPermalink).trim().toLowerCase()
  const title = (scalars.title || fallbackPermalink).trim()
  const summary = stripMarkdownNoise(scalars.summary || '')
  const confidence = normalizeConfidence(scalars.confidence)
  const authority = normalizeAuthority(scalars.authority)
  const tags = lists.tags ?? []
  const models = lists.models ?? []

  const sections = splitSections(body)
  const relatedSlugs = extractRelatedSlugs(sections, permalink)
  const guidance = buildGuidance(category, confidence, summary, sections)
  if (!guidance) return null

  return {
    id: `promptbase:${sourcePath.replace(/\.md$/u, '')}`,
    category,
    permalink,
    title,
    summary,
    tags,
    models,
    relatedSlugs,
    sourcePath,
    sourceSha256: createHash('sha256').update(normalized).digest('hex'),
    sourceConfidence: confidence,
    sourceAuthority: authority,
    guidance,
  }
}

interface ScannedFile {
  relPath: string
  category: PromptBaseCategory
  fullPath: string
  size: number
  mtimeMs: number
}

export function loadLivePromptBaseSnapshot(explicitDir?: string): LivePromptBaseSnapshot | null {
  const rootCandidate = resolvePromptBaseDir(explicitDir)
  if (!rootCandidate) return null

  let rootStat: fs.Stats
  let canonicalRoot: string
  try {
    rootStat = fs.lstatSync(rootCandidate)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null
    canonicalRoot = fs.realpathSync.native(rootCandidate)
  } catch {
    return null
  }

  const files: ScannedFile[] = []
  for (const { dir, category } of ALLOWLISTED_DIRS) {
    const subPath = path.join(canonicalRoot, dir)
    let canonicalSub: string
    try {
      const subStat = fs.lstatSync(subPath)
      if (!subStat.isDirectory() || subStat.isSymbolicLink()) continue
      canonicalSub = fs.realpathSync.native(subPath)
      if (!isInsideCanonicalRoot(canonicalRoot, canonicalSub)) continue
    } catch {
      continue
    }

    let entries: string[]
    try {
      entries = fs.readdirSync(canonicalSub).filter(name => name.endsWith('.md')).sort((a, b) => a.localeCompare(b))
    } catch {
      continue
    }

    for (const fileName of entries) {
      if (files.length >= MAX_FILES) break
      const fullPath = path.join(canonicalSub, fileName)
      try {
        const fileStat = fs.lstatSync(fullPath)
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue
        if (fileStat.size <= 0 || fileStat.size > MAX_FILE_BYTES) continue
        const canonicalFile = fs.realpathSync.native(fullPath)
        if (!isInsideCanonicalRoot(canonicalRoot, canonicalFile)) continue
        files.push({
          relPath: `${dir}/${fileName}`,
          category,
          fullPath: canonicalFile,
          size: fileStat.size,
          mtimeMs: Math.trunc(fileStat.mtimeMs),
        })
      } catch {
        continue
      }
    }
    if (files.length >= MAX_FILES) break
  }

  if (!files.length) return null

  const fingerprint = files.map(file => `${file.relPath}:${file.size}:${file.mtimeMs}`).join('\n')
  const cacheKey = pathKey(canonicalRoot)
  const hit = cache.get(cacheKey)
  if (hit && hit.fingerprint === fingerprint) {
    return hit.snapshot
  }

  const cards: LivePromptBaseCard[] = []
  let modelCount = 0
  for (const file of files) {
    try {
      const text = fs.readFileSync(file.fullPath, 'utf8')
      const parsed = parsePromptBaseMarkdown(file.relPath, file.category, text)
      if (!parsed) continue
      cards.push(parsed)
      if (parsed.category === 'model') modelCount += 1
    } catch {
      continue
    }
  }

  const revision = `live-${createHash('sha256').update(fingerprint).digest('hex').slice(0, 12)}`
  const snapshot: LivePromptBaseSnapshot = {
    revision,
    cards,
    modelCount,
    loadedAt: Date.now(),
  }
  cache.set(cacheKey, { fingerprint, snapshot })
  return snapshot
}

function sanitizeStringList(raw: unknown, maxItems = 32, maxLength = 80): string[] {
  if (!Array.isArray(raw)) return []
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().toLowerCase()
    if (!clean || clean.length > maxLength) continue
    result.push(clean)
    if (result.length >= maxItems) break
  }
  return result
}

export function sanitizePromptBaseBundle(raw: unknown): LivePromptBaseSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.version !== 1) return null
  if (typeof record.revision !== 'string') return null
  const revision = record.revision.trim()
  if (!SAFE_REVISION_RE.test(revision)) return null
  if (!Array.isArray(record.cards) || record.cards.length === 0 || record.cards.length > MAX_FILES) return null

  const cards: LivePromptBaseCard[] = []
  let modelCount = 0
  for (const entry of record.cards) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const item = entry as Record<string, unknown>
    const category = typeof item.category === 'string' ? (item.category.trim().toLowerCase() as PromptBaseCategory) : null
    if (!category || !ALLOWED_CATEGORIES.has(category)) return null
    if (typeof item.sourcePath !== 'string') return null
    const sourcePath = item.sourcePath.trim().replaceAll('\\', '/')
    if (!SAFE_SOURCE_PATH_RE.test(sourcePath)) return null
    if (typeof item.sourceSha256 !== 'string' || !SAFE_SHA256_RE.test(item.sourceSha256.trim())) return null
    if (typeof item.id !== 'string' || !item.id.trim() || item.id.trim().length > 160) return null
    if (typeof item.permalink !== 'string' || !item.permalink.trim() || item.permalink.trim().length > 120) return null
    if (typeof item.title !== 'string' || !item.title.trim() || item.title.trim().length > 240) return null
    if (typeof item.guidance !== 'string' || !item.guidance.trim()) return null

    const guidance = truncateCleanly(item.guidance.trim(), MAX_GUIDANCE_CHARS)
    if (!guidance) return null
    const card: LivePromptBaseCard = {
      id: item.id.trim(),
      category,
      permalink: item.permalink.trim().toLowerCase(),
      title: item.title.trim(),
      summary: typeof item.summary === 'string' ? item.summary.trim().slice(0, 320) : '',
      tags: sanitizeStringList(item.tags),
      models: sanitizeStringList(item.models),
      relatedSlugs: sanitizeStringList(item.relatedSlugs, 64),
      sourcePath,
      sourceSha256: item.sourceSha256.trim().toLowerCase(),
      sourceConfidence: normalizeConfidence(typeof item.sourceConfidence === 'string' ? item.sourceConfidence : undefined),
      sourceAuthority: normalizeAuthority(typeof item.sourceAuthority === 'string' ? item.sourceAuthority : undefined),
      guidance,
    }
    cards.push(card)
    if (card.category === 'model') modelCount += 1
  }

  return {
    revision,
    cards,
    modelCount,
    loadedAt: Date.now(),
  }
}

export function loadBundledPromptBaseSnapshot(options: { allowInTest?: boolean } = {}): LivePromptBaseSnapshot | null {
  if (process.env.NODE_TEST_CONTEXT && options.allowInTest !== true) return null
  const bundlePath = fileURLToPath(new URL('./promptbase-bundle.json', import.meta.url))
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(bundlePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_BUNDLE_BYTES) return null
  } catch {
    return null
  }
  const fingerprint = `${stat.size}:${Math.trunc(stat.mtimeMs)}`
  if (bundleCache && bundleCache.fingerprint === fingerprint) {
    return bundleCache.snapshot
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(bundlePath, 'utf8')) as unknown
    const snapshot = sanitizePromptBaseBundle(parsed)
    if (!snapshot) return null
    bundleCache = { fingerprint, snapshot }
    return snapshot
  } catch {
    return null
  }
}

export function resolveActivePromptBaseSnapshot(explicitDir?: string): ResolvedPromptBaseSnapshot | null {
  const live = loadLivePromptBaseSnapshot(explicitDir)
  if (live) return { mode: 'live', snapshot: live }

  const trimmedExplicit = explicitDir?.trim()
  if (!trimmedExplicit) {
    if (externalProvider) {
      const fromProvider = externalProvider()
      if (fromProvider) return { mode: 'cloud', snapshot: fromProvider }
    }
    const bundled = loadBundledPromptBaseSnapshot()
    if (bundled) return { mode: 'bundle', snapshot: bundled }
  }
  return null
}

export function promptBaseKnowledgeStatus(explicitDir?: string): PromptBaseKnowledgeStatus {
  const active = resolveActivePromptBaseSnapshot(explicitDir)
  if (active) {
    return {
      mode: active.mode,
      revision: active.snapshot.revision,
      cards: active.snapshot.cards.length,
      models: active.snapshot.modelCount,
    }
  }
  return {
    mode: 'bundled',
    revision: PROMPTBASE_KNOWLEDGE_REVISION,
    cards: ALL_ASSISTANT_KNOWLEDGE_CARDS.length,
    models: 0,
  }
}
