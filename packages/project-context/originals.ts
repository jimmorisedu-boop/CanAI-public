import type { FolderContext } from './folder.js'
import type { FolderMedia, FolderMediaProvenance } from './media.js'
import type { ProjectContext, ProjectContextSource } from './retrieval.js'

/** A server-resolved original.  `ref` is intentionally not part of this wire
 * shape: it is an opaque private-folder capability and must not reach a model
 * response or a persisted chat message. */
export interface OriginalAsset {
  path: string
  kind: 'image'
  checksum: string
  bytes: number
  label: string
  source: {
    presentationPath: string
    presentationChecksum: string
    sourcePath: string
    sourceChecksum: string
    archiveEntry: string
    slideNumbers: number[]
    labels?: string[]
  }
  /** A SKU is reported only when it was actually present in source hints. */
  sku?: string
  hints?: string[]
}

export type OriginalSelectionStatus = 'selected' | 'ambiguous' | 'not-found'
export interface OriginalSelection {
  version: 1
  status: OriginalSelectionStatus
  query: string
  candidates: OriginalAsset[]
  selected?: OriginalAsset
  question?: string
}

/** The compact action-level wire consumed by the cards/parser package.  It
 * intentionally omits resolver bookkeeping (`version`, `query`, and the
 * selected singleton's `candidates` array); the persisted assistant turn
 * retains the full OriginalSelection above. */
export type OriginalActionSelection =
  | { status: 'selected'; asset: OriginalAsset }
  | { status: 'ambiguous'; candidates: OriginalAsset[]; question?: string }
  | { status: 'not-found'; question?: string }

/** Convert the resolver result to the small per-card action contract. */
export function toOriginalActionSelection(selection: OriginalSelection): OriginalActionSelection {
  if (selection.status === 'selected' && selection.selected) {
    return { status: 'selected', asset: selection.selected }
  }
  if (selection.status === 'ambiguous') {
    return {
      status: 'ambiguous',
      candidates: selection.candidates.slice(0, 8),
      ...(selection.question ? { question: selection.question } : {}),
    }
  }
  return { status: 'not-found', ...(selection.question ? { question: selection.question } : {}) }
}

/** Generic labels are not SKU evidence.  Keep only explicit product-code-like
 * tokens (DY 260, SY130, etc.) as `sku`; never infer a product from a filename. */
const SKU = /\b(?=[A-ZА-ЯЁ]{1,5}\s*[-/]?\s*\d{2,5}\b)[A-ZА-ЯЁ]{1,5}\s*[-/]?\s*\d{2,5}\b/giu
const NON_SKU_PREFIX = /^(?:image|img|pic|pict|slide|shape|group|frame|shot|part|page|clip|video|audio|layer|слайд|кадр|сцена|изобр|рис|фото|клип|видео|аудио|лист|часть)$/iu
const WORD = /[\p{L}\p{N}]{2,}/gu
const STOP = new Set(['and', 'the', 'for', 'with', 'from', 'use', 'make', 'create', 'prepare', 'asset', 'assets', 'original', 'originals',
  'ассет', 'ассеты', 'подготовь', 'подготовить', 'сделай', 'сделать', 'создай', 'создать', 'оригинал', 'оригиналы', 'из', 'для', 'по', 'в', 'на', 'и', 'с'])

const normalize = (value: string): string => value.normalize('NFKC').toLocaleLowerCase().replace(/ё/gu, 'е').replace(/[‐‑‒–—−]/gu, '-')
const terms = (value: string): string[] => [...new Set((normalize(value).match(WORD) ?? []).filter(term => !STOP.has(term) && !/^\d+$/u.test(term)))].slice(0, 40)

function safeHint(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 400)
}

function skuFrom(text: string): string | undefined {
  SKU.lastIndex = 0
  for (const match of text.matchAll(SKU)) {
    const normalized = match[0].replace(/\s+/gu, ' ').trim().toUpperCase()
    const prefix = normalized.replace(/[\s/-]*\d+$/u, '').trim()
    if (!NON_SKU_PREFIX.test(prefix)) return normalized
  }
  return undefined
}

