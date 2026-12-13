import { BOARD_ITEM_ID } from '../project-context/board.js'
/** Declarative suggestions only: parsing an action never executes it or grants access. */
export interface FolderActionReference { path: string; role: string; kind: 'image' | 'video' | 'audio' }
export interface BoardActionReference { source: 'board'; itemId: string; role: string; kind: 'image' | 'video' | 'audio' }
export type ActionReference = FolderActionReference | BoardActionReference
export interface OriginalAssetSource {
  presentationPath: string
  archiveEntry: string
  slideNumbers: number[]
  presentationChecksum?: string
  sourceChecksum?: string
  labels?: string[]
}
export interface OriginalAsset {
  path: string
  kind: 'image'
  checksum: string
  bytes: number
  label: string
  sku?: string
  source: OriginalAssetSource
}
export type OriginalSelection =
  | { status: 'selected'; asset: OriginalAsset }
  | { status: 'ambiguous'; candidates: OriginalAsset[]; question?: string }
  | { status: 'not-found'; question?: string }
/** Production-stage marker used to gate character-dependent cards.  It is
 * optional so old assistant turns remain readable; `characterStageForActions`
 * supplies a conservative fallback for those turns. */
export type CharacterStage = 'portrait' | 'uses-portrait' | 'independent'
export interface PrepareGenerationAction {
  kind: 'prepare-generation'; title: string; prompt: string; mediaKind: 'image' | 'video'
  references: ActionReference[]; aspectRatio?: string; durationSeconds?: number; modelId?: string
  settings?: Record<string, string | number | boolean>
  characterStage?: CharacterStage
  /** Server-resolved provenance for a product original, when one is required. */
  original?: OriginalSelection
}
export interface ReplyAction { kind: 'reply'; title: string; text: string; mode?: 'send' | 'draft' }
/** Old replies with blanks must never be sent as a finished request. */
export function replyActionMode(action: ReplyAction): 'send' | 'draft' {
  return action.mode === 'draft' || /[:：]\s*$|\[[^\]]{1,100}\]|\{[^}]{1,100}\}|_{3,}/u.test(action.text) ? 'draft' : 'send'
}
export interface InspectBoardAction { kind: 'inspect-board'; title: string; question: string; references: BoardActionReference[] }
export interface ImportFolderAction { kind: 'import-folder'; title: string; references: FolderActionReference[] }
export interface CompareBoardAction { kind: 'compare-board'; title: string; baselineId: string; candidateIds: string[] }
export interface ArrangeBoardAction { kind: 'arrange-board'; title: string; itemIds: string[]; columns?: number; gap?: number; label?: string }
export interface MacroDraftStep { kind: 'text' | 'image' | 'video' | 'audio' | 'note'; prompt: string; modelId?: string }
export interface OpenMacroDraftAction { kind: 'open-macro-draft'; title: string; name: string; scope?: 'canvas' | 'assistant'; steps: MacroDraftStep[] }
export interface CaptureVideoFramesAction { kind: 'capture-video-frames'; title: string; itemId: string; timestamps: number[] }
export interface ImportMediaLinkAction { kind: 'import-media-link'; title: string; url: string }
export interface ExternalLinkActionItem { id: string; label: string; host: string; sourcePath?: string; slide?: number; alreadyInFolder?: string }
export interface DownloadExternalLinksAction { kind: 'download-external-links'; title: string; links: ExternalLinkActionItem[] }
export interface OpenExternalEditAction { kind: 'open-external-edit'; title: string; itemId: string }
export type AssistantAction =
  | PrepareGenerationAction
  | ReplyAction
  | InspectBoardAction
  | ImportFolderAction
  | CompareBoardAction
  | ArrangeBoardAction
  | OpenMacroDraftAction
  | CaptureVideoFramesAction
  | ImportMediaLinkAction
  | DownloadExternalLinksAction
  | OpenExternalEditAction
export const isBoardReference = (ref: ActionReference): ref is BoardActionReference => 'source' in ref && ref.source === 'board'
export interface CheckedFolderReference extends FolderActionReference { checksum: string }
export function safeFolderReferencePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 500 && !/[\p{C}:\\]/u.test(value)
    && value.split('/').every(part => part && part !== '..' && !part.startsWith('.'))
}
const text = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim()
  && value.length <= max && !/data:|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/iu.test(value)
