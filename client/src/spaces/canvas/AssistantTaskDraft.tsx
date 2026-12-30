import React, { useEffect, useRef, useState } from 'react'
import type { WorkspaceDraftView } from '../../../../packages/workspace-drafts/contract'
import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract'
import { api } from '../../api'
import { useT } from '../../i18n/context'
import { newId } from '../../ui/ids'
import { askConfirm } from '../../ui/confirmBus'
import { runTaskChangeOnBoard } from './taskChangeBoardBridge'
import { AssistantTaskChanges, retainTaskChangeRequestId } from './AssistantTaskChanges'
import { isWorkspaceTaskTerminal } from './AssistantWorkspaceTaskModel'
import { DraftDetails } from './AssistantTaskDraftDetails'
import {AssistantPackageRefinement,AssistantRefinementComparison} from './AssistantPackageRefinement'
import {AssistantPackageQuality} from './AssistantPackageQuality'

type Action = 'apply' | 'discard' | 'keep' | 'verify' | 'include-material' | 'exclude-material' | 'choose-material-version' | 'adopt-refinement'
type Operations = NonNullable<import('./promptChatTypes').PromptChatMessage['workspaceOperations']>

/** Reuse the board's save/reconcile gate for initial apply and saved recovery. */
export async function runDraftOnBoard(projectId: string, run: (revision: number) => Promise<{ draft: WorkspaceDraftView }>) {
  let result: WorkspaceDraftView | undefined
  await runTaskChangeOnBoard(projectId, async revision => {
    result = (await run(revision)).draft
    return { changes: { taskId: result.taskId, status: 'applied', files: [], canUndo: false, canRedo: false, history: [], ...(result.board ? { board: result.board } : {}) } }
  })
  if (!result) throw new Error('Draft review was interrupted')
  return result
}

