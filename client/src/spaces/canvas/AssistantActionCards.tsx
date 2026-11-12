import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ActionReference, AssistantAction, InspectBoardAction, PrepareGenerationAction, ReplyAction } from '../../../../packages/prompt-chat/actions.js'
import { checkedActionReferences, isBoardReference, replyActionMode } from '../../../../packages/prompt-chat/actions.js'
import type { CatalogModel } from '../../types'
import type { PromptChatMessage, ProjectContextSource } from './promptChatTypes'
import { assistantActionChoices, assistantActionFormats, withActionFormat } from './assistantActionModel'
import { prepareFolderReferences, previewFolderReference, publishPreparedReferences } from './folderActionClient'
import { requestGenerationComposerFill } from './generationComposerBus'
import { requestPromptChatDrop } from './promptChatDropBus'
import { promptChatStore } from './promptChatStore'
import { IconSend } from '../../ui/icons'
import { InlineNotice } from '../../ui/InlineNotice'
import { useT } from '../../i18n/context'
import { resolveBoardReferences } from './boardActionReferences'
import type { CanvasStore } from './konva/canvasStore'
import { getActiveCanvasStore } from './activeCanvasStore'
import { FolderImportCard, FolderReferenceGallery } from './FolderImportCard'

const noSubscribe = () => () => {}
const zeroVersion = () => 0
type BoardActionProps = { store?: CanvasStore; onShowBoard?: () => void; frozenAssets?: string[] }
function refLabel(ref: ActionReference, sources: ProjectContextSource[]) {
  return isBoardReference(ref) ? sources.find(source => source.scope === 'board' && source.materialId === ref.itemId)?.title ?? ref.itemId : ref.path
}

