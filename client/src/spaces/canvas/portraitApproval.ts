import type { CanvasStore } from './konva/canvasStore'
import { itemToRef, type SelectionRef } from './konva/selection'
import type { CanvasItem, CanvasPortraitApproval, Placeholder } from './konva/types'
import type { GenerationLaunchMeta } from './generationLaunches'

/**
 * A portrait is approved against the exact generation result, not merely the
 * latest image on a board.  The board keeps the durable item/sourceLaunch
 * identity; this small local record ties that identity to the assistant turn
 * which requested it.
 *
 * The fallback is intentionally device-local.  It is safe to lose (the user
 * can review/approve again), while a stale record can never authorize a new
 * paid request because every field is checked against the board item.
 */
export interface PortraitLaunchRecord {
  version: 1
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
  slotId: string
  launchId: string
  variantIndex: number
  createdAt: number
}

export interface PortraitApprovalRecord extends PortraitLaunchRecord, Omit<CanvasPortraitApproval, keyof PortraitLaunchRecord> {}

export type PortraitGateState =
  | { kind: 'missing' }
  | { kind: 'pending'; launch: PortraitLaunchRecord; card: Placeholder }
  | { kind: 'failed'; launch: PortraitLaunchRecord; card: Placeholder }
  | { kind: 'orphaned'; launch: PortraitLaunchRecord }
  | { kind: 'ready'; launch: PortraitLaunchRecord; item: CanvasItem }
  | { kind: 'approved'; launch: PortraitLaunchRecord; approval: PortraitApprovalRecord; item: CanvasItem }

interface PortraitStore {
  launches: Record<string, PortraitLaunchRecord>
  approvals: Record<string, PortraitApprovalRecord>
}

const STORAGE_KEY = 'canai:portrait-approval:v1'
const memoryStore: PortraitStore = { launches: {}, approvals: {} }
let approvalRevision = 0

/** Local board launches historically stored the bare UUID while the routed
 * Assistant surface uses `local:<uuid>`. Treat that pair as the same board,
 * but never collapse a Cloud id into a local one. */
export function portraitProjectIdsMatch(left: string, right: string): boolean {
  if (left === right) return true
  const leftLocal = left.startsWith('local:')
  const rightLocal = right.startsWith('local:')
  if (leftLocal !== rightLocal) {
    const local = leftLocal ? left.slice('local:'.length) : right.slice('local:'.length)
    const other = leftLocal ? right : left
    return !other.startsWith('cloud:') && local === other
  }
  return leftLocal && rightLocal
    ? left.slice('local:'.length) === right.slice('local:'.length)
    : false
}

function storage(): Storage | null {
  try {
    const candidate = globalThis.localStorage
    return candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function'
      ? candidate
      : null
  } catch {
    return null
  }
}

function readStore(): PortraitStore {
  const raw = storage()?.getItem(STORAGE_KEY)
  if (!raw) return memoryStore
  try {
    const parsed = JSON.parse(raw) as Partial<PortraitStore>
    const next: PortraitStore = {
      launches: parsed.launches && typeof parsed.launches === 'object' ? parsed.launches as Record<string, PortraitLaunchRecord> : {},
      approvals: parsed.approvals && typeof parsed.approvals === 'object' ? parsed.approvals as Record<string, PortraitApprovalRecord> : {},
    }
    return next
  } catch {
    return memoryStore
  }
}

function writeStore(next: PortraitStore): void {
  memoryStore.launches = next.launches
  memoryStore.approvals = next.approvals
  try { storage()?.setItem(STORAGE_KEY, JSON.stringify(next)) } catch { /* localStorage can be full/blocked */ }
  approvalRevision++
  try { globalThis.dispatchEvent(new Event('canai:portrait-approval')) } catch { /* SSR/test runtimes */ }
}

export function subscribePortraitApprovals(listener: () => void): () => void {
  try {
    globalThis.addEventListener('canai:portrait-approval', listener)
    return () => globalThis.removeEventListener('canai:portrait-approval', listener)
  } catch {
    return () => {}
  }
}

export function portraitApprovalRevision(): number {
  return approvalRevision
}

/** Stable association for an action in one assistant message. */
export function portraitActionKey(input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
}): string {
  return [input.projectId, input.conversationId, input.messageId, String(input.actionIndex)].join('\u0000')
}

