import type {AgentTaskRecord} from '../agents/types.js'
import type {WorkspaceDraftEngine} from './engine.js'
import type {ContentPackageQuote} from '../../../packages/workspace-changes/contentPackage.js'
import type {PackageMaterialVersion,PackageSelectionState} from './package-selection-types.js'
import {readBlob,putBlob} from './snapshot.js'
import {composePackage,selectionRows} from './package-selection-model.js'
import {pathConflict} from './path-io.js'

export function materialVersions(state:PackageSelectionState):Record<string,PackageMaterialVersion[]>{
  return state.versions??Object.fromEntries(state.groups.map(g=>[g.itemId,[{id:'initial:'+g.itemId,number:1,taskId:'',files:{...state.preparedFiles},rows:structuredClone(selectionRows(state,[g.materialIndex]))}]]))
}
export class WorkspacePackageRefinements{
  constructor(private readonly engine:WorkspaceDraftEngine){}
  pin(task:AgentTaskRecord){return (task.input.workspaceContentPackage as unknown as ContentPackageQuote)?.edit?.refinement}
  async assertParent(child:AgentTaskRecord){
    const ref=this.pin(child);if(!ref)throw pathConflict('This task is not a material revision')
    const parent=await this.engine.get(ref.taskId),state=parent.workspaceDraft?.contentPackage?.selection
    if(parent.projectRef.source!=='local'||parent.projectRef.id!==child.projectRef.id||parent.input.conversationId!==child.input.conversationId||parent.workspaceBinding?.bindingId!==child.workspaceBinding?.bindingId||parent.state!=='succeeded'||parent.workspaceDraft?.status==='applied'||parent.workspaceDraft?.status==='discarded'||parent.workspaceDraft?.application||!state||state.pending||state.revision!==ref.revision||!state.groups.some(g=>g.itemId===ref.itemId))throw pathConflict('The source draft changed or closed; its existing versions are preserved')
    const view=await this.engine.packageSelections.reviewDraft(parent)
    if(!view.packageSelection?.canSelect)throw pathConflict(view.conflict??'The source draft is unavailable')
    return {parent,state,ref}
  }
  async review(child:AgentTaskRecord){
    const ref=this.pin(child)!,parent=await this.engine.get(ref.taskId),state=parent.workspaceDraft?.contentPackage?.selection
    const versions=state?materialVersions(state)[ref.itemId]??[]:[],saved=versions.find(v=>v.taskId===child.taskId)
    const prior=ref.previous??(saved?versions.find(v=>v.number===saved.number-1)?.rows??[]:state?selectionRows(state,[state.groups.find(g=>g.itemId===ref.itemId)?.materialIndex??-1]):[]).map(r=>({itemId:r.itemId,snapshot:r.after}))
    let conflict:string|undefined
    try{await this.assertParent(child)}catch(error){conflict=error instanceof Error?error.message:'The draft changed'}
    const adopted=state&&Object.values(materialVersions(state)).flat().some(v=>v.taskId===child.taskId)
    return {taskId:parent.taskId,itemId:ref.itemId,canAdopt:child.state==='succeeded'&&child.workspaceDraft?.contentPackage?.status==='ready'&&!conflict&&!adopted,adopted:Boolean(adopted),previous:prior,...(conflict&&!adopted?{conflict}:{})}
  }
  async adopt(child:AgentTaskRecord,requestId:string){
    const ref=this.pin(child);if(!ref)throw pathConflict('This is not a saved material revision')
    return this.engine.options.journal.withTaskLock(ref.taskId,async()=>{
      let parent=await this.engine.get(ref.taskId),state=parent.workspaceDraft?.contentPackage?.selection
      const old=state?.requests[requestId]
      if(old){if(old.kind!=='version'||old.versionId!==child.taskId)throw pathConflict('This request belongs to another version');await this.engine.packageSelections.resume(parent,requestId);return this.review(child)}
      const existing=state&&Object.values(materialVersions(state)).flat().find(v=>v.taskId===child.taskId)
      if(existing)return this.review(child)
      const checked=await this.assertParent(child);parent=checked.parent;state=checked.state
      if(child.state!=='succeeded'||child.workspaceDraft?.contentPackage?.status!=='ready'||child.workspaceDraft.application||['applied','discarded'].includes(child.workspaceDraft.status))throw pathConflict('Finish the saved material revision before accepting it')
      await this.engine.contentPackages.assertForApply(child,await this.engine.review(child))
      const plan=child.workspaceDraft.contentPackage,group=state.groups.find(g=>g.itemId===ref.itemId)!,pin=(child.input.workspaceContentPackage as unknown as ContentPackageQuote).edit!,targets=pin.targets??[pin]
      if(targets.some(t=>t.materialIndex!==group.materialIndex)||targets.length!==group.formats.length)throw pathConflict('The revision does not match this complete material')
      for(const checksum of Object.values(plan.versionFiles!))await putBlob(this.engine.owner(parent),await readBlob(this.engine.owner(child),checksum))
      const versions=materialVersions(state),version:PackageMaterialVersion={id:child.taskId,taskId:child.taskId,number:versions[group.itemId]!.length+1,files:{...plan.versionFiles!},rows:structuredClone(child.workspaceCanvasChanges??[])}
      if(versions[group.itemId]!.length>=20)throw pathConflict('This material has reached its saved version limit')
      versions[group.itemId]!.push(version)
      await this.choose(parent,version,requestId,ref.revision,versions)
      return this.review(await this.engine.get(child.taskId))
    })
  }
  async choose(parent:AgentTaskRecord,version:PackageMaterialVersion,requestId:string,revision:number,versions=materialVersions(parent.workspaceDraft!.contentPackage!.selection!)){
    const state=parent.workspaceDraft!.contentPackage!.selection!,group=state.groups.find(g=>versions[g.itemId]?.some(v=>v.id===version.id))!
    if(!group)throw pathConflict('Choose a saved version of this material')
    const proposal={...state,preparedFiles:{...state.preparedFiles},rows:state.rows.filter(r=>!group.paths.includes(r.linkedFile?.path??'')),versions,chosen:{...state.chosen,[group.itemId]:version.id}}
    proposal.rows.push(...structuredClone(version.rows))
    for(const name of group.paths)proposal.preparedFiles[name]=version.files[name]!
    const name=parent.workspaceDraft!.contentPackage!.directory+'/manifest.json',manifest=JSON.parse((await readBlob(this.engine.owner(parent),state.preparedFiles[name]!)).toString()),next=JSON.parse((await readBlob(this.engine.owner(parent),version.files[name]!)).toString())
    manifest.items[group.materialIndex]=next.items[group.materialIndex]
    proposal.preparedFiles[name]=await putBlob(this.engine.owner(parent),Buffer.from(JSON.stringify(manifest,null,2)+'\n'))
    proposal.preparedFiles=await composePackage(this.engine,parent,proposal,state.groups.map(g=>g.materialIndex))
    return this.engine.packageSelections.chooseVersion(parent,group.itemId,version.id,requestId,revision,{preparedFiles:proposal.preparedFiles,rows:proposal.rows,versions,chosen:proposal.chosen})
  }
}
