import { BOARD_ITEM_ID } from '../project-context/board.js'
/** Declarative suggestions only: parsing an action never executes it or grants access. */
export interface FolderActionReference { path: string; role: string; kind: 'image' | 'video' | 'audio' }
export interface BoardActionReference { source: 'board'; itemId: string; role: string; kind: 'image' | 'video' | 'audio' }
export type ActionReference = FolderActionReference | BoardActionReference
export interface PrepareGenerationAction {
  kind: 'prepare-generation'; title: string; prompt: string; mediaKind: 'image' | 'video'
  references: ActionReference[]; aspectRatio?: string; durationSeconds?: number; modelId?: string
  settings?: Record<string, string | number | boolean>
}
export interface ReplyAction { kind: 'reply'; title: string; text: string; mode?: 'send' | 'draft' }
/** Old replies with blanks must never be sent as a finished request. */
export function replyActionMode(action: ReplyAction): 'send' | 'draft' {
  return action.mode === 'draft' || /[:：]\s*$|\[[^\]]{1,100}\]|\{[^}]{1,100}\}|_{3,}/u.test(action.text) ? 'draft' : 'send'
}
export interface InspectBoardAction { kind: 'inspect-board'; title: string; question: string; references: BoardActionReference[] }
export interface ImportFolderAction { kind: 'import-folder'; title: string; references: FolderActionReference[] }
export type AssistantAction = PrepareGenerationAction | ReplyAction | InspectBoardAction | ImportFolderAction
export const isBoardReference = (ref: ActionReference): ref is BoardActionReference => 'source' in ref && ref.source === 'board'
export interface CheckedFolderReference extends FolderActionReference { checksum: string }
export function safeFolderReferencePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 500 && !/[\p{C}:\\]/u.test(value)
    && value.split('/').every(part => part && part !== '..' && !part.startsWith('.'))
}
const text = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim()
  && value.length <= max && !/data:|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/iu.test(value)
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
  if (raw.settings !== undefined && (!raw.settings || typeof raw.settings !== 'object' || Array.isArray(raw.settings)
    || Object.keys(raw.settings).length > 20 || JSON.stringify(raw.settings).length > 8000
    || Object.entries(raw.settings).some(([key, value]) => !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u.test(key) || ['num_images', 'count', '__proto__', 'constructor', 'prototype'].includes(key)
      || !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'string' && !text(value, 6000) || typeof value === 'number' && !Number.isFinite(value)))) return null
  return { kind: 'prepare-generation', title: raw.title.trim(), prompt: String(raw.prompt).trim(), mediaKind: raw.mediaKind as 'image' | 'video', references,
    ...(raw.aspectRatio ? { aspectRatio: raw.aspectRatio as string } : {}), ...(raw.durationSeconds ? { durationSeconds: raw.durationSeconds as number } : {}), ...(raw.modelId ? { modelId: raw.modelId as string } : {}),
    ...(raw.settings ? { settings: { ...raw.settings as Record<string, string | number | boolean> } } : {}) }
}
export function parseAssistantActions(value: unknown): AssistantAction[] {
  return Array.isArray(value) ? value.slice(0, 6).map(action).filter((item): item is AssistantAction => item !== null) : []
}
/** Bind model-nominated names to frozen server-supplied source receipts. */
export function checkedActionReferences(action: Pick<PrepareGenerationAction, 'references'>, sources: readonly { scope?: string; title: string; checksum: string }[]): CheckedFolderReference[] {
  return action.references.filter((ref): ref is FolderActionReference => !isBoardReference(ref)).map(ref => {
    const matches = sources.filter(source => source.scope === 'folder' && source.title === ref.path && /^[a-f0-9]{64}$/u.test(source.checksum))
    if (!matches.length || new Set(matches.map(source => source.checksum)).size !== 1) throw new Error(`The reference is not available in this response's project sources: ${ref.path}`)
    return { ...ref, checksum: matches[0]!.checksum }
  })
}
