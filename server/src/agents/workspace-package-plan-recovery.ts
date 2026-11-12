import type {AgentTaskRecord} from './types.js'
import {hash} from './host-shared.js'

/** Retry only a side-effect-free old colour validation, with its exact saved intent. */
export function recoverablePackageColourPlan(task:AgentTaskRecord){
  if(task.state!=='failed'||task.input.workspaceStage19!==true||task.packageId!=='canai.workspace-assistant'||task.installationId||task.taskType!=='workspace-chat'||task.projectRef.source!=='local'||!task.workspaceBinding||task.workspaceDraft?.status!=='working'||task.workspaceDraft.contentPackage||task.workspaceDraft.application||task.workspaceCanvasChanges?.length||task.generationOperations?.length||!task.checkpointFile||!task.llmOperations?.length||task.llmOperations.some(op=>op.status!=='succeeded'))return undefined
  const message='Use a short caption, contain/cover, an admitted crop position and a six-digit colour'
  if(task.error?.code!=='WORKSPACE_ASSISTANT_FAILED'||task.error.message!==message)return undefined
  const state=task.checkpoint?.state as {pendingToolPlan?:Array<{operationId?:string;tool?:string;args?:Record<string,unknown>}>;confirmedResults?:unknown[]}|undefined,plan=state?.pendingToolPlan
  if(plan?.length!==1||state?.confirmedResults?.length)return undefined
  const call=plan[0]!,args=call.args,targets=(task.input.workspaceContentPackage as {edit?:{targets?:Array<{imageItemId:string;format:string}>}})?.edit?.targets
  if(call.tool!=='workspace.prepare_content_package'||!call.operationId||!args||Object.keys(args).some(k=>k!=='edits')||!Array.isArray(args.edits)||!targets||args.edits.length!==targets.length)return undefined
  const edits=args.edits as Record<string,unknown>[]
  if(!edits.some(e=>typeof e.background==='string'&&/^[a-f0-9]{6}$/iu.test(e.background))||!edits.every((e,i)=>e&&Object.keys(e).every(k=>['itemId','format','caption','fit','position','background'].includes(k))&&e.itemId===targets[i]!.imageItemId&&e.format===targets[i]!.format&&(e.caption===undefined||typeof e.caption==='string'&&Boolean(e.caption.trim())&&e.caption.length<=1200)&&(e.fit===undefined||['contain','cover'].includes(String(e.fit)))&&(e.position===undefined||['centre','north','south','east','west'].includes(String(e.position)))&&typeof e.background==='string'&&/^#?[a-f0-9]{6}$/iu.test(e.background)))return undefined
  const receipt=[...task.receipts].reverse().find(r=>r.operationId===call.operationId),intent=task.operationIntents[call.operationId]
  if(receipt?.status!=='failed'||receipt.tool!==call.tool||receipt.error?.message!==message||intent?.tool!==call.tool||receipt.argumentsHash!==intent.argumentsHash||intent.argumentsHash!==hash({tool:call.tool,arguments:args}))return undefined
  return receipt
}
