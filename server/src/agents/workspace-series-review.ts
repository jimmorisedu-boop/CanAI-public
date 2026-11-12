import type { AgentGenerationReviewSpec, AgentReviewPayload } from '../../../packages/agent-protocol/index.js'
import type { AgentTaskRecord } from './types.js'
import type { WorkspaceImageSeriesQuote } from '../../../packages/workspace-changes/image.js'
import { reviewFor, specMatches } from './generation-broker-helpers.js'
import { AgentToolError } from './tool-shared.js'

export function validateSeriesReview(task:AgentTaskRecord,payload:AgentReviewPayload,compute:(args:unknown)=>AgentGenerationReviewSpec){
  const specs=payload.generationSpecs,quote=task.input.workspaceImageSeries as unknown as WorkspaceImageSeriesQuote
  if(task.input.workspaceStage15===true?specs?.length!==1||!quote?.materialRevision:!specs||specs.length<2||Boolean(quote?.materialRevision))throw new AgentToolError('GENERATION_SPEC_INVALID','Approve exactly the admitted material or complete series')
  if(task.packageId!=='canai.workspace-assistant'||task.taskType!=='workspace-chat'||task.projectRef.source!=='local'||task.installationId||task.input.workspaceStage14!==true||payload.stageId!=='workspace-image-series'||payload.generationSpec||!specs||specs.length!==quote?.items.length||!task.workspaceDraft?.imageSeries)throw new AgentToolError('GENERATION_SPEC_INVALID','Only a prepared workspace image series can request batch approval')
  const matched=new Set<string>()
  for(const spec of specs){
    const input=task.inputs.find(row=>row.kind==='image'&&spec.refs.length===1&&spec.refs[0]!.artifactId===row.artifactId)
    const plan=Object.values(task.workspaceDraft.imageEdits??{}).find(row=>row.itemId===input?.itemId)
    if(!input||!plan||matched.has(input.itemId)||plan.prompt!==spec.prompt||!specMatches(spec,compute({kind:spec.kind,modelId:spec.modelId,prompt:spec.prompt,params:spec.params,refs:spec.refs})))throw new AgentToolError('GENERATION_SPEC_INVALID','Series approval must show each prepared source and exact Host-calculated specification')
    matched.add(input.itemId)
  }
  if(specs.reduce((sum,row)=>sum+Number(row.estimateMicros),0)>quote.estimateMicros)throw new AgentToolError('GENERATION_COST_INVALID','The series exceeds the admitted price')
}

export function generationReviewBinding(task:AgentTaskRecord,spec:AgentGenerationReviewSpec){
  if(task.input.workspaceStage14===true){
    const consumed=new Set(task.generationOperations?.map(row=>row.reviewKey))
    for(const review of task.reviews){
      if(review.status!=='approved'||review.stageId!=='workspace-image-series')continue
      const index=review.generationSpecs?.findIndex(row=>specMatches(row,spec))??-1
      const key=`${review.reviewId}:${review.revision}:${index}`
      if(index>=0&&!consumed.has(key))return {review,key}
    }
    throw new AgentToolError('GENERATION_REVIEW_REQUIRED','This series item has no unused exact approval')
  }
  const review=reviewFor(task,spec)
  return {review,key:`${review.reviewId}:${review.revision}`}
}