const CHECKSUM = /^[a-f0-9]{64}$/u
// Product codes in source decks are commonly written as `SY 130` or
// `DY-260/SY 130`; preserve the readable spacing while keeping the field
// bounded and free of control characters.
const SKU = /^[\p{L}\p{N}._:/ -]{1,200}$/u

function originalSource(value: unknown): OriginalAssetSource | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!safeFolderReferencePath(raw.presentationPath) || !text(raw.archiveEntry, 500)
    || !Array.isArray(raw.slideNumbers) || raw.slideNumbers.length > 32
    || raw.slideNumbers.some(item => !Number.isSafeInteger(item) || Number(item) < 1 || Number(item) > 100_000)) return null
  if (raw.presentationChecksum !== undefined && (typeof raw.presentationChecksum !== 'string' || !CHECKSUM.test(raw.presentationChecksum))) return null
  if (raw.sourceChecksum !== undefined && (typeof raw.sourceChecksum !== 'string' || !CHECKSUM.test(raw.sourceChecksum))) return null
  if (raw.labels !== undefined && (!Array.isArray(raw.labels) || raw.labels.length > 32 || raw.labels.some(item => !text(item, 200)))) return null
  return {
    presentationPath: raw.presentationPath,
    archiveEntry: String(raw.archiveEntry).trim(),
    slideNumbers: raw.slideNumbers.map(Number),
    ...(raw.presentationChecksum ? { presentationChecksum: raw.presentationChecksum } : {}),
    ...(raw.sourceChecksum ? { sourceChecksum: raw.sourceChecksum } : {}),
    ...(Array.isArray(raw.labels) && raw.labels.length ? { labels: raw.labels.map(item => String(item).trim()) } : {}),
  }
}

function originalAsset(value: unknown): OriginalAsset | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!safeFolderReferencePath(raw.path) || raw.kind !== 'image' || typeof raw.checksum !== 'string' || !CHECKSUM.test(raw.checksum)
    || !Number.isSafeInteger(raw.bytes) || Number(raw.bytes) < 1 || Number(raw.bytes) > 2 * 1024 * 1024 * 1024
    || !text(raw.label, 200)) return null
  if (raw.sku !== undefined && (typeof raw.sku !== 'string' || !SKU.test(raw.sku))) return null
  const source = originalSource(raw.source)
  if (!source) return null
  return { path: raw.path, kind: 'image', checksum: raw.checksum, bytes: Number(raw.bytes), label: raw.label.trim(), ...(raw.sku ? { sku: raw.sku } : {}), source }
}

function originalSelection(value: unknown): OriginalSelection | null | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.status === 'selected') {
    const asset = originalAsset(raw.asset)
    return asset ? { status: 'selected', asset } : null
  }
  if (raw.status === 'ambiguous') {
    // A low-confidence resolver result can legitimately expose one verified
    // candidate (for example a single packshot with a generic query). Keep
    // the visible question/status instead of dropping the whole card; the
    // client still blocks launch until the person confirms it.
    if (!Array.isArray(raw.candidates) || raw.candidates.length < 1 || raw.candidates.length > 8) return null
    const candidates = raw.candidates.map(originalAsset)
    if (candidates.some(item => !item)) return null
    if (raw.question !== undefined && !text(raw.question, 1000)) return null
    return { status: 'ambiguous', candidates: candidates as OriginalAsset[], ...(raw.question ? { question: raw.question.trim() } : {}) }
  }
  if (raw.status === 'not-found') {
    if (raw.question !== undefined && !text(raw.question, 1000)) return null
    return { status: 'not-found', ...(raw.question ? { question: raw.question.trim() } : {}) }
  }
  return null
}
/** Showing a board card costs nothing and the app rechecks each one, so a loose reference
 * is taken or skipped: the reply already tells the person to press this button. */
