import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceFileChangeView } from '../../../../packages/workspace-changes/contract.js'
import type { WorkspaceTaskChangesView } from '../../../../packages/workspace-changes/taskContract.js'
import type { WorkspaceChatTaskView } from '../../../../packages/workspace-tasks/contract.js'
import { api } from '../../api'
import { askConfirm } from '../../ui/confirmBus'
import { newId } from '../../ui/ids'
import { useT } from '../../i18n/context'
import { isWorkspaceTaskTerminal } from './AssistantWorkspaceTaskModel'
import { runTaskChangeOnBoard } from './taskChangeBoardBridge'
import { AssistantCanvasChanges } from './AssistantCanvasChanges'
import { AssistantDirectoryChanges, AssistantPathOperations } from './AssistantPathChanges'
import { fileChangeView, historyView, actionDescription } from './AssistantTaskChangeDetails'

type ChangeAction = 'undo' | 'redo'
type ReviewState = 'idle' | 'loading' | 'ready' | 'legacy'

type FileOperation = NonNullable<import('./promptChatTypes').PromptChatMessage['workspaceOperations']>[number]

export interface AssistantTaskChangesProps {
  projectId: string
  conversationId: string
  messageId: string
  task: WorkspaceChatTaskView
  operations: FileOperation[]
  onMutationComplete?: () => void
}

function reasonMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

