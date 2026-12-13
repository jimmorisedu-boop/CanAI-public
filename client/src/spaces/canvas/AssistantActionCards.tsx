import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { GenerationTarget } from '../../../../packages/assistant-generation/contract'
import type {
  ActionReference,
  ArrangeBoardAction,
  AssistantAction,
  CaptureVideoFramesAction,
  CompareBoardAction,
  ImportMediaLinkAction,
  InspectBoardAction,
  OpenExternalEditAction,
  OpenMacroDraftAction,
  PrepareGenerationAction,
  ReplyAction,
} from '../../../../packages/prompt-chat/actions.js'
import { checkedActionReferences, characterStageForActions, isBoardReference, replyActionMode } from '../../../../packages/prompt-chat/actions.js'
import { api } from '../../api'
import type { CatalogModel } from '../../types'
import type { AssistantCanvasPrompt, PromptChatMessage, ProjectContextSource } from './promptChatTypes'
import { assistantActionChoices, assistantActionFormats, withActionFormat } from './assistantActionModel'
import { buildStudioWorkflowGraph } from './assistantWorkflowDraft'
import { openCompareViewer } from './compare/compareBus'
import { requestImageEdit } from './editorBus'
import { prepareFolderReferences, previewFolderReference, publishPreparedReferences } from './folderActionClient'
import { requestGenerationComposerFill } from './generationComposerBus'
import { mediaLinkController } from './konva/mediaLinkController'
import { requestMacroEdit } from './macroEditBus'
import { notifyMacrosChanged } from './macrosBus'
import { requestPromptChatDrop } from './promptChatDropBus'
import { promptChatStore } from './promptChatStore'
import { captureVideoFrameAt } from './timeline/captureFrame'
import { IconSend } from '../../ui/icons'
import { InlineNotice } from '../../ui/InlineNotice'
import { useT } from '../../i18n/context'
import { resolveBoardReferences } from './boardActionReferences'
import type { CanvasStore } from './konva/canvasStore'
import type { SelectionRef } from './konva/selection'
import { getActiveCanvasStore } from './activeCanvasStore'
import { FolderImportCard, FolderReferenceGallery } from './FolderImportCard'
import { FolderExternalLinksCard } from './FolderExternalLinksCard'
import { estimateGenerationCost } from './generationEstimate'
import { formatPriceAmount } from '../../ui/quotePresentation'
import {
  appendApprovedPortraitRef,
  approvePortrait,
  approvedPortraitRef,
  findConversationApprovedPortrait,
  findPortraitLaunchOnBoard,
  getPortraitLaunch,
  portraitGateState,
  portraitApprovalRevision,
  portraitProjectIdsMatch,
  promptWithApprovedPortrait,
  rememberPortraitLaunch,
  subscribePortraitApprovals,
} from './portraitApproval'

const noSubscribe = () => () => {}
const zeroVersion = () => 0
type BoardActionProps = { store?: CanvasStore; onShowBoard?: () => void; frozenAssets?: string[] }

/**
 * Product references are deliberately fail-closed.  The resolver may return
 * candidates or a not-found result, but neither is a launchable original.  A
 * selected receipt must also be present among the action's canonical folder
 * refs with the same immutable checksum; matching on a label alone would let
 * a stale/ambiguous file through.
 */
export function assertConfirmedGenerationOriginal(action: PrepareGenerationAction, checked: readonly { path: string; kind: string; checksum: string }[]): void {
  const selection = action.original
  if (!selection) return
  if (selection.status !== 'selected') {
    throw new Error(selection.question?.trim() || 'A confirmed product original is required before this card can run.')
  }
  const receipt = checked.find(ref => ref.path === selection.asset.path && ref.kind === 'image')
  if (!receipt || receipt.checksum !== selection.asset.checksum) {
    throw new Error('The confirmed product original is not one of this action\'s immutable references.')
  }
}

/**
 * Resolve one declarative generation action to the same frozen canvas refs
 * used by its individual Prepare button.  Generate-all callers use this
 * helper before asking the normal PromptBar launch path for quotes/consent;
 * no generation request is made here.
 */
export async function resolveGenerationActionRefs(input: {
  action: PrepareGenerationAction
  projectId: string
  sources: ProjectContextSource[]
  store?: CanvasStore
  frozenAssets?: string[]
  signal?: AbortSignal
}): Promise<SelectionRef[]> {
  const { action, projectId, sources, store, frozenAssets, signal } = input
  const checked = checkedActionReferences(action, sources)
  assertConfirmedGenerationOriginal(action, checked)
  if (action.references.some(isBoardReference) && getActiveCanvasStore() !== store) {
    throw new Error('The active board changed. Prepare this action again on its original board.')
  }
  const board = resolveBoardReferences(action.references.filter(isBoardReference), sources, store, frozenAssets)
  const requestSignal = signal ?? new AbortController().signal
  const folder = await prepareFolderReferences(projectId, checked, requestSignal)
  const published = await publishPreparedReferences(projectId, board, requestSignal)
  if (action.references.some(isBoardReference) && getActiveCanvasStore() !== store) {
    throw new Error('The active board changed. Prepare this action again on its original board.')
  }
  const result = action.references.map((ref) => {
    if (isBoardReference(ref)) {
      const index = board.findIndex(item => item.shapeId === ref.itemId)
      const resolved = index >= 0 ? published[index] : undefined
      if (!resolved) throw new Error('A prepared reference could not be resolved. Try again.')
      return resolved
    }
    const index = checked.findIndex(item => item.path === ref.path)
    const resolved = index >= 0 ? folder[index] : undefined
    if (!resolved) throw new Error('A prepared reference could not be resolved. Try again.')
    return resolved
  })
  return result.map(ref => ({ ...ref }))
}
function refLabel(ref: ActionReference, sources: ProjectContextSource[]) {
  return isBoardReference(ref) ? sources.find(source => source.scope === 'board' && source.materialId === ref.itemId)?.title ?? ref.itemId : ref.path
}

type BatchCardSettings = Map<PrepareGenerationAction, { planned: PrepareGenerationAction; target: GenerationTarget; refs: SelectionRef[] }>
type SlotsPlacedHandler = (slotIds: string[]) => void

