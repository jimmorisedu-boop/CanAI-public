import { sameGenerationTarget } from '../../../packages/assistant-generation/contract'
import { parseWorkspaceScenarioGeneration } from '../../../packages/prompt-chat/scenarioGeneration'
import type { CatalogModel } from '../types'
import type { SelectionRef } from '../spaces/canvas/konva/selection'
import type { CanvasItem } from '../spaces/canvas/konva/types'
import { planTabletGenerationLaunch, type TabletLaunchInput } from './useTabletGeneration'

/** Prepare every scene before asking permission or starting any media job. */
export function planTabletScenarioGeneration(input: {
  scenarioGeneration: unknown
  refs: SelectionRef[]
  models: CatalogModel[]
  itemById(id: string): CanvasItem | undefined
}): { requests: TabletLaunchInput[]; costs: number[]; totalCost: number; modelName: string } {
  const scenario = parseWorkspaceScenarioGeneration(input.scenarioGeneration)
  if (!scenario) throw new Error('The scenario generation request is unavailable. Ask Assistant to review it again.')
  const target = scenario.generationTarget
  const model = input.models.find(row => row.id === target.modelId && row.kind === target.kind && (!row.lifecycle || row.lifecycle === 'active'))
  if (!model) throw new Error('The prepared model is unavailable. Ask Assistant to review the prompt for another model.')
  const requests = scenario.prompts.map(row => ({
    kind: target.kind, prompt: row.prompt, refs: structuredClone(input.refs), count: 1,
    params: structuredClone(target.params), batchMode: 'together' as const, mediaTransferConsent: true,
    selectModel: () => ({ model, error: null }),
  }))
  let totalCost = 0
  const costs: number[] = []
  for (const request of requests) {
    const plan = planTabletGenerationLaunch({ ...request, itemById: input.itemById })
    if (plan.admission.error) throw new Error(plan.admission.error)
    if (!plan.requests.length || plan.totalCost === null) throw new Error('The generation price is unavailable. Try again after the model catalog loads.')
    if (plan.requests.some(row => !sameGenerationTarget(target, { kind: request.kind, modelId: row.plan.model?.id ?? '', params: row.plan.params }))) {
      throw new Error('The model or settings changed. Ask Assistant to review this prompt again, or use Use prompt to restore its setup.')
    }
    totalCost += plan.totalCost
    costs.push(plan.totalCost)
  }
  return { requests, costs, totalCost, modelName: model.name }
}

export async function runTabletScenarioGeneration(
  plan: ReturnType<typeof planTabletScenarioGeneration>,
  approve: (totalCost: number, count: number, modelName: string) => Promise<boolean>,
  launch: (request: TabletLaunchInput) => Promise<boolean>,
  completed = new Set<number>(),
): Promise<boolean> {
  const remaining = plan.requests.map((request, index) => ({ request, index })).filter(row => !completed.has(row.index))
  if (!remaining.length) return true
  if (!await approve(remaining.reduce((sum, row) => sum + plan.costs[row.index], 0), remaining.length, plan.modelName)) return false
  for (const { request, index } of remaining) {
    if (!await launch(request)) return false
    completed.add(index)
  }
  return true
}
