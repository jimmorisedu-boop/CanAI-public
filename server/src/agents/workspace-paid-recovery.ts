import type { AgentTaskRecord } from './types.js'

/** Old bundled children exhausted receipt reconciliation by reporting a generic failure.
 * Only a matching durable LLM checkpoint may turn that specific failure into Pause. */
export function canRecoverWorkspaceLlm(task:AgentTaskRecord,error:unknown=task.error):boolean {
  const failure=error as {code?:unknown;message?:unknown}|undefined
  if(task.packageId!=='canai.workspace-assistant'||task.taskType!=='workspace-chat'||task.installationId||task.projectRef.source!=='local'||!task.workspaceBinding||failure?.code!=='WORKSPACE_ASSISTANT_FAILED'||failure.message!=='Tool llm.request did not reconcile after retries')return false
  const state=task.checkpoint?.state as {inFlightLlm?:{operationId?:unknown}}|undefined
  return Boolean(task.checkpointFile&&state?.inFlightLlm?.operationId&&task.llmOperations?.some(op=>op.operationId===state.inFlightLlm!.operationId&&op.providerRequestId&&op.modelSnapshot&&op.status==='uncertain'))
}