function GenerationActionCard({ action, actionIndex, portraitIndex, messageId, stage, stagedPortraitPending = false, projectId, conversationId, sources, models, generationTarget, store, onShowBoard, frozenAssets, batchSettings, onGenerateAll, onCardEstimateChange }: {
  action: PrepareGenerationAction; projectId: string; conversationId: string; sources: ProjectContextSource[]
  models: CatalogModel[]; generationTarget?: PromptChatMessage['generationTarget']
  batchSettings: BatchCardSettings; actionIndex: number; portraitIndex: number; messageId: string; stage: string
  stagedPortraitPending?: boolean
  onGenerateAll?: (prompts: AssistantCanvasPrompt[], mediaKind: 'image' | 'video', onSlotsPlaced?: SlotsPlacedHandler) => Promise<string[] | void> | string[] | void
  onCardEstimateChange?: (actionIndex: number, usd: number | null) => void
} & BoardActionProps) {
  const t = useT()
  const [format, setFormat] = useState(action.aspectRatio ?? '')
  const [resolutionOverride, setResolutionOverride] = useState<string | null>(null)
  const formatPlanned = useMemo(() => withActionFormat(action, format), [action, format])
  const planned = useMemo(() => {
    if (!resolutionOverride) return formatPlanned
    return { ...formatPlanned, settings: { ...formatPlanned.settings, resolution: resolutionOverride } }
  }, [formatPlanned, resolutionOverride])
  const formats = useMemo(() => assistantActionFormats(action, models), [action, models])
  // A frozen target from the originating request is only a prior when its
  // modality matches this prepared card.  An image action must remain usable
  // when the first request happened to infer a video target (and vice versa).
  const priorTarget = generationTarget?.kind === action.mediaKind ? generationTarget : undefined
  const portraitInput = useMemo(() => ({ projectId, conversationId, messageId, actionIndex }), [projectId, conversationId, messageId, actionIndex])
  const approvedPortraitInput = useMemo(() => ({ ...portraitInput, actionIndex: portraitIndex }), [portraitInput, portraitIndex])
  const portraitState = stage === 'portrait' && store ? portraitGateState({ ...portraitInput, store }) : null
  const boardRefs = useMemo(() => action.references.filter(isBoardReference), [action.references])
  const tracksBoard = boardRefs.length > 0 || stage === 'portrait' || stage === 'uses-portrait'
  useSyncExternalStore(subscribePortraitApprovals, portraitApprovalRevision, portraitApprovalRevision)
  const version = useSyncExternalStore(tracksBoard && store ? store.subscribeContent : noSubscribe, tracksBoard && store ? store.getContentVersion : zeroVersion, zeroVersion)
  const resolveApprovedPortraitForShot = useCallback(() => {
    if (stage !== 'uses-portrait' || !store) return null
    const sameMessage = portraitIndex >= 0 ? approvedPortraitRef({ ...approvedPortraitInput, store }) : null
    if (sameMessage) return sameMessage
    if (portraitIndex >= 0) return null
    return findConversationApprovedPortrait({
      projectId,
      conversationId,
      store,
      preferredItemIds: boardRefs.map(ref => ref.itemId),
    })
  }, [approvedPortraitInput, boardRefs, conversationId, portraitIndex, projectId, stage, store])
  const approvedPortrait = stage === 'uses-portrait' && store
    ? (portraitIndex >= 0 ? approvedPortraitRef({ ...approvedPortraitInput, store }) : findConversationApprovedPortrait({ projectId, conversationId, store, preferredItemIds: boardRefs.map(ref => ref.itemId) }))
    : null
  const modelAction = useMemo(() => {
    // Keep the declarative action untouched for folder/board resolution, but
    // count the approved portrait when choosing a reference-aware model.
    if (!approvedPortrait) return planned
    return {
      ...planned,
      references: [...planned.references, {
        source: 'board' as const,
        itemId: '__approved_portrait__',
        role: 'Approved portrait',
        kind: 'image' as const,
      }],
    }
  }, [approvedPortrait, planned])
  const choices = useMemo(() => assistantActionChoices(modelAction, models, priorTarget), [modelAction, models, priorTarget])
  const options = useMemo(() => choices.filter(choice => choice.target), [choices])
  const [wanted, setChosen] = useState(() => options.find(option => option.preferred)?.model.id
    ?? options[0]?.model.id ?? '')
  // Adding the approved portrait switches a base text-to-image family to its
  // paired reference/edit model. Preserve the user's chosen family by
  // resolving the old base id to that pair instead of blanking the select.
  const chosen = useMemo(() => {
    if (!wanted) return options.find(option => option.preferred)?.model.id ?? options[0]?.model.id ?? ''
    if (options.some(option => option.model.id === wanted)) return wanted
    const previous = models.find(model => model.id === wanted)
    const paired = previous?.pairId && options.some(option => option.model.id === previous.pairId)
      ? previous.pairId
      : undefined
    return paired ?? ''
  }, [models, options, wanted])
  const selectedTarget = options.find(option => option.model.id === chosen)?.target
  const gateError = stage === 'uses-portrait' && !approvedPortrait
    ? t('Approve the generated portrait before preparing this shot.')
    : null
  useLayoutEffect(() => {
    if (selectedTarget && !gateError) batchSettings.set(action, { planned, target: selectedTarget, refs: [] })
    return () => { batchSettings.delete(action) }
  }, [action, batchSettings, gateError, planned, selectedTarget])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [folderPreviews, setFolderPreviews] = useState<Record<string, string>>({})
  const [previewBusy, setPreviewBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  // Portrait cards have no board input until their result arrives, but they
  // still need the content tick to replace the exact pending slot with its
  // completed item. Uses-portrait cards listen to approval writes below.
  useEffect(() => {
    if (stage !== 'portrait' || !store) return

    // A board opened in another browser may retain the immutable origin on
    // its pending/result card while this device has no local record yet.
    // Recover only that exact origin; never infer a portrait by recency.
    const boardLaunch = findPortraitLaunchOnBoard({ ...portraitInput, store })
    const localLaunch = getPortraitLaunch(portraitInput)
    if (!localLaunch && boardLaunch) rememberPortraitLaunch(boardLaunch)

    // Repair old local sessions whose result already has a matching launch,
    // but predates portraitOrigin. This is a board metadata backfill only; it
    // never approves or replaces the visible result.
    if (!localLaunch) return
    const item = store.getItem(localLaunch.slotId)
    if (!item) return

    // A prior explicit approval may live only in this device's fallback
    // storage. Once the same exact result is visible, copy that decision onto
    // the board item so a normal board link on another browser stays gated by
    // the same immutable identity. A ready result with no prior approval is
    // intentionally untouched.
    const gate = portraitGateState({ ...portraitInput, store })
    if (gate.kind === 'approved' && gate.item.id === item.id) {
      const current = item.portraitApproval
      const approval = gate.approval
      const sameApproval = current
        && current.itemId === approval.itemId
        && current.sourceJobId === approval.sourceJobId
        && current.src === approval.src
        && current.launchId === approval.launchId
        && current.variantIndex === approval.variantIndex
        && current.assetId === approval.assetId
        && current.assetRevision === approval.assetRevision
        && current.assetChecksum === approval.assetChecksum
      if (!sameApproval) store.updateItem(item.id, { portraitApproval: approval }, false)
    }

    const sourceLaunch = item?.sourceLaunch
    if (!item || !sourceLaunch
      || item.id !== localLaunch.slotId
      || sourceLaunch.launchId !== localLaunch.launchId
      || sourceLaunch.variantIndex !== localLaunch.variantIndex
      || !portraitProjectIdsMatch(sourceLaunch.projectId, projectId)) return
    const existing = sourceLaunch.portraitOrigin
    if (existing?.conversationId === conversationId
      && existing.messageId === messageId
      && existing.actionIndex === actionIndex) return
    store.updateItem(item.id, {
      sourceLaunch: {
        ...sourceLaunch,
        portraitOrigin: { conversationId, messageId, actionIndex },
      },
    }, false)
  }, [actionIndex, conversationId, messageId, portraitInput, projectId, stage, store, version])
  const folderRefs = useMemo(() => {
    try { return checkedActionReferences(action, sources) }
    catch { return [] }
  }, [action, sources])
  const folderRefsRef = useRef(folderRefs)
  folderRefsRef.current = folderRefs
  const folderPreviewKey = useMemo(
    () => folderRefs.map(item => `${item.path}:${item.checksum ?? ''}:${item.kind}`).join('|'),
    [folderRefs],
  )
  const previewBinding = useMemo(() => {
    let board: ReturnType<typeof resolveBoardReferences> = []
    try {
      board = resolveBoardReferences(boardRefs, sources, store, frozenAssets)
    } catch {
      board = []
    }
    return { references: folderRefs, board }
  }, [boardRefs, folderRefs, sources, store, frozenAssets, version])
  const binding = useMemo(() => {
    try {
      if (gateError) throw new Error(gateError)
      const references = checkedActionReferences(action, sources)
      if (action.original?.status === 'ambiguous') {
        throw new Error(t('Choose the exact original packaging below before preparing this shot.'))
      }
      if (action.original?.status === 'not-found') {
        throw new Error(t('No verified original packaging was found in the connected project folder.'))
      }
      assertConfirmedGenerationOriginal(action, references)
      return { references, board: resolveBoardReferences(boardRefs, sources, store, frozenAssets), error: null }
    }
    catch (error) { return { references: previewBinding.references, board: previewBinding.board, error: error instanceof Error ? error.message : t('Project references are unavailable') } }
  }, [action, boardRefs, gateError, sources, store, frozenAssets, version, previewBinding, t])
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    const activeFolderRefs = folderRefsRef.current
    if (activeFolderRefs.length === 0) {
      setFolderPreviews({})
      setPreviewBusy(false)
      return
    }
    const controller = new AbortController(), urls: string[] = []
    setFolderPreviews({})
    setPreviewBusy(true)
    void Promise.all(activeFolderRefs.map(async checked => {
      try {
        const blob = await previewFolderReference(projectId, checked, controller.signal)
        controller.signal.throwIfAborted()
        const url = URL.createObjectURL(blob)
        urls.push(url)
        if (!controller.signal.aborted) {
          setFolderPreviews(current => ({ ...current, [checked.path]: url }))
        }
      } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : t('Could not preview project references')) }
    }))
      .finally(() => { if (!controller.signal.aborted) setPreviewBusy(false) })
    return () => { controller.abort(); for (const url of urls) URL.revokeObjectURL(url); setFolderPreviews({}) }
  }, [projectId, folderPreviewKey, t])

  async function resolveCardRefs(signal?: AbortSignal): Promise<SelectionRef[]> {
    const refs = await resolveGenerationActionRefs({
      action,
      projectId,
      sources,
      store,
      frozenAssets,
      signal,
    })
    if (stage !== 'uses-portrait') return refs
    const portrait = resolveApprovedPortraitForShot()
    if (!portrait) throw new Error(t('Approve the generated portrait before preparing this shot.'))
    return appendApprovedPortraitRef(refs, portrait)
  }

  async function generatePortrait() {
    if (pending.current || binding.error || !selectedTarget || !onGenerateAll || !store) return
    const current = portraitGateState({ ...portraitInput, store })
    if (current.kind !== 'missing' && current.kind !== 'failed') return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true); setError(null)
    try {
      const refs = await resolveCardRefs(controller.signal)
      controller.signal.throwIfAborted()
      const rememberSlots = (placed: string[]) => {
        const slotId = placed[0]
        const launch = slotId
          ? store.getPending().find(card => card.id === slotId)?.launch ?? store.getItem(slotId)?.sourceLaunch
          : undefined
        if (!slotId || !launch) return
        rememberPortraitLaunch({
          version: 1,
          projectId,
          conversationId,
          messageId,
          actionIndex,
          slotId,
          launchId: launch.launchId,
          variantIndex: launch.variantIndex,
          createdAt: Date.now(),
        })
      }
      const slots = await onGenerateAll([{
        title: action.title,
        prompt: planned.prompt,
        mediaKind: action.mediaKind,
        refs,
        generationTarget: selectedTarget,
        portraitAction: { conversationId, messageId, actionIndex, stage: 'portrait' },
      }], action.mediaKind, rememberSlots)
      if (Array.isArray(slots)) rememberSlots(slots)
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : t('Could not generate the portrait'))
    } finally { pending.current = null; if (!controller.signal.aborted) setBusy(false) }
  }

  async function prepare() {
    if (pending.current || binding.error) return
    if (!selectedTarget) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true); setError(null)
    try {
      const board = resolveBoardReferences(action.references.filter(isBoardReference), sources, store, frozenAssets)
      const folder = await prepareFolderReferences(projectId, binding.references, controller.signal)
      const published = await publishPreparedReferences(projectId, board, controller.signal)
      resolveBoardReferences(action.references.filter(isBoardReference), sources, store, frozenAssets)
      if (tracksBoard && getActiveCanvasStore() !== store) throw new Error(t('The active board changed. Prepare this action again on its original board.'))
      const refs = action.references.map(ref => isBoardReference(ref) ? published[board.findIndex(item => item.shapeId === ref.itemId)]! : folder[binding.references.findIndex(item => item.path === ref.path)]!)
      const resolvedPortrait = stage === 'uses-portrait' ? resolveApprovedPortraitForShot() : null
      const preparedRefs = stage === 'uses-portrait'
        ? appendApprovedPortraitRef(refs, resolvedPortrait)
        : refs
      const preparedPrompt = stage === 'uses-portrait'
        ? promptWithApprovedPortrait(
          planned.prompt,
          preparedRefs,
          resolvedPortrait,
        )
        : planned.prompt
      controller.signal.throwIfAborted()
      if (promptChatStore.getSnapshot(projectId).active?.meta.id !== conversationId) throw new Error(t('The active chat changed. Prepare this action again in its original chat.'))
      if (!requestGenerationComposerFill({ prompt: preparedPrompt, refs: preparedRefs, generationTarget: selectedTarget, singleResult: true })) throw new Error(t('Generation input is currently unavailable'))
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : t('Could not prepare project references'))
    } finally { pending.current = null; if (!controller.signal.aborted) setBusy(false) }
  }
  const launchState = stage === 'portrait' && store ? portraitGateState({ ...portraitInput, store }) : null
  const launchError = launchState?.kind === 'failed' ? launchState.card.error ?? t('Portrait generation failed. Retry to try again.')
    : launchState?.kind === 'pending' ? t('Portrait generation is in progress. Review it when ready.')
    : launchState?.kind === 'orphaned' ? t('The generated portrait is no longer on this board. Open the original board to continue.')
    : null
  const cloud = projectId.startsWith('cloud:')
  const chosenModel = options.find(option => option.model.id === chosen)?.model
  const resolutionSpec = useMemo(
    () => chosenModel?.params.find(spec => spec.name === 'resolution' && Boolean(spec.options?.length)),
    [chosenModel],
  )
  const resolutionValue = typeof selectedTarget?.params.resolution === 'string'
    ? selectedTarget.params.resolution
    : typeof resolutionSpec?.default === 'string' ? resolutionSpec.default : ''
  const referenceCount = action.references.length + (approvedPortrait ? 1 : 0)
  const estimatedUsd = chosenModel && selectedTarget
    ? estimateGenerationCost(chosenModel, selectedTarget.params, 1, referenceCount)
    : null
  useEffect(() => {
    onCardEstimateChange?.(actionIndex, estimatedUsd)
  }, [actionIndex, estimatedUsd, onCardEstimateChange])
  const galleryItems = useMemo(() => {
    const items: Array<{ reference: { path: string; kind: 'image' | 'video' | 'audio'; role: string }; preview?: string }> = []
    for (const ref of action.references) {
      if (isBoardReference(ref)) {
        items.push({
          reference: { path: refLabel(ref, sources), kind: ref.kind, role: `${t('On board')}: ${ref.role}` },
          preview: previewBinding.board.find(item => item.shapeId === ref.itemId)?.src,
        })
      } else if (folderRefs.some(item => item.path === ref.path)) {
        items.push({
          reference: { path: ref.path, kind: ref.kind, role: ref.role },
          preview: folderPreviews[ref.path],
        })
      }
    }
    if (stage === 'uses-portrait' && approvedPortrait) {
      items.push({
        reference: { path: t('Approved portrait'), kind: 'image', role: t('Character identity reference') },
        preview: approvedPortrait.src,
      })
    }
    return items
  }, [action.references, approvedPortrait, folderPreviews, folderRefs, previewBinding.board, sources, stage, t])
  const metaPills: string[] = [
    t('{0} project references', { 0: referenceCount }),
    ...(planned.aspectRatio ? [planned.aspectRatio] : []),
    ...(action.durationSeconds ? [`${action.durationSeconds} ${t('sec')}`] : []),
    ...Object.entries(planned.settings ?? {}).flatMap(([key, value]) => {
      if (key === 'resolution' && resolutionSpec) return []
      const spec = chosenModel?.params.find(spec => spec.name === key)
      if (!spec) return []
      const shown = selectedTarget?.params[key] ?? value
      const option = spec.options?.find(option => option.value === String(shown))
      return [`${t(spec.label)}: ${option ? t(option.label) : String(shown)}`]
    }),
    ...(estimatedUsd !== null && Number.isFinite(estimatedUsd) ? [`≈ ${formatPriceAmount(estimatedUsd)}`] : []),
  ]
  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
      <p className="assistant-project-action-meta">
        {metaPills.map((item, idx) => (
          <span key={idx} className="assistant-project-action-pill">
            {idx > 0 ? <span className="assistant-project-action-sep" aria-hidden="true"> · </span> : null}
            {item}
          </span>
        ))}
      </p>
    </div>
    {cloud && action.references.length > 0 && <p className="assistant-project-action-notice">{t('Preparing uploads the selected references to this team board. Generation starts only after the usual price confirmation.')}</p>}
    {!options.length && <InlineNotice>{t('No available model supports all these references and settings. Change the format or ask Assistant to propose a compatible plan.')}</InlineNotice>}
    {action.aspectRatio && format !== action.aspectRatio && <p className="assistant-project-action-notice">{t('The prompt was written for {0}. Check that it still fits.', { 0: action.aspectRatio })}</p>}
    {(binding.error || error || launchError) && <InlineNotice tone="error">{t(binding.error ?? error ?? launchError!)}</InlineNotice>}
    {stage === 'portrait' && launchState?.kind === 'ready' && <div className="assistant-portrait-review">
      <a href={launchState.item.src} target="_blank" rel="noopener noreferrer" title={t('Open the full-size portrait')}>
        <img src={launchState.item.src} alt={t('Generated portrait to review')} className="assistant-portrait-review-image" />
      </a>
      <div className="assistant-project-action-controls">
        <button type="button" className="ui-btn primary" disabled={Boolean(portraitState?.kind === 'approved')} onClick={() => {
          if (!store) return
          const approval = approvePortrait({ ...portraitInput, store })
          if (!approval) setError(t('This portrait is no longer available on the board.'))
        }}>{t('Approve this portrait')}</button>
        <button type="button" className="ui-btn quiet" onClick={() => {
          if (!store) return
          store.revealItems([launchState.item.id])
          onShowBoard?.()
        }}>{t('Show on canvas')}</button>
      </div>
    </div>}
    {stage === 'portrait' && launchState?.kind === 'approved' && <p className="assistant-project-action-notice">{t('Portrait approved. Generate shots when you are ready.')}</p>}
    {stage === 'uses-portrait' && approvedPortrait && <p className="assistant-project-action-notice">{t('Uses the exact approved portrait as the final reference.')}</p>}
    <div className="assistant-project-action-controls">
      {formats.length > 0 && <label className="assistant-project-action-format"><span>{t('Format')}</span><select className="gen-select" value={format} onChange={event => setFormat(event.target.value)} disabled={busy}>
        <option value="">{t('Auto')}</option>
        {formats.map(value => <option key={value} value={value}>{value}</option>)}
      </select></label>}
      {resolutionSpec?.options?.length && <label className="assistant-project-action-format"><span>{t('Resolution')}</span><select className="gen-select" value={resolutionValue} onChange={event => setResolutionOverride(event.target.value)} disabled={busy}>
        {resolutionSpec.options.map(option => <option key={option.value} value={option.value}>{t(option.label)}</option>)}
      </select></label>}
      <label className="assistant-project-action-model"><span>{t('Model')}</span><select className="gen-select" value={chosen} onChange={event => {
        const nextModelId = event.target.value
        setChosen(nextModelId)
        if (resolutionOverride) {
          const nextModel = models.find(candidate => candidate.id === nextModelId)
          const nextRes = nextModel?.params.find(spec => spec.name === 'resolution')
          if (!nextRes?.options?.some(option => option.value === resolutionOverride)) setResolutionOverride(null)
        }
      }} disabled={busy}>
        <option value="" disabled>{t('Choose a compatible model')}</option>
        {choices.map(choice => <option key={choice.model.id} value={choice.model.id} disabled={!choice.target}>
          {choice.refusal ? `${choice.model.name} — ${t(choice.refusal.text, choice.refusal.values)}` : choice.model.name}
        </option>)}
      </select></label>
      <button type="button" className={stagedPortraitPending && stage === 'independent' ? 'ui-btn quiet' : 'ui-btn primary'} disabled={busy || !options.some(option => option.model.id === chosen) || !!binding.error || (stage === 'portrait' && launchState?.kind !== 'missing' && launchState?.kind !== 'failed')} onClick={() => void (stage === 'portrait' ? generatePortrait() : prepare())}>
        {busy ? (stage === 'portrait' ? t('Generating portrait…') : t('Preparing references…')) : stage === 'portrait' ? t('Generate portrait') : t('Prepare generation')}
      </button>
    </div>
    <div className="assistant-project-action-disclosures">
      {galleryItems.length > 0 && <FolderReferenceGallery
        references={galleryItems.map(item => item.reference)}
        previews={galleryItems.map(item => item.preview)}
        loading={previewBusy}
        showIndices />}
      {folderRefs.length > 0 && <FolderImportCard embedded hideGallery references={folderRefs} sources={sources} projectId={projectId} store={store} onShowBoard={onShowBoard} />}
      {boardRefs.length > 0 && <button type="button" className="ui-btn quiet" disabled={!!binding.error} onClick={() => {
        try { resolveBoardReferences(boardRefs, sources, store, frozenAssets); store!.revealItems(binding.board.map(ref => ref.shapeId)); onShowBoard?.() }
        catch (error) { setError((error as Error).message) }
      }}>{t('Show cards on board')}</button>}
      <details className="assistant-project-action-detail">
        <summary>{t('Review prompt')}</summary>
        <p className="assistant-project-action-prompt">{planned.prompt}</p>
      </details>
    </div>
  </section>
}
function InspectBoardCard({ action, sources, store, onShowBoard, frozenAssets, projectId, models }: { action: InspectBoardAction; sources: ProjectContextSource[]; projectId: string; models: CatalogModel[] } & BoardActionProps) {
  const t = useT(), [error, setError] = useState<string | null>(null)
  const selectedModelId = promptChatStore.getSnapshot(projectId).active?.meta.selectedModelId
  const selectedModel = models.find(model => model.kind === 'text' && model.id === selectedModelId)
  const incompatible = selectedModel && (!(selectedModel.inputModalities?.includes('image') ?? selectedModel.refs)
    || action.references.length > (selectedModel.maxImageRefs ?? 1) || action.references.length > (selectedModel.maxTotalRefs ?? 16))
  function resolve() {
    if (!store || getActiveCanvasStore() !== store) throw new Error('The active board changed. Prepare this action again on its original board.')
    return resolveBoardReferences(action.references, sources, store, frozenAssets)
  }
  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
      <p className="assistant-project-action-meta">{action.references.map(ref => refLabel(ref, sources)).join(' · ')}</p>
    </div>
    <p className="assistant-project-action-notice">{t('Sends these images to Assistant right away.')}</p>
    {incompatible && <InlineNotice>{t('Choose an Assistant model that accepts these images.')}</InlineNotice>}
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      <button type="button" className="ui-btn quiet" onClick={() => {
        try { const refs = resolve(); store!.revealItems(refs.map(ref => ref.shapeId)); onShowBoard?.() } catch (error) { setError((error as Error).message) }
      }}>{t('Show cards on board')}</button>
      <button type="button" className="ui-btn primary" disabled={!!incompatible} onClick={() => {
        try {
          if (!requestPromptChatDrop({ kind: 'send', text: action.question, refs: resolve() })) throw new Error('Assistant input is currently unavailable')
          setError(null)
        } catch (error) { setError((error as Error).message) }
      }}>{t('Inspect with Assistant')}</button>
    </div>
  </section>
}
/** Выбор уходит сообщением сразу, поэтому живёт только под последним ответом:
 * под старым он отправил бы устаревший вопрос и потратил деньги. */
