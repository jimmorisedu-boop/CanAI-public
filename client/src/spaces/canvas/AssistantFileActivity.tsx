import React, { useState } from 'react'
import type { PromptChatMessage } from './promptChatTypes'
import { workspaceFolder } from '../../projects/workspace/api'
import { useT } from '../../i18n/context'
import { AssistantFileChangeReview, isReviewableFileOperation } from './AssistantFileChangeReview'
import { AssistantTaskChanges, isTaskChangeOperation } from './AssistantTaskChanges'
import { AssistantWorkspaceTaskControls, useAssistantWorkspaceTask } from './AssistantWorkspaceTask'
import { isWorkspaceTaskTerminal } from './AssistantWorkspaceTaskModel'
import { AssistantProjectChecks, hasProjectChecks } from './AssistantProjectChecks'
import { AssistantWorkspaceCommands } from './AssistantWorkspaceCommands'
import { AssistantTaskDraft } from './AssistantTaskDraft'
import { AssistantImageSeriesReview } from './AssistantImageSeriesReview'
import { AssistantContentPackageReview } from './AssistantContentPackageReview'
import { AssistantImageReview } from './AssistantImageReview'
import {AssistantPackageCycle} from './AssistantPackageCycle'
import { AssistantTurnTimeline } from './AssistantTurnTimeline'
import { buildTurnTimelineModel } from './assistantTurnTimelineModel'

const operationLabels: Record<string, string> = {
  'workspace.list': 'List files',
  'workspace.search': 'Find files',
  'workspace.read_text': 'Read file',
  'workspace.create_directory': 'Create folder',
  'workspace.write_text': 'Save file',
  'workspace.patch_text': 'Edit file',
  'workspace.edit_canvas_text': 'Edit linked text',
  'workspace.edit_canvas_image': 'Edit linked image',
  'workspace.edit_image_series': 'Edit image series',
  'workspace.prepare_content_package': 'Plan content package',
  'workspace.stage_content_package': 'Prepare package files',
  'workspace.stage_image_edit': 'Save image preview',
  'workspace.inspect_path': 'Inspect file or folder',
  'workspace.move_path': 'Rename or move path',
  'workspace.delete_path': 'Delete path',
  'workspace.list_board': 'Review canvas board',
  'workspace.list_models': 'Check studio models',
  'workspace.list_macros': 'Check saved macros',
  'workspace.list_checks': 'Find project checks',
  'workspace.run_check': 'Run project check',
  'workspace.project_context': 'Read project context',
  'workspace.update_plan': 'Update task plan',
  'workspace.import_canvas': 'Copy canvas inputs',
  'workspace.stage_files': 'Prepare command files',
  'workspace.run_command': 'Run isolated command',
  'workspace.read_output': 'Read command output',
  'workspace.publish_output': 'Save output file',
  'artifact.publish': 'Register canvas artifact',
  'canvas.create_results': 'Place results on canvas',
}