function inspectAction(raw: Record<string, unknown>, title: string): InspectBoardAction | null {
  if (!Array.isArray(raw.references)) return null
  const references: BoardActionReference[] = []
  for (const value of raw.references) {
    const item = (typeof value === 'string' ? { itemId: value } : value) as { itemId?: unknown; role?: unknown; kind?: unknown } | null
    if (!item || typeof item !== 'object' || typeof item.itemId !== 'string' || !BOARD_ITEM_ID.test(item.itemId) || (item.kind ?? 'image') !== 'image') continue
    if (references.length < 16 && !references.some(ref => ref.itemId === item.itemId))
      references.push({ source: 'board', itemId: item.itemId, role: text(item.role, 200) ? item.role.trim() : title, kind: 'image' })
  }
  return references.length ? { kind: 'inspect-board', title, question: text(raw.question, 6000) ? raw.question.trim() : title, references } : null
}
const VALID_MACRO_STEP_KINDS = new Set(['text', 'image', 'video', 'audio', 'note'])
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,200}$/u
const CHARACTER_STAGES = new Set<CharacterStage>(['portrait', 'uses-portrait', 'independent'])
const PRODUCT_STAGE_RE = /(?:\b(?:product|packshot|pack[- ]?shot|packaging|package|bottle|jar|tube|box|sku|label|product\s+shot)\b|(?<![\p{L}\p{N}])(?:упаков\p{L}*|пэкшот\p{L}*|бан\p{L}*|флакон\p{L}*|бутыл\p{L}*|короб\p{L}*|товар\p{L}*|артикул\p{L}*|продукт\p{L}*)(?!\p{L}))/iu
const CHARACTER_STAGE_RE = /(?:\b(?:heroine|character|woman|man|girl|boy|person|actor|actress|model|subject|face|hands?|feet|hair|eyes|body|outfit|wardrobe|costume)\b|(?<![\p{L}\p{N}])(?:героин\p{L}*|персонаж\p{L}*|девуш\p{L}*|женщ\p{L}*|мужчин\p{L}*|человек\p{L}*|актрис\p{L}*|актер\p{L}*|лиц\p{L}*|рук\p{L}*|ног\p{L}*|волос\p{L}*|глаз\p{L}*|тел\p{L}*|костюм\p{L}*|одежд\p{L}*)(?!\p{L}))/iu
const PORTRAIT_STAGE_RE = /(?:\bheadshot\b|\bcasting\b[\p{L}\p{N}\s-]{0,40}\b(?:portrait|sheet|reference|character|heroine)\b|\b(?:character|heroine|cast|subject|person|woman|man)\b[\p{L}\p{N}\s-]{0,40}\b(?:portrait|sheet|reference)\b|\b(?:portrait|sheet|reference)\b[\p{L}\p{N}\s-]{0,40}\b(?:character|heroine|cast|subject|person|woman|man|appearance)\b|\b(?:single|one)\s+(?:character\s+)?portrait\b|(?<![\p{L}\p{N}])(?:кастинг[\p{L}\p{N}\s-]{0,40}(?:героин\p{L}*|персонаж\p{L}*|портрет\p{L}*)|(?:портрет|лист\s+персонаж|референс\s+внешност|карточк\p{L}*)[\p{L}\p{N}\s-]{0,40}(?:героин\p{L}*|персонаж\p{L}*|внешност\p{L}*))(?!\p{L}))/iu
const NEGATED_STAGE_RE = /(?:\b(?:no|without|not|exclude(?:d|s|ing)?|avoid|negative\s+prompt|don't|do\s+not)\b|(?<![\p{L}\p{N}])(?:без|не|исключ\p{L}*|негативн\p{L}*)(?!\p{L}))\s*(?:(?:[\p{L}\p{N}-]+|[,;:])\s*){0,8}?(?:portrait|portraits|headshot|character|heroine|person|woman|man|face|hands?|product|packshot|packaging|package|bottle|jar|упаков\p{L}*|пэкшот\p{L}*|героин\p{L}*|персонаж\p{L}*|человек\p{L}*|лиц\p{L}*|рук\p{L}*|портрет\p{L}*)/giu

function validCharacterStage(value: unknown): value is CharacterStage {
  return typeof value === 'string' && CHARACTER_STAGES.has(value as CharacterStage)
}

function normalizeCharacterStageText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/ё/gu, 'е').replace(/[‐‑‒–—−]/gu, '-').replace(/\s+/gu, ' ').trim()
}

/** Remove only a short negated phrase before looking for positive stage cues.
 * This keeps “no product” and “negative prompt: no portrait” from becoming
 * evidence that a card contains a product or a casting portrait. */