function ReplyChoices({ actions, onReplyAction }: {
  actions: ReplyAction[]
  /** Optional owner for reply actions that need frozen plan metadata. */
  onReplyAction?: (action: ReplyAction) => void
}) {
  const t = useT()
  return <div className="assistant-choices" role="group" aria-label={t('Choose the next step')}>
    <p className="assistant-choices-label">{t('Choose the next step')}</p>
    {actions.map((action, index) => <button key={index} type="button"
    className={`ui-btn assistant-choice${actions.length === 1 ? ' primary' : ''}`} title={t(replyActionMode(action) === 'draft' ? 'Edit this request before sending' : 'Send this choice to Assistant')}
     onClick={() => {
       if (onReplyAction) {
         onReplyAction(action)
         return
       }
       requestPromptChatDrop({ kind: replyActionMode(action) === 'draft' ? 'text' : 'send', text: action.text })
     }}>
    <span>{action.title}</span>{replyActionMode(action) === 'send' ? <IconSend size={14} aria-hidden /> : <span aria-hidden>✎</span>}
  </button>)}</div>
}
export function StudioCompareBoardCard({ action, store, onShowBoard }: { action: CompareBoardAction } & BoardActionProps) {
  const t = useT()
  const [error, setError] = useState<string | null>(null)
  const items = [action.baselineId, ...action.candidateIds]
  const canOpen = Boolean(store && items.every(id => Boolean(store.getItem(id)?.src)))
  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
      <p className="assistant-project-action-meta">{t('{0} items to compare', { 0: items.length })}</p>
    </div>
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      <button type="button" className="ui-btn quiet" disabled={!store} onClick={() => {
        if (!store) return
        store.revealItems(items); onShowBoard?.()
      }}>{t('Show cards on board')}</button>
      <button type="button" className="ui-btn primary" disabled={!canOpen} onClick={() => {
        if (!store || !canOpen) { setError('Some selected cards are no longer on the board.'); return }
        setError(null)
        openCompareViewer(action.baselineId, action.candidateIds)
      }}>{t('Compare on canvas')}</button>
    </div>
  </section>
}