export function rememberPortraitLaunch(record: PortraitLaunchRecord): void {
  const key = portraitActionKey(record)
  const current = readStore().launches[key]
  // Idempotence matters when a late render receives the same slot twice.
  if (current && current.slotId === record.slotId && current.launchId === record.launchId
    && current.variantIndex === record.variantIndex) return
  const currentStore = readStore()
  writeStore({
    ...currentStore,
    launches: { ...currentStore.launches, [key]: { ...record, version: 1 } },
  })
}

export function getPortraitLaunch(input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
}): PortraitLaunchRecord | null {
  const value = readStore().launches[portraitActionKey(input)]
  if (!value || value.version !== 1 || value.projectId !== input.projectId
    || value.conversationId !== input.conversationId || value.messageId !== input.messageId
    || value.actionIndex !== input.actionIndex || !value.slotId || !value.launchId
    || !Number.isInteger(value.variantIndex) || value.variantIndex < 1) return null
  return value
}

function launchFromBoardEntry(
  input: { projectId: string; conversationId: string; messageId: string; actionIndex: number },
  slotId: string,
  launch: GenerationLaunchMeta | undefined,
): PortraitLaunchRecord | null {
  const origin = launch?.portraitOrigin
  if (!origin
    || origin.conversationId !== input.conversationId
    || origin.messageId !== input.messageId
    || origin.actionIndex !== input.actionIndex
    || !portraitProjectIdsMatch(launch.projectId, input.projectId)
    || !launch.launchId
    || !Number.isInteger(launch.variantIndex)
    || launch.variantIndex < 1
    || !slotId) return null
  return {
    version: 1,
    projectId: input.projectId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    actionIndex: input.actionIndex,
    slotId,
    launchId: launch.launchId,
    variantIndex: launch.variantIndex,
    createdAt: launch.createdAt,
  }
}

/**
 * Recover a portrait launch from the board itself when device-local storage
 * is unavailable.  The immutable origin is the only accepted association;
 * there is intentionally no "latest image" fallback.
 */
export function findPortraitLaunchOnBoard(input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
  store: CanvasStore
}): PortraitLaunchRecord | null {
  for (const card of input.store.getPending()) {
    const match = launchFromBoardEntry(input, card.id, card.launch)
    if (match) return match
  }
  for (const item of input.store.getItems()) {
    const match = launchFromBoardEntry(input, item.id, item.sourceLaunch)
    if (match) return match
  }
  return null
}

export function getPortraitApproval(input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
}): PortraitApprovalRecord | null {
  const value = readStore().approvals[portraitActionKey(input)]
  if (!value || value.version !== 1 || value.projectId !== input.projectId
    || value.conversationId !== input.conversationId || value.messageId !== input.messageId
    || value.actionIndex !== input.actionIndex || !value.itemId || !value.sourceJobId || !value.src) return null
  return value
}

function boardApproval(item: CanvasItem | undefined, input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
}): PortraitApprovalRecord | null {
  const value = item?.portraitApproval
  if (!value || value.version !== 1
    || value.projectId !== input.projectId
    || value.conversationId !== input.conversationId
    || value.messageId !== input.messageId
    || value.actionIndex !== input.actionIndex
    || value.itemId !== item?.id
    || !value.slotId || !value.launchId || !value.sourceJobId || !value.src
    || !Number.isInteger(value.variantIndex) || value.variantIndex < 1) return null
  return value
}

function launchMatches(value: PortraitLaunchRecord, candidate: { slotId: string; launchId: string; variantIndex: number }): boolean {
  return value.slotId === candidate.slotId && value.launchId === candidate.launchId && value.variantIndex === candidate.variantIndex
}

function itemMatchesLaunch(item: CanvasItem, launch: PortraitLaunchRecord): boolean {
  const sourceLaunch = item.sourceLaunch
  const originMatches = !sourceLaunch?.portraitOrigin
    || (sourceLaunch.portraitOrigin.conversationId === launch.conversationId
      && sourceLaunch.portraitOrigin.messageId === launch.messageId
      && sourceLaunch.portraitOrigin.actionIndex === launch.actionIndex)
  return item.id === launch.slotId && item.kind === 'image' && Boolean(item.src)
    // Local completion carries sourceLaunch. A cloud peer may publish the
    // same pending slot with only its immutable job id; the slot id is still
    // the exact launch address and is safer than guessing by recency.
    && originMatches
    && (sourceLaunch
      ? portraitProjectIdsMatch(sourceLaunch.projectId, launch.projectId)
        && sourceLaunch.launchId === launch.launchId && sourceLaunch.variantIndex === launch.variantIndex
      : Boolean(item.sourceJobId))
}