function GenerationActionCard({ action, projectId, conversationId, sources, models, generationTarget, store, onShowBoard, frozenAssets }: {
  action: PrepareGenerationAction; projectId: string; conversationId: string; sources: ProjectContextSource[]
  models: CatalogModel[]; generationTarget?: PromptChatMessage['generationTarget']
} & BoardActionProps) {
  const t = useT()
  const [format, setFormat] = useState(action.aspectRatio ?? '')
  const planned = useMemo(() => withActionFormat(action, format), [action, format])
  const formats = useMemo(() => assistantActionFormats(action, models), [action, models])
  const choices = useMemo(() => assistantActionChoices(planned, models, generationTarget), [planned, models, generationTarget])
  const options = useMemo(() => choices.filter(choice => choice.target), [choices])
  const [wanted, setChosen] = useState(() => options.find(option => option.preferred)?.model.id
    ?? (generationTarget ? '' : options[0]?.model.id ?? ''))
  const chosen = options.some(option => option.model.id === wanted) ? wanted : ''
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [previews, setPreviews] = useState<string[]>([])
  const [previewBusy, setPreviewBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const hasBoard = action.references.some(isBoardReference)
  const version = useSyncExternalStore(hasBoard && store ? store.subscribeContent : noSubscribe, hasBoard && store ? store.getContentVersion : zeroVersion, zeroVersion)
  const binding = useMemo(() => {
    try { return { references: checkedActionReferences(action, sources), board: resolveBoardReferences(action.references.filter(isBoardReference), sources, store, frozenAssets), error: null } }
    catch (error) { return { references: [], board: [], error: error instanceof Error ? error.message : 'Project references are unavailable' } }
  }, [action, sources, store, version])
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    if (binding.error) return
    const controller = new AbortController(), urls: string[] = []
    setPreviewBusy(true)
    void Promise.all(action.references.map(async (ref, index) => {
      try {
        let url: string
        if (isBoardReference(ref)) url = binding.board.find(item => item.shapeId === ref.itemId)!.src!
        else {
          const checked = binding.references.find(item => item.path === ref.path)!
          const blob = await previewFolderReference(projectId, checked, controller.signal)
          controller.signal.throwIfAborted()
          url = URL.createObjectURL(blob)
          urls.push(url)
        }
        if (!controller.signal.aborted) setPreviews(current => { const next = [...current]; next[index] = url; return next })
      } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : t('Could not preview project references')) }
    }))
      .finally(() => { if (!controller.signal.aborted) setPreviewBusy(false) })
    return () => { controller.abort(); for (const url of urls) URL.revokeObjectURL(url); setPreviews([]) }
  }, [binding.error, action, projectId, t])

  async function prepare() {
    if (pending.current || binding.error) return
    const selected = options.find(option => option.model.id === chosen)
    if (!selected?.target) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true); setError(null)
    try {
      const board = resolveBoardReferences(action.references.filter(isBoardReference), sources, store, frozenAssets)
      const folder = await prepareFolderReferences(projectId, binding.references, controller.signal)
      const published = await publishPreparedReferences(projectId, board, controller.signal)
      resolveBoardReferences(action.references.filter(isBoardReference), sources, store, frozenAssets)
      if (hasBoard && getActiveCanvasStore() !== store) throw new Error(t('The active board changed. Prepare this action again on its original board.'))
      const refs = action.references.map(ref => isBoardReference(ref) ? published[board.findIndex(item => item.shapeId === ref.itemId)]! : folder[binding.references.findIndex(item => item.path === ref.path)]!)
      controller.signal.throwIfAborted()
      if (promptChatStore.getSnapshot(projectId).active?.meta.id !== conversationId) throw new Error(t('The active chat changed. Prepare this action again in its original chat.'))
      if (!requestGenerationComposerFill({ prompt: planned.prompt, refs, generationTarget: selected.target, singleResult: true })) throw new Error(t('Generation input is currently unavailable'))
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : t('Could not prepare project references'))
    } finally { pending.current = null; if (!controller.signal.aborted) setBusy(false) }
  }
  const cloud = projectId.startsWith('cloud:')
  const chosenModel = options.find(option => option.model.id === chosen)?.model
  const metaPills: string[] = [
    t('{0} project references', { 0: action.references.length }),
    ...(planned.aspectRatio ? [planned.aspectRatio] : []),
    ...(action.durationSeconds ? [`${action.durationSeconds} ${t('sec')}`] : []),
    ...Object.entries(action.settings ?? {}).map(([key, value]) => {
      const spec = chosenModel?.params.find(spec => spec.name === key)
      const option = spec?.options?.find(option => option.value === String(value))
      return `${t(spec?.label ?? key)}: ${option ? t(option.label) : String(value)}`
    }),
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
    {(binding.error || error) && <InlineNotice tone="error">{t(binding.error ?? error!)}</InlineNotice>}
    <div className="assistant-project-action-controls">
      {formats.length > 0 && <label className="assistant-project-action-format"><span>{t('Format')}</span><select className="gen-select" value={format} onChange={event => setFormat(event.target.value)} disabled={busy}>
        <option value="">{t('Auto')}</option>
        {formats.map(value => <option key={value} value={value}>{value}</option>)}
      </select></label>}
      <label className="assistant-project-action-model"><span>{t('Model')}</span><select className="gen-select" value={chosen} onChange={event => setChosen(event.target.value)} disabled={busy}>
        <option value="" disabled>{t('Choose a compatible model')}</option>
        {choices.map(choice => <option key={choice.model.id} value={choice.model.id} disabled={!choice.target}>
          {choice.refusal ? `${choice.model.name} — ${t(choice.refusal.text, choice.refusal.values)}` : choice.model.name}
        </option>)}
      </select></label>
      <button type="button" className="ui-btn primary" disabled={busy || !options.some(option => option.model.id === chosen) || !!binding.error} onClick={() => void prepare()}>
        {busy ? t('Preparing references…') : t('Prepare generation')}
      </button>
    </div>
    <div className="assistant-project-action-disclosures">
      {binding.references.length > 0 && <FolderImportCard embedded references={binding.references} sources={sources} projectId={projectId} store={store} onShowBoard={onShowBoard}
        previews={binding.references.map(reference => previews[action.references.findIndex(ref => !isBoardReference(ref) && ref.path === reference.path)])} previewBusy={previewBusy} />}
      {hasBoard && <FolderReferenceGallery
        references={action.references.filter(isBoardReference).map(ref => ({ path: refLabel(ref, sources), kind: ref.kind, role: `${t('On board')}: ${ref.role}` }))}
        previews={action.references.filter(isBoardReference).map(ref => binding.board.find(item => item.shapeId === ref.itemId)?.src)} loading={previewBusy} />}
      {hasBoard && <button type="button" className="ui-btn quiet" disabled={!!binding.error} onClick={() => {
        try { resolveBoardReferences(action.references.filter(isBoardReference), sources, store, frozenAssets); store!.revealItems(binding.board.map(ref => ref.shapeId)); onShowBoard?.() }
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
function ReplyChoices({ actions }: { actions: ReplyAction[] }) {
  const t = useT()
  return <div className="assistant-choices">{actions.map((action, index) => <button key={index} type="button"
    className={`ui-btn assistant-choice${actions.length === 1 ? ' primary' : ''}`} title={t(replyActionMode(action) === 'draft' ? 'Edit this request before sending' : 'Send this choice to Assistant')}
    onClick={() => { requestPromptChatDrop({ kind: replyActionMode(action) === 'draft' ? 'text' : 'send', text: action.text }) }}>
    <span>{action.title}</span>{replyActionMode(action) === 'send' ? <IconSend size={14} aria-hidden /> : <span aria-hidden>✎</span>}
  </button>)}</div>
}
export function AssistantActionCards({ actions, latest = true, ...props }: {
  actions: AssistantAction[]; latest?: boolean; projectId: string; conversationId: string; sources: ProjectContextSource[]
  models: CatalogModel[]; generationTarget?: PromptChatMessage['generationTarget']
} & BoardActionProps) {
  const choices = actions.filter((action): action is ReplyAction => action.kind === 'reply')
  return <div className="assistant-project-actions">{actions.map((action, index) => action.kind === 'prepare-generation'
    ? <GenerationActionCard key={index} action={action} {...props} />
    : action.kind === 'import-folder' ? <FolderImportCard key={index} title={action.title} references={action.references} {...props} />
    : action.kind === 'inspect-board' ? <InspectBoardCard key={index} action={action} {...props} /> : null)}
    {latest && choices.length > 0 && <ReplyChoices actions={choices} />}</div>
}
