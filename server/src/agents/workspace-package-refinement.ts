import type {AgentHost} from './host.js'
import type {WorkspaceDraftEngine} from '../workspace-drafts/engine.js'
import type {WorkspaceAgentQuoteRequest} from './workspace-chat.js'
import type {ContentPackageQuote} from '../../../packages/workspace-changes/contentPackage.js'
import {AgentHostError} from './host-shared.js'
import {readBlob} from '../workspace-drafts/snapshot.js'
import {selectionRows} from '../workspace-drafts/package-selection-model.js'

export async function resolvePackageRefinement(host:AgentHost,drafts:WorkspaceDraftEngine,request:WorkspaceAgentQuoteRequest):Promise<{quote:ContentPackageQuote;attachments:unknown[]}|undefined>{
  const ref=request.packageRefinement
  if(ref===undefined)return undefined
  if(!ref||typeof ref!=='object'||Object.keys(ref).some(k=>!['taskId','itemId','revision'].includes(k))||!['taskId','itemId'].every(k=>typeof ref[k as 'taskId'|'itemId']==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/u.test(ref[k as 'taskId'|'itemId']))||!Number.isSafeInteger(ref.revision)||ref.revision<1||request.attachments.length)throw new AgentHostError('WORKSPACE_PACKAGE_REFINEMENT','Choose one material from its saved draft',409)
  const parent=await host.get(ref.taskId)
  if(!parent||parent.projectRef.source!=='local'||parent.projectRef.id!==request.projectId||parent.input.conversationId!==request.conversationId||parent.input.workspaceStage19!==true||parent.state!=='succeeded'||parent.workspaceDraft?.status==='applied'||parent.workspaceDraft?.status==='discarded'||parent.workspaceDraft?.application)throw new AgentHostError('WORKSPACE_PACKAGE_REFINEMENT','This package draft is unavailable or already closed',409)
  const view=await drafts.packageSelections.reviewDraft(parent),plan=parent.workspaceDraft!.contentPackage!,state=(await drafts.get(parent.taskId)).workspaceDraft!.contentPackage!.selection!,group=state.groups.find(g=>g.itemId===ref.itemId)
  if(!view.packageSelection?.canSelect||state.revision!==ref.revision||!group)throw new AgentHostError('WORKSPACE_PACKAGE_REFINEMENT','The material or draft changed; refresh its review before requesting a revision',409)
  const pin=(parent.input.workspaceContentPackage as unknown as ContentPackageQuote).edit!,targets=pin.targets!.filter(t=>t.materialIndex===group.materialIndex)
  const board=(await drafts.boards.load(request.projectId))!.snapshot as {items:Record<string,unknown>[]}
  const attachments=[...new Set(targets.flatMap(t=>[t.imageItemId,t.captionItemId]))].map(id=>{const card=board.items.find(i=>i.id===id)!;return {kind:card.kind==='image'?'image':'text',shapeId:id,label:String(card.name??''),...(card.kind==='image'?{src:card.src}:{text:card.text})}})
  const manifest=JSON.parse((await readBlob(drafts.owner(parent),state.preparedFiles[plan.directory+'/manifest.json']!)).toString())
  return {quote:{version:1,imageCalls:0,formats:[...new Set(targets.map(t=>t.format))],items:targets.map(t=>({itemId:t.imageItemId,captionId:t.captionItemId})),edit:{...pin,...targets[0]!,targets:targets.length>1?targets:undefined,refinement:{...ref,previous:selectionRows(state,[group.materialIndex]).map(row=>({itemId:row.itemId,snapshot:structuredClone(row.after)})),proposal:targets.map(t=>({caption:manifest.items[t.materialIndex].caption,variant:manifest.items[t.materialIndex].variants?.[t.format]??{format:t.format,fit:plan.fit,position:'centre',background:plan.background}}))}}},attachments}
}
