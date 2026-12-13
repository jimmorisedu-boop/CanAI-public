import type { CatalogModel } from '../../types'
import type { PromptChatMessage } from './promptChatTypes'
import { assistantActionChoices } from './assistantActionModel'
import { estimateGenerationCost } from './generationEstimate'
import type { GenerationTask } from './generationRegistry'

export interface PlanCostRow {
  title: string
  mediaKind: 'image' | 'video'
  modelName: string
  usd: number | null
}

export interface MessagePlanCostSummary {
  itemCount: number
  knownCount: number
  totalUsd: number | null
  rows: PlanCostRow[]
}

export function estimateMessagePlanCost(
  message: Pick<PromptChatMessage, 'actions' | 'prompts' | 'generationTarget'>,
  models: readonly CatalogModel[],
): MessagePlanCostSummary {
  const rows: PlanCostRow[] = []
  const actions = (message.actions ?? []).filter((action) => action.kind === 'prepare-generation')

  for (const action of actions) {
    const choices = assistantActionChoices(action, models, message.generationTarget)
    const picked = choices.find((choice) => choice.preferred && choice.target) ?? choices.find((choice) => choice.target)
    if (!picked?.target) {
      rows.push({
        title: action.title,
        mediaKind: action.mediaKind,
        modelName: action.modelId ?? '—',
        usd: null,
      })
      continue
    }
    const usd = estimateGenerationCost(picked.model, picked.target.params, 1, action.references.length)
    rows.push({
      title: action.title,
      mediaKind: action.mediaKind,
      modelName: picked.model.name,
      usd,
    })
  }

  if (rows.length === 0 && (message.prompts?.length ?? 0) > 0) {
    const target = message.generationTarget
    const model = target
      ? models.find((item) => item.id === target.modelId)
      : models.find((item) => item.kind === 'image' && item.lifecycle !== 'archived' && item.lifecycle !== 'disabled')
    const mediaKind: 'image' | 'video' = target?.kind === 'video' || model?.kind === 'video' ? 'video' : 'image'
    const params = target?.params ?? {}
    for (const prompt of message.prompts ?? []) {
      const usd = model ? estimateGenerationCost(model, params, 1, 0) : null
      rows.push({
        title: prompt.title,
        mediaKind,
        modelName: model?.name ?? (target?.modelId ?? 'Auto'),
        usd,
      })
    }
  }

  return summarizePlanRows(rows)
}

function summarizePlanRows(rows: PlanCostRow[]): MessagePlanCostSummary {
  const known = rows.filter((row) => typeof row.usd === 'number' && Number.isFinite(row.usd))
  const totalUsd = known.length > 0
    ? Math.round(known.reduce((sum, row) => sum + (row.usd ?? 0), 0) * 1_000_000) / 1_000_000
    : null
  return {
    itemCount: rows.length,
    knownCount: known.length,
    totalUsd,
    rows,
  }
}

/** Recompute plan summary totals when individual cards switch models or parameters. */
export function applyPlanCardEstimates(
  summary: MessagePlanCostSummary,
  overrides: Readonly<Record<number, number | null>>,
): MessagePlanCostSummary {
  const rows = summary.rows.map((row, index) => (
    Object.prototype.hasOwnProperty.call(overrides, index)
      ? { ...row, usd: overrides[index] ?? null }
      : row
  ))
  return summarizePlanRows(rows)
}

export interface BoardJobsSummary {
  total: number
  active: number
  done: number
  failed: number
  activeJobIds: string[]
  doneJobIds: string[]
  failedJobIds: string[]
  donePlaceholderIds: string[]
}

export function summarizeBoardGenerationTasks(
  tasks: readonly GenerationTask[],
  projectId: string,
): BoardJobsSummary {
  const activeJobIds: string[] = []
  const doneJobIds: string[] = []
  const failedJobIds: string[] = []
  const donePlaceholderIds: string[] = []

  for (const task of tasks) {
    if (task.target.kind !== 'canvas' || task.target.projectId !== projectId) continue
    if (task.state === 'queued' || task.state === 'running' || task.state === 'cancelling') {
      activeJobIds.push(task.jobId)
    } else if (task.state === 'done') {
      doneJobIds.push(task.jobId)
      if (task.target.placeholderId) donePlaceholderIds.push(task.target.placeholderId)
    } else if (task.state === 'error') {
      failedJobIds.push(task.jobId)
    }
  }

  return {
    total: activeJobIds.length + doneJobIds.length + failedJobIds.length,
    active: activeJobIds.length,
    done: doneJobIds.length,
    failed: failedJobIds.length,
    activeJobIds,
    doneJobIds,
    failedJobIds,
    donePlaceholderIds,
  }
}