export function AssistantTaskDraft({ projectId, conversationId, messageId, task, operations, onRevealCanvasItems, onMutationComplete,refreshToken }: {
  refreshToken?:number
  projectId: string; conversationId: string; messageId: string; task: WorkspaceChatTaskView; operations: Operations
  onRevealCanvasItems?(ids: string[]): void
  onMutationComplete?(): void
}) {
  const t = useT()
  const [view, setView] = useState<WorkspaceDraftView | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [qualityPending,setQualityPending]=useState(false)
  const [feedbackSuggestion,setFeedbackSuggestion]=useState<{itemId:string;text:string;token:string}>()
  const ids = useRef<Record<string, string>>({})
  const terminal = isWorkspaceTaskTerminal(task.state)
  const read = () => runDraftOnBoard(projectId, () => api.workspaceDraft(projectId, conversationId, messageId))
  const load = async () => {
    setBusy('review'); setError('')
    try { setView(await read()) } catch (reason) { setError(reason instanceof Error ? reason.message : t('Could not load task changes')) }
    finally { setBusy(null) }
  }
  useEffect(()=>{if(expanded&&!busy)void load()},[refreshToken])
  const act = async (action: Action, path?: string) => {
    if (busy || !view) return
    const key = `${action}:${path ?? ''}`
    const requestId = action === 'apply' && view.pendingRequestId ? view.pendingRequestId
      : action === 'verify' && view.pendingVerificationId ? view.pendingVerificationId
      : ids.current[key] ?? (ids.current[key] = newId())
    setBusy(action); setError('')
    try {
      if (action === 'discard' && !await askConfirm({ title: t('Discard this draft?'), detail: t('Close this private draft. Original files and canvas objects stay unchanged. The action journal is retained.'), confirmLabel: t('Discard draft'), cancelLabel: t('Cancel') })) return
      const result = action === 'apply'
        ? await runDraftOnBoard(projectId, revision => api.updateWorkspaceDraft(projectId, conversationId, messageId, action, requestId, revision, path))
        : (await api.updateWorkspaceDraft(projectId, conversationId, messageId, action, requestId, ['include-material','exclude-material','choose-material-version'].includes(action)?view.packageSelection?.revision:undefined, path)).draft
      setView(result); delete ids.current[key]; onMutationComplete?.()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('Could not update task changes'))
      if (!retainTaskChangeRequestId(reason)) delete ids.current[key]
      try { setView(await read()) } catch { /* Keep the previous review and the actionable error. */ }
    } finally { setBusy(null) }
  }
  const status = view?.status ?? task.draft?.status ?? 'preparing'
  return <section className="assistant-task-draft" aria-label={t('Task draft')}>
    <p role="status">{t(status === 'applied' ? 'Draft applied' : status === 'discarded' ? 'Draft discarded' : terminal ? task.state === 'succeeded' ? 'Draft ready for review' : 'Draft stopped: review or discard' : 'Working in a private draft')}
      {status !== 'applied' && status !== 'discarded' && !view?.pendingRequestId && <small>{t('Original files and canvas stay unchanged until you apply the draft.')}</small>}
    </p>
    {terminal && <button type="button" className="ui-btn quiet" disabled={Boolean(busy)} aria-expanded={expanded} onClick={() => { setExpanded(true); void load() }}>{busy === 'review' ? t('Loading task changes…') : t('Review draft')}</button>}
    {error && <p role="alert" className="assistant-file-change-error">{error}</p>}
    {expanded && view && <>
      {view.conflict && <p role="alert" className="assistant-file-change-conflict">{t('Your manual changes are preserved.')} {view.conflict}</p>}
      {view.pendingRequestId && <p role="status">{t('Application is saved. Resume it using the same request after resolving the conflict.')}
        <button type="button" className="ui-btn quiet" disabled={Boolean(busy)} onClick={() => { void load() }}>{t('Resume task change')}</button>
      </p>}
      {view.packageSelection&&<section aria-label={t('Package material selection')}>
        <h4>{t('Choose materials to Apply')}</h4>
        <p>{t('Choose a complete material. The manifest and ZIP follow the selected versions without a new model request.')}</p>
        <ul>{view.packageSelection.materials.map(material=><li key={material.itemId}>
          <strong>{material.name}</strong> · {material.formats.join(', ')} · {t(material.selected?'Included in Apply':'Original version kept')}
          {view.packageSelection!.canSelect&&<div>
            <button type="button" className="ui-btn quiet" disabled={Boolean(busy)||material.selected} onClick={()=>void act('include-material',material.itemId)}>{t('Accept material · {0}',{0:material.name})}</button>
            <button type="button" className="ui-btn quiet" disabled={Boolean(busy)||!material.selected} onClick={()=>void act('exclude-material',material.itemId)}>{t('Keep original material · {0}',{0:material.name})}</button>
          </div>}
        </li>)}</ul>
      </section>}
      {(view.packageSelection||view.packageCycle)&&<AssistantPackageQuality managed={view.cycleActive} refreshToken={refreshToken} projectId={projectId} conversationId={conversationId} messageId={messageId} revision={view.packageSelection?.revision??0} onPending={setQualityPending} onRefine={(itemId,text)=>setFeedbackSuggestion({itemId,text,token:newId()})}/>}
      {view.packageSelection&&<AssistantPackageRefinement projectId={projectId} conversationId={conversationId} view={view} busy={Boolean(busy)||qualityPending} feedbackSuggestion={feedbackSuggestion} onVersion={id=>void act('choose-material-version',id)} onComplete={onMutationComplete}/>}
      <AssistantRefinementComparison view={view}/>
      {view.refinement&&<>
        {view.refinement.conflict&&<p role="alert">{view.refinement.conflict}</p>}
        <p>{t(view.refinement.adopted?'Revision saved. Review the source draft to choose versions and Apply.':'Accept this revision into the source draft. Original files and canvas stay unchanged.')}</p>
        <button type="button" className="ui-btn" disabled={Boolean(busy)||!view.refinement.canAdopt} onClick={()=>void act('adopt-refinement')}>{t('Accept material revision')}</button>
      </>}
      <DraftDetails view={view} busy={Boolean(busy)} editable={task.state === 'succeeded' && !task.contentPackage} onKeep={path => { void act('keep', path) }} />
      {view.keptPaths?.length ? <p>{t('Kept your versions: {0}', { 0: view.keptPaths.join(', ') })}</p> : null}
      {status !== 'applied' && status !== 'discarded' && <div className="assistant-task-changes-actions" role="group" aria-label={t('Draft actions')}>
        {view.requiredChecks.length > 0 && <>
          <p>{t(view.checksCurrent ? 'Checks passed for this draft' : 'Draft changed: run checks again')}</p>
          <button type="button" className="ui-btn quiet" disabled={Boolean(busy) || Boolean(view.pendingRequestId) || task.state !== 'succeeded'} onClick={() => { void act('verify') }}>{busy === 'verify' ? t('Working…') : t('Run draft checks')}</button>
          {busy === 'verify' && <button type="button" className="ui-btn quiet" onClick={() => { void api.updateWorkspaceDraft(projectId, conversationId, messageId, 'stop-checks', newId()).catch(reason => setError(String(reason))) }}>{t('Stop checks')}</button>}
        </>}
        {!view.refinement&&<button type="button" className="ui-btn" disabled={Boolean(busy) || qualityPending || !view.canApply} onClick={() => { void act('apply') }}>{busy === 'apply' ? t('Working…') : t('Apply draft')}</button>}
        <button type="button" className="ui-btn quiet" disabled={Boolean(busy) || !view.canDiscard} onClick={() => { void act('discard') }}>{t('Discard draft')}</button>
      </div>}
      {status === 'applied' && <AssistantTaskChanges projectId={projectId} conversationId={conversationId} messageId={messageId} task={{ ...task, filesystemChanges: Boolean(view.directories?.length || view.files.length), canvasItemIds: view.canvas.map(row => row.itemId) }} operations={operations} onMutationComplete={() => { void read().then(setView).catch(() => {}) }} />}
      {status === 'applied' && view.appliedChanges?.status === 'applied' && view.canvas.length > 0 && onRevealCanvasItems && <button type="button" className="ui-btn quiet" onClick={() => onRevealCanvasItems(view.canvas.map(row => row.itemId))}>{t('Show results on canvas')}</button>}
      {view.history.length > 0 && <details><summary>{t('Change history')}</summary><ol>{view.history.map(entry => <li key={`${entry.id}:${entry.status}`}>
        {t(entry.action === 'apply' ? 'Apply draft' : 'Discard draft')} · {t(entry.status === 'done' ? 'Done' : entry.status === 'error' ? 'Failed' : 'In progress')} · {new Date(entry.at).toLocaleString()}{entry.message && ` · ${entry.message}`}
      </li>)}</ol></details>}
    </>}
  </section>
}