function approvalMatchesItem(approval: PortraitApprovalRecord, item: CanvasItem, launch: PortraitLaunchRecord): boolean {
  return approval.slotId === launch.slotId
    && approval.itemId === item.id
    && approval.sourceJobId === item.sourceJobId
    && approval.src === item.src
    && (item.sourceLaunch
      ? approval.launchId === item.sourceLaunch.launchId && approval.variantIndex === item.sourceLaunch.variantIndex
      : approval.itemId === launch.slotId)
    && (!approval.assetId || approval.assetId === item.assetId)
    && (approval.assetRevision === undefined || approval.assetRevision === item.assetRevision)
    && (!approval.assetChecksum || approval.assetChecksum === item.assetChecksum)
    && (item.sourceLaunch
      ? launchMatches(launch, { slotId: item.id, launchId: item.sourceLaunch.launchId, variantIndex: item.sourceLaunch.variantIndex })
      : item.id === launch.slotId)
}

function findCurrentResult(store: CanvasStore, launch: PortraitLaunchRecord): CanvasItem | undefined {
  const item = store.getItem(launch.slotId)
  return item && itemMatchesLaunch(item, launch) ? item : undefined
}

function findCurrentPlaceholder(store: CanvasStore, launch: PortraitLaunchRecord): Placeholder | undefined {
  const card = store.getPending().find(candidate => candidate.id === launch.slotId)
  if (!card || !card.launch || !launchMatches(launch, {
    slotId: card.id,
    launchId: card.launch.launchId,
    variantIndex: card.launch.variantIndex,
  })) return undefined
  return card
}

export function portraitGateState(input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
  store: CanvasStore
}): PortraitGateState {
  const launch = getPortraitLaunch(input) ?? findPortraitLaunchOnBoard(input)
  if (!launch) return { kind: 'missing' }
  const item = findCurrentResult(input.store, launch)
  if (item) {
    const approval = boardApproval(item, input) ?? getPortraitApproval(input)
    if (approval && approvalMatchesItem(approval, item, launch)) {
      return { kind: 'approved', launch, approval, item }
    }
    return { kind: 'ready', launch, item }
  }
  const card = findCurrentPlaceholder(input.store, launch)
  if (card) return card.status === 'error' ? { kind: 'failed', launch, card } : { kind: 'pending', launch, card }
  // A deleted/archived/replaced result never remains an approval. Keep the
  // stale record inert; mutating storage from this render-time selector would
  // notify React while it is rendering. Do not treat it as a fresh launch:
  // that would allow a reload/wrong-board view to pay for a duplicate.
  return { kind: 'orphaned', launch }
}

/** Approve exactly the currently visible, full-resolution result. */
export function approvePortrait(input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
  store: CanvasStore
}): PortraitApprovalRecord | null {
  const launch = getPortraitLaunch(input) ?? findPortraitLaunchOnBoard(input)
  if (!launch) return null
  const item = findCurrentResult(input.store, launch)
  if (!item || !item.src || !item.sourceJobId) return null
  const record: PortraitApprovalRecord = {
    ...launch,
    itemId: item.id,
    sourceJobId: item.sourceJobId,
    src: item.src,
    ...(item.assetId ? { assetId: item.assetId } : {}),
    ...(item.assetRevision !== undefined ? { assetRevision: item.assetRevision } : {}),
    ...(item.assetChecksum ? { assetChecksum: item.assetChecksum } : {}),
    approvedAt: Date.now(),
  }
  const currentStore = readStore()
  const key = portraitActionKey(input)
  const previous = boardApproval(item, input) ?? currentStore.approvals[key]
  if (previous && previous.itemId === record.itemId && previous.sourceJobId === record.sourceJobId
    && previous.src === record.src && previous.launchId === record.launchId
    && previous.variantIndex === record.variantIndex
    && previous.assetId === record.assetId
    && previous.assetRevision === record.assetRevision
    && previous.assetChecksum === record.assetChecksum) {
    // A board-persisted approval is authoritative. Keep the local fallback in
    // sync when possible, but never rewrite the item or spend another job.
    if (!currentStore.approvals[key]) {
      writeStore({ ...currentStore, approvals: { ...currentStore.approvals, [key]: previous } })
    }
    return previous
  }
  writeStore({ ...currentStore, approvals: { ...currentStore.approvals, [key]: record } })
  // Persist the explicit decision beside the exact result. This survives a
  // fresh browser/device and remains inert if the result's asset identity
  // changes later (approvalMatchesItem will fail closed).
  const updateItem = (input.store as CanvasStore & {
    updateItem?: (id: string, patch: Partial<CanvasItem>, captureHistory?: boolean) => void
  }).updateItem
  if (typeof updateItem === 'function') {
    updateItem.call(input.store, item.id, { portraitApproval: record }, false)
  }
  return record
}

