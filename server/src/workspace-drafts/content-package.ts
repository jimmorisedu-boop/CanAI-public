import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { ToolExecutionContext } from '../agents/tool-shared.js'
import type { ContentPackageQuote, ContentPackageReview } from '../../../packages/workspace-changes/contentPackage.js'
import type { WorkspaceDraftView } from '../../../packages/workspace-drafts/contract.js'
import { canvasVersion } from '../../../packages/workspace-changes/canvas.js'
import { boundedRead, hash, relativePath, safePath } from '../workspace-exec/io.js'
import { mediaFileName, resolveMediaInAsync } from '../mediaLayout.js'
import { config } from '../config.js'
import { pathConflict, pathState } from './path-io.js'
import { packageZip } from './package-zip.js'

export interface ContentPackageRecord extends ContentPackageReview {
  preparationId:string
  requestHash:string
  status:'prepared'|'ready'
  ready:Record<string,{checksum:string;bytes:number;src?:string}>
  allFiles?:string[]
  versionFiles?:Record<string,string>
  versionCanvas?:Record<string,string>
  previousManifest?:string
  selection?:import('./package-selection-types.js').PackageSelectionState
  quality?:import('./quality-types.js').PackageQualityRecord
}
const sizes={'1:1':{width:1080,height:1080},'9:16':{width:1080,height:1920}} as const
export class WorkspaceContentPackages {
  constructor(private readonly engine:WorkspaceDraftEngine){}
  async assertSources(task:AgentTaskRecord){await this.unchanged(task);await this.destination(task,task.workspaceDraft!.contentPackage!)}
  private async task(taskId:string){
    const task=await this.engine.get(taskId)
    if(task.packageId!=='canai.workspace-assistant'||task.installationId||task.taskType!=='workspace-chat'||task.projectRef.source!=='local'||task.input.workspaceStage16!==true||!task.workspaceDraft||['applied','discarded'].includes(task.workspaceDraft.status))throw pathConflict('A new admitted local content-package draft is required')
    await this.engine.assertRoot(task);await this.engine.options.folders.assertBinding(task.projectRef.id,task.workspaceBinding!);return task
  }
  private async unchanged(task:AgentTaskRecord){
    const board=(await this.engine.boards.load(task.projectRef.id))?.snapshot as {items?:Record<string,unknown>[]} | undefined
    for(const input of task.inputs){
      const before=input.canvasImageSource??input.canvasTextSource
      if(!before)throw pathConflict('Package source is not a captured canvas image or caption')
      const rows=board?.items?.filter(row=>row.id===input.itemId)
      if(rows?.length!==1||canvasVersion(rows[0])!==canvasVersion(before))throw pathConflict('An original package image or caption changed; review the new source first')
      const link=(before.workspaceImageFile??before.workspaceTextFile) as {projectId?:string;bindingId?:string;path?:string}|undefined
      if(link){if(link.projectId!==task.projectRef.id||link.bindingId!==task.workspaceBinding!.bindingId||typeof link.path!=='string'||(await this.engine.options.files.inspectVersion(task.projectRef.id,task.workspaceBinding!,link.path)).checksum!==input.checksum)throw pathConflict('A linked original file changed; your manual version is preserved')}
    }
  }
  private async destination(task:AgentTaskRecord,plan:Pick<ContentPackageRecord,'directory'|'archivePath'>){
    if(await pathState(task.workspaceBinding!.root,plan.directory)||await pathState(task.workspaceBinding!.root,plan.archivePath))throw pathConflict('The package folder or ZIP already exists. Choose a new destination; manual files are never overwritten')
  }
  async prepare(input:AgentTaskRecord,args:Record<string,unknown>,operationId:string,context?:ToolExecutionContext){
    if(input.input.workspaceStage17===true)return this.engine.contentPackageRevisions.prepare(input,args,operationId,context)
    const task=await this.task(input.taskId),pin=task.input.workspaceContentPackage as unknown as ContentPackageQuote
    if(!pin||Object.keys(args).some(k=>!['directory','fit','background','items'].includes(k))||!Array.isArray(args.items)||args.items.length!==pin.items.length)throw pathConflict('Prepare all admitted images in one content package')
    const directory=relativePath(args.directory),fit=args.fit??'contain',rawBackground=args.background??'#ffffff'
    const background=typeof rawBackground==='string'&&/^[a-f0-9]{6}$/iu.test(rawBackground)?'#'+rawBackground:rawBackground
    if(directory.length>140||!['contain','cover'].includes(String(fit))||typeof background!=='string'||!/^#[0-9a-f]{6}$/iu.test(background))throw pathConflict('Use a bounded relative folder, contain/cover and a six-digit background colour')
    const formats=pin.formats.map(id=>({id,...sizes[id]})),seen=new Set<string>(),items:ContentPackageRecord['items']=[]
    for(const [index,value]of (args.items as Array<Record<string,unknown>>).entries()){
      if(!value||Object.keys(value).some(k=>!['itemId','caption'].includes(k))||value.itemId!==pin.items[index]?.itemId||seen.has(String(value.itemId))||typeof value.caption!=='string'||!value.caption.trim()||value.caption.length>1200)throw pathConflict('Use each admitted image in its displayed order and a short caption')
      const source=task.inputs.find(row=>row.itemId===value.itemId&&row.kind==='image');if(!source?.canvasImageSource)throw pathConflict('Missing frozen package image')
      seen.add(source.itemId)
      const prefix=directory+'/'+String(index+1).padStart(2,'0')
      items.push({itemId:source.itemId,name:String(source.canvasImageSource.name??source.caption??'Image'),sourceSrc:String(source.canvasImageSource.src),caption:value.caption.trim(),paths:[...formats.map(f=>prefix+'/'+f.id.replace(':','x')+'.jpg'),prefix+'/caption.md']})
    }
    const requestHash=hash(JSON.stringify({directory,fit,background,items,formats})),prior=task.workspaceDraft!.contentPackage
    if(prior){if(prior.requestHash!==requestHash)throw pathConflict('The approved content-package plan cannot change');return {preparationId:prior.preparationId,reviewId:prior.reviewId,path:prior.directory}}
    const plan:ContentPackageRecord={preparationId:operationId,reviewId:'package-review-'+hash(operationId).slice(0,32),revision:1,requestHash,status:'prepared',directory,archivePath:directory+'.zip',fit:fit as 'contain'|'cover',background,formats,items,files:[...items.flatMap(item=>item.paths),directory+'/manifest.json',directory+'.zip'],ready:{}}
    await this.unchanged(task);await this.destination(task,plan);await context?.assertTaskActive?.()
    const commit=()=>this.engine.options.journal.mutate(task.taskId,entry=>{entry.workspaceDraft!.contentPackage=plan},{type:'workspace.content_package.prepared',payload:{operationId,directory,imageCount:items.length,files:plan.files,imageGenerationCalls:0}})
    if(context?.canCommit)await context.canCommit(commit);else await commit()
    return {preparationId:operationId,reviewId:plan.reviewId,path:directory}
  }
  async stage(input:AgentTaskRecord,args:Record<string,unknown>,operationId:string,context?:ToolExecutionContext){
    if(input.input.workspaceStage17===true)return this.engine.contentPackageRevisions.stage(input,args,operationId,context)
    let task=await this.task(input.taskId),plan=task.workspaceDraft!.contentPackage
    const reviewId=plan?.reviewId
    if(!plan||Object.keys(args).some(k=>k!=='preparationId')||args.preparationId!==plan.preparationId||!task.reviews.some(r=>r.reviewId===reviewId&&r.revision===1&&r.stageId==='workspace-content-package'&&r.status==='approved'))throw pathConflict('Approve the exact saved content-package plan before preparing files')
    await this.unchanged(task);await this.destination(task,plan)
    const scoped=await this.engine.scope(task),mediaDir=this.engine.options.mediaDir??config.mediaDir
    const bytesFor=async(name:string)=>{const state=plan!.ready[name];if(!state)return undefined;const bytes=await boundedRead(await safePath(scoped.workspaceBinding!.root,name));if(hash(bytes)!==state.checksum)throw pathConflict('A saved package output changed; recovery will not rewrite it');return bytes}
    const save=async(name:string,bytes:Buffer,after?:Record<string,unknown>)=>{
      await context?.assertTaskActive?.()
      const checksum=hash(bytes),src=after?.kind==='image'?'/media/workspace-package-'+checksum+'.jpg':undefined
      const commit=async()=>{
        if(src){const target=await safePath(mediaDir,mediaFileName(src),true,true);try{await fs.writeFile(target,bytes,{flag:'wx'})}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||hash(await boundedRead(target))!==checksum)throw e}}
        const directory=path.posix.dirname(name)
        if(directory!=='.')await this.engine.options.files.execute(task.projectRef.id,'workspace.create_directory',{path:directory},plan!.preparationId+'-dir-'+hash(directory).slice(0,16),scoped.workspaceBinding!)
        await this.engine.options.files.publishOutput(task.projectRef.id,name,bytes,plan!.preparationId+'-out-'+hash(name).slice(0,16),scoped.workspaceBinding!)
        const updated=await this.engine.options.journal.mutate(task.taskId,entry=>{
          entry.workspaceDraft!.contentPackage!.ready[name]={checksum,bytes:bytes.length,...(src?{src}:{})}
          if(after){entry.workspaceCanvasChanges??=[];const itemId=String(after.id);if(!entry.workspaceCanvasChanges.some(c=>c.itemId===itemId))entry.workspaceCanvasChanges.push({itemId,operationId:plan!.preparationId+'-canvas-'+hash(name).slice(0,16),after:{...after,...(src?{src}:{}),...(after.kind==='image'?{workspaceImageFile:{version:1,projectId:task.projectRef.id,bindingId:task.workspaceBinding!.bindingId,path:name}}:{workspaceTextFile:{version:1,projectId:task.projectRef.id,bindingId:task.workspaceBinding!.bindingId,path:name}})},linkedFile:{path:name,beforeChecksum:null,afterChecksum:checksum},applied:false,delivered:false})}
        },{type:'workspace.content_package.output',payload:{path:name,checksum,bytes:bytes.length,reused:false}})
        plan=updated.workspaceDraft!.contentPackage!
      }
      if(context?.canCommit)await context.canCommit(commit);else await commit()
    }
    const anchor=task.input.canvasPlacement as {x?:number;y?:number}|undefined,entries:Array<{name:string;bytes:Buffer}>=[]
    for(const [index,item]of plan.items.entries()){
      const source=task.inputs.find(row=>row.itemId===item.itemId)!,artifact=task.artifacts.find(a=>a.artifactId===source.artifactId&&a.checksum===source.checksum&&a.revision===source.revision)
      if(!artifact)throw pathConflict('The frozen original image is missing')
      const original=await boundedRead(await resolveMediaInAsync(mediaDir,mediaFileName(artifact.mediaSrc)));if(hash(original)!==source.checksum)throw pathConflict('The frozen image checksum changed')
      let x=Number(anchor?.x??80);const y=Number(anchor?.y??80)+index*430
      for(const [formatIndex,format]of plan.formats.entries()){
        const name=item.paths[formatIndex]!,cached=await bytesFor(name),bytes=cached??await sharp(original,{limitInputPixels:60_000_000}).rotate().resize(format.width,format.height,{fit:plan.fit,position:'centre',background:plan.background}).flatten({background:plan.background}).jpeg({quality:92}).toBuffer(),w=Math.round(300*format.width/format.height)
        if(!cached)await save(name,bytes,{id:'package-'+hash(task.taskId+name).slice(0,32),kind:'image',name:item.name+' · '+format.id,x,y,w,h:300,mime:'image/jpeg',naturalWidth:format.width,naturalHeight:format.height,contentPackage:{version:1,taskId:task.taskId,sourceItemId:item.itemId,format:format.id}})
        entries.push({name:name.slice(path.posix.dirname(plan.directory)==='.'?0:path.posix.dirname(plan.directory).length+1),bytes});x+=w+24
      }
      const name=item.paths.at(-1)!,cached=await bytesFor(name),bytes=cached??Buffer.from(item.caption,'utf8')
      if(!cached)await save(name,bytes,{id:'package-'+hash(task.taskId+name).slice(0,32),kind:'text',name:item.name+' · caption',text:item.caption,x:Number(anchor?.x??80),y:y+320,w:x-Number(anchor?.x??80)-24,h:80,fontSize:20,contentPackage:{version:1,taskId:task.taskId,sourceItemId:item.itemId}})
      entries.push({name:name.slice(path.posix.dirname(plan.directory)==='.'?0:path.posix.dirname(plan.directory).length+1),bytes})
    }
    const manifestName=plan.directory+'/manifest.json',manifest=(await bytesFor(manifestName))??Buffer.from(JSON.stringify({version:1,fit:plan.fit,background:plan.background,formats:plan.formats,items:plan.items.map(item=>({sourceItemId:item.itemId,sourceChecksum:task.inputs.find(row=>row.itemId===item.itemId)!.checksum,caption:item.caption,files:item.paths.map(name=>({path:name.slice(plan!.directory.length+1),checksum:plan!.ready[name]!.checksum,bytes:plan!.ready[name]!.bytes}))}))},null,2)+'\n')
    if(!plan.ready[manifestName])await save(manifestName,manifest)
    entries.push({name:path.posix.basename(plan.directory)+'/manifest.json',bytes:manifest})
    if(!await bytesFor(plan.archivePath))await save(plan.archivePath,packageZip(entries))
    if(plan.status!=='ready')task=await this.engine.options.journal.mutate(task.taskId,entry=>{entry.workspaceDraft!.contentPackage!.status='ready'},{type:'workspace.content_package.ready',payload:{path:plan!.directory,files:plan!.files.length,imageGenerationCalls:0}})
    return {path:plan.directory,archivePath:plan.archivePath,staged:true,files:plan.files,originalsUnchanged:true,imageGenerationCalls:0}
  }
  async assertForApply(task:AgentTaskRecord,view:Pick<WorkspaceDraftView,'files'|'canvas'>){
    if(task.input.workspaceStage17===true)return this.engine.contentPackageRevisions.assertForApply(task,view)
    const plan=task.workspaceDraft?.contentPackage
    if(!plan||plan.status!=='ready'||view.files.length!==plan.files.length||view.files.some(f=>!plan.ready[f.path]||f.afterChecksum!==plan.ready[f.path]!.checksum)||view.canvas.length!==plan.items.length*(plan.formats.length+1)||view.canvas.some(item=>!item.linkedPath||!plan.ready[item.linkedPath]))throw pathConflict('Apply the complete unchanged package, including its manifest, ZIP and canvas copies')
    await this.unchanged(task);await this.destination(task,plan)
  }
}