function positiveCharacterStageText(value: string): string {
  return normalizeCharacterStageText(value).replace(NEGATED_STAGE_RE, ' ')
}

function characterStageText(action: PrepareGenerationAction): string {
  return [action.title, action.prompt, ...(action.references ?? []).flatMap(reference => (
    isBoardReference(reference) ? [reference.role] : [reference.role, reference.path]
  ))].filter(Boolean).join(' ')
}

function hasPortraitReference(action: PrepareGenerationAction): boolean {
  return (action.references ?? []).some(reference => /(?:portrait|headshot|character\s+(?:sheet|reference)|casting|appearance|портрет|кастинг|внешност\p{L}*|героин\p{L}*|персонаж\p{L}*)/iu.test(normalizeCharacterStageText(reference.role)))
}

function isProductOnlyStage(action: PrepareGenerationAction): boolean {
  const text = positiveCharacterStageText(characterStageText(action))
  if (!PRODUCT_STAGE_RE.test(text)) return false
  // A product in a character's hands is a dependent shot, not a product-only
  // card.  The explicit product reference is retained by the action wire.
  return !CHARACTER_STAGE_RE.test(text) && !hasPortraitReference(action)
}

function hasCharacterStageCue(action: PrepareGenerationAction): boolean {
  const text = positiveCharacterStageText(characterStageText(action))
  return CHARACTER_STAGE_RE.test(text) || hasPortraitReference(action)
}

function hasPortraitStageCue(action: PrepareGenerationAction): boolean {
  if (isProductOnlyStage(action)) return false
  const title = positiveCharacterStageText(action.title)
  const hasBoardImage = (action.references ?? []).some(ref => isBoardReference(ref) && ref.kind === 'image')
  // A follow-up shot that already references an image on the board or includes product packaging
  // is a scene/shot consumer, not the initial studio casting-portrait gate.
  if (hasBoardImage && !PORTRAIT_STAGE_RE.test(title)) return false
  const text = positiveCharacterStageText(characterStageText(action))
  if (PRODUCT_STAGE_RE.test(text) && hasBoardImage) return false
  if (PORTRAIT_STAGE_RE.test(text)) return true
  // “Portrait” on its own is intentionally not enough: an unrelated product
  // or mood portrait must not become the character dependency anchor.
  return /(?:\bportrait\b|\bheadshot\b|портрет\p{L}*)/iu.test(text) && (CHARACTER_STAGE_RE.test(text) || hasPortraitReference(action))
}

function portraitStageScore(action: PrepareGenerationAction): number {
  if (!hasPortraitStageCue(action)) return -1
  const title = positiveCharacterStageText(action.title)
  const prompt = positiveCharacterStageText(action.prompt)
  return (PORTRAIT_STAGE_RE.test(title) ? 8 : 0)
    + (PORTRAIT_STAGE_RE.test(prompt) ? 4 : 0)
    + (hasPortraitReference(action) ? 2 : 0)
    + (action.mediaKind === 'image' ? 1 : 0)
}

/**
 * Resolve the production stage for generation cards. Explicit markers are
 * authoritative. Legacy assistant turns had no marker, so inference is
 * deliberately narrow: a batch needs at least two cards and a clear casting
 * portrait; product-only cards remain independent, while character shots that
 * mention a person/body detail or a portrait reference depend on that anchor.
 * The returned map is keyed by the original action objects so callers can use
 * it directly while rendering cards; no references or prompts are modified.
 */
export function characterStageForActions(actions: readonly AssistantAction[]): Map<PrepareGenerationAction, CharacterStage> {
  const generation = actions.filter((action): action is PrepareGenerationAction => action.kind === 'prepare-generation')
  const stages = new Map<PrepareGenerationAction, CharacterStage>()
  for (const action of generation) {
    if (validCharacterStage(action.characterStage)) stages.set(action, action.characterStage)
  }
  const missing = generation.filter(action => !stages.has(action))
  if (!missing.length) return stages
  // One unmarked card is intentionally left independent: it may be an
  // ordinary one-off portrait, product shot or unrelated generation.
  if (generation.length < 2) {
    for (const action of missing) stages.set(action, 'independent')
    return stages
  }

  const explicitPortrait = generation.find(action => action.characterStage === 'portrait')
  const anchor = explicitPortrait ?? generation
    .map((action, index) => ({ action, index, score: portraitStageScore(action) }))
    .filter(candidate => candidate.score >= 0 && candidate.action.characterStage === undefined)
    .sort((a, b) => b.score - a.score || a.index - b.index)[0]?.action

  if (!anchor) {
    for (const action of missing) stages.set(action, 'independent')
    return stages
  }
  for (const action of missing) {
    if (action === anchor) stages.set(action, 'portrait')
    else if (isProductOnlyStage(action)) stages.set(action, 'independent')
    else stages.set(action, hasCharacterStageCue(action) ? 'uses-portrait' : 'independent')
  }
  return stages
}