/** Resolve the approved portrait as the exact board-backed generation ref. */
export function approvedPortraitRef(input: {
  projectId: string
  conversationId: string
  messageId: string
  actionIndex: number
  store: CanvasStore
}): SelectionRef | null {
  const state = portraitGateState(input)
  if (state.kind !== 'approved') return null
  const { item, approval } = state
  if (!approvalMatchesItem(approval, item, state.launch)) return null
  const ref = itemToRef(item)
  return ref?.kind === 'image' ? { ...ref } : null
}

/** Find a verified approved portrait from any earlier message in the same conversation.
 * Fails closed unless the canvas item carries a matching `portraitApproval` record. */
export function findConversationApprovedPortrait(input: {
  projectId: string
  conversationId: string
  store: CanvasStore
  preferredItemIds?: readonly string[]
}): SelectionRef | null {
  const preferred = new Set(input.preferredItemIds ?? [])
  const candidates: Array<{ item: CanvasItem; approvedAt: number; isPreferred: boolean }> = []
  for (const item of input.store.getItems()) {
    if (item.kind !== 'image' || !item.src || !item.portraitApproval) continue
    const approval = item.portraitApproval
    if (approval.version !== 1
      || !portraitProjectIdsMatch(approval.projectId, input.projectId)
      || approval.conversationId !== input.conversationId
      || approval.itemId !== item.id
      || approval.sourceJobId !== item.sourceJobId
      || approval.src !== item.src
      || (item.sourceLaunch
        && (approval.launchId !== item.sourceLaunch.launchId || approval.variantIndex !== item.sourceLaunch.variantIndex))
      || (approval.assetId && approval.assetId !== item.assetId)
      || (approval.assetRevision !== undefined && approval.assetRevision !== item.assetRevision)
      || (approval.assetChecksum && approval.assetChecksum !== item.assetChecksum)) continue
    candidates.push({ item, approvedAt: approval.approvedAt ?? 0, isPreferred: preferred.has(item.id) })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => Number(b.isPreferred) - Number(a.isPreferred) || b.approvedAt - a.approvedAt)
  for (const candidate of candidates) {
    const ref = itemToRef(candidate.item)
    if (ref?.kind === 'image') return { ...ref }
  }
  return null
}

/** Add the approved portrait after the action's own references, exactly once. */
export function appendApprovedPortraitRef(refs: readonly SelectionRef[], portrait: SelectionRef | null): SelectionRef[] {
  const copied = refs.map(ref => ({ ...ref }))
  if (!portrait || copied.some(ref => ref.shapeId === portrait.shapeId || ref.src === portrait.src)) return copied
  return [...copied, { ...portrait }]
}

/** Keep the card's original @1/@2 wording and explicitly identify the exact
 * approved portrait token. The portrait is not necessarily the last media
 * ref (for example a product may already be present after it), so callers
 * pass the approved ref identity whenever available. */
export function promptWithApprovedPortrait(
  prompt: string,
  refs: readonly SelectionRef[],
  portrait: SelectionRef | null = null,
): string {
  let mediaIndex = 0
  let portraitIndex: number | null = null
  for (const ref of refs) {
    if (ref.kind === 'text') continue
    mediaIndex++
    if (portrait && (ref.shapeId === portrait.shapeId || ref.src === portrait.src)) portraitIndex = mediaIndex
  }
  const referenceIndex = portraitIndex ?? mediaIndex
  if (referenceIndex < 1) return prompt
  return `${prompt.trim()}\n\nUse @${referenceIndex} as the exact approved portrait reference for the character's identity and appearance. Preserve the requested pose, outfit, hands, and shot composition.`
}
