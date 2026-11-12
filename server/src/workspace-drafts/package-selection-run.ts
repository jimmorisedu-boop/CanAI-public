import type {AgentTaskRecord} from '../agents/types.js'
import type {WorkspaceDraftEngine} from './engine.js'
import {canvasVersion} from '../../../packages/workspace-changes/canvas.js'
import {hash} from '../workspace-exec/io.js'
import {readBlob} from './snapshot.js'
import {pathConflict} from './path-io.js'
import {assertSelectionFiles,selectionCanvas,selectionRows,updateSelectionPlan} from './package-selection-model.js'

/** Intent precedes every write. Receipts distinguish recovery from a human revert. */
export async function runPackageSelection(engine:WorkspaceDraftEngine,input:AgentTaskRecord,requestId:string){
  let task=await engine.get(input.taskId),state=task.workspaceDraft!.contentPackage!.selection!,request=state.requests[requestId]!
  if(request.phase==='done')return task
  const privateDraft=['select','version'].includes(request.kind),binding=privateDraft?(await engine.scope(task)).workspaceBinding!:task.workspaceBinding!,owner=engine.owner(task)
  const beforeCanvas=selectionCanvas(task,state,privateDraft?[]:request.beforeActive),afterCanvas=selectionCanvas(task,state,privateDraft?[]:request.desired)
  try{
    const saved=await engine.boards.mutate(task.projectRef.id,async(raw)=>{
      if(!raw||typeof raw!=='object'||!Array.isArray((raw as {items?:unknown}).items))throw pathConflict('The original board is unavailable')
      const board=raw as {items:Record<string,unknown>[];archive?:Record<string,unknown>[]}
      for(const [id,version]of Object.entries(beforeCanvas)){
        const rows=board.items.filter(i=>i.id===id),actual=rows.length===1?hash(canvasVersion(rows[0])):''
        if(board.archive?.some(i=>i.id===id)||actual!==version&&!(request.phase==='canvas'&&actual===afterCanvas[id]))throw pathConflict('A package canvas card changed; your manual version is preserved: '+id)
      }
      if(privateDraft)await assertSelectionFiles(engine,task,state.baseFiles)
      // Check the entire package before its first write, including committed paths.
      for(const [name,checksum]of Object.entries(request.beforeFiles)){
        const row=request.files.find(r=>r.path===name),committed=row&&(row.done||await engine.options.files.committedWrite(task.projectRef.id,binding,row.operationId)),current=await engine.options.files.inspectVersion(task.projectRef.id,binding,name)
        if(!current.exists||current.checksum!==(committed?row!.after:checksum))throw pathConflict('A package file changed; your manual version is preserved: '+name)
      }
      await engine.options.journal.mutate(task.taskId,t=>{t.workspaceDraft!.contentPackage!.selection!.requests[requestId]!.phase='files'})
      for(const row of request.files){
        if(row.done)continue
        const result=await engine.options.files.publishOutput(task.projectRef.id,row.path,await readBlob(owner,row.after),row.operationId,binding,row.before)
        const updated=await engine.options.journal.mutate(task.taskId,t=>{
          const file=t.workspaceDraft!.contentPackage!.selection!.requests[requestId]!.files.find(r=>r.path===row.path)!
          file.done=true;file.changeId=typeof result.changeId==='string'?result.changeId:undefined
        },{type:'workspace.package_selection.file_written',payload:{requestId,kind:request.kind,path:row.path,checksum:row.after}})
        state=updated.workspaceDraft!.contentPackage!.selection!;request=state.requests[requestId]!
      }
      await assertSelectionFiles(engine,task,request.afterFiles,privateDraft)
      if(privateDraft)await assertSelectionFiles(engine,task,state.baseFiles)
      await engine.options.journal.mutate(task.taskId,t=>{t.workspaceDraft!.contentPackage!.selection!.requests[requestId]!.phase='canvas'})
      if(privateDraft)return null
      const next=board.items.map(item=>{
        const row=state.rows.find(r=>r.itemId===item.id)
        if(!row)return item
        const group=state.groups.find(g=>row.linkedFile&&g.paths.includes(row.linkedFile.path))!
        return structuredClone(request.desired.includes(group.materialIndex)?row.after:row.before!)
      })
      return canvasVersion(next)===canvasVersion(board.items)?null:{...raw as object,items:next}
    })
    if(saved==='not-found')throw pathConflict('The original board was removed')
    const proposed=request.proposal?{...state,...request.proposal}:state
    const planUpdate=privateDraft?await updateSelectionPlan(engine,task,proposed,request.afterFiles,request.desired):undefined
    const board=await engine.boards.load(task.projectRef.id),items=(board?.snapshot as {items?:{id:string}[]})?.items??[]
    task=await engine.options.journal.mutate(task.taskId,t=>{
      const draft=t.workspaceDraft!,plan=draft.contentPackage!,s=plan.selection!,r=s.requests[requestId]!
      if(privateDraft){
        if(r.proposal)Object.assign(s,r.proposal);s.selected=[...r.desired];s.scratchFiles={...r.afterFiles};s.revision++;Object.assign(plan,planUpdate);t.workspaceCanvasChanges=structuredClone(selectionRows(s,s.selected))}
      else{
        s.active=[...r.desired];plan.versionFiles={...r.afterFiles};plan.versionCanvas=selectionCanvas(t,s,s.active)
        t.workspaceCanvasChanges=structuredClone(selectionRows(s,s.selected)).map(row=>({...row,delivered:true,applied:selectionRows(s,s.active).some(active=>active.itemId===row.itemId),index:items.findIndex(i=>i.id===row.itemId)}))
        if(r.kind==='apply'){
          draft.status='applied';draft.application!.phase='done';draft.application!.error=undefined
          for(const file of draft.application!.files){const written=r.files.find(row=>row.path===file.path)!;file.done=true;file.changeId=written.changeId}
          const history=draft.history.find(h=>h.id===requestId)!;history.status='done';history.at=Date.now();history.message=undefined
        }
      }
      r.phase='done';r.error=undefined;s.pending=undefined
    },{type:'workspace.package_selection.'+(request.kind==='version'?'version_selected':request.kind==='select'?'selected':request.kind==='apply'?'applied':request.kind==='undo'?'undone':'restored'),payload:{requestId,itemId:request.itemId,materials:request.desired,files:request.files.length,modelCalls:0}})
    return task
  }catch(error){
    await engine.options.journal.mutate(task.taskId,t=>{t.workspaceDraft!.contentPackage!.selection!.requests[requestId]!.error=error instanceof Error?error.message.slice(0,500):'Package action interrupted'},{type:'workspace.package_selection.stopped',payload:{requestId,kind:request.kind}})
    throw error
  }
}