function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 2000 || /[\u0000-\u001f\u007f\s]/u.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) ? parsed.toString() : null
  } catch { return null }
}
function compareAction(raw: Record<string, unknown>, title: string): CompareBoardAction | null {
  if (typeof raw.baselineId !== 'string' || !BOARD_ITEM_ID.test(raw.baselineId) || !Array.isArray(raw.candidateIds)) return null
  const candidateIds: string[] = []
  for (const id of raw.candidateIds) {
    if (typeof id === 'string' && BOARD_ITEM_ID.test(id) && id !== raw.baselineId && !candidateIds.includes(id)) candidateIds.push(id)
    if (candidateIds.length >= 5) break
  }
  return candidateIds.length ? { kind: 'compare-board', title, baselineId: raw.baselineId, candidateIds } : null
}
function arrangeAction(raw: Record<string, unknown>, title: string): ArrangeBoardAction | null {
  if (!Array.isArray(raw.itemIds)) return null
  const itemIds: string[] = []
  for (const id of raw.itemIds) {
    if (typeof id === 'string' && BOARD_ITEM_ID.test(id) && !itemIds.includes(id)) itemIds.push(id)
    if (itemIds.length >= 40) break
  }
  if (!itemIds.length) return null
  const columns = typeof raw.columns === 'number' && Number.isFinite(raw.columns) ? Math.max(1, Math.min(10, Math.round(raw.columns))) : undefined
  const gap = typeof raw.gap === 'number' && Number.isFinite(raw.gap) ? Math.max(0, Math.min(160, Math.round(raw.gap))) : undefined
  const label = text(raw.label, 120) ? raw.label.trim() : undefined
  return { kind: 'arrange-board', title, itemIds, ...(columns !== undefined ? { columns } : {}), ...(gap !== undefined ? { gap } : {}), ...(label ? { label } : {}) }
}
function openMacroDraftAction(raw: Record<string, unknown>, title: string): OpenMacroDraftAction | null {
  if (!text(raw.name, 120) || !Array.isArray(raw.steps) || raw.steps.length === 0) return null
  if (raw.scope !== undefined && raw.scope !== 'canvas' && raw.scope !== 'assistant') return null
  const steps: MacroDraftStep[] = []
  for (const row of raw.steps.slice(0, 6)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null
    const step = row as { kind?: unknown; prompt?: unknown; modelId?: unknown }
    if (typeof step.kind !== 'string' || !VALID_MACRO_STEP_KINDS.has(step.kind) || !text(step.prompt, 4000)) return null
    if (step.modelId !== undefined && (typeof step.modelId !== 'string' || !MODEL_ID_RE.test(step.modelId))) return null
    steps.push({ kind: step.kind as MacroDraftStep['kind'], prompt: String(step.prompt).trim(), ...(step.modelId ? { modelId: step.modelId } : {}) })
  }
  return { kind: 'open-macro-draft', title, name: String(raw.name).trim(), ...(raw.scope ? { scope: raw.scope as 'canvas' | 'assistant' } : {}), steps }
}
function captureFramesAction(raw: Record<string, unknown>, title: string): CaptureVideoFramesAction | null {
  if (typeof raw.itemId !== 'string' || !BOARD_ITEM_ID.test(raw.itemId) || !Array.isArray(raw.timestamps)) return null
  const timestamps: number[] = []
  for (const t of raw.timestamps) {
    if (typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= 3600) {
      const rounded = Math.round(t * 100) / 100
      if (!timestamps.includes(rounded)) timestamps.push(rounded)
    }
    if (timestamps.length >= 5) break
  }
  return timestamps.length ? { kind: 'capture-video-frames', title, itemId: raw.itemId, timestamps } : null
}
function importLinkAction(raw: Record<string, unknown>, title: string): ImportMediaLinkAction | null {
  const url = safeHttpsUrl(raw.url)
  return url ? { kind: 'import-media-link', title, url } : null
}
function downloadExternalLinksAction(raw: Record<string, unknown>, title: string): DownloadExternalLinksAction | null {
  if (!Array.isArray(raw.links) || raw.links.length === 0 || raw.links.length > 20) return null
  const links: ExternalLinkActionItem[] = []
  const seen = new Set<string>()
  for (const item of raw.links) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const entry = item as Record<string, unknown>
    if (typeof entry.id !== 'string' || !/^link_[a-f0-9]{16}$/u.test(entry.id) || !text(entry.label, 200)
      || typeof entry.host !== 'string' || !/^[a-z0-9.-]{1,253}$/iu.test(entry.host)) return null
    if (entry.sourcePath !== undefined && !safeFolderReferencePath(entry.sourcePath)) return null
    if (entry.alreadyInFolder !== undefined && !safeFolderReferencePath(entry.alreadyInFolder)) return null
    if (entry.slide !== undefined && (!Number.isSafeInteger(entry.slide) || Number(entry.slide) < 1 || Number(entry.slide) > 1000)) return null
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    links.push({
      id: entry.id,
      label: String(entry.label).trim(),
      host: String(entry.host).toLowerCase(),
      ...(entry.sourcePath ? { sourcePath: String(entry.sourcePath) } : {}),
      ...(entry.slide !== undefined ? { slide: Number(entry.slide) } : {}),
      ...(entry.alreadyInFolder ? { alreadyInFolder: String(entry.alreadyInFolder) } : {}),
    })
  }
  return links.length ? { kind: 'download-external-links', title, links } : null
}
function openEditorAction(raw: Record<string, unknown>, title: string): OpenExternalEditAction | null {
  return typeof raw.itemId === 'string' && BOARD_ITEM_ID.test(raw.itemId) ? { kind: 'open-external-edit', title, itemId: raw.itemId } : null
}
function action(value: unknown): AssistantAction | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!text(raw.title, 100)) return null
  if (raw.kind === 'reply') {
    if (!text(raw.text, 6000) || raw.mode !== undefined && raw.mode !== 'draft' && raw.mode !== 'send') return null
    const reply: ReplyAction = { kind: 'reply', title: raw.title.trim(), text: raw.text.trim(), ...(raw.mode ? { mode: raw.mode as 'send' | 'draft' } : {}) }
    return replyActionMode(reply) === 'draft' ? { ...reply, mode: 'draft' } : reply
  }
  if (raw.kind === 'inspect-board') return inspectAction(raw, raw.title.trim())
  if (raw.kind === 'compare-board') return compareAction(raw, raw.title.trim())
  if (raw.kind === 'arrange-board') return arrangeAction(raw, raw.title.trim())
  if (raw.kind === 'open-macro-draft') return openMacroDraftAction(raw, raw.title.trim())
  if (raw.kind === 'capture-video-frames') return captureFramesAction(raw, raw.title.trim())
  if (raw.kind === 'import-media-link') return importLinkAction(raw, raw.title.trim())
  if (raw.kind === 'download-external-links') return downloadExternalLinksAction(raw, raw.title.trim())
  if (raw.kind === 'open-external-edit') return openEditorAction(raw, raw.title.trim())
  if (!(raw.kind === 'import-folder' || raw.kind === 'prepare-generation' && text(raw.prompt, 12_000) && ['image', 'video'].includes(String(raw.mediaKind)))
    || !Array.isArray(raw.references) || raw.references.length > 16) return null
  const references: ActionReference[] = []
  for (const item of raw.references) {
    if (!item || typeof item !== 'object' || !text(item.role, 200) || !['image', 'video', 'audio'].includes(item.kind ?? 'image')) return null
    if (item.source === 'board') {
      if (typeof item.itemId !== 'string' || !BOARD_ITEM_ID.test(item.itemId) || references.some(ref => isBoardReference(ref) && ref.itemId === item.itemId)) return null
      references.push({ source: 'board', itemId: item.itemId, role: item.role.trim(), kind: item.kind ?? 'image' })
    } else {
      if (item.source !== undefined || !safeFolderReferencePath(item.path) || references.some(ref => !isBoardReference(ref) && ref.path === item.path)) return null
      references.push({ path: item.path, role: item.role.trim(), kind: item.kind ?? 'image' })
    }
  }
  if (raw.kind === 'import-folder') return references.length && references.every(ref => !isBoardReference(ref))
    ? { kind: 'import-folder', title: raw.title.trim(), references: references as FolderActionReference[] } : null
  if (raw.aspectRatio !== undefined && (typeof raw.aspectRatio !== 'string' || !/^\d{1,3}(?:\.\d{1,2})?:\d{1,3}(?:\.\d{1,2})?$/u.test(raw.aspectRatio)
    || raw.aspectRatio.split(':').some(part => Number(part) <= 0))) return null
  if (raw.durationSeconds !== undefined && (typeof raw.durationSeconds !== 'number' || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds <= 0 || raw.durationSeconds > 600)) return null
  if (raw.modelId !== undefined && (typeof raw.modelId !== 'string' || !/^[A-Za-z0-9._:/-]{1,200}$/u.test(raw.modelId))) return null
  if (raw.characterStage !== undefined && !validCharacterStage(raw.characterStage)) return null
  if (raw.settings !== undefined && (!raw.settings || typeof raw.settings !== 'object' || Array.isArray(raw.settings)
    || Object.keys(raw.settings).length > 20 || JSON.stringify(raw.settings).length > 8000
    || Object.entries(raw.settings).some(([key, value]) => !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u.test(key) || ['num_images', 'count', '__proto__', 'constructor', 'prototype'].includes(key)
      || !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'string' && !text(value, 6000) || typeof value === 'number' && !Number.isFinite(value)))) return null
  const original = originalSelection(raw.original)
  if (raw.original !== undefined && !original) return null
  return { kind: 'prepare-generation', title: raw.title.trim(), prompt: String(raw.prompt).trim(), mediaKind: raw.mediaKind as 'image' | 'video', references,
    ...(raw.aspectRatio ? { aspectRatio: raw.aspectRatio as string } : {}), ...(raw.durationSeconds ? { durationSeconds: raw.durationSeconds as number } : {}), ...(raw.modelId ? { modelId: raw.modelId as string } : {}),
    ...(raw.settings ? { settings: { ...raw.settings as Record<string, string | number | boolean> } } : {}),
    ...(raw.characterStage ? { characterStage: raw.characterStage as CharacterStage } : {}),
    ...(original ? { original } : {}) }
}
export function parseAssistantActions(value: unknown): AssistantAction[] {
  if (!Array.isArray(value)) return []
  // A multi-shot board can legitimately contain a larger set of independent
  // generation cards (heroine sheet + keyframes). Keep those cards together,
  // while retaining a small cap for ancillary reply/inspection actions. This
  // avoids silently dropping keyframes merely because a reply suggestion came
  // first in the model's array.
  const parsedActions: AssistantAction[] = []
  let generationCount = 0
  let otherCount = 0
  for (const raw of value) {
    const parsed = action(raw)
    if (!parsed) continue
    if (parsed.kind === 'prepare-generation') {
      if (generationCount >= 16) continue
      generationCount++
    } else {
      if (otherCount >= 6) continue
      otherCount++
    }
    parsedActions.push(parsed)
  }
  return parsedActions
}
/** Bind model-nominated names to frozen server-supplied source receipts. */
export function checkedActionReferences(action: Pick<PrepareGenerationAction, 'references'>, sources: readonly { scope?: string; title: string; checksum: string }[]): CheckedFolderReference[] {
  return action.references.filter((ref): ref is FolderActionReference => !isBoardReference(ref)).map(ref => {
    const matches = sources.filter(source => source.scope === 'folder' && source.title === ref.path && /^[a-f0-9]{64}$/u.test(source.checksum))
    if (!matches.length || new Set(matches.map(source => source.checksum)).size !== 1) throw new Error(`The reference is not available in this response's project sources: ${ref.path}`)
    return { ...ref, checksum: matches[0]!.checksum }
  })
}
