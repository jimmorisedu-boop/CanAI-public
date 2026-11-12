import type { AgentHost } from './host.js'
import type { WorkspaceDraftEngine } from '../workspace-drafts/engine.js'
import type { WorkspaceAgentQuoteRequest } from './workspace-chat.js'
import type { ContentPackageEditTarget, ContentPackageQuote } from '../../../packages/workspace-changes/contentPackage.js'
import { packageRevisionSelections } from './workspace-package-targets.js'
import { packageVersion, assertPackageVersion } from '../workspace-drafts/package-version.js'
import { AgentHostError } from './host-shared.js'

export async function resolvePackageRevision(host:AgentHost,drafts:WorkspaceDraftEngine,request:WorkspaceAgentQuoteRequest):Promise<{quote:ContentPackageQuote;attachments:unknown[]}|undefined>{
  if(!/(?:пакет|package)/iu.test(request.text)||!/(?:измени|поменяй|доработ|поправ|исправ|обнов|кадрир|revise|edit|change|update|reframe)/iu.test(request.text))return undefined
  if(/нов\p{L}*\s+пакет|\bnew\s+(?:content\s+)?package\b/iu.test(request.text))return undefined
  const tasks=(await host.list()).filter(t=>t.packageId==='canai.workspace-assistant'&&!t.installationId&&t.taskType==='workspace-chat'&&t.projectRef.source==='local'&&t.projectRef.id===request.projectId&&t.input.conversationId===request.conversationId&&t.workspaceDraft?.status==='applied'&&t.workspaceDraft.contentPackage?.status==='ready').sort((a,b)=>b.createdAt-a.createdAt)
  const refs=request.attachments as Array<{kind:string;shapeId:string}>
  if(refs.some(r=>!['image','text'].includes(r?.kind))||refs.length>18||new Set(refs.map(r=>r.shapeId)).size!==refs.length)throw new AgentHostError('WORKSPACE_PACKAGE_TARGET','Attach distinct package variants and their optional captions',409)
  const base=tasks.find(t=>!t.workspaceDraft!.contentPackage!.edit&&(!refs.length||refs.every(ref=>t.workspaceCanvasChanges?.some(row=>row.itemId===ref.shapeId))))
  if(!base)throw new AgentHostError('WORKSPACE_PACKAGE_SOURCE','Apply a content package in this chat before revising it',409)
  const plan=base.workspaceDraft!.contentPackage!,{selections,formats:sharedFormats,excluded}=packageRevisionSelections(request.text),images=refs.filter(r=>r.kind==='image'),targets:ContentPackageEditTarget[]=[]
  const available=plan.items.flatMap((item,materialIndex)=>plan.formats.map((format,index)=>({materialIndex,format:format.id,imageItemId:base.workspaceCanvasChanges?.find(r=>r.linkedFile?.path===item.paths[index])?.itemId,captionItemId:base.workspaceCanvasChanges?.find(r=>r.linkedFile?.path===item.paths.at(-1))?.itemId})))
  if(images.length){
    for(const ref of images){const target=available.find(t=>t.imageItemId===ref.shapeId);if(!target?.imageItemId||!target.captionItemId||selections.length&&!selections.some(s=>s.materialIndex===target.materialIndex&&(!s.formats.length||s.formats.includes(target.format))))throw new AgentHostError('WORKSPACE_PACKAGE_TARGET','The attachments must match the requested package materials and formats',409);targets.push(target as ContentPackageEditTarget)}
    if(selections.some(s=>!targets.some(t=>s.materialIndex===t.materialIndex&&(!s.formats.length||s.formats.every(f=>targets.some(v=>v.materialIndex===s.materialIndex&&v.format===f))))))throw new AgentHostError('WORKSPACE_PACKAGE_TARGET','Attach every requested package variant, or remove attachments and name all targets',409)
  }else{
    for(const selection of selections){if(!selection.formats.length)throw new AgentHostError('WORKSPACE_PACKAGE_TARGET','Choose an exact package format: 1:1 or 9:16',409);for(const format of selection.formats){const target=available.find(t=>t.materialIndex===selection.materialIndex&&t.format===format);if(!target?.imageItemId||!target.captionItemId)throw new AgentHostError('WORKSPACE_PACKAGE_TARGET','The requested package material or format is unavailable',409);if(!targets.some(t=>t.imageItemId===target.imageItemId))targets.push(target as ContentPackageEditTarget)}}
  }
  targets.sort((a,b)=>a.materialIndex-b.materialIndex||a.format.localeCompare(b.format))
  if(targets.some(t=>excluded.some(e=>(e.materialIndex<0||e.materialIndex===t.materialIndex)&&(!e.formats.length||e.formats.includes(t.format)))||!selections.length&&sharedFormats.length&&!sharedFormats.includes(t.format)))throw new AgentHostError('WORKSPACE_PACKAGE_TARGET','A requested variant conflicts with the materials or formats you asked to preserve',409)
  if(!targets.length||targets.length>12||refs.some(ref=>!targets.some(t=>[t.imageItemId,t.captionItemId].includes(ref.shapeId))))throw new AgentHostError('WORKSPACE_PACKAGE_TARGET','Name the exact package materials and formats, or attach their current image variants',409)
  const candidates=tasks.filter(t=>t.taskId===base.taskId||t.workspaceDraft!.contentPackage!.edit?.baseTaskId===base.taskId)
  let selected:typeof base|undefined,lastError:unknown
  for(const candidate of candidates){try{await assertPackageVersion(drafts,base,packageVersion(candidate));selected=candidate;break}catch(error){lastError=error}}
  if(!selected)throw lastError??new AgentHostError('WORKSPACE_PACKAGE_CHANGED','Review manual package changes before revising',409)
  const board=(await drafts.boards.load(request.projectId))!.snapshot as {items:Record<string,unknown>[]}
  const attachments=[...new Set(targets.flatMap(t=>[t.imageItemId,t.captionItemId]))].map(id=>{const current=board.items.find(item=>item.id===id)!,image=current.kind==='image';return refs.find(ref=>ref.shapeId===id)??{kind:image?'image':'text',shapeId:id,label:String(current.name??''),...(image?{src:current.src}:{text:current.text})}})
  return {quote:{version:1,imageCalls:0,formats:[...new Set(targets.map(t=>t.format))],items:targets.map(t=>({itemId:t.imageItemId,captionId:t.captionItemId})),edit:{baseTaskId:base.taskId,versionTaskId:selected.taskId,...targets[0]!,...(targets.length>1?{targets}:{}),...packageVersion(selected)}},attachments}
}
