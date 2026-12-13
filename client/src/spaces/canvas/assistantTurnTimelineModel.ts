import type { WorkspaceChatTaskView, WorkspaceTaskActivityItem } from '../../../../packages/workspace-tasks/contract'
import type { PromptChatMessage } from './promptChatTypes'

export interface TimelineStep {
  id: string
  kind: WorkspaceTaskActivityItem['kind']
  label: string
  detail?: string
  status: 'running' | 'done' | 'error'
}

export interface TurnTimelineModel {
  steps: TimelineStep[]
  stepCount: number
  isRunning: boolean
  commentary: string | null
  elapsedMs: number
  elapsedLabel: string
  draftModeLabel: 'Private draft' | 'Local copy' | null
}

export function studioToolLabel(tool: string): string {
  switch (tool) {
    case 'workspace.project_context': return 'Loaded folder context'
    case 'workspace.list': return 'Listed folder'
    case 'workspace.search': return 'Searched materials'
    case 'workspace.read_text': return 'Read file'
    case 'workspace.inspect_path': return 'Inspected path'
    case 'workspace.capture_image': return 'Viewed folder image'
    case 'workspace.list_board': return 'Reviewed canvas board'
    case 'workspace.list_models': return 'Checked studio models'
    case 'workspace.update_plan': return 'Updated plan'
    case 'workspace.write_text':
    case 'workspace.patch_text': return 'Updated file'
    case 'workspace.create_directory': return 'Created folder'
    case 'workspace.move_path': return 'Moved file'
    case 'workspace.delete_path': return 'Removed file'
    case 'workspace.edit_canvas_text': return 'Edited linked board card'
    case 'workspace.edit_canvas_image': return 'Edited linked board image'
    case 'workspace.edit_image_series': return 'Edited image series'
    case 'workspace.prepare_content_package': return 'Prepared content package'
    case 'workspace.import_canvas':
    case 'canvas.read_selected': return 'Read canvas selection'
    case 'canvas.create_results': return 'Staged canvas results'
    case 'workspace.list_checks':
    case 'workspace.run_check': return 'Verified studio files'
    case 'workspace.run_command':
    case 'workspace.read_output': return 'Ran isolated helper'
    case 'artifact.publish': return 'Prepared artifact'
    default: return tool
  }
}

export function draftModeLabelFor(task?: WorkspaceChatTaskView | null): 'Private draft' | 'Local copy' | null {
  if (!task?.draft) return null
  return task.draft.mode === 'git-worktree' ? 'Private draft' : 'Local copy'
}

export function formatElapsedDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const totalSeconds = Math.max(1, Math.round(ms / 1_000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

export function buildTurnTimelineModel(input: {
  task?: WorkspaceChatTaskView | null
  message?: PromptChatMessage | null
  now?: number
}): TurnTimelineModel {
  const { task, message, now = Date.now() } = input
  const rawActivities = task?.activities ?? []
  const steps: TimelineStep[] = rawActivities.length > 0
    ? rawActivities.map((item) => ({
        id: item.id,
        kind: item.kind,
        label: item.label,
        ...(item.detail ? { detail: item.detail } : {}),
        status: item.status,
      }))
    : (message?.workspaceOperations ?? []).map((op) => ({
        id: op.operationId,
        kind: op.tool.includes('board') || op.tool.includes('canvas') ? 'canvas' : op.tool.includes('write') || op.tool.includes('patch') || op.tool.includes('edit') ? 'edit' : 'read',
        label: studioToolLabel(op.tool),
        ...(op.error ? { detail: op.error } : op.targetPath || op.path ? { detail: op.targetPath ?? op.path } : {}),
        status: op.status === 'started' ? 'running' : op.status === 'error' ? 'error' : 'done',
      }))

  const terminal = Boolean(task && ['succeeded', 'failed', 'cancelled'].includes(task.state))
    || Boolean(message && (message.status === 'done' || message.status === 'error' || message.status === 'cancelled'))
  const isRunning = !terminal && (
    task?.state === 'queued'
    || task?.state === 'starting'
    || task?.state === 'running'
    || message?.status === 'queued'
    || message?.status === 'running'
    || message?.status === 'submitting'
  )
  const startedAt = task?.startedAt ?? message?.createdAt ?? 0
  const finishedAt = task?.finishedAt ?? message?.completedAt ?? (terminal ? startedAt : now)
  const elapsedMs = startedAt > 0 && finishedAt >= startedAt ? finishedAt - startedAt : 0

  return {
    steps,
    stepCount: Math.max(steps.length, task?.completedOperations ?? 0),
    isRunning,
    commentary: task?.commentary ?? null,
    elapsedMs,
    elapsedLabel: formatElapsedDuration(elapsedMs),
    draftModeLabel: draftModeLabelFor(task),
  }
}