export function StudioArrangeBoardCard({ action, store, onShowBoard }: { action: ArrangeBoardAction } & BoardActionProps) {
  const t = useT()
  const [error, setError] = useState<string | null>(null)
  const columns = action.columns ?? Math.min(4, Math.max(1, Math.ceil(Math.sqrt(action.itemIds.length))))
  const gap = action.gap ?? 32
  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
      <p className="assistant-project-action-meta">{t('{0} cards · {1} cols', { 0: action.itemIds.length, 1: columns })}{action.label ? ` · ${action.label}` : ''}</p>
    </div>
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      <button type="button" className="ui-btn primary" disabled={!store} onClick={() => {
        if (!store) return
        const validIds = action.itemIds.filter(id => Boolean(store.getItem(id)))
        if (!validIds.length) { setError('No matching cards found on the board.'); return }
        if (!store.canMutateItems(validIds)) { setError('Cannot arrange locked or read-only cards.'); return }
        store.arrangeInGrid(validIds, { columns: Math.min(validIds.length, columns), gap })
        if (action.label) store.placeText(action.label)
        store.revealItems(validIds)
        setError(null)
        onShowBoard?.()
      }}>{t('Arrange in grid')}</button>
    </div>
  </section>
}

export function StudioMacroDraftCard({ action, models }: { action: OpenMacroDraftAction; models: CatalogModel[] }) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scope = action.scope === 'assistant' ? 'assistant' : 'canvas'

  async function createAndOpen() {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const { macros } = await api.listMacros()
      const usedSlots = new Set(macros.filter(m => (m.scope === 'assistant' ? 'assistant' : 'canvas') === scope && typeof m.slot === 'number').map(m => m.slot!))
      const freeSlot = Array.from({ length: 9 }, (_, i) => i).find(i => !usedSlots.has(i)) ?? 0
      const graph = buildStudioWorkflowGraph(action, models)
      const { macro } = await api.saveMacro(action.name, graph, undefined, freeSlot, undefined, scope)
      notifyMacrosChanged()
      requestMacroEdit({ slot: macro.slot ?? freeSlot, macroId: macro.id, scope })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not create workflow draft'))
    } finally {
      setBusy(false)
    }
  }

  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
      <p className="assistant-project-action-meta">{action.name} · {t('{0} node steps', { 0: action.steps.length })}</p>
    </div>
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      <button type="button" className="ui-btn primary" disabled={busy} onClick={() => void createAndOpen()}>
        {busy ? t('Creating draft…') : t('Open workflow in Nodes')}
      </button>
    </div>
  </section>
}

