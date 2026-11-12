import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import { canvasVersion } from '../../../packages/workspace-changes/canvas.js'
import { pathConflict } from './path-io.js'
import { hash } from '../workspace-exec/io.js'

/** Host receipts, rather than model-supplied paths, define a complete package version. */
export function packageVersion(task:AgentTaskRecord){
  const plan=task.workspaceDraft?.contentPackage
  if(!plan||plan.status!=='ready'||task.workspaceDraft?.status!=='applied')throw pathConflict('Apply the content package before revising it')
  return {files:plan.versionFiles??Object.fromEntries(Object.entries(plan.ready).map(([name,row])=>[name,row.checksum])),canvas:plan.versionCanvas??Object.fromEntries((task.workspaceCanvasChanges??[]).map(row=>[row.itemId,hash(canvasVersion(row.after))]))}
}

export async function assertPackageVersion(engine:WorkspaceDraftEngine,task:AgentTaskRecord,expected:{files:Record<string,string>;canvas:Record<string,string>},exceptFiles:string[]=[],exceptItems:string[]=[]){
  await engine.options.folders.assertBinding(task.projectRef.id,task.workspaceBinding!)
  for(const [name,checksum]of Object.entries(expected.files)){
    if(exceptFiles.includes(name))continue
    const current=await engine.options.files.inspectVersion(task.projectRef.id,task.workspaceBinding!,name)
    if(!current.exists||current.checksum!==checksum)throw pathConflict('A package file changed or was undone; your manual version is preserved: '+name)
  }
  const board=(await engine.boards.load(task.projectRef.id))?.snapshot as {items?:Record<string,unknown>[]}|undefined
  for(const [id,version]of Object.entries(expected.canvas)){
    if(exceptItems.includes(id))continue
    const rows=board?.items?.filter(item=>item.id===id)
    if(rows?.length!==1||hash(canvasVersion(rows[0]))!==version)throw pathConflict('A package canvas card changed or was undone; your manual version is preserved: '+id)
  }
}
