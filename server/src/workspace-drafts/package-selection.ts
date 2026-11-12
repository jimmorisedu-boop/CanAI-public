import type {AgentTaskRecord} from '../agents/types.js'
import type {WorkspaceDraftEngine} from './engine.js'
import type {WorkspaceDraftView} from '../../../packages/workspace-drafts/contract.js'
import type {WorkspaceTaskChangesView} from '../../../packages/workspace-changes/taskContract.js'
import type {PackageMaterialChoice} from '../../../packages/workspace-changes/contentPackage.js'
import type {PackageSelectionRequest,PackageSelectionState} from './package-selection-types.js'
import {bufferChangeDiff} from '../workspaceFileChanges.js'
import {hash} from '../workspace-exec/io.js'
import {readBlob} from './snapshot.js'
import {pathConflict} from './path-io.js'
import {assertPackageVersion} from './package-version.js'
import {assertSelectionFiles,composePackage,selectionCanvas,selectionRows,selectionState} from './package-selection-model.js'
import {runPackageSelection} from './package-selection-run.js'
import {materialVersions} from './package-refinement.js'

export class WorkspacePackageSelections {
  constructor(private readonly engine:WorkspaceDraftEngine){}
  enabled(task:AgentTaskRecord){return !this.engine.packageRefinements.pin(task)&&task.input.workspaceStage19===true&&task.state==='succeeded'&&task.workspaceDraft?.contentPackage?.status==='ready'}
  pending(task:AgentTaskRecord){const state=task.workspaceDraft?.contentPackage?.selection;return state?.pending?{requestId:state.pending,...state.requests[state.pending]!}:undefined}
  private async current(task:AgentTaskRecord,state:PackageSelectionState){
    const active=task.workspaceDraft!.status==='applied'?state.active:[]
    await assertPackageVersion(this.engine,task,{files:await composePackage(this.engine,task,state,active),canvas:selectionCanvas(task,state,active)})
    if(task.workspaceDraft!.status!=='applied')await assertSelectionFiles(this.engine,task,state.scratchFiles,true)
  }
  private choices(state:PackageSelectionState,blocked:boolean):PackageMaterialChoice[]{
    return state.groups.map(group=>({...group,selected:state.selected.includes(group.materialIndex),applied:state.active.includes(group.materialIndex),canUndo:!blocked&&state.selected.includes(group.materialIndex)&&state.active.includes(group.materialIndex),canRedo:!blocked&&state.selected.includes(group.materialIndex)&&!state.active.includes(group.materialIndex)}))
  }
  private async context(input:AgentTaskRecord){
    await selectionState(this.engine,input)
    const task=await this.engine.get(input.taskId),state=task.workspaceDraft!.contentPackage!.selection!
    let conflict:string|undefined=state.pending?state.requests[state.pending]?.error:undefined
    try{if(!state.pending)await this.current(task,state)}catch(error){conflict=error instanceof Error?error.message:'The package changed'}
    return {task,state,conflict}
  }
  private async diffs(task:AgentTaskRecord,state:PackageSelectionState){
    const selected=await composePackage(this.engine,task,state,state.selected),result:WorkspaceDraftView['files']=[]
    for(const [name,checksum]of Object.entries(selected))if(checksum!==state.baseFiles[name]){
      const before=await readBlob(this.engine.owner(task),state.baseFiles[name]!),after=await readBlob(this.engine.owner(task),checksum)
      result.push({path:name,kind:'modified',beforeChecksum:state.baseFiles[name]!,afterChecksum:checksum,beforeBytes:before.length,afterBytes:after.length,diff:bufferChangeDiff(before,after)})
    }
    return result
  }
  async reviewDraft(input:AgentTaskRecord):Promise<WorkspaceDraftView>{
    const {task,state,conflict}=await this.context(input),draft=task.workspaceDraft!,applied=draft.status==='applied',pending=this.pending(task),files=await this.diffs(task,state)
    const rows=selectionRows(state,state.selected),board=await this.engine.boards.load(task.projectRef.id)
    return {taskId:task.taskId,status:applied?'applied':conflict?'conflict':draft.status,mode:draft.mode,createdAt:draft.createdAt,files,canvas:rows.map(row=>({itemId:row.itemId,name:String(row.after.name??row.itemId),kind:String(row.after.kind),snapshot:row.after,before:row.before,linkedPath:row.linkedFile?.path})),canApply:!applied&&!draft.application&&!pending&&!conflict&&state.selected.length>0,canDiscard:!applied&&!draft.application&&!pending,requiredChecks:[],checksCurrent:true,history:draft.history,
      packageSelection:{versions:Object.entries(materialVersions(state)).flatMap(([itemId,versions])=>versions.map(v=>({itemId,id:v.id,number:v.number,chosen:(state.chosen?.[itemId]??versions[0]!.id)===v.id,canvas:v.rows.map(r=>({itemId:r.itemId,snapshot:r.after}))}))),revision:state.revision,materials:this.choices(state,Boolean(conflict||pending)),canSelect:!applied&&!draft.application&&!pending&&!conflict,...(pending?{pendingRequestId:pending.requestId}:{})},
      ...(pending&&['select','apply'].includes(pending.kind)?{pendingRequestId:pending.requestId}:{}),...(conflict?{conflict}:{}),...(board?{board}:{}),...(applied?{appliedChanges:await this.reviewChanges(task)}:{})}
  }
  async reviewChanges(input:AgentTaskRecord):Promise<WorkspaceTaskChangesView>{
    const {task,state,conflict}=await this.context(input)
    if(task.workspaceDraft!.status!=='applied')throw pathConflict('Apply the selected package materials before using undo')
    const pending=this.pending(task),blocked=Boolean(conflict||pending),status=conflict?'conflict':state.active.length===0?'undone':state.active.length===state.selected.length?'applied':'mixed'
    const rows=selectionRows(state,state.selected),history=Object.entries(state.requests).filter(([,r])=>['undo','redo'].includes(r.kind)&&(r.phase==='done'||r.error)).map(([id,r])=>({id,action:r.kind as 'undo'|'redo',status:r.phase==='done'?'done' as const:'error' as const,at:r.at,...(r.error?{message:r.error}:{})}))
    const files=(await this.diffs(task,state)).map(row=>{
      const group=state.groups.find(g=>g.paths.includes(row.path)),active=group?state.active.includes(group.materialIndex):state.active.length>0
      return {changeId:'package-'+hash(task.taskId+row.path).slice(0,32),operationId:'package-'+hash(task.taskId+row.path).slice(0,32),path:row.path,kind:row.kind,status:active?'applied' as const:'undone' as const,beforeChecksum:row.beforeChecksum,afterChecksum:row.afterChecksum,diff:row.diff,canUndo:!blocked&&active,canRedo:!blocked&&!active,history:[]}
    })
    const plan=task.workspaceDraft!.contentPackage!
    return {taskId:task.taskId,status,files,canvas:rows.map(row=>{const group=state.groups.find(g=>row.linkedFile&&g.paths.includes(row.linkedFile.path))!;return{itemId:row.itemId,materialId:group.itemId,name:String(row.after.name??row.itemId),kind:String(row.after.kind),status:conflict?'conflict' as const:state.active.includes(group.materialIndex)?'applied' as const:'undone' as const,before:row.before??null,after:row.after,linkedPath:row.linkedFile?.path}}),packageMaterials:this.choices(state,blocked).map(g=>({...g,paths:[...g.paths,plan.directory+'/manifest.json',plan.archivePath]})),canUndo:!blocked&&state.active.length>0,canRedo:!blocked&&state.active.length<state.selected.length,history,...(conflict?{conflict}:{}),...(pending?{pendingAction:{requestId:pending.requestId,action:pending.kind==='undo'?'undo':'redo',message:pending.error}}:{})}
  }
  async resume(task:AgentTaskRecord,requestId:string){return runPackageSelection(this.engine,task,requestId)}
  async chooseVersion(task:AgentTaskRecord,itemId:string,versionId:string,requestId:string,revision:number,proposal:NonNullable<PackageSelectionRequest['proposal']>){
    await this.request(task,'version',requestId,revision,itemId,undefined,{versionId,proposal});return this.reviewDraft(await this.engine.get(task.taskId))
  }
  async select(task:AgentTaskRecord,itemId:string,include:boolean,requestId:string,revision?:number){
    await this.request(task,'select',requestId,revision,itemId,include)
    return this.reviewDraft(await this.engine.get(task.taskId))
  }
  async apply(task:AgentTaskRecord,requestId:string,revision?:number){
    await this.request(task,'apply',requestId,revision)
    return this.reviewDraft(await this.engine.get(task.taskId))
  }
  async revert(task:AgentTaskRecord,action:'undo'|'redo',requestId:string,revision?:number,itemId?:string){
    await this.request(task,action,requestId,revision,itemId)
    return {...await this.reviewChanges(await this.engine.get(task.taskId)),board:(await this.engine.boards.load(task.projectRef.id))!}
  }
  private async request(input:AgentTaskRecord,kind:PackageSelectionRequest['kind'],requestId:string,revision?:number,itemId?:string,include?:boolean,version?:Pick<PackageSelectionRequest,'versionId'|'proposal'>){
    if(!/^[A-Za-z0-9_.:-]{1,200}$/u.test(requestId))throw pathConflict('Invalid package selection request')
    await selectionState(this.engine,input)
    let task=await this.engine.get(input.taskId);const state=task.workspaceDraft!.contentPackage!.selection!,prior=state.requests[requestId],group=itemId?state.groups.find(g=>g.itemId===itemId):undefined
    if(prior){if(prior.kind!==kind||prior.itemId!==itemId||prior.include!==include||prior.versionId!==version?.versionId)throw pathConflict('This request belongs to another package action');return runPackageSelection(this.engine,task,requestId)}
    if(state.pending)throw pathConflict('Resume the saved package action before changing the selection')
    if(Object.keys(state.requests).length>=500)throw pathConflict('This package history has reached its action limit')
    if(itemId&&!group)throw pathConflict('Choose a saved material from this package')
    const applied=task.workspaceDraft!.status==='applied'
    if(['select','version'].includes(kind)&&(applied||task.workspaceDraft!.application||!group||revision!==state.revision))throw pathConflict('The package selection changed or is closed; refresh its review')
    if(kind==='apply'&&(applied||task.workspaceDraft!.application||!state.selected.length))throw pathConflict('Choose the package materials before applying')
    if(['undo','redo'].includes(kind)&&(!applied||group&&!state.selected.includes(group.materialIndex)))throw pathConflict('Only accepted package materials can be undone or restored')
    const board=await this.engine.boards.load(task.projectRef.id)
    if(!['select','version'].includes(kind)&&(revision===undefined||board?.revision!==revision))throw pathConflict('The board changed; refresh the package review')
    await this.current(task,state)
    if(kind==='apply')await this.engine.packageQuality.assertApply(task)
    let desired:number[]
    if(kind==='version')desired=[...new Set([...state.selected,group!.materialIndex])].sort((a,b)=>a-b)
    else if(kind==='select')desired=include?[...new Set([...state.selected,group!.materialIndex])].sort((a,b)=>a-b):state.selected.filter(i=>i!==group!.materialIndex)
    else if(kind==='apply')desired=[...state.selected]
    else if(group)desired=kind==='undo'?state.active.filter(i=>i!==group.materialIndex):[...new Set([...state.active,group.materialIndex])].sort((a,b)=>a-b)
    else desired=kind==='undo'?[]:[...state.selected]
    const beforeFiles=['select','version'].includes(kind)?state.scratchFiles:await composePackage(this.engine,task,state,state.active),afterFiles=await composePackage(this.engine,task,version?.proposal?{...state,...version.proposal}:state,desired)
    const files=Object.entries(afterFiles).filter(([name,checksum])=>checksum!==beforeFiles[name]).map(([name,checksum])=>({path:name,before:beforeFiles[name]!,after:checksum,operationId:'package-choice-'+hash(task.taskId+requestId+name).slice(0,48)}))
    const request:PackageSelectionRequest={kind,...version,...(itemId?{itemId}:{}),...(include!==undefined?{include}:{}),desired,phase:'prepared',at:Date.now(),beforeFiles:{...beforeFiles},afterFiles,beforeActive:[...state.active],files}
    const appliedFiles=kind==='apply'?await Promise.all(files.map(async row=>({...row,beforeChecksum:row.before,afterChecksum:row.after,beforeBlob:row.before,afterBlob:row.after,beforeBytes:(await readBlob(this.engine.owner(task),row.before)).length,afterBytes:(await readBlob(this.engine.owner(task),row.after)).length}))):[]
    task=await this.engine.options.journal.mutate(task.taskId,t=>{
      const draft=t.workspaceDraft!,s=draft.contentPackage!.selection!;s.requests[requestId]=request;s.pending=requestId
      if(kind==='apply'){draft.status='applying';draft.application={requestId,phase:'prepared',files:appliedFiles,fingerprint:hash(JSON.stringify(afterFiles)),at:Date.now()};draft.history.push({id:requestId,action:'apply',status:'requested',at:Date.now()})}
    },{type:'workspace.package_selection.requested',payload:{requestId,kind,itemId,materials:desired,files:files.length,modelCalls:0}})
    return runPackageSelection(this.engine,task,requestId)
  }
}