export function StudioCaptureFramesCard({ action, store, onShowBoard }: { action: CaptureVideoFramesAction } & BoardActionProps) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function capture() {
    if (busy || !store) return
    const item = store.getItem(action.itemId)
    if (!item || item.kind !== 'video' || !item.src) {
      setError('Video card is unavailable on the board.')
      return
    }
    setBusy(true); setError(null)
    try {
      for (const timestamp of action.timestamps) {
        await captureVideoFrameAt(store, item, timestamp)
      }
      store.revealItems([item.id])
      onShowBoard?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Failed to capture frame'))
    } finally {
      setBusy(false)
    }
  }

  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
      <p className="assistant-project-action-meta">{action.timestamps.map(s => `${s}s`).join(', ')}</p>
    </div>
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      <button type="button" className="ui-btn primary" disabled={busy || !store} onClick={() => void capture()}>
        {busy ? t('Capturing frames…') : t('Extract frames to board')}
      </button>
    </div>
  </section>
}

export function StudioImportLinkCard({ action, store, onShowBoard }: { action: ImportMediaLinkAction } & BoardActionProps) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function placeLink() {
    if (busy || !store) return
    setBusy(true); setError(null)
    try {
      const linkId = await mediaLinkController.previewPastedLink(store, action.url)
      store.revealItems([linkId])
      onShowBoard?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not add media link'))
    } finally {
      setBusy(false)
    }
  }

  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
      <p className="assistant-project-action-meta">{action.url}</p>
    </div>
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      <button type="button" className="ui-btn primary" disabled={busy || !store} onClick={() => void placeLink()}>
        {busy ? t('Adding link…') : t('Add media link to board')}
      </button>
    </div>
  </section>
}

