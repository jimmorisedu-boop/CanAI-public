import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import type {AgentTaskRecord} from '../agents/types.js'
import type {WorkspaceDraftEngine} from './engine.js'
import type {PackageLocalQuality} from '../../../packages/workspace-drafts/quality.js'
import type {QualityMaterial} from './quality-types.js'
import {qualityRequestPending} from './quality-types.js'
import {selectionState,selectionRows,composePackage,selectionCanvas,assertSelectionFiles} from './package-selection-model.js'
import {assertPackageVersion} from './package-version.js'
import {readBlob} from './snapshot.js'
import {hash,safePath} from '../workspace-exec/io.js'
import {pathConflict} from './path-io.js'
import {packageZip} from './package-zip.js'
import type {PackageSelectionState} from './package-selection-types.js'
import {boundedRead} from '../workspace-exec/io.js'

export const qualityFingerprint=(task:AgentTaskRecord)=>hash(JSON.stringify({files:task.workspaceDraft?.contentPackage?.selection?.scratchFiles??Object.fromEntries(Object.entries(task.workspaceDraft?.contentPackage?.ready??{}).map(([p,r])=>[p,r.checksum])),selected:task.workspaceDraft?.contentPackage?.selection?.selected??task.workspaceDraft?.contentPackage?.items.map((_,i)=>i)}))
export class WorkspacePackageQuality{
  constructor(readonly engine:WorkspaceDraftEngine){}
  async context(input:AgentTaskRecord){
    if(input.packageCycle&&!input.workspaceDraft?.contentPackage?.edit){
      const task=await this.engine.get(input.taskId),plan=task.workspaceDraft?.contentPackage
      if(task.packageId!=='canai.workspace-assistant'||task.installationId||task.projectRef.source!=='local'||task.state!=='succeeded'||task.input.workspaceStage16!==true||!plan||plan.status!=='ready'||task.workspaceDraft!.status==='discarded')throw pathConflict('Finish the admitted private content package first')
      await this.engine.assertRoot(task);await this.engine.options.folders.assertBinding(task.projectRef.id,task.workspaceBinding!)
      if(task.workspaceDraft!.status!=='applied')await this.engine.contentPackages.assertForApply(task,await this.engine.review(task))
      const files=Object.fromEntries(Object.entries(plan.ready).map(([p,r])=>[p,r.checksum]))
      for(const [name,checksum]of Object.entries(files))if(hash(await boundedRead(await safePath(task.workspaceDraft!.root,name)))!==checksum)throw pathConflict('A private package file changed; your manual version is preserved: '+name)
      const rows=task.workspaceCanvasChanges??[],state:PackageSelectionState={version:1,revision:1,selected:plan.items.map((_,i)=>i),active:[],groups:plan.items.map((item,materialIndex)=>({itemId:rows.find(r=>r.linkedFile?.path===item.paths[0])!.itemId,materialIndex,name:item.name,formats:plan.formats.map(f=>f.id),paths:item.paths})),baseFiles:{},preparedFiles:files,scratchFiles:files,rows,requests:{}}
      return{task,plan,state,fingerprint:qualityFingerprint(task)}
    }
    if(!this.engine.packageSelections.enabled(input)||input.workspaceDraft?.status==='discarded')throw pathConflict('Choose a completed package draft with material selection')
    await selectionState(this.engine,input)
    const task=await this.engine.get(input.taskId),plan=task.workspaceDraft!.contentPackage!,state=plan.selection!
    if(state.pending)throw pathConflict('Resume the saved package choice before checking quality')
    await this.engine.assertRoot(task);await this.engine.options.folders.assertBinding(task.projectRef.id,task.workspaceBinding!)
    const active=task.workspaceDraft!.status==='applied'?state.active:[]
    await assertPackageVersion(this.engine,task,{files:await composePackage(this.engine,task,state,active),canvas:selectionCanvas(task,state,active)})
    if(task.workspaceDraft!.status!=='applied')await assertSelectionFiles(this.engine,task,state.scratchFiles,true)
    return {task,plan,state,fingerprint:qualityFingerprint(task)}
  }
  async check(input:AgentTaskRecord):Promise<PackageLocalQuality>{
    const checks:PackageLocalQuality['checks']=[];let fingerprint=qualityFingerprint(input)
    try{
      const {task,plan,state}=await this.context(input);fingerprint=qualityFingerprint(task)
      checks.push({name:'Original and draft versions',passed:true})
      const owner=this.engine.owner(task),manifestPath=plan.directory+'/manifest.json',manifest=JSON.parse((await readBlob(owner,state.scratchFiles[manifestPath]!)).toString()),expected=new Set<string>([manifestPath,plan.archivePath])
      if(manifest.version!==1||!Array.isArray(manifest.items)||!Array.isArray(manifest.formats))throw pathConflict('The package manifest is invalid')
      const original=plan.edit?(await this.engine.get(plan.edit.baseTaskId)).workspaceDraft!.contentPackage!:plan
      if(JSON.stringify(manifest.formats)!==JSON.stringify(original.formats)||manifest.items.length!==original.items.length)throw pathConflict('The manifest changed the admitted formats or material count')
      for(const item of manifest.items){
        if(typeof item.caption!=='string'||!item.caption.trim()||item.caption.length>1200||!Array.isArray(item.files))throw pathConflict('A package caption or inventory is invalid')
        for(const file of item.files){
          if(typeof file.path!=='string'||file.path.includes('\\')||file.path.startsWith('/')||file.path.split('/').some((p:string)=>!p||p==='.'||p==='..'))throw pathConflict('The manifest contains an invalid file path')
          const name=plan.directory+'/'+file.path,checksum=state.scratchFiles[name],bytes=checksum?await readBlob(owner,checksum):undefined
          if(expected.has(name)||!bytes||file.checksum!==checksum||file.bytes!==bytes.length)throw pathConflict('The manifest does not match its file: '+name)
          expected.add(name)
          if(name.endsWith('/caption.md')){if(bytes.toString('utf8')!==item.caption)throw pathConflict('The caption differs from its manifest: '+name)}
          else{
            const format=manifest.formats.find((f:{id:string})=>name.endsWith('/'+f.id.replace(':','x')+'.jpg'))
            const info=await sharp(bytes,{limitInputPixels:60_000_000}).metadata()
            if(!format||info.format!=='jpeg'||info.width!==format.width||info.height!==format.height)throw pathConflict('The image size or format differs from its manifest: '+name)
          }
        }
      }
      const inventory=Object.keys(state.scratchFiles).sort()
      if(JSON.stringify([...expected].sort())!==JSON.stringify(inventory))throw pathConflict('The package manifest is incomplete')
      const physical:string[]=[]
      const walk=async(relative:string)=>{for(const entry of await fs.readdir(await safePath(task.workspaceDraft!.root,relative),{withFileTypes:true})){const name=relative+'/'+entry.name;if(entry.isSymbolicLink())throw pathConflict('Linked package files cannot be checked');if(entry.isDirectory())await walk(name);else if(entry.isFile())physical.push(name);else throw pathConflict('The package contains an unsupported file')}}
      await walk(plan.directory)
      if(JSON.stringify(physical.sort())!==JSON.stringify(inventory.filter(n=>n!==plan.archivePath)))throw pathConflict('The package folder contains missing or additional files')
      checks.push({name:'Image dimensions and formats',passed:true},{name:'Captions and manifest inventory',passed:true})
      const prefix=path.posix.dirname(plan.directory),entries=[]
      for(const name of Object.keys(state.scratchFiles).filter(n=>n!==plan.archivePath))entries.push({name:name.slice(prefix==='.'?0:prefix.length+1),bytes:await readBlob(owner,state.scratchFiles[name]!)})
      if(!packageZip(entries).equals(await readBlob(owner,state.scratchFiles[plan.archivePath]!)))throw pathConflict('The ZIP does not match the complete selected package')
      checks.push({name:'ZIP contents and checksums',passed:true})
      for(const row of selectionRows(state,state.selected)){
        const link=row.linkedFile
        if(!link||state.scratchFiles[link.path]!==link.afterChecksum)throw pathConflict('A canvas proposal differs from its file')
        if(row.after.kind==='text'&&String(row.after.text)!==(await readBlob(owner,link.afterChecksum!)).toString('utf8'))throw pathConflict('A canvas caption differs from its file')
        if(row.before&&['x','y','w','h','rotation','mark'].some(k=>JSON.stringify(row.before?.[k])!==JSON.stringify(row.after[k])))throw pathConflict('A package card changed its geometry')
      }
      checks.push({name:'Canvas links, captions and geometry',passed:true})
    }catch(error){checks.push({name:'Package integrity',passed:false,message:error instanceof Error?error.message:'The package check failed'})}
    const report:PackageLocalQuality={fingerprint,at:Date.now(),passed:checks.every(c=>c.passed),checks}
    await this.engine.options.journal.mutate(input.taskId,t=>{const plan=t.workspaceDraft!.contentPackage!;plan.quality??={requests:{},reports:{}};plan.quality.local=report},{type:'workspace.quality.local',payload:{fingerprint,passed:report.passed,checks:checks.length}})
    return report
  }
  async assertApply(task:AgentTaskRecord){
    const pending=Object.values(task.workspaceDraft!.contentPackage!.quality?.requests??{}).find(qualityRequestPending)
    if(pending)throw pathConflict('Finish or resolve the saved visual quality check before Apply')
    const report=await this.check(task)
    if(!report.passed)throw pathConflict(report.checks.find(c=>!c.passed)?.message??'Local package checks failed')
  }
  async materials(task:AgentTaskRecord):Promise<QualityMaterial[]>{
    const {plan,state}=await this.context(task),owner=this.engine.owner(task),manifest=JSON.parse((await readBlob(owner,state.scratchFiles[plan.directory+'/manifest.json']!)).toString()),base=plan.edit?await this.engine.get(plan.edit.baseTaskId):task,original=base.workspaceDraft!.contentPackage!,result:QualityMaterial[]=[]
    for(const group of state.groups.filter(g=>state.selected.includes(g.materialIndex))){
      const input=base.inputs.find(i=>i.itemId===original.items[group.materialIndex]!.itemId),artifact=input&&base.artifacts.find(a=>a.artifactId===input.artifactId&&a.checksum===input.checksum)
      if(!input||!artifact)throw pathConflict('The frozen original for visual quality is unavailable')
      for(const format of group.formats){const name=group.paths.find(n=>n.endsWith('/'+format.replace(':','x')+'.jpg'))!,row=state.rows.find(r=>r.linkedFile?.path===name)
        const settings=manifest.items[group.materialIndex].variants?.[format]??{fit:original.fit,background:original.background,position:'centre'}
        result.push({itemId:group.itemId,imageItemId:row?.itemId??group.itemId,name:group.name,format,path:name,sourceChecksum:input.checksum,sourceSrc:artifact.mediaSrc,checksum:state.scratchFiles[name]!,caption:manifest.items[group.materialIndex].caption,variant:{fit:settings.fit,background:settings.background,position:settings.position??'centre'}})
      }
    }
    return result
  }
}