function reasonStatus(reason: unknown): number | undefined {
  if (!reason || typeof reason !== 'object') return undefined
  const status = (reason as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

function reasonCode(reason: unknown): string | undefined {
  if (!reason || typeof reason !== 'object') return undefined
  const code = (reason as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/**
 * Keep one id for transport uncertainty and the server's explicit busy
 * response. A real 409 conflict is authoritative and must get a fresh key.
 */
export function retainTaskChangeRequestId(reason: unknown): boolean {
  const status = reasonStatus(reason)
  const code = reasonCode(reason)
  return status === undefined
    || status >= 500
    || code === 'WORKSPACE_TASK_CHANGE_BUSY'
    || code === 'WORKSPACE_TASK_CHANGES_BUSY'
    || code === 'WORKSPACE_FILE_CHANGE_BUSY'
}

export function isTaskChangeOperation(operation: FileOperation): boolean {
  return Boolean(
    operation.changeId
      && operation.status === 'done'
      && ['workspace.write_text', 'workspace.patch_text', 'workspace.publish_output'].includes(operation.tool),
  )
}

export function uniqueTaskChangePaths(files: readonly Pick<WorkspaceFileChangeView, 'path'>[]): string[] {
  return [...new Set(files.map(file => file.path))]
}

export function uniqueTaskChangeFiles(files: readonly WorkspaceFileChangeView[]): WorkspaceFileChangeView[] {
  const seen = new Set<string>()
  return files.filter(file => {
    if (seen.has(file.path)) return false
    seen.add(file.path)
    return true
  })
}

/** Share an in-flight request so repeated UI triggers cannot race the board. */
export function runSingleFlight<T>(slot: { current: Promise<T> | null }, start: () => Promise<T>): Promise<T> {
  if (slot.current) return slot.current
  const request = start()
  slot.current = request
  const clear = () => {
    if (slot.current === request) slot.current = null
  }
  void request.then(clear, clear)
  return request
}

export function AssistantTaskChanges({
  projectId,
  conversationId,
  messageId,
  task,
  operations,
  onMutationComplete,
}: AssistantTaskChangesProps) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const [state, setState] = useState<ReviewState>('idle')
  const [view, setView] = useState<WorkspaceTaskChangesView | null>(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState('')
  const [busy, setBusy] = useState<ChangeAction | 'loading' | null>(null)
  const requestIds = useRef<Record<string, string>>({})
  const loadChangesRequest = useRef<Promise<void> | null>(null)
  const reviewWasExpanded = useRef(false)

  const loadChanges = useCallback(() => runSingleFlight(loadChangesRequest, async () => {
    setState('loading')
    setBusy('loading')
    setError('')
    try {
      const result = await runTaskChangeOnBoard(projectId, () => api.workspaceTaskChanges(projectId, conversationId, messageId))
      if (!result?.changes) {
        setView(null)
        setConflict('')
        setState('legacy')
        return
      }
      setView(result.changes)
      setConflict(result.changes.conflict ?? '')
      setState('ready')
    } catch (reason) {
      if (reasonStatus(reason) === 404) {
        setView(null)
        setConflict('')
        setError('')
        setState('legacy')
      } else {
        setState('idle')
        setError(reasonMessage(reason, t('Could not load task changes')))
      }
    } finally {
      setBusy(current => current === 'loading' ? null : current)
    }
  }), [conversationId, messageId, projectId, t])

  useEffect(() => {
    const wasExpanded = reviewWasExpanded.current
    reviewWasExpanded.current = expanded
    if (expanded && !wasExpanded) void loadChanges()
  }, [expanded, loadChanges])

  const toggleReview = () => setExpanded(current => !current)

  const runAction = async (action: ChangeAction,itemId?:string) => {
    if (!view || busy || !isWorkspaceTaskTerminal(task.state)) return
    if (!itemId&&(action === 'undo' ? !view.canUndo : !view.canRedo)) return
    const material=itemId?view.canvas?.find(row=>row.itemId===itemId):undefined
    const packageMaterial=itemId?view.packageMaterials?.find(row=>row.itemId===itemId):undefined
    const members=material||packageMaterial?view.canvas!.filter(row=>row.itemId===itemId||row.materialId===itemId):view.canvas??[]
    const paths = packageMaterial?packageMaterial.paths:material?members.flatMap(row=>row.linkedPath?[row.linkedPath]:[]):uniqueTaskChangePaths(view.files)
    const key=action+(itemId?':'+itemId:'')
    const requestId = requestIds.current[key] ?? (requestIds.current[key] = newId())
    let completed = false
    setBusy(action)
    setError('')
    setConflict('')
    try {
      const accepted = await askConfirm({
        title: t(itemId?action==='undo'?'Undo this material?':'Redo this material?':action === 'undo' ? 'Undo task changes?' : 'Redo task changes?'),
        detail: packageMaterial?t('Change this accepted material and rebuild the shared manifest and ZIP? Other materials stay unchanged. Manual changes are checked first.'):itemId?t('Change only this image, its caption and linked files? Manual changes are checked first.'):view.directories?.length ? t(action === 'undo' ? 'Undo this task’s files, folder structure and canvas results? Manual changes are checked before any write.' : 'Restore this task’s files, folder structure and canvas results? Manual changes are checked before any write.') : actionDescription(action, paths, t),
        rows: [
          [t('Files'), String(paths.length)],
          [t('Canvas objects'), String(members.length)],
          ...(view.directories?.length ? [[t('Folders'), String(view.directories.length)] as [string, string]] : []),
          ...paths.map(path => [t('Path'), path] as [string, string]),
        ],
        confirmLabel: t(itemId?action==='undo'?'Undo material':'Redo material':action === 'undo' ? 'Undo task' : 'Redo task'),
        cancelLabel: t('Cancel'),
      })
      if (!accepted) {
        completed = true
        return
      }

      const result = await runTaskChangeOnBoard(projectId, revision => api.revertWorkspaceTaskChanges(
        projectId,
        conversationId,
        messageId,
        action,
        requestId,
        revision,
        ...(itemId?[itemId]:[]),
      ))
      if (!result?.changes) {
        setView(null)
        setState('legacy')
        completed = true
        return
      }
      setView(result.changes)
      setState('ready')
      if (result.changes.conflict) setConflict(result.changes.conflict)
      else {
        setConflict('')
        onMutationComplete?.()
      }
      completed = true
    } catch (reason) {
      const message = reasonMessage(reason, t('Could not update task changes'))
      if (reasonStatus(reason) === 409 && !retainTaskChangeRequestId(reason)) {
        setConflict(message)
        setError('')
        void loadChanges().finally(() => setConflict(current => current || message))
      } else {
        setError(message)
      }
      completed = !retainTaskChangeRequestId(reason)
    } finally {
      setBusy(current => current === action ? null : current)
      if (completed && requestIds.current[key] === requestId) delete requestIds.current[key]
    }
  }

  // A group mutation is only meaningful for a local, durable terminal task.
  // Older messages keep their per-file controls but do not gain a speculative
  // task-level action.
  if (!projectId || !conversationId || !task.taskId
    || !isWorkspaceTaskTerminal(task.state) || (!operations.some(isTaskChangeOperation) && !task.canvasItemIds?.length && !task.filesystemChanges)) return null

  const files = view ? uniqueTaskChangeFiles(view.files) : []
  const paths = uniqueTaskChangePaths(files)
  const displayError = error && state !== 'legacy' ? error : ''
  const disabled = Boolean(busy) || state !== 'ready' || !view || (files.length === 0 && !view.canvas?.length && !view.directories?.length) || !isWorkspaceTaskTerminal(task.state)

  return <section className="assistant-task-changes" aria-label={t('Task changes')}>
    <button
      type="button"
      className="ui-btn quiet assistant-task-changes-toggle"
      aria-expanded={expanded}
      onClick={toggleReview}
    >
      {expanded ? t('Hide task changes') : t('Review task changes')}
      {state === 'ready' && view ? ` · ${paths.length} + ${view.canvas?.length ?? 0}` : ''}
    </button>
    {expanded && <div className="assistant-task-changes-panel">
      {state === 'loading' && <p role="status">{t('Loading task changes…')}</p>}
      {state === 'legacy' && <p className="assistant-file-change-legacy" role="status">{t('This task is from an older version and has no grouped change review.')}</p>}
      {displayError && <p className="assistant-file-change-error" role="alert">{displayError}</p>}
      {(displayError || state === 'idle') && <button type="button" className="ui-btn quiet" disabled={Boolean(busy)} onClick={() => { void loadChanges() }}>{t('Retry')}</button>}
      {conflict && <p className="assistant-file-change-conflict" role="alert">{t('A file or canvas object changed. Your manual changes are preserved.')} {conflict}</p>}
      {view?.pendingAction && <p role="status">{t('A saved task change is waiting to finish. Refresh the review to safely resume it.')} {view.pendingAction.message}
        <button type="button" className="ui-btn quiet" disabled={Boolean(busy)} onClick={() => { void loadChanges() }}>{t('Resume task change')}</button>
      </p>}
      {view && state === 'ready' && <>
        <div className="assistant-task-changes-head">
          <span className={`assistant-task-changes-status assistant-task-changes-status-${view.status}`}>{t(view.status === 'applied' ? 'Applied' : view.status === 'undone' ? 'Undone' : view.status === 'mixed' ? 'Mixed' : 'Conflict')}</span>
          <span className="assistant-task-changes-count">{t('Files changed: {0}', { 0: paths.length })}</span>
        </div>
        {files.length > 0 ? <ol className="assistant-task-changes-files">{files.map(fileChange => fileChangeView(fileChange, t))}</ol> : <p className="assistant-file-change-empty">{t('No file changes were recorded for this task.')}</p>}
        <AssistantPathOperations operations={view.pathOperations} />
        <AssistantDirectoryChanges directories={view.directories} />
        <AssistantCanvasChanges changes={view.canvas ?? []} />
        {view.packageMaterials&&<div role="group" aria-label={t('Package material actions')}>
          {view.packageMaterials.map(material=><div key={material.itemId}><strong>{material.name}</strong> · {material.formats.join(', ')}
            {!material.selected&&<span> · {t('Original version kept')}</span>}
            <button type="button" className="ui-btn quiet" disabled={disabled||!material.canUndo} onClick={()=>void runAction('undo',material.itemId)}>{t('Undo material · {0}',{0:material.name})}</button>
            <button type="button" className="ui-btn quiet" disabled={disabled||!material.canRedo} onClick={()=>void runAction('redo',material.itemId)}>{t('Redo material · {0}',{0:material.name})}</button>
          </div>)}
        </div>}
        {!task.contentPackage && task.imageSeriesReview===undefined && (view.canvas?.filter(row=>row.linkedPath&&row.kind==='image').length??0)>1 && <div role="group" aria-label={t('Series material actions')}>
          {view.canvas!.filter(row=>row.linkedPath&&row.kind==='image').map(item=>{
            const members=view.canvas!.filter(row=>row.itemId===item.itemId||row.materialId===item.itemId),files=members.map(member=>view.files.find(row=>row.path===member.linkedPath)),blocked=disabled||members.some(row=>row.status==='conflict')||Boolean(view.pendingAction)
            return <div key={item.itemId}><strong>{item.name}</strong> · <code>{item.linkedPath}</code>
              <button type="button" className="ui-btn quiet" disabled={blocked||item.status!=='applied'||files.some(file=>!file?.canUndo)} onClick={()=>void runAction('undo',item.itemId)}>{t('Undo material · {0}',{0:item.name})}</button>
              <button type="button" className="ui-btn quiet" disabled={blocked||item.status!=='undone'||files.some(file=>!file?.canRedo)} onClick={()=>void runAction('redo',item.itemId)}>{t('Redo material · {0}',{0:item.name})}</button>
            </div>
          })}
        </div>}
        <div className="assistant-task-changes-actions" role="group" aria-label={t('Task change actions')}>
          <button type="button" className="ui-btn quiet" disabled={disabled || !view.canUndo} onClick={() => { void runAction('undo') }}>
            {busy === 'undo' ? t('Working…') : t('Undo task')}
          </button>
          <button type="button" className="ui-btn quiet" disabled={disabled || !view.canRedo} onClick={() => { void runAction('redo') }}>
            {busy === 'redo' ? t('Working…') : t('Redo task')}
          </button>
        </div>
        {historyView(view, t)}
      </>}
    </div>}
  </section>
}

