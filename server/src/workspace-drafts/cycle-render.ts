import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import type {AgentTaskRecord} from '../agents/types.js'
import type {WorkspaceDraftEngine} from './engine.js'
import type {CycleRepair} from './cycle-types.js'
import {readBlob,putBlob} from './snapshot.js'
import {materialVersions} from './package-refinement.js'
import {packageZip} from './package-zip.js'
import {hash,boundedRead,safePath} from '../workspace-exec/io.js'
import {mediaFileName,resolveMediaInAsync} from '../mediaLayout.js'
import {config} from '../config.js'
import {pathConflict} from './path-io.js'
import {qualityFingerprint} from './quality-local.js'

/** All byte/render intents precede private writes. No project/canvas mutation occurs here. */
export async function renderCycleRepair(engine:WorkspaceDraftEngine,input:AgentTaskRecord,id:string){
  let task=await engine.get(input.taskId),cycle=task.packageCycle!,op=cycle.repairOperations.find(o=>o.id===id)!,plan=task.workspaceDraft!.contentPackage!,owner=engine.owner(task)
  if(op.status==='done')return
  if(!op.plan)throw pathConflict('The saved repair plan is unavailable')
  if(!op.render){
    const context=await engine.packageQuality.context(task)
    if(context.fingerprint!==op.fingerprint)throw pathConflict('The private proposal changed before its automatic repair')
    const files={...context.state.scratchFiles},rows=structuredClone(context.state.rows),manifestPath=plan.directory+'/manifest.json',manifest=JSON.parse((await readBlob(owner,files[manifestPath]!)).toString()),group=context.state.groups.find(g=>g.itemId===op.itemId)!
    for(const material of op.materials){
      const settings=op.plan.variants.find(v=>v.format===material.format)!,format=manifest.formats.find((f:{id:string})=>f.id===material.format)
      const original=await boundedRead(await resolveMediaInAsync(engine.options.mediaDir??config.mediaDir,mediaFileName(material.sourceSrc)))
      if(hash(original)!==material.sourceChecksum)throw pathConflict('The frozen source image changed')
      const bytes=await sharp(original,{limitInputPixels:60_000_000}).rotate().resize(format.width,format.height,{fit:settings.fit,position:settings.position,background:settings.background}).flatten({background:settings.background}).jpeg({quality:92}).toBuffer(),checksum=await putBlob(owner,bytes)
      files[material.path]=checksum
      const row=rows.find(r=>r.linkedFile?.path===material.path)!
      row.after={...row.after,src:'/media/workspace-package-'+checksum+'.jpg'};row.linkedFile!.afterChecksum=checksum
      manifest.items[group.materialIndex].variants={...manifest.items[group.materialIndex].variants,[material.format]:{fit:settings.fit,position:settings.position,background:settings.background,sourceChecksum:material.sourceChecksum}}
    }
    const captionPath=group.paths.find(p=>p.endsWith('/caption.md'))!,caption=Buffer.from(op.plan.caption),captionChecksum=await putBlob(owner,caption),captionRow=rows.find(r=>r.linkedFile?.path===captionPath)!
    files[captionPath]=captionChecksum;captionRow.after={...captionRow.after,text:op.plan.caption};captionRow.linkedFile!.afterChecksum=captionChecksum
    const item=manifest.items[group.materialIndex];item.caption=op.plan.caption
    for(const file of item.files){const name=plan.directory+'/'+file.path;file.checksum=files[name];file.bytes=(await readBlob(owner,files[name]!)).length}
    files[manifestPath]=await putBlob(owner,Buffer.from(JSON.stringify(manifest,null,2)+'\n'))
    const prefix=path.posix.dirname(plan.directory),entries=[]
    for(const name of Object.keys(files).filter(n=>n!==plan.archivePath))entries.push({name:name.slice(prefix==='.'?0:prefix.length+1),bytes:await readBlob(owner,files[name]!)})
    files[plan.archivePath]=await putBlob(owner,packageZip(entries))
    if(Object.keys(files).every(name=>files[name]===context.state.scratchFiles[name]))throw pathConflict('The automatic repair made no change; review the finding manually')
    await engine.options.journal.mutate(task.taskId,t=>{const saved=t.packageCycle!.repairOperations.find(o=>o.id===id)!;saved.render={before:context.state.scratchFiles,after:files,rows,done:[]};saved.status='rendered'},{type:'workspace.cycle.render_prepared',payload:{repairId:id,itemId:op.itemId}})
    task=await engine.get(task.taskId);op=task.packageCycle!.repairOperations.find(o=>o.id===id)!
  }
  const render=op.render!
  if(plan.edit){
    await engine.options.journal.withTaskLock(task.taskId,async()=>{
      const current=await engine.get(task.taskId),state=current.workspaceDraft!.contentPackage!.selection!,old=state.requests[id]
      if(old){await engine.packageSelections.resume(current,id);return}
      if(qualityFingerprint(current)!==op.fingerprint)throw pathConflict('The selected proposal changed before saving the automatic version')
      const versions=structuredClone(materialVersions(state)),group=state.groups.find(g=>g.itemId===op.itemId)!
      if(versions[group.itemId]!.length>=20)throw pathConflict('The material version limit was reached')
      const version={id,taskId:'',number:versions[group.itemId]!.length+1,files:render.after,rows:render.rows.filter(r=>group.paths.includes(r.linkedFile?.path??''))}
      versions[group.itemId]!.push(version)
      await engine.packageRefinements.choose(current,version,id,state.revision,versions)
    })
  }else{
    await engine.contentPackages.assertSources(task)
    const scoped=await engine.scope(task)
    for(const [name,checksum]of Object.entries(render.after).filter(([p,s])=>render.before[p]!==s)){
      const latest=await engine.get(task.taskId),saved=latest.packageCycle!.repairOperations.find(o=>o.id===id)!,current=await engine.options.files.inspectVersion(task.projectRef.id,scoped.workspaceBinding!,name)
      if(saved.render!.done.includes(name)){if(current.checksum!==checksum)throw pathConflict('A completed automatic write changed; your manual version is preserved');continue}
      if(current.checksum!==render.before[name]&&current.checksum!==checksum)throw pathConflict('A private output changed during repair; your manual version is preserved')
      await engine.options.files.publishOutput(task.projectRef.id,name,await readBlob(owner,checksum),'cycle-write-'+hash(id+name).slice(0,48),scoped.workspaceBinding!,render.before[name])
      await engine.options.journal.mutate(task.taskId,t=>{t.packageCycle!.repairOperations.find(o=>o.id===id)!.render!.done.push(name)},{type:'workspace.cycle.private_write',payload:{repairId:id,path:name,checksum}})
    }
    const ready:typeof plan.ready={}
    for(const [name,checksum]of Object.entries(render.after))ready[name]={checksum,bytes:(await readBlob(owner,checksum)).length,...(name.endsWith('.jpg')?{src:'/media/workspace-package-'+checksum+'.jpg'}:{})}
    await engine.options.journal.mutate(task.taskId,t=>{t.workspaceDraft!.contentPackage!.ready=ready;t.workspaceCanvasChanges=render.rows;t.workspaceDraft!.contentPackage!.items.forEach(item=>{const row=render.rows.find(r=>r.linkedFile?.path===item.paths.find(p=>p.endsWith('/caption.md')));if(row)item.caption=String(row.after.text)})})
  }
  // Images are immutable media objects; material paths are still private.
  for(const row of render.rows.filter(r=>r.after.kind==='image')){const checksum=row.linkedFile!.afterChecksum!,bytes=await readBlob(owner,checksum),target=await safePath(engine.options.mediaDir??config.mediaDir,mediaFileName(String(row.after.src)),true,true);try{await fs.writeFile(target,bytes,{flag:'wx'})}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||hash(await boundedRead(target))!==checksum)throw error}}
  await engine.options.journal.mutate(task.taskId,t=>{t.packageCycle!.repairOperations.find(o=>o.id===id)!.status='done'},{type:'workspace.cycle.repair_saved',payload:{repairId:id,newImageGenerations:0}})
}