export function StudioExternalEditCard({ action, store }: { action: OpenExternalEditAction } & BoardActionProps) {
  const t = useT()
  const [error, setError] = useState<string | null>(null)
  return <section className="assistant-project-action" aria-label={action.title}>
    <div className="assistant-project-action-head">
      <h3>{action.title}</h3>
    </div>
    {error && <InlineNotice tone="error">{t(error)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      <button type="button" className="ui-btn primary" disabled={!store} onClick={() => {
        if (!store) return
        const item = store.getItem(action.itemId)
        if (!item?.src) { setError('Card image is unavailable on the board.'); return }
        setError(null)
        requestImageEdit({ shapeId: item.id, src: item.src, name: item.name || item.id })
      }}>{t('Open in external editor')}</button>
    </div>
  </section>
}

export function AssistantActionCards({ actions, latest = true, onReplyAction, onCardEstimateChange, ...props }: {
  actions: AssistantAction[]; latest?: boolean; projectId: string; conversationId: string; messageId?: string; sources: ProjectContextSource[]
  models: CatalogModel[]; generationTarget?: PromptChatMessage['generationTarget']
  onReplyAction?: (action: ReplyAction) => void
  /** Optional owner for the one-click batch launch shown under latest cards. */
  onGenerateAll?: (prompts: AssistantCanvasPrompt[], mediaKind: 'image' | 'video', onSlotsPlaced?: SlotsPlacedHandler) => Promise<string[] | void> | string[] | void
  onCardEstimateChange?: (actionIndex: number, usd: number | null) => void
} & BoardActionProps) {
  const t = useT()
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const batchSettings = useRef<BatchCardSettings>(new Map()).current
  useSyncExternalStore(subscribePortraitApprovals, portraitApprovalRevision, portraitApprovalRevision)
  const generationActions = actions.filter((action): action is PrepareGenerationAction => action.kind === 'prepare-generation')
  const stages = useMemo(() => characterStageForActions(generationActions), [generationActions])
  useSyncExternalStore(props.store && generationActions.some(action => stages.get(action) === 'portrait' || stages.get(action) === 'uses-portrait')
    ? props.store.subscribeContent : noSubscribe, props.store ? props.store.getContentVersion : zeroVersion, zeroVersion)
  const portraitAction = generationActions.find(action => stages.get(action) === 'portrait')
  const portraitActionIndex = portraitAction ? generationActions.indexOf(portraitAction) : -1
  const portraitGate = portraitAction && props.store && props.messageId
    ? portraitGateState({ projectId: props.projectId, conversationId: props.conversationId, messageId: props.messageId, actionIndex: portraitActionIndex, store: props.store })
    : null
  const conversationApprovedPortrait = !portraitAction && props.store
    ? findConversationApprovedPortrait({ projectId: props.projectId, conversationId: props.conversationId, store: props.store })
    : null
  const portraitReady = Boolean((portraitAction && props.store && props.messageId && portraitGate?.kind === 'approved') || conversationApprovedPortrait)
  const remainingShotCount = generationActions.filter(action => stages.get(action) !== 'portrait').length
  const hasStagedCharacterSet = Boolean(portraitAction) || generationActions.some(action => stages.get(action) === 'uses-portrait')
  const portraitAwaitingApproval = hasStagedCharacterSet && Boolean(portraitAction) && !portraitReady
    && (portraitGate?.kind === 'pending' || portraitGate?.kind === 'ready' || portraitGate?.kind === 'orphaned')
  const stagedPortraitPending = hasStagedCharacterSet && Boolean(portraitAction) && !portraitReady
  async function generateAll(): Promise<void> {
    if (!props.onGenerateAll || !latest || batchBusy || generationActions.length === 0) return
    // An unresolved product original blocks only that product card.  Other
    // independent shots in the same multi-shot response remain launchable;
    // keep the resolver's question visible instead of turning it into a
    // generic batch failure.
    const blockedOriginals = generationActions.filter(action => action.original && action.original.status !== 'selected')
    const launchableActions = generationActions.filter(action => !action.original || action.original.status === 'selected')
    const blockedMessages = blockedOriginals.map(action => action.original?.status === 'ambiguous'
      ? t('Choose the exact original packaging below before preparing this shot.')
      : t('No verified original packaging was found in the connected project folder.'))
    if (launchableActions.length === 0) {
      setBatchError(blockedMessages.join(' ') || t('No generation cards are ready.'))
      return
    }
    // Character sets are staged: the first batch is deliberately one portrait
    // job.  Once that exact result is approved, the next batch contains shots
    // (uses-portrait + independent); never spend on shots while the portrait
    // gate is unresolved.
    const stageByAction = new Map(launchableActions.map(action => [action, stages.get(action)]))
    const stagedPortraits = launchableActions.filter(action => stageByAction.get(action) === 'portrait')
    const stagedShots = launchableActions.filter(action => stageByAction.get(action) === 'uses-portrait')
    const independent = launchableActions.filter(action => stageByAction.get(action) === 'independent' || !stageByAction.get(action))
    const portraitCanLaunch = !portraitGate || portraitGate.kind === 'missing' || portraitGate.kind === 'failed'
    const launchSet = stagedPortraits.length > 0 && !portraitReady && portraitCanLaunch
      ? stagedPortraits
      : portraitReady
        ? [...stagedShots, ...independent]
        : stagedShots.length > 0
          ? []
          : independent
    if (launchSet.length === 0) {
      setBatchError(t('Approve the generated portrait before generating these shots.'))
      return
    }
    const kinds = new Set(launchSet.map(action => action.mediaKind))
    if (kinds.size !== 1) {
      setBatchError([...blockedMessages, t('Generate all requires cards of one media type.')].join(' '))
      return
    }
    setBatchBusy(true); setBatchError(null)
    try {
      const skippedMessages = [...blockedMessages]
      const resolved = await Promise.allSettled(launchSet.map(async action => {
        const choice = batchSettings.get(action)
        if (!choice) throw new Error(t('No available model supports all these references and settings.'))
        const baseRefs = await resolveGenerationActionRefs({
          action,
          projectId: props.projectId,
          sources: props.sources,
          store: props.store,
          frozenAssets: props.frozenAssets,
        })
        const index = generationActions.indexOf(action)
        let refs = baseRefs
        let portrait: SelectionRef | null = null
        if (stageByAction.get(action) === 'uses-portrait') {
          const actionBoardIds = action.references.filter(isBoardReference).map(ref => ref.itemId)
          portrait = portraitActionIndex >= 0
            ? (props.store && props.messageId
              ? approvedPortraitRef({ projectId: props.projectId, conversationId: props.conversationId, messageId: props.messageId, actionIndex: portraitActionIndex, store: props.store })
              : null)
            : (props.store
              ? findConversationApprovedPortrait({ projectId: props.projectId, conversationId: props.conversationId, store: props.store, preferredItemIds: actionBoardIds })
              : null)
          if (!portrait) throw new Error(t('Approve the generated portrait before generating these shots.'))
          refs = appendApprovedPortraitRef(baseRefs, portrait)
        }
        return {
          title: action.title,
          prompt: stageByAction.get(action) === 'uses-portrait'
            ? promptWithApprovedPortrait(choice.planned.prompt, refs, portrait)
            : choice.planned.prompt,
          mediaKind: action.mediaKind,
          generationTarget: choice.target,
          refs,
          portraitAction: props.messageId ? {
            conversationId: props.conversationId,
            messageId: props.messageId,
            actionIndex: index,
            stage: stageByAction.get(action) ?? 'independent',
          } : undefined,
        }
      }))
      const prompts = resolved.flatMap((result, index) => {
        if (result.status === 'fulfilled') return [result.value]
        const action = launchSet[index]!
        skippedMessages.push(result.reason instanceof Error ? `${action.title}: ${result.reason.message}` : `${action.title}: ${t('Could not prepare this card')}`)
        return []
      })
      if (skippedMessages.length) setBatchError(skippedMessages.join(' '))
      if (prompts.length === 0) return
      if (promptChatStore.getSnapshot(props.projectId).active?.meta.id !== props.conversationId) {
        throw new Error(t('The active chat changed. Prepare these actions again in their original chat.'))
      }
      const rememberPortraitSlots = (placed: string[]) => {
        if (!props.store || !props.messageId) return
        prompts.forEach((prompt, index) => {
          if (prompt.portraitAction?.stage !== 'portrait') return
          const slotId = placed[index]
          const launch = slotId
            ? props.store!.getPending().find(card => card.id === slotId)?.launch ?? props.store!.getItem(slotId)?.sourceLaunch
            : undefined
          if (!slotId || !launch) return
          rememberPortraitLaunch({ version: 1, projectId: props.projectId, conversationId: props.conversationId, messageId: props.messageId!, actionIndex: prompt.portraitAction.actionIndex, slotId, launchId: launch.launchId, variantIndex: launch.variantIndex, createdAt: Date.now() })
        })
      }
      const slots = await props.onGenerateAll(prompts, prompts[0]!.mediaKind!, rememberPortraitSlots)
      if (Array.isArray(slots)) rememberPortraitSlots(slots)
    } catch (error) {
      setBatchError(error instanceof Error ? error.message : t('Could not prepare generation cards'))
    } finally {
      setBatchBusy(false)
    }
  }
  const choices = actions.filter((action): action is ReplyAction => action.kind === 'reply')
  return <div className="assistant-project-actions">{actions.map((action, index) => action.kind === 'prepare-generation'
    ? <GenerationActionCard key={index} action={action} actionIndex={generationActions.indexOf(action)} portraitIndex={portraitActionIndex} messageId={props.messageId ?? ''} stage={stages.get(action) ?? 'independent'} stagedPortraitPending={stagedPortraitPending} batchSettings={batchSettings} onGenerateAll={props.onGenerateAll} onCardEstimateChange={onCardEstimateChange} {...props} />
    : action.kind === 'import-folder' ? <FolderImportCard key={index} title={action.title} references={action.references} {...props} />
    : action.kind === 'inspect-board' ? <InspectBoardCard key={index} action={action} {...props} />
    : action.kind === 'compare-board' ? <StudioCompareBoardCard key={index} action={action} store={props.store} onShowBoard={props.onShowBoard} />
    : action.kind === 'arrange-board' ? <StudioArrangeBoardCard key={index} action={action} store={props.store} onShowBoard={props.onShowBoard} />
    : action.kind === 'open-macro-draft' ? <StudioMacroDraftCard key={index} action={action} models={props.models} />
    : action.kind === 'capture-video-frames' ? <StudioCaptureFramesCard key={index} action={action} store={props.store} onShowBoard={props.onShowBoard} />
    : action.kind === 'import-media-link' ? <StudioImportLinkCard key={index} action={action} store={props.store} onShowBoard={props.onShowBoard} />
    : action.kind === 'download-external-links' ? <FolderExternalLinksCard key={index} action={action} projectId={props.projectId} />
    : action.kind === 'open-external-edit' ? <StudioExternalEditCard key={index} action={action} store={props.store} /> : null)}
     {latest && props.onGenerateAll && generationActions.length > 1 && <div className="assistant-project-actions-batch">
       {batchError && <InlineNotice tone="error">{t(batchError)}</InlineNotice>}
       <button type="button" className="ui-btn primary" disabled={batchBusy || portraitAwaitingApproval} onClick={() => void generateAll()}>
         {batchBusy ? t('Preparing generation cards…') : portraitGate?.kind === 'orphaned' ? t('Portrait unavailable on this board') : portraitAwaitingApproval ? t('Approve portrait to continue') : hasStagedCharacterSet
           ? portraitAction && !portraitReady ? t('Generate portrait') : t('Generate shots ({0})', { 0: remainingShotCount })
           : t('Generate all ({0})', { 0: generationActions.length })}
       </button>
     </div>}
     {latest && choices.length > 0 && <ReplyChoices actions={choices} onReplyAction={onReplyAction} />}</div>
}