export function AssistantFileActivity({
  message,
  projectId,
  conversationId,
  onRevealCanvasItems,
  onRunPlan,
  onRevisePlan,
}: {
  message: PromptChatMessage
  projectId?: string
  conversationId?: string
  onRevealCanvasItems?(ids: string[]): void
  onRunPlan?(): void
  onRevisePlan?(): void
}) {
  const t = useT()
  const [error, setError] = useState('')
  const [taskChangesRevision, setTaskChangesRevision] = useState(0)
  const checksInMessage = hasProjectChecks(message)
  const task = useAssistantWorkspaceTask({
    projectId,
    conversationId,
    messageId: message.id,
    taskId: message.agentTaskId,
    initialTask: message.workspaceTask,
  })
  if (!message.workspaceAgent && !message.agentTaskId && !checksInMessage) return null
  const operations = message.workspaceOperations ?? []
  const taskTerminal = isWorkspaceTaskTerminal(task.task?.state)
  const messageActive = message.status === 'submitting' || message.status === 'queued' || message.status === 'running'
  const taskChangeOperations = operations.filter(isTaskChangeOperation)
  const showTimeline = Boolean(task.task?.activities?.length || task.task?.commentary)
  const timelineModel = showTimeline
    ? buildTurnTimelineModel({ task: task.task, message })
    : null
  // A durable task can reach a terminal state just before the chat envelope is
  // refreshed. Let the existing stage2 change review become usable as soon as
  // the task view says it is safe, without changing the persisted message.
  const reviewMessage = task.task && !taskTerminal
    ? { ...message, status: 'running' as const }
    : taskTerminal && message.status !== 'done' && message.status !== 'error' && message.status !== 'cancelled'
      ? { ...message, status: task.task?.state === 'succeeded' || task.task?.state === 'completed' || task.task?.state === 'done' ? 'done' as const : 'error' as const }
      : message
  const reviewableOperations = !task.task?.draft && !task.task?.canvasItemIds?.length
    ? operations.filter(operation => isReviewableFileOperation(reviewMessage, operation, projectId, conversationId))
    : []
  const operationErrors = operations.filter(operation => operation.error)
  const taskControlsPrimary = Boolean(
    message.agentTaskId
      && conversationId
      && (!taskTerminal || task.task?.error || task.statusError || task.controlError),
  )
  const hasTechnicalDetails = Boolean(
    operations.length
      || message.agentTaskId
      || projectId
      || task.task?.contentPackage
      || task.task?.commandsEnabled
      || checksInMessage,
  )
  const operationLabel = (operation: (typeof operations)[number]) => t(
    task.task?.materialRevision && operation.tool === 'workspace.edit_image_series'
      ? 'Revise series material'
      : task.task?.draft && operation.tool === 'canvas.create_results'
        ? 'Propose canvas results'
        : operationLabels[operation.tool] ?? operation.tool,
  )

  const taskControls = message.agentTaskId && conversationId ? <AssistantWorkspaceTaskControls
    task={task.task}
    statusError={task.statusError}
    controlError={task.controlError}
    busy={task.busy}
    enabled={task.enabled}
    onAction={task.control}
    onExtendBudget={task.extendBudget}
    onRunPlan={onRunPlan}
    onRevisePlan={onRevisePlan}
  /> : null

  return <div className="assistant-file-work">
    <div className="assistant-file-primary">
      {message.progressText && (messageActive || Boolean(task.task && !taskTerminal)) && <p role="status">{t(message.progressText)}</p>}
      {timelineModel && <AssistantTurnTimeline model={timelineModel} />}
      {message.agentTaskId&&projectId&&conversationId&&<AssistantPackageCycle projectId={projectId} conversationId={conversationId} messageId={message.id} onChange={()=>setTaskChangesRevision(value=>value+1)}/>}
      {taskControlsPrimary && taskControls}
      {task.task?.contentPackageReview && <AssistantContentPackageReview projectId={projectId} conversationId={conversationId} messageId={message.id} taskId={task.task.taskId} review={task.task.contentPackageReview} />}
      {task.task?.imageSeriesReview && <AssistantImageSeriesReview projectId={projectId} conversationId={conversationId} messageId={message.id} taskId={task.task.taskId} review={task.task.imageSeriesReview} />}
      {task.task?.imageReview && <AssistantImageReview projectId={projectId} conversationId={conversationId} messageId={message.id} taskId={task.task.taskId} review={task.task.imageReview} />}
      {!task.task?.draft && Boolean(task.task?.canvasItemIds?.length) && onRevealCanvasItems && <button type="button" className="ui-btn quiet" onClick={() => onRevealCanvasItems(task.task!.canvasItemIds!)}>{t('Show results on canvas')}</button>}
      {task.task?.draft && projectId && conversationId && <AssistantTaskDraft refreshToken={taskChangesRevision} projectId={projectId} conversationId={conversationId} messageId={message.id} task={task.task} operations={operations} onRevealCanvasItems={onRevealCanvasItems} onMutationComplete={() => setTaskChangesRevision(value => value + 1)} />}
      {task.task && !task.task.draft && projectId && conversationId && taskTerminal && (taskChangeOperations.length > 0 || Boolean(task.task.canvasItemIds?.length)) && <AssistantTaskChanges
        projectId={projectId}
        conversationId={conversationId}
        messageId={message.id}
        task={task.task}
        operations={taskChangeOperations}
        onMutationComplete={() => setTaskChangesRevision(current => current + 1)}
      />}
      {reviewableOperations.map(operation => <AssistantFileChangeReview
        key={`${operation.operationId}-${taskChangesRevision}`}
        projectId={projectId!}
        conversationId={conversationId!}
        messageId={message.id}
        operation={operation}
      />)}
      {operationErrors.length > 0 && <ul className="assistant-file-activity-errors">
        {operationErrors.map(operation => <li key={`${operation.operationId}-error`} role="alert">
          <span>{operationLabel(operation)}</span>: {operation.error}
        </li>)}
      </ul>}
      {error && <p role="alert">{error}</p>}
    </div>
    {hasTechnicalDetails && <details
      className="assistant-file-activity"
    >
      <summary>{t('File activity')}{operations.length ? ` · ${operations.length}` : ''}</summary>
      {task.task?.commandsEnabled && projectId && conversationId && <AssistantWorkspaceCommands key={`commands-${taskChangesRevision}`} projectId={projectId} conversationId={conversationId} messageId={message.id} active={!taskTerminal} />}
      {!taskControlsPrimary && taskControls}
      {checksInMessage && <AssistantProjectChecks
        key={`checks-${taskChangesRevision}`}
        message={message}
        projectId={projectId}
        conversationId={conversationId}
        taskState={task.task?.state}
      />}
      {task.task?.contentPackage && <p>{t('Content package')}: <code>{task.task.contentPackage.directory}</code> · ZIP: <code>{task.task.contentPackage.archivePath}</code></p>}
      {operations.length > 0 && <ol>
        {operations.map(operation => <li key={operation.operationId}>
          <span>{operationLabel(operation)}</span>
          {operation.path && <code>{operation.path}</code>}
          {operation.targetPath && <code>→ {operation.targetPath}</code>}
          <span>{t(operation.status === 'done' ? 'Done' : operation.status === 'error' ? 'Failed' : 'In progress')}</span>
        </li>)}
      </ol>}
      {message.agentTaskId && <p className="assistant-file-task-id">{t('Task {0}', { 0: message.agentTaskId })}</p>}
      {projectId && <button type="button" className="ui-btn quiet" onClick={() => {
        setError('')
        void workspaceFolder.reveal(projectId).catch(reason => setError(reason instanceof Error ? reason.message : t('Could not open project folder')))
      }}>{t('Open project folder')}</button>}
    </details>}
  </div>
}
