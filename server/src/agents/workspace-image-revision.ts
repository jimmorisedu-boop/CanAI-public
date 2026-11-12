import type { AgentHost } from './host.js'
import type { WorkspaceDraftEngine } from '../workspace-drafts/engine.js'
import type { WorkspaceAgentQuoteRequest } from './workspace-chat.js'
import type { WorkspaceImageRevision } from '../../../packages/workspace-changes/image.js'
import { AgentHostError } from './host-shared.js'
import { imageEditRequested } from './workspace-image-quote.js'

/** Resolve an explicit follow-up against this chat's saved series, never the model's guess. */
export async function resolveImageRevision(host: AgentHost, drafts: WorkspaceDraftEngine, request: WorkspaceAgentQuoteRequest): Promise<{ revision: WorkspaceImageRevision; attachments: unknown[] } | undefined> {
  if (!imageEditRequested(request.text) || !request.conversationId || typeof host.list !== 'function') return undefined
  if(/не\s+только|\bnot\s+only\b/iu.test(request.text))return undefined
  const ordinal = request.text.match(/(?:только\s+|only\s+(?:the\s+)?|во?\s+|in\s+(?:the\s+)?|(?:измени|доработай|поправь|исправь|revise|edit|change)\s+)(перв\p{L}*|втор\p{L}*|треть\p{L}*|четв[её]рт\p{L}*|пят\p{L}*|шест\p{L}*|first|second|third|fourth|fifth|sixth|[1-6])\s+(?:картин\p{L}*|изображени\p{L}*|материал\p{L}*|image|picture|material)/iu)?.[1]
  const imageRefs = request.attachments.filter((ref): ref is {kind:'image';shapeId:string;src:string} => Boolean(ref && typeof ref === 'object' && (ref as {kind?:unknown}).kind === 'image'))
  if (!ordinal && imageRefs.length !== 1) return undefined
  const series = (await host.list()).filter(task => task.packageId === 'canai.workspace-assistant' && !task.installationId && task.taskType === 'workspace-chat' && task.projectRef.source === 'local' && task.projectRef.id === request.projectId && task.input.conversationId === request.conversationId && task.workspaceDraft?.status === 'applied' && (task.workspaceDraft.imageSeries?.materials.length ?? 0) >= 2).sort((a,b) => b.createdAt-a.createdAt)[0]
  if (!series) {
    if (ordinal&&imageRefs.length!==1) throw new AgentHostError('WORKSPACE_REVISION_SOURCE_REQUIRED','Apply an image series in this chat before revising one of its materials',409)
    return undefined
  }
  const materials = series.workspaceDraft!.imageSeries!.materials
  const words = [/^(?:перв|first|1)/iu,/^(?:втор|second|2)/iu,/^(?:треть|third|3)/iu,/^(?:четв|fourth|4)/iu,/^(?:пят|fifth|5)/iu,/^(?:шест|sixth|6)/iu]
  const target = ordinal ? materials[words.findIndex(pattern=>pattern.test(ordinal))] : materials.find(row=>row.itemId===imageRefs[0]!.shapeId)
  if (!target) {
    if (ordinal) throw new AgentHostError('WORKSPACE_REVISION_TARGET_INVALID','This series has no such material; attach the current target image',409)
    return undefined
  }
  if (imageRefs.some(ref=>!materials.some(row=>row.itemId===ref.shapeId)) || imageRefs.length===1&&imageRefs[0]!.shapeId!==target.itemId) throw new AgentHostError('WORKSPACE_REVISION_TARGET_INVALID','The requested material does not match the attached images',409)
  const board=(await drafts.boards.load(request.projectId))?.snapshot as {items?:Record<string,unknown>[]} | undefined
  const select=(id:string,kind:string,fileKey:string,filePath:string)=>{
    const rows=board?.items?.filter(row=>row.id===id),item=rows?.[0],link=item?.[fileKey] as {projectId?:string;bindingId?:string;path?:string}|undefined
    if(rows?.length!==1||item?.kind!==kind||link?.projectId!==request.projectId||link.bindingId!==series.workspaceBinding?.bindingId||link.path!==filePath)throw new AgentHostError('WORKSPACE_REVISION_SOURCE_CHANGED','The linked material changed or was undone. Review its current card and file before revising.',409)
    return request.attachments.find(ref=>ref&&typeof ref==='object'&&(ref as {shapeId?:unknown}).shapeId===id)??{kind,shapeId:id,label:String(item.name??kind),...(kind==='image'?{src:item.src}:{text:item.text})}
  }
  const attachments=[select(target.itemId,'image','workspaceImageFile',target.path)]
  if(target.caption)attachments.push(select(target.caption.itemId,'text','workspaceTextFile',target.caption.path))
  return {revision:{sourceTaskId:series.taskId,itemId:target.itemId,path:target.path,...(target.caption?{caption:{itemId:target.caption.itemId,path:target.caption.path}}:{})},attachments}
}