function view(asset: FolderMedia & { provenance: FolderMediaProvenance }): OriginalAsset {
  const archiveName = asset.provenance.archiveEntry.split('/').at(-1) ?? asset.path.split('/').at(-1) ?? asset.path
  const labels = [...new Set(asset.provenance.labels ?? [])].map(safeHint).filter(Boolean).slice(0, 32)
  const hints = [...new Set(asset.provenance.hints ?? [])].map(safeHint).filter(Boolean).slice(0, 16)
  const label = labels[0] || archiveName
  const sku = skuFrom([asset.provenance.presentationPath, ...labels, ...hints].join(' '))
  return {
    path: asset.path, kind: 'image', checksum: asset.checksum, bytes: asset.bytes, label,
    source: { presentationPath: asset.provenance.presentationPath, presentationChecksum: asset.provenance.presentationChecksum,
      sourcePath: asset.provenance.sourcePath ?? asset.provenance.presentationPath,
      sourceChecksum: asset.provenance.sourceChecksum ?? asset.provenance.presentationChecksum,
      archiveEntry: asset.provenance.archiveEntry, slideNumbers: asset.provenance.slideNumbers.slice(0, 200), ...(labels.length ? { labels } : {}) },
    ...(sku ? { sku } : {}), ...(hints.length ? { hints } : {}),
  }
}

function isDecorative(asset: OriginalAsset): boolean {
  const text = normalize([asset.label, asset.path, ...(asset.source.labels ?? []), ...(asset.hints ?? [])].join(' '))
  // Template icons/logos and slide chrome are not packaging originals.  Keep
  // generic `Image 12` packshots eligible; only explicit decorative wording is
  // enough to exclude a file.
  return /(?:\bicon\b|\bicons\b|\blogo\b|\blogos\b|логотип|иконк|значок|декор|decorative|arrow|стрелк|shape|vector)/iu.test(text)
}

function isPackagingSource(asset: OriginalAsset): boolean {
  return /(?:пэкшот|пэк[- ]?шот|packshot|pack[- ]?shot|упаков|packaging|product[- ]?shots?)/iu.test(asset.source.presentationPath)
}

/**
 * Identify a generation card that is asking for the product/original rather
 * than an independent creative asset (heroine, location, typography, ...).
 * This is deliberately conservative: an exact candidate path always wins;
 * otherwise an explicit product term is required.  A non-product card must
 * never inherit packaging metadata merely because the same brief mentioned a
 * product elsewhere.
 */
