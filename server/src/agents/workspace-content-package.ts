import type { AgentHost } from './host.js'
import type { WorkspaceDraftEngine } from '../workspace-drafts/engine.js'
import type { WorkspaceAgentQuoteRequest } from './workspace-chat.js'
import type { ContentPackageQuote } from '../../../packages/workspace-changes/contentPackage.js'
import { AgentHostError } from './host-shared.js'

export function contentPackageRequested(text:string):boolean {
  return /(?:подготов|собер|сформир|созда|сдела|экспортир)\p{L}*[\s\S]{0,100}(?:пакет\p{L}*[\s\S]{0,50}(?:контент|публик|материал)|публикац\p{L}*[\s\S]{0,160}(?:1:1|9:16|zip))|\b(?:prepare|create|build|export)\b[\s\S]{0,80}\b(?:content|publication|social)\s+package\b/iu.test(text)
}
export async function resolveContentPackage(host:AgentHost,drafts:WorkspaceDraftEngine,request:WorkspaceAgentQuoteRequest):Promise<{quote:ContentPackageQuote;attachments:unknown[]}|undefined>{
  if(!contentPackageRequested(request.text))return undefined
  const refs=request.attachments as Array<{kind:string;shapeId:string}>,images=refs.filter(ref=>ref?.kind==='image')
  if(refs.some(ref=>!['image','text'].includes(ref?.kind)))throw new AgentHostError('WORKSPACE_PACKAGE_INPUT','Use images and optional text captions for a content package',409)
  const series=typeof host.list==='function'?(await host.list()).filter(t=>t.packageId==='canai.workspace-assistant'&&!t.installationId&&t.projectRef.source==='local'&&t.projectRef.id===request.projectId&&t.input.conversationId===request.conversationId&&t.workspaceDraft?.status==='applied'&&t.workspaceDraft.imageSeries?.materials.length).sort((a,b)=>b.createdAt-a.createdAt).find(t=>(t.workspaceDraft!.imageSeries!.materials.length)>1):undefined
  const materials=series?.workspaceDraft?.imageSeries?.materials??[]
  const ids=images.length?images.map(ref=>ref.shapeId):materials.map(m=>m.itemId)
  if(ids.length<1||ids.length>6||new Set(ids).size!==ids.length)throw new AgentHostError('WORKSPACE_PACKAGE_INPUT','Attach 1 to 6 current images, or use an applied series in this chat',409)
  const board=(await drafts.boards.load(request.projectId))?.snapshot as {items?:Record<string,unknown>[]} | undefined
  const attachments:unknown[]=[],items:ContentPackageQuote['items']=[]
  for(const id of ids){
    const image=board?.items?.find(row=>row.id===id&&row.kind==='image')
    if(!image)throw new AgentHostError('WORKSPACE_CANVAS_CHANGED','A selected package source is no longer on this board',409)
    attachments.push(refs.find(ref=>ref.shapeId===id)??{kind:'image',shapeId:id,src:image.src,label:image.name})
    const material=materials.find(m=>m.itemId===id),captionId=material?.caption?.itemId
    if(captionId){const caption=board?.items?.find(row=>row.id===captionId&&row.kind==='text');if(!caption)throw new AgentHostError('WORKSPACE_CANVAS_CHANGED','The linked caption changed; attach the current material again',409);attachments.push(refs.find(ref=>ref.shapeId===captionId)??{kind:'text',shapeId:captionId,text:caption.text,label:caption.name})}
    items.push({itemId:id,...(captionId?{captionId}:{})})
  }
  for(const ref of refs.filter(ref=>ref.kind==='text'))if(!attachments.some(a=>(a as {shapeId:string}).shapeId===ref.shapeId))attachments.push(ref)
  const formats:ContentPackageQuote['formats']=[];if(request.text.includes('1:1'))formats.push('1:1');if(request.text.includes('9:16'))formats.push('9:16')
  return {quote:{version:1,items,formats:formats.length?formats:['1:1','9:16'],imageCalls:0},attachments}
}
