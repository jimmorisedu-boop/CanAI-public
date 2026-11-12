import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { WorkspaceTaskChangesView } from '../../../packages/workspace-changes/taskContract.js'
import { bufferChangeDiff } from '../workspaceFileChanges.js'
import { readBlob } from './snapshot.js'
import { preflightPaths } from './path-plan.js'

export function pathOperationViews(task: AgentTaskRecord) {
  return Object.values(task.workspaceDraft?.pathOperations ?? {}).filter(row => row.status === 'done').map(row => ({ operationId: row.operationId, action: row.tool, kind: row.kind, source: row.source, ...(row.target ? { target: row.target } : {}), entries: row.entries.filter(entry => entry.version.kind === 'file').length, ...(row.kept ? { kept: true } : {}) }))
}
export async function filesystemReview(engine: WorkspaceDraftEngine, task: AgentTaskRecord): Promise<Omit<WorkspaceTaskChangesView, 'taskId'>> {
  const plan = task.workspaceDraft?.filesystem
  if (!plan) throw new Error('The saved filesystem change is unavailable')
  await engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
  const pending = Object.values(plan.requests).find(row => row.status === 'prepared' || row.status === 'committing')
  let conflict: string | undefined
  const errors=new Map<string,string>(),stateOf=(name:string):'applied'|'undone'=>plan.entryStates?.[name]??(plan.status==='undone'?'undone':'applied')
  for(const row of plan.entries){
    try{
      const entries=row.before?.kind==='directory'||row.after?.kind==='directory'?plan.entries.filter(item=>stateOf(item.path)===stateOf(row.path)):[row]
      await preflightPaths(engine,task,{...plan,entries},pending?.progress.some(item=>item.path===row.path)?pending.action:stateOf(row.path)==='applied'?'undo':'redo',pending?.requestId)
    }catch(error){errors.set(row.path,error instanceof Error?error.message:'The original paths changed')}
  }
  conflict=errors.values().next().value
  const history = Object.values(plan.requests).filter(row => row.action !== 'apply' && (row.status === 'done' || row.status === 'error')).map(row => ({ id: row.requestId, action: row.action as 'undo' | 'redo', status: row.status === 'done' ? 'done' as const : 'error' as const, at: row.at, ...(row.error ? { message: row.error } : {}) }))
  const files: WorkspaceTaskChangesView['files'] = []
  const directories: NonNullable<WorkspaceTaskChangesView['directories']> = []
  for (const row of plan.entries) {
    const status=stateOf(row.path),conflict=errors.get(row.path)
    if (row.before?.kind === 'directory' || row.after?.kind === 'directory') {
      directories.push({ path: row.path, kind: row.before ? 'deleted' : 'created', status, ...(conflict ? { conflict } : {}) }); continue
    }
    const before = row.before?.kind === 'file' ? await readBlob(engine.owner(task), row.before.blob) : null
    const after = row.after?.kind === 'file' ? await readBlob(engine.owner(task), row.after.blob) : Buffer.alloc(0)
    files.push({ changeId: row.operationId, operationId: row.operationId, path: row.path, kind: row.before === null ? 'created' : row.after === null ? 'deleted' : 'modified', status,
      beforeChecksum: row.before?.kind === 'file' ? row.before.checksum : null, afterChecksum: row.after?.kind === 'file' ? row.after.checksum : null,
      diff: bufferChangeDiff(before, after), canUndo: !conflict && !pending && status === 'applied', canRedo: !conflict && !pending && status === 'undone', history,
      ...(conflict ? { conflict } : {}) })
  }
  const states=plan.entries.map(row=>stateOf(row.path)),status=states.every(state=>state==='applied')?'applied':states.every(state=>state==='undone')?'undone':'mixed'
  return { files, directories, pathOperations: pathOperationViews(task), status: conflict ? 'conflict' : pending ? 'mixed' : status,
    canUndo: !conflict && !pending && states.includes('applied'), canRedo: !conflict && !pending && states.includes('undone'), history, ...(conflict ? { conflict } : {}),
    ...(pending && pending.action !== 'apply' ? { pendingAction: { requestId: pending.requestId, action: pending.action } } : {}) }
}
