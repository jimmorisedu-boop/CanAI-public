import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import type { AgentTaskRecord } from '../agents/types.js'
import type { ToolExecutionContext } from '../agents/tool-shared.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { ContentPackageRecord } from './content-package.js'
import type { ContentPackageQuote, ContentPackagePosition, ContentPackageVariant } from '../../../packages/workspace-changes/contentPackage.js'
import type { WorkspaceDraftView } from '../../../packages/workspace-drafts/contract.js'
import { canvasVersion } from '../../../packages/workspace-changes/canvas.js'
import { boundedRead, hash, safePath } from '../workspace-exec/io.js'
import { mediaFileName, resolveMediaInAsync } from '../mediaLayout.js'
import { config } from '../config.js'
import { pathConflict } from './path-io.js'
import { assertPackageVersion } from './package-version.js'
import { packageZip } from './package-zip.js'

export class WorkspaceContentPackageRevisions {
  constructor(private readonly engine:WorkspaceDraftEngine){}
  private async source(taskId:string){
    const task=await this.engine.get(taskId),pin=(task.input.workspaceContentPackage as unknown as ContentPackageQuote)?.edit
    if(task.packageId!=='canai.workspace-assistant'||task.installationId||task.taskType!=='workspace-chat'||task.projectRef.source!=='local'||task.input.workspaceStage17!==true||!pin||!task.workspaceDraft||['applied','discarded'].includes(task.workspaceDraft.status))throw pathConflict('A new admitted package revision is required')
    const base=await this.engine.get(pin.baseTaskId),parent=base.workspaceDraft?.contentPackage
    if(!parent||parent.edit||base.workspaceDraft?.status!=='applied'||base.projectRef.id!==task.projectRef.id||base.input.conversationId!==task.input.conversationId||base.workspaceBinding?.bindingId!==task.workspaceBinding?.bindingId||JSON.stringify(Object.keys(pin.files).sort())!==JSON.stringify([...parent.files].sort()))throw pathConflict('The package revision does not match its saved source')
    await this.engine.assertRoot(task)
    if(pin.refinement)await this.engine.packageRefinements.assertParent(task)
    return {task,pin,parent,base}
  }
  async prepare(input:AgentTaskRecord,args:Record<string,unknown>,operationId:string,context?:ToolExecutionContext){
    const {task,pin,parent}=await this.source(input.taskId)
    const targets=pin.targets??[pin],batch=Boolean(pin.targets),values=batch?args.edits:[args]
    if(batch&&(Object.keys(args).some(k=>k!=='edits')||!Array.isArray(values)||values.length!==targets.length))throw pathConflict('Revise every admitted package variant together in one edits list')
    await assertPackageVersion(this.engine,task,pin)
    const manifestPath=parent.directory+'/manifest.json'
    const scoped=await this.engine.scope(task),previousManifest=(await boundedRead(await safePath(scoped.workspaceBinding!.root,manifestPath))).toString('utf8')
    if(hash(Buffer.from(previousManifest))!==pin.files[manifestPath])throw pathConflict('The frozen package manifest changed')
    const manifest=JSON.parse(previousManifest),items:ContentPackageRecord['items']=[],captions=new Map<string,string>(),variants:ContentPackageVariant[]=[]
    for(const [at,target]of targets.entries()){
      const value=(values as Record<string,unknown>[])[at]
      if(!value||Object.keys(value).some(k=>!['itemId','format','caption','fit','position','background'].includes(k))||value.itemId!==target.imageItemId||value.format!==target.format)throw pathConflict('Revise only the admitted package material and format in its displayed order')
      const image=task.inputs.find(row=>row.itemId===target.imageItemId)?.canvasImageSource,caption=task.inputs.find(row=>row.itemId===target.captionItemId)?.canvasTextSource
      if(!image||!caption)throw pathConflict('The exact current image and caption must be captured')
      const item=parent.items[target.materialIndex]!,index=parent.formats.findIndex(f=>f.id===target.format),imagePath=item?.paths[index],captionPath=item?.paths.at(-1)
      if(!imagePath||!captionPath||!baseCardMatches(image,imagePath)||!baseCardMatches(caption,captionPath))throw pathConflict('The package target does not match its saved paths')
      const proposed=pin.refinement?.proposal[at]
      const previous=proposed?.variant??manifest.items?.[target.materialIndex]?.variants?.[target.format]
      const text=value.caption??proposed?.caption??caption.text,fit=value.fit??previous?.fit??parent.fit,position=value.position??previous?.position??'centre',rawBackground=value.background??previous?.background??parent.background
      const background=typeof rawBackground==='string'&&/^[a-f0-9]{6}$/iu.test(rawBackground)?'#'+rawBackground:rawBackground
      if(typeof text!=='string'||!text.trim()||text.length>1200||!['contain','cover'].includes(String(fit))||!['centre','north','south','east','west'].includes(String(position))||typeof background!=='string'||!/^#[a-f0-9]{6}$/iu.test(background))throw pathConflict('Use a short caption, contain/cover, an admitted crop position and a six-digit colour')
      if(captions.has(captionPath)&&captions.get(captionPath)!==text.trim())throw pathConflict('All formats of one material share one final caption')
      captions.set(captionPath,text.trim())
      const variant={format:target.format,fit:fit as 'contain'|'cover',position:position as ContentPackagePosition,background};variants.push(variant)
      items.push({itemId:target.imageItemId,name:item.name,sourceSrc:String(image.src),caption:text.trim(),paths:[imagePath,captionPath],...(batch?{variant}:{})})
    }
    const first=variants[0]!,requestHash=batch?hash(JSON.stringify({targets,items})):hash(JSON.stringify({itemId:pin.imageItemId,format:pin.format,text:items[0]!.caption,fit:first.fit,position:first.position,background:first.background})),prior=task.workspaceDraft!.contentPackage
    if(prior){if(prior.requestHash!==requestHash)throw pathConflict('The approved package revision cannot change');return {preparationId:prior.preparationId,reviewId:prior.reviewId,path:prior.directory}}
    const plan:ContentPackageRecord={preparationId:operationId,reviewId:'package-review-'+hash(operationId).slice(0,32),revision:1,requestHash,status:'prepared',directory:parent.directory,archivePath:parent.archivePath,fit:first.fit,background:first.background,formats:parent.formats.filter(f=>targets.some(t=>t.format===f.id)),items,files:[...new Set(items.flatMap(item=>item.paths)),manifestPath,parent.archivePath],allFiles:[...parent.files],previousManifest,ready:{},edit:{baseTaskId:pin.baseTaskId,materialIndex:pin.materialIndex,format:pin.format,imageItemId:pin.imageItemId,captionItemId:pin.captionItemId,position:first.position,...(batch?{targets}: {})}}
    await context?.assertTaskActive?.()
    const commit=()=>this.engine.options.journal.mutate(task.taskId,t=>{t.workspaceDraft!.contentPackage=plan},{type:'workspace.content_package_revision.prepared',payload:{operationId,baseTaskId:pin.baseTaskId,itemId:pin.imageItemId,format:pin.format,targets,files:plan.files,imageGenerationCalls:0}})
    if(context?.canCommit)await context.canCommit(commit);else await commit()
    return {preparationId:operationId,reviewId:plan.reviewId,path:plan.directory}
  }
  async stage(input:AgentTaskRecord,args:Record<string,unknown>,operationId:string,context?:ToolExecutionContext){
    const {task,pin,parent,base}=await this.source(input.taskId)
    let plan=task.workspaceDraft!.contentPackage!
    if(!plan?.edit||Object.keys(args).some(k=>k!=='preparationId')||args.preparationId!==plan.preparationId||!task.reviews.some(r=>r.reviewId===plan.reviewId&&r.revision===1&&r.stageId==='workspace-content-package'&&r.status==='approved'))throw pathConflict('Approve this exact package revision before formatting')
    await assertPackageVersion(this.engine,task,pin)
    const scoped=await this.engine.scope(task),mediaDir=this.engine.options.mediaDir??config.mediaDir
    const bytesFor=async(name:string)=>{const bytes=await boundedRead(await safePath(scoped.workspaceBinding!.root,name));if(hash(bytes)!==(plan.ready[name]?.checksum??pin.files[name]))throw pathConflict('A private package output changed; it will not be overwritten');return bytes}
    const save=async(name:string,bytes:Buffer,before?:Record<string,unknown>)=>{
      if(plan.ready[name]){await bytesFor(name);return}
      await context?.assertTaskActive?.()
      const checksum=hash(bytes),changed=checksum!==pin.files[name],src=changed&&before?.kind==='image'?'/media/workspace-package-'+checksum+'.jpg':undefined
      const after=before?{...structuredClone(before),...(src?{src}:{}),...(before.kind==='text'?{text:bytes.toString('utf8')}:{})}:undefined
      const commit=async()=>{
        if(src){const target=await safePath(mediaDir,mediaFileName(src),true,true);try{await fs.writeFile(target,bytes,{flag:'wx'})}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||hash(await boundedRead(target))!==checksum)throw error}}
        if(changed)await this.engine.options.files.publishOutput(task.projectRef.id,name,bytes,plan.preparationId+'-out-'+hash(name).slice(0,16),scoped.workspaceBinding!,pin.files[name])
        const updated=await this.engine.options.journal.mutate(task.taskId,t=>{
          t.workspaceDraft!.contentPackage!.ready[name]={checksum,bytes:bytes.length,...(src?{src}:{})}
          if(changed&&after&&before){t.workspaceCanvasChanges??=[];if(!t.workspaceCanvasChanges.some(row=>row.itemId===before.id))t.workspaceCanvasChanges.push({itemId:String(before.id),operationId:plan.preparationId+'-canvas-'+hash(name).slice(0,16),before:structuredClone(before),after,linkedFile:{path:name,beforeChecksum:pin.files[name]!,afterChecksum:checksum},applied:false,delivered:false})}
        },{type:'workspace.content_package_revision.output',payload:{path:name,checksum,bytes:bytes.length,changed}})
        plan=updated.workspaceDraft!.contentPackage!
      }
      if(context?.canCommit)await context.canCommit(commit);else await commit()
    }
    const targets=pin.targets??[pin],sources=new Map<number,{bytes:Buffer;checksum:string}>()
    for(const [index,target]of targets.entries()){
      const item=plan.items[index]!,settings=item.variant??{format:target.format,fit:plan.fit,position:plan.edit!.position,background:plan.background},format=plan.formats.find(f=>f.id===target.format)!
      let original=sources.get(target.materialIndex)
      if(!original){
        const material=parent.items[target.materialIndex]!,source=base.inputs.find(i=>i.itemId===material.itemId)!,artifact=base.artifacts.find(a=>a.artifactId===source.artifactId&&a.checksum===source.checksum&&a.revision===source.revision)
        if(!artifact)throw pathConflict('The saved original package image is unavailable')
        const bytes=await boundedRead(await resolveMediaInAsync(mediaDir,mediaFileName(artifact.mediaSrc)))
        if(hash(bytes)!==source.checksum)throw pathConflict('The saved original image checksum changed')
        original={bytes,checksum:source.checksum};sources.set(target.materialIndex,original)
      }
      const [imagePath,captionPath]=item.paths
      if(!plan.ready[imagePath!])await save(imagePath!,await sharp(original.bytes,{limitInputPixels:60_000_000}).rotate().resize(format.width,format.height,{fit:settings.fit,position:settings.position,background:settings.background}).flatten({background:settings.background}).jpeg({quality:92}).toBuffer(),task.inputs.find(i=>i.itemId===target.imageItemId)!.canvasImageSource)
      else await bytesFor(imagePath!)
      await save(captionPath!,Buffer.from(item.caption),task.inputs.find(i=>i.itemId===target.captionItemId)!.canvasTextSource)
    }
    if(!plan.items.flatMap(item=>item.paths).some(name=>plan.ready[name]!.checksum!==pin.files[name]))throw pathConflict('The requested revision has no image or caption changes')
    const manifestPath=plan.directory+'/manifest.json'
    if(!plan.ready[manifestPath]){
      const manifest=JSON.parse(plan.previousManifest!)
      for(const [index,target]of targets.entries()){
        const item=manifest.items[target.materialIndex],selected=plan.items[index]!,settings=selected.variant??{fit:plan.fit,position:plan.edit!.position,background:plan.background}
        item.caption=selected.caption
        for(const file of item.files){const full=plan.directory+'/'+file.path;if(plan.ready[full]){file.checksum=plan.ready[full]!.checksum;file.bytes=plan.ready[full]!.bytes}}
        item.variants={...item.variants,[target.format]:{fit:settings.fit,position:settings.position,background:settings.background,sourceChecksum:sources.get(target.materialIndex)!.checksum}}
      }
      await save(manifestPath,Buffer.from(JSON.stringify(manifest,null,2)+'\n'))
    }
    const entries=[]
    for(const name of plan.allFiles!.filter(name=>name!==plan.archivePath)){const bytes=await bytesFor(name);entries.push({name:name.slice(path.posix.dirname(plan.directory)==='.'?0:path.posix.dirname(plan.directory).length+1),bytes})}
    await save(plan.archivePath,packageZip(entries))
    if(plan.status!=='ready')await this.engine.options.journal.mutate(task.taskId,t=>{
      const p=t.workspaceDraft!.contentPackage!
      p.files=Object.keys(p.ready).filter(name=>p.ready[name]!.checksum!==pin.files[name]);p.versionFiles={...pin.files,...Object.fromEntries(Object.entries(p.ready).map(([name,row])=>[name,row.checksum]))}
      p.versionCanvas={...pin.canvas,...Object.fromEntries((t.workspaceCanvasChanges??[]).map(row=>[row.itemId,hash(canvasVersion(row.after))]))};p.status='ready'
    },{type:'workspace.content_package_revision.ready',payload:{baseTaskId:pin.baseTaskId,format:pin.format,targets,imageGenerationCalls:0}})
    return {path:plan.directory,archivePath:plan.archivePath,staged:true,originalsUnchanged:true,imageGenerationCalls:0}
  }
  async assertForApply(task:AgentTaskRecord,view:Pick<WorkspaceDraftView,'files'|'canvas'>){
    const plan=task.workspaceDraft?.contentPackage,pin=(task.input.workspaceContentPackage as unknown as ContentPackageQuote)?.edit
    const expected=[...new Set(plan?.items.flatMap(item=>item.paths).filter(name=>plan.ready[name]?.checksum!==pin?.files[name])??[])],ids=(pin?.targets??(pin?[pin]:[])).flatMap(t=>[t.imageItemId,t.captionItemId])
    if(!plan?.edit||!pin||plan.status!=='ready'||view.files.length!==plan.files.length||view.files.some(f=>!plan.files.includes(f.path)||f.afterChecksum!==plan.ready[f.path]?.checksum)||view.canvas.length!==expected.length||view.canvas.some(c=>!ids.includes(c.itemId)||!c.linkedPath||!expected.includes(c.linkedPath)||hash(canvasVersion(c.snapshot))!==plan.versionCanvas?.[c.itemId]))throw pathConflict('Apply the complete package revision with its manifest and ZIP')
    await assertPackageVersion(this.engine,task,pin)
  }
  async assertRemainder(task:AgentTaskRecord){
    const pin=(task.input.workspaceContentPackage as unknown as ContentPackageQuote)?.edit,plan=task.workspaceDraft?.contentPackage
    if(!pin||!plan?.edit)throw pathConflict('The saved package revision is unavailable')
    await assertPackageVersion(this.engine,task,pin,plan.files,(task.workspaceCanvasChanges??[]).map(c=>c.itemId))
  }
}

function baseCardMatches(card:Record<string,unknown>,name:string){
  return ((card.workspaceImageFile??card.workspaceTextFile) as {path?:string}|undefined)?.path===name
}
