import type { AgentHost } from './host.js'
import type { WorkspaceCanvasCapture } from '../workspaceCanvasInputs.js'
import type { WorkspaceImageEditQuote, WorkspaceImageSeriesQuote } from '../../../packages/workspace-changes/image.js'
import { estimateMicros, modelParamCheck, validateModelRefs } from './generation-broker-helpers.js'
import { AgentHostError } from './host-shared.js'

export function imageEditRequested(text: string): boolean {
  return /\b(?:edit|modify|remove|replace|retouch|change|revise|lighten|darken|background|restyle)\b|измен\p{L}*|исправ\p{L}*|поправ\p{L}*|доработ\p{L}*|убер\p{L}*|удал\p{L}*|замен\p{L}*|ретуш\p{L}*|сдела\p{L}*|осветл\p{L}*|затемн\p{L}*|обработ\p{L}*|един\p{L}*\s+стил\p{L}*/iu.test(text)
}
export function workspaceImageQuote(host: AgentHost, text: string, canvas?: WorkspaceCanvasCapture): WorkspaceImageEditQuote | undefined {
  const images=canvas?.inputs.filter(row=>row.kind==='image')??[]
  if(!images.length||!imageEditRequested(text))return undefined
  if(images.length>1)return undefined
  return quoteImages(host,canvas!,images)[0]
}
export function workspaceImageSeriesQuote(host:AgentHost,text:string,canvas?:WorkspaceCanvasCapture):WorkspaceImageSeriesQuote|undefined {
  const images=canvas?.inputs.filter(row=>row.kind==='image')??[]
  if(images.length<2||!imageEditRequested(text))return undefined
  if(images.length>6)throw new AgentHostError('WORKSPACE_IMAGE_SELECTION','Attach 2 to 6 images for one image series',409)
  const items=quoteImages(host,canvas!,images)
  return {version:1,items,estimateMicros:items.reduce((sum,row)=>sum+row.estimateMicros,0)}
}
function quoteImages(host:AgentHost,canvas:WorkspaceCanvasCapture,images:WorkspaceCanvasCapture['inputs']):WorkspaceImageEditQuote[] {
  if(new Set(images.map(row=>row.itemId)).size!==images.length)throw new AgentHostError('WORKSPACE_IMAGE_SELECTION','Attach each image only once',409)
  if(canvas.inputs.some(row=>row.kind==='audio'||row.kind==='video'))throw new AgentHostError('WORKSPACE_IMAGE_SELECTION','Attach images and optional text captions only',409)
  const catalog=host.generationCatalog()
  if(catalog.connection.status!=='ready')throw new AgentHostError('GENERATION_CONNECTION_UNAVAILABLE','Image editing connection is unavailable',409)
  const models=catalog.models.filter(row=>row.kind==='image'&&row.lifecycle==='active'&&row.refs===true&&!row.canvasHidden)
  models.sort((a,b)=>Number(b.id==='nano-banana-edit')-Number(a.id==='nano-banana-edit'))
  for(const model of models){
    const params:Record<string,unknown>={...model.defaults}
    for(const param of model.params??[])if(param.default!==undefined)params[param.name]=param.name==='num_images'?1:param.default
    try{
      modelParamCheck(model,params)
      return images.map(image=>{
        const refs=canvas.capturedArtifacts.filter(row=>row.itemId===image.itemId).map(row=>row.artifact)
        validateModelRefs(model,refs)
        return {version:1,itemId:image.itemId,modelId:model.id,modelName:model.name,catalogRevision:catalog.revision,params,estimateMicros:estimateMicros(model,params,refs)}
      })
    }catch{/* Only fully priced, compatible catalog models can be quoted. */}
  }
  throw new AgentHostError('WORKSPACE_IMAGE_MODEL_UNAVAILABLE','No active image-editing model has a verified price for this input',409)
}
export function assertWorkspaceImageQuote(host: AgentHost, pin: WorkspaceImageEditQuote) {
  const catalog=host.generationCatalog(),model=catalog.models.find(row=>row.id===pin.modelId&&row.kind==='image'&&row.lifecycle==='active')
  if(catalog.connection.status!=='ready'||catalog.revision!==pin.catalogRevision||!model)throw new AgentHostError('GENERATION_CATALOG_STALE','The image editing model or price changed; request a new estimate',409)
  modelParamCheck(model,pin.params)
}
