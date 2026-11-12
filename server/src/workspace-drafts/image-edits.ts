import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import type { AgentTaskRecord } from '../agents/types.js'
import type { AgentArtifactRef } from '../../../packages/agent-protocol/index.js'
import type { WorkspaceImageEditQuote, WorkspaceImageSeriesQuote } from '../../../packages/workspace-changes/image.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { ToolExecutionContext } from '../agents/tool-shared.js'
import { config } from '../config.js'
import { mediaFileName, resolveMediaInAsync } from '../mediaLayout.js'
import { canvasVersion } from '../../../packages/workspace-changes/canvas.js'
import { boundedRead, hash, relativePath, safePath } from '../workspace-exec/io.js'
import { pathConflict } from './path-io.js'

type ImagePlan = NonNullable<NonNullable<AgentTaskRecord['workspaceDraft']>['imageEdits']>[string]
export class WorkspaceDraftImageEdits {
  constructor(private readonly engine: WorkspaceDraftEngine) {}
  private async task(id: string) {
    const task = await this.engine.get(id)
    if (task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.installationId || !(task.input.workspaceStage13 === true || task.input.workspaceStage14 === true) || task.input.workspaceStage10 !== true || task.projectRef.source !== 'local' || !task.workspaceDraft || ['applied', 'discarded'].includes(task.workspaceDraft.status)) throw pathConflict('Image edits require a new local draft with explicit image-edit authority')
    await this.engine.assertRoot(task); await this.engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
    return task
  }
  private source(task: AgentTaskRecord, itemId: unknown) {
    const input = task.inputs.find(row => row.itemId === itemId && row.kind === 'image')
    const pin = task.input.workspaceStage14 === true
      ? (task.input.workspaceImageSeries as unknown as WorkspaceImageSeriesQuote)?.items.find(row=>row.itemId===itemId)
      : task.input.workspaceImageEdit as unknown as WorkspaceImageEditQuote
    if (!input?.canvasImageSource || input.canvasImageSource.id !== itemId || pin?.itemId !== itemId) throw pathConflict('Only the quoted explicitly attached image can be edited')
    return { input, pin:pin!, before: input.canvasImageSource }
  }
  private async unchanged(task: AgentTaskRecord, plan: ImagePlan) {
    const { before } = this.source(task, plan.itemId), board = await this.engine.boards.load(task.projectRef.id)
    const snapshot = board?.snapshot as {items?:Record<string,unknown>[];archive?:Record<string,unknown>[]} | undefined
    const found = snapshot?.items?.filter(row => row.id === plan.itemId) ?? []
    if (found.length !== 1 || snapshot?.archive?.some(row => row.id === plan.itemId) || canvasVersion(found[0]) !== canvasVersion(before)) throw pathConflict('The original image card changed; no new generation was started')
    const file = await this.engine.options.files.inspectVersion(task.projectRef.id, task.workspaceBinding!, plan.path)
    if (file.checksum !== plan.beforeChecksum) throw pathConflict('The linked original file changed; no new generation was started')
  }
  async prepare(input: AgentTaskRecord, args: Record<string, unknown>, operationId: string, context?: ToolExecutionContext) {
    const task = await this.task(input.taskId), { before, pin, input: source } = this.source(task, args.itemId)
    if (Object.keys(args).some(key => !['itemId','path','prompt'].includes(key)) || typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 12_000) throw pathConflict('Supply the attached itemId, an image editing prompt and a relative image path')
    const link = before.workspaceImageFile as {version?:unknown;projectId?:unknown;bindingId?:unknown;path?:unknown} | undefined
    if (link && (link.version !== 1 || link.projectId !== task.projectRef.id || link.bindingId !== task.workspaceBinding!.bindingId)) throw pathConflict('The image belongs to another connected folder')
    const name = relativePath(args.path ?? link?.path)
    if (!/\.(?:png|jpe?g|webp)$/iu.test(name) || link && name !== relativePath(link.path)) throw pathConflict('Use the linked PNG, JPEG or WebP path, or choose a new image path for the first link')
    const plans = task.workspaceDraft!.imageEdits ?? {}, prior = task.input.workspaceStage14===true ? Object.entries(plans).find(([,row])=>row.itemId===args.itemId) : Object.entries(plans)[0], preparationId = prior?.[0] ?? operationId, existing = prior?.[1]
    if(Object.values(plans).some(row=>row.itemId!==args.itemId&&row.path.toLowerCase()===name.toLowerCase()))throw pathConflict('Series image paths must be distinct')
    if (existing && (existing.itemId !== args.itemId || existing.path !== name || existing.prompt !== args.prompt.trim())) throw pathConflict('This task already has a different image edit')
    await context?.assertTaskActive?.()
    const scoped = await this.engine.scope(task)
    let beforeChecksum: string | null = existing?.beforeChecksum ?? null
    if (!existing) {
      const version = await this.engine.options.files.inspectVersion(task.projectRef.id, scoped.workspaceBinding!, name)
      if (version.exists) {
        const file = await this.engine.options.files.captureVersion(task.projectRef.id, scoped.workspaceBinding!, name)
        if (file.checksum !== source.checksum) throw pathConflict('The file differs from the attached image; review both originals before editing')
        beforeChecksum = file.checksum
      } else if (link) throw pathConflict('The linked image file is missing; restore or review it first')
    }
    const plan: ImagePlan = existing ?? {itemId: source.itemId,path:name,prompt:args.prompt.trim(),beforeChecksum,sourceChecksum:source.checksum}
    await this.unchanged(task, plan)
    const stage = async () => {
      const directory = path.posix.dirname(name)
      if (directory !== '.') await this.engine.options.files.execute(task.projectRef.id,'workspace.create_directory',{path:directory},preparationId+'-directory',scoped.workspaceBinding!)
      if (!existing) await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.imageEdits ??= {}; entry.workspaceDraft!.imageEdits[preparationId] ??= plan }, {type:'workspace.image_edit.prepared',payload:{operationId,itemId:source.itemId,path:name,modelId:pin.modelId,estimateMicros:pin.estimateMicros}})
      return {preparationId,itemId:source.itemId,path:name,generationArguments:{connectionId:'local-fal',grantId:task.spendBudget?.grantId ?? task.generationBudget?.grantId,kind:'image',modelId:pin.modelId,params:pin.params,prompt:plan.prompt,refs:[{artifactId:source.artifactId,revision:source.revision,checksum:source.checksum}]}}
    }
    return context?.canCommit ? context.canCommit(stage) : stage()
  }
  async assertGeneration(input: AgentTaskRecord, args: Record<string,unknown>) {
    const task = await this.task(input.taskId)
    const refs=args.refs as AgentArtifactRef[]|undefined
    const plan = Object.values(task.workspaceDraft!.imageEdits ?? {}).find(row => row.prompt === args.prompt && (task.input.workspaceStage14!==true||refs?.length===1&&this.source(task,row.itemId).input.artifactId===refs[0]?.artifactId))
    const pin = plan ? this.source(task,plan.itemId).pin : undefined
    if (!plan || !pin || args.kind !== 'image' || args.modelId !== pin.modelId || canvasVersion(args.params ?? {}) !== canvasVersion(pin.params)) throw pathConflict('Image generation must match the prepared edit and quoted model parameters')
    if(task.input.workspaceStage14===true){
      if(!task.workspaceDraft!.imageSeries)throw pathConflict('Prepare the complete image series before spending')
      const source=this.source(task,plan.itemId).input
      if(refs?.length!==1||refs[0]!.artifactId!==source.artifactId||refs[0]!.checksum!==source.checksum||refs[0]!.revision!==source.revision)throw pathConflict('Use only this series item’s frozen source')
      for(const row of Object.values(task.workspaceDraft!.imageEdits??{}))await this.unchanged(task,row)
      const board=(await this.engine.boards.load(task.projectRef.id))?.snapshot as {items:Record<string,unknown>[]} |undefined
      for(const item of task.workspaceDraft!.imageSeries.materials??[])if(item.caption){
        const row=task.workspaceCanvasChanges?.find(row=>row.itemId===item.caption!.itemId),found=board?.items.filter(row=>row.id===item.caption!.itemId)
        if(!row||found?.length!==1||canvasVersion(found[0])!==canvasVersion(row.before))throw pathConflict('The original caption changed; no new generation was started')
        if((await this.engine.options.files.inspectVersion(task.projectRef.id,task.workspaceBinding!,item.caption.path)).checksum!==row.linkedFile?.beforeChecksum)throw pathConflict('The linked caption file changed; no new generation was started')
      }
    }
    await this.unchanged(task,plan)
  }
  async prepareSeries(input:AgentTaskRecord,args:Record<string,unknown>,operationId:string,context?:ToolExecutionContext){
    const task=await this.task(input.taskId),quote=task.input.workspaceImageSeries as unknown as WorkspaceImageSeriesQuote
    if(task.input.workspaceStage14!==true||Object.keys(args).some(key=>key!=='items')||!Array.isArray(args.items)||args.items.length!==quote?.items.length)throw pathConflict('Prepare every quoted image in one series')
    const items=args.items as Array<Record<string,unknown>>,ids=items.map(row=>row?.itemId)
    const revision=quote.materialRevision
    if(task.input.workspaceStage15===true){
      const item=items[0],caption=item?.caption as {itemId?:unknown;path?:unknown}|undefined
      if(!revision||items.length!==1||item?.itemId!==revision.itemId||item.path!==revision.path||Boolean(caption)!==Boolean(revision.caption)||revision.caption&&(caption?.itemId!==revision.caption.itemId||caption.path!==revision.caption.path))throw pathConflict('Revise only the admitted material and its matching caption and linked paths')
    }else if(revision||items.length<2)throw pathConflict('A new series requires at least two images')
    if(new Set(ids).size!==ids.length||quote.items.some(row=>!ids.includes(row.itemId)))throw pathConflict('Series items must exactly match the quoted selection')
    const requestHash=hash(JSON.stringify(items)),prior=task.workspaceDraft!.imageSeries
    if(prior&&prior.requestHash!==requestHash)throw pathConflict('The saved series plan cannot change after preparation')
    const preparationId=prior?.preparationId??operationId,prepared=[]
    const materials:Array<{itemId:string;path:string;caption?:{itemId:string;path:string;text:string}}>=[]
    const usedIds=new Set(ids),paths=new Set<string>()
    for(const [index,item]of items.entries()){
      if(Object.keys(item).some(key=>!['itemId','path','prompt','caption'].includes(key)))throw pathConflict('Unexpected series item fields')
      const {caption,...image}=item,preparedImage=await this.prepare(task,image,preparationId+'-i'+index,context)
      const material:{itemId:string;path:string;caption?:{itemId:string;path:string;text:string}}={itemId:String(item.itemId),path:preparedImage.path}
      if(paths.has(material.path.toLowerCase()))throw pathConflict('Series paths must be distinct');paths.add(material.path.toLowerCase())
      if(caption!==undefined){
        if(!caption||typeof caption!=='object'||Array.isArray(caption))throw pathConflict('Attach a text caption before editing it')
        const value=caption as {itemId:string;path:string;text:string},name=relativePath(value.path)
        if(usedIds.has(value.itemId)||paths.has(name.toLowerCase()))throw pathConflict('Series captions and paths must be distinct')
        usedIds.add(value.itemId);paths.add(name.toLowerCase())
        if(path.posix.dirname(name)!=='.'){
          const scoped=await this.engine.scope(task)
          await this.engine.options.files.execute(task.projectRef.id,'workspace.create_directory',{path:path.posix.dirname(name)},preparationId+'-c'+index+'-directory',scoped.workspaceBinding!)
        }
        await this.engine.textEdits.execute(task,value,preparationId+'-c'+index,context)
        material.caption={itemId:value.itemId,path:name,text:value.text}
      }
      materials.push(material);prepared.push(preparedImage)
    }
    if(!prior)await this.engine.options.journal.mutate(task.taskId,entry=>{entry.workspaceDraft!.imageSeries={preparationId,requestHash,itemIds:ids as string[],materials}},{type:'workspace.image_series.prepared',payload:{preparationId,itemIds:ids,estimateMicros:quote.estimateMicros}})
    return {preparationId,items:prepared}
  }
  async stage(input: AgentTaskRecord,args: Record<string,unknown>,operationId:string,context?:ToolExecutionContext) {
    const task=await this.task(input.taskId), preparationId=String(args.preparationId),plan=task.workspaceDraft!.imageEdits?.[preparationId]
    if (!plan || Object.keys(args).some(key=>!['preparationId','artifact'].includes(key))) throw pathConflict('The saved image preparation is unavailable')
    const ref=args.artifact as AgentArtifactRef | undefined
    const generated=task.generationOperations?.find(row=>row.status==='succeeded' && (row.result?.artifacts as Array<AgentArtifactRef>|undefined)?.some(a=>a.artifactId===ref?.artifactId&&a.revision===ref?.revision&&a.checksum===ref?.checksum))
    const artifact=task.artifacts.find(row=>row.artifactId===ref?.artifactId&&row.revision===ref?.revision&&row.checksum===ref?.checksum)
    if (!generated || !artifact || artifact.kind!=='image' || artifact.provenance!=='generated') throw pathConflict('Use the exact image returned by this task’s paid generation')
    if(task.input.workspaceStage14===true&&generated.operationId!==preparationId+'-generate')throw pathConflict('Use the paid result for this exact series item')
    const {before,pin}=this.source(task,plan.itemId),mediaDir=this.engine.options.mediaDir??config.mediaDir
    const bytes=await boundedRead(await resolveMediaInAsync(mediaDir,mediaFileName(artifact.mediaSrc)))
    if(hash(bytes)!==artifact.checksum)throw pathConflict('The paid image failed its checksum')
    const extension=path.extname(plan.path).toLowerCase(),format=extension==='.jpg'||extension==='.jpeg'?'jpeg':extension==='.webp'?'webp':'png'
    const result=await sharp(bytes).rotate().toFormat(format).toBuffer({resolveWithObject:true}),checksum=hash(result.data),fileName=`workspace-image-${checksum}.${format==='jpeg'?'jpg':format}`,src='/media/'+fileName
    const after:Record<string,unknown>={...structuredClone(before),src,mime:'image/'+format,naturalWidth:result.info.width,naturalHeight:result.info.height,prompt:plan.prompt,modelId:pin.modelId,sourceJobId:generated.jobId,workspaceImageFile:{version:1,projectId:task.projectRef.id,bindingId:task.workspaceBinding!.bindingId,path:plan.path}}
    for(const key of ['crop','assetId','assetRevision','assetChecksum','sourceLaunch','referenceIds'])delete after[key]
    const existing=task.workspaceCanvasChanges?.find(row=>row.itemId===plan.itemId)
    if(existing&&(existing.operationId!==operationId||canvasVersion(existing.after)!==canvasVersion(after)))throw pathConflict('This image already has a different staged edit')
    const scoped=await this.engine.scope(task)
    await context?.assertTaskActive?.()
    const commit=async()=>{
      const destination=await safePath(mediaDir,fileName,true,true)
      try{await fs.writeFile(destination,result.data,{flag:'wx'})}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||hash(await boundedRead(destination))!==checksum)throw error}
      if(!existing)await this.engine.options.journal.mutate(task.taskId,entry=>{entry.workspaceCanvasChanges??=[];entry.workspaceCanvasChanges.push({itemId:plan.itemId,operationId,before:structuredClone(before),after,linkedFile:{path:plan.path,beforeChecksum:plan.beforeChecksum,afterChecksum:checksum},applied:false,delivered:false})},{type:'workspace.image_edit.proposed',payload:{operationId,preparationId,itemId:plan.itemId,path:plan.path,checksum,jobId:generated.jobId}})
      await this.engine.options.files.publishOutput(task.projectRef.id,plan.path,result.data,operationId+'-file',scoped.workspaceBinding!,plan.beforeChecksum??undefined)
      return{itemId:plan.itemId,path:plan.path,checksum,bytes:result.data.length,staged:true,originalsUnchanged:true}
    }
    return context?.canCommit?context.canCommit(commit):commit()
  }
}
