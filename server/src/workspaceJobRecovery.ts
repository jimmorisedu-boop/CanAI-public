import type { Job } from './jobs.js'
import type { AgentTaskRecord } from './agents/types.js'

/** Reopen only the delivery wrapper of a recovered Host task, retaining both IDs. */
export async function recoverWorkspaceChatJobs(store:{all():Job[];persistNow():Promise<void>},host:{get(id:string):Promise<AgentTaskRecord|null>},taskId?:string):Promise<Job[]> {
  const restored:Job[]=[]
  for(const job of store.all()){
    const id=job.workspaceAgentTaskId??(job.target?.kind==='prompt-chat'?job.target.workspaceAgentTaskId:undefined)
    if(!id||taskId&&id!==taskId||job.status!=='error'||job.cancelled||job.recoveryNeedsReview||job.target?.kind!=='prompt-chat')continue
    const task=await host.get(id)
    if(!task||!taskId&&task.input.workspaceStage15!==true&&task.input.workspaceStage16!==true||task.packageId!=='canai.workspace-assistant'||task.installationId||task.projectRef.source!=='local'||['succeeded','failed','cancelled'].includes(task.state)||task.projectRef.id!==job.target.projectId||task.input.conversationId!==job.target.conversationId||task.input.responseMessageId!==job.target.responseMessageId)continue
    job.status='queued';job.error=undefined;job.deliveredAt=undefined;job.finishedAt=undefined;job.result=undefined
    restored.push(job)
  }
  if(restored.length)await store.persistNow()
  return restored
}