export function isProductGenerationAction(input: {
  title?: string
  prompt?: string
  references?: readonly { path?: string; role?: string }[]
}, selection: OriginalSelection): boolean {
  const text = normalize([
    input.title ?? '', input.prompt ?? '',
    ...(input.references ?? []).flatMap(ref => [ref.path ?? '', ref.role ?? '']),
  ].join(' '))
  const candidatePaths = selection.candidates.map(asset => normalize(asset.path))
  if (candidatePaths.some(path => path && text.includes(path))) return true
  const candidateSkus = selection.candidates.map(asset => asset.sku ? normalize(asset.sku) : '').filter(Boolean)
  if (candidateSkus.some(sku => text.includes(sku))) return true
  // Negated product wording such as "no product" or "без упаковки" describes
  // an independent creative card; remove that phrase before matching terms.
  const positiveText = text.replace(/(?:\bno\b|\bwithout\b|\bбез\b|\bне\b|\bdo\s+not\b|\bdon['’]t\b|\bnot\b)\s+(?:(?:[\p{L}\p{N}-]+|[,;:!?])\s*){0,8}(?:product|packaging|packshot|package|упаков\p{L}*|пэкшот\p{L}*)/giu, ' ')
  // Brand mentions alone (for example “Actibio commercial”) and the word
  // “original” in a logo/continuity sentence are not enough to nominate a
  // package.  Require an explicit product/object term or SKU.
  const product = /(?:product|packshot|pack[- ]?shot|packaging|sku|label|bottle|jar|package|product\s+shot|упаков|пэкшот|банк|флакон|бутыл|короб|товар|артикул|вкус|flavou?r)/iu.test(positiveText)
  if (!product && /(?:heroine|character|portrait|model|woman|man|person|героин|персонаж|портрет|девуш|мужчин|человек|костюм|локац|location|background|сцен|scene)/iu.test(text)) return false
  return product
}

/** Requests that refer to product/source work but do not ask for a paid visual
 * inspection.  The caller may still choose to run an explicit review. */
export function asksForOriginalAssets(query: string): boolean {
  return /(?:пэкшот|пэк[- ]?шот|упаков|ассет|оригинал|original|packshot|pack[- ]?shot|asset|sku|артикул|вкус|flavou?r|презентац|presentation|pptx|по\s+тз|\bтз\b|ролик|видео|video|shot|кадр|\b[A-ZА-ЯЁ]{1,5}\s*[-/]?\s*\d{2,5}\b|(?:^|[\s/])image\d+\.(?:png|jpe?g|webp)\b)/iu.test(query)
}

/** Explicit native-media review remains a paid action.  Merely asking to make a
 * video from a brief/presentation must not start that review. */
export function asksForPaidMediaReview(query: string): boolean {
  return /(?:проанализир|анализ\s+(?:изображ|медиа|файл)|полный\s+(?:разбор|анализ)|изуч\p{L}*\s+(?:все|изображ|медиа|файл|папк)|посмотр\p{L}*\s+(?:все|изображ|медиа|файл|папк)|разбер\p{L}*\s+(?:все|папк)|перечита\p{L}*\s+папк|опиш\p{L}*\s+(?:кадр|изображ|фото|видео)|что\s+(?:на|про)\s+(?:кадр|изображ|фото|видео)|describe\s+(?:the\s+)?(?:frame|image|photo|video)|what(?:'s|\s+is)\s+(?:in|on)\s+(?:the\s+)?(?:frame|image|photo|video)|re-?read\s+(?:the\s+)?folder|review\s+(?:all|the\s+images?|media|files?|folder)|analy[sz]e\s+(?:all|the\s+images?|media|files?|folder)|inspect\s+(?:all|the\s+images?|media|files?|folder))/iu.test(normalize(query))
}

/** Shared routing predicate for an ordinary creative brief that can reuse
 * verified local originals without starting a paid native-media review. */
export function isOriginalPreparationTurn(query: string): boolean {
  return asksForOriginalAssets(query) && !asksForPaidMediaReview(query)
}

function sourceMedia(input: FolderContext | readonly FolderMedia[] | undefined): readonly FolderMedia[] {
  if (!input) return []
  return 'media' in input ? input.media ?? [] : input as readonly FolderMedia[]
}

/**
 * Resolve a textual SKU/name request against only source-provenanced PPTX
 * images.  A tie is deliberately returned as `ambiguous`; callers must show
 * the listed real files and ask the person to choose one.  No fallback/random
 * asset is ever selected.
 */
export function resolveOriginalAssets(input: FolderContext | readonly FolderMedia[] | undefined, query: string, limit = 16): OriginalSelection | undefined {
  if (!asksForOriginalAssets(query)) return undefined
  const assets = sourceMedia(input).filter((file): file is FolderMedia & { provenance: FolderMediaProvenance } => file.kind === 'image' && file.provenance?.type === 'pptx-embedded')
  const allCandidates = assets.map(view).filter(asset => !isDecorative(asset))
  // A connected folder often contains both a visual brief and a dedicated
  // packshot deck. Prefer the latter for a neutral production brief; the brief
  // remains available only when no packaging-named presentation exists.
  const packagingCandidates = allCandidates.filter(isPackagingSource)
  const candidates = packagingCandidates.length ? packagingCandidates : allCandidates
  const requestedTerms = terms(query)
  if (!candidates.length) return { version: 1, status: 'not-found', query: query.trim().slice(0, 500), candidates: [], question: 'No verified embedded packaging image was found in the connected project folder.' }
  const phrase = normalize(query).trim()
  // An explicit full project-relative path is stronger than all lexical
  // hints. This disambiguates identical image basenames reused by two
  // presentations without relying on deck names or OCR.
  const explicitPathMatches = candidates.filter(asset => phrase.includes(normalize(asset.path)))
  if (explicitPathMatches.length === 1) {
    const asset = explicitPathMatches[0]!
    return { version: 1, status: 'selected', query: query.trim().slice(0, 500), candidates: [asset], selected: asset }
  }
  if (explicitPathMatches.length > 1) {
    const visible = explicitPathMatches.slice(0, Math.max(1, Math.min(16, limit)))
    return { version: 1, status: 'ambiguous', query: query.trim().slice(0, 500), candidates: visible,
      question: 'Several verified originals match this path request. Choose one exact file: '
        + visible.map(asset => asset.label + ' (' + asset.path + ')').join('; ') + '.' }
  }
  const scored = candidates.map(asset => {
    const haystack = normalize([asset.path, asset.label, asset.source.presentationPath, asset.source.archiveEntry, ...(asset.source.labels ?? []), ...(asset.hints ?? [])].join(' '))
    const hits = requestedTerms.filter(term => haystack.includes(term)).length
    const exact = phrase.length >= 4 && haystack.includes(phrase)
    const sku = asset.sku && normalize(query).includes(normalize(asset.sku))
    const basename = normalize(asset.path.split('/').at(-1) ?? asset.path)
    const basenameExact = basename.length >= 5 && phrase.includes(basename)
    const score = (exact ? 100 : 0) + (sku ? 200 : 0) + (basenameExact ? 60 : 0) + hits * 10
    return { asset, score, skuMatched: Boolean(sku) }
  }).sort((a, b) => b.score - a.score || a.asset.path.localeCompare(b.asset.path))
  const skuMatched = scored.filter(item => item.skuMatched)
  const matched = skuMatched.length ? skuMatched : scored.filter(item => item.score > 0)
  const visible = (matched.length ? matched : scored).slice(0, Math.max(1, Math.min(16, limit))).map(item => item.asset)
  if (!matched.length) return { version: 1, status: 'ambiguous', query: query.trim().slice(0, 500), candidates: visible,
    question: `Which verified original should I use? Choose one exact filename or slide image: ${visible.map(asset => `${asset.label} (${asset.path})`).join('; ')}.` }
  const best = matched[0]!
  const tied = matched.filter(item => item.score === best.score)
  if (tied.length !== 1 || best.score < 20) {
    return { version: 1, status: 'ambiguous', query: query.trim().slice(0, 500), candidates: visible,
      question: `Several verified originals match this request. Choose one: ${visible.map(asset => `${asset.label} (${asset.path})`).join('; ')}.` }
  }
  return { version: 1, status: 'selected', query: query.trim().slice(0, 500), candidates: [best.asset], selected: best.asset }
}

/** Detect an explicit SKU or filename reference pointing at another candidate so cross-turn inheritance stays conservative. */
export function hasExplicitOriginalConflict(query: string, selected: OriginalAsset, candidates: readonly OriginalAsset[]): boolean {
  const queryText = normalize(query)
  const querySku = skuFrom(query)
  const selectedSku = selected.sku ? normalize(selected.sku) : undefined
  if (querySku && (!selectedSku || normalize(querySku) !== selectedSku)) return true
  const selectedName = normalize(selected.path.split('/').at(-1) ?? selected.path)
  const mentionsSelected = Boolean((selectedSku && queryText.includes(selectedSku)) || (selectedName.length >= 5 && queryText.includes(selectedName)))
  if (mentionsSelected) return false
  return candidates.some(asset => {
    if (asset.path === selected.path && asset.checksum === selected.checksum) return false
    const sku = asset.sku ? normalize(asset.sku) : undefined
    if (sku && queryText.includes(sku)) return true
    const basename = normalize(asset.path.split('/').at(-1) ?? asset.path)
    return basename.length >= 5 && queryText.includes(basename)
  })
}

/** Render source-only context for a text model.  It names real files and
 * checksums but never exposes the private media capability (`ref`). */
export function formatOriginalSelection(selection: OriginalSelection): string {
  const rows = selection.candidates.slice(0, 16).map((asset, index) => ({ index: index + 1, label: asset.label, path: asset.path,
    kind: asset.kind, bytes: asset.bytes, checksum: asset.checksum, sku: asset.sku,
    source: { presentation: asset.source.presentationPath, sourceChecksum: asset.source.sourceChecksum, archiveEntry: asset.source.archiveEntry, slides: asset.source.slideNumbers, labels: asset.source.labels } }))
  return `[PROJECT ORIGINALS — VERIFIED EMBEDDED PPTX IMAGES]\nSelection status: ${selection.status}. No paid media review was performed. These are exact local source files; use only the listed path/checksum and never invent a SKU or substitute a generated image.\n${JSON.stringify({ query: selection.query, candidates: rows })}${selection.question ? `\nQuestion: ${selection.question}` : ''}`
}

/** Add deterministic originals context to a project context and retain each
 * candidate as an immutable source row for checkedActionReferences. */
export function withOriginalSelection(base: ProjectContext, selection: OriginalSelection | undefined): ProjectContext {
  if (!selection) return base
  const sources: ProjectContextSource[] = [...base.sources]
  for (const asset of selection.candidates) {
    if (sources.some(source => source.scope === 'folder' && source.title === asset.path && source.checksum === asset.checksum)) continue
    const excerpt = `Verified original PPTX image. Source ${asset.source.presentationPath}; archive entry ${asset.source.archiveEntry}; slides ${asset.source.slideNumbers.join(',')}.`
    sources.push({ scope: 'folder', materialId: `original_${asset.checksum.slice(0, 40)}`, title: asset.path, revision: 1,
      checksum: asset.checksum, start: 0, end: excerpt.length, excerpt })
  }
  return { ...base, text: [base.text, formatOriginalSelection(selection)].filter(Boolean).join('\n\n'), sources,
    ...(selection ? { originalSelection: selection } : {}) }
}
