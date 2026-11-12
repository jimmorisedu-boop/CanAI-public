import path from 'node:path'
import type { AgentTaskRecord } from '../agents/types.js'
import type { ContentPackageQuote } from '../../../packages/workspace-changes/contentPackage.js'
import {canvasVersion} from '../../../packages/workspace-changes/canvas.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type {PackageSelectionState} from './package-selection-types.js'
import type {ContentPackageRecord} from './content-package.js'
import {putBlob,readBlob} from './snapshot.js'
import {hash,boundedRead,safePath} from '../workspace-exec/io.js'
import {pathConflict} from './path-io.js'
import {packageZip} from './package-zip.js'
import {assertPackageVersion} from './package-version.js'

export async function selectionState(engine:WorkspaceDraftEngine,task:AgentTaskRecord):Promise<PackageSelectionState>{
  const plan=task.workspaceDraft?.contentPackage,pin=(task.input.workspaceContentPackage as unknown as ContentPackageQuote)?.edit
  if(task.input.workspaceStage19!==true||task.packageId!=='canai.workspace-assistant'||task.installationId||task.projectRef.source!=='local'||task.taskType!=='workspace-chat'||task.state!=='succeeded'||!plan?.edit?.targets||plan.status!=='ready'||!pin?.targets)throw pathConflict('Finish an admitted batch package revision before choosing materials')
  await engine.assertRoot(task);await engine.options.folders.assertBinding(task.projectRef.id,task.workspaceBinding!)
  if(plan.selection)return plan.selection
  if(task.workspaceDraft!.application||task.workspaceDraft!.status==='applied'||task.workspaceDraft!.status==='discarded')throw pathConflict('The package selection must be saved before application')
  await assertPackageVersion(engine,task,pin)
  const preparedFiles=plan.versionFiles!,owner=engine.owner(task)
  for(const [name,checksum]of Object.entries(preparedFiles)){
    await readBlob(owner,pin.files[name]!)
    const bytes=await boundedRead(await safePath(task.workspaceDraft!.root,name));if(hash(bytes)!==checksum)throw pathConflict('A prepared package output changed; it is preserved: '+name)
    await putBlob(owner,bytes)
  }
  const groups=[...new Set(pin.targets.map(t=>t.materialIndex))].map(materialIndex=>{
    const targets=pin.targets!.filter(t=>t.materialIndex===materialIndex),indices=pin.targets!.flatMap((t,i)=>t.materialIndex===materialIndex?[i]:[])
    return {itemId:targets[0]!.imageItemId,materialIndex,name:plan.items[indices[0]!]!.name,formats:targets.map(t=>t.format),paths:[...new Set(indices.flatMap(i=>plan.items[i]!.paths))]}
  }).filter(g=>g.paths.some(name=>preparedFiles[name]!==pin.files[name]))
  const state:PackageSelectionState={version:1,revision:1,selected:groups.map(g=>g.materialIndex),active:[],groups,baseFiles:{...pin.files},preparedFiles:{...preparedFiles},scratchFiles:{...preparedFiles},rows:structuredClone(task.workspaceCanvasChanges??[]),requests:{}}
  const saved=await engine.options.journal.mutate(task.taskId,t=>{t.workspaceDraft!.contentPackage!.selection??=state},{type:'workspace.package_selection.initialized',payload:{materials:groups.map(g=>g.materialIndex),modelCalls:0}})
  return saved.workspaceDraft!.contentPackage!.selection!
}

/** All variants of a material share its caption and one manifest entry. */
export async function composePackage(engine:WorkspaceDraftEngine,task:AgentTaskRecord,state:PackageSelectionState,active:number[]){
  const plan=task.workspaceDraft!.contentPackage!,owner=engine.owner(task),files={...state.baseFiles}
  for(const group of state.groups.filter(g=>active.includes(g.materialIndex)))for(const name of group.paths)files[name]=state.preparedFiles[name]!
  if(active.length){
    const name=plan.directory+'/manifest.json',manifest=JSON.parse((await readBlob(owner,state.baseFiles[name]!)).toString()),prepared=JSON.parse((await readBlob(owner,state.preparedFiles[name]!)).toString())
    for(const index of active)manifest.items[index]=prepared.items[index]
    files[name]=await putBlob(owner,Buffer.from(JSON.stringify(manifest,null,2)+'\n'))
    const prefix=path.posix.dirname(plan.directory),entries=[]
    for(const file of Object.keys(files).filter(n=>n!==plan.archivePath))entries.push({name:file.slice(prefix==='.'?0:prefix.length+1),bytes:await readBlob(owner,files[file]!)})
    files[plan.archivePath]=await putBlob(owner,packageZip(entries))
  }
  return files
}

export function selectionRows(state:PackageSelectionState,active:number[]){
  const names=new Set(state.groups.filter(g=>active.includes(g.materialIndex)).flatMap(g=>g.paths))
  return state.rows.filter(row=>row.linkedFile&&names.has(row.linkedFile.path))
}
export function selectionCanvas(task:AgentTaskRecord,state:PackageSelectionState,active:number[]){
  const pin=(task.input.workspaceContentPackage as unknown as ContentPackageQuote).edit!,canvas={...pin.canvas}
  for(const row of selectionRows(state,active))canvas[row.itemId]=hash(canvasVersion(row.after))
  return canvas
}
export async function assertSelectionFiles(engine:WorkspaceDraftEngine,task:AgentTaskRecord,files:Record<string,string>,privateDraft=false){
  const binding=privateDraft?(await engine.scope(task)).workspaceBinding!:task.workspaceBinding!
  for(const [name,checksum]of Object.entries(files)){
    const current=await engine.options.files.inspectVersion(task.projectRef.id,binding,name)
    if(!current.exists||current.checksum!==checksum)throw pathConflict('A package file changed; your manual version is preserved: '+name)
  }
}
export async function updateSelectionPlan(engine:WorkspaceDraftEngine,task:AgentTaskRecord,state:PackageSelectionState,desiredFiles:Record<string,string>,selected:number[]){
  const ready:ContentPackageRecord['ready']={}
  for(const [name,checksum]of Object.entries(desiredFiles))if(checksum!==state.baseFiles[name])ready[name]={checksum,bytes:(await readBlob(engine.owner(task),checksum)).length}
  return {ready,files:Object.keys(ready),versionFiles:desiredFiles,versionCanvas:selectionCanvas(task,state,selected)}
}
