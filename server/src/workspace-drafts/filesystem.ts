import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { DraftFilesystem, PathEntry, PathTransaction } from './path-types.js'
import type { WorkspaceTaskChangesView } from '../../../packages/workspace-changes/taskContract.js'
import { pathConflict, pathState } from './path-io.js'
import { desiredVersion, pathDepth, preflightPaths } from './path-plan.js'
import { writePath } from './path-write.js'
import { filesystemReview } from './path-review.js'

/** Original-folder publication/history for new tasks. Every removed byte has a private saved version. */
export class WorkspaceDraftFilesystem {
  constructor(private readonly engine: WorkspaceDraftEngine) {}
  review(task: AgentTaskRecord) { return filesystemReview(this.engine, task) }
  async run(task: AgentTaskRecord, action: 'apply' | 'undo' | 'redo', requestId: string, proposed?: DraftFilesystem, fingerprint?: string, selection?: string[]): Promise<Omit<WorkspaceTaskChangesView, 'taskId'>> {
    const initial = task.workspaceDraft?.filesystem ?? proposed
    if (!initial) throw pathConflict('The saved filesystem plan is missing')
    return this.engine.options.files.withPathVersions(task.projectRef.id, task.workspaceBinding!, initial.entries.map(row => row.path), async () => {
      task = await this.engine.get(task.taskId)
      const full = task.workspaceDraft?.filesystem ?? proposed!
      const prior=full.requests[requestId]
      if(prior&&JSON.stringify(selection)!==JSON.stringify(prior.selection))throw pathConflict('This filesystem request has a different selection')
      const selected=selection&&action==='redo'?[...selection,...full.entries.filter(row=>row.after?.kind==='directory'&&selection.some(name=>name.startsWith(row.path+'/'))&&(full.entryStates?.[row.path]??full.status)==='undone').map(row=>row.path)]:selection
      const paths=prior?.paths??(prior?prior.progress.map(row=>row.path):selected)??(action==='apply'?full.entries.map(row=>row.path):full.entries.filter(row=>(full.entryStates?.[row.path]??full.status)===(action==='undo'?'applied':'undone')).map(row=>row.path))
      let plan = {...full,entries:full.entries.filter(row=>paths.includes(row.path))}
      if(paths.length!==plan.entries.length||!paths.length&&action!=='apply')throw pathConflict('The selected file versions are unavailable or already restored')
      let transaction = plan.requests[requestId]
      if (transaction && transaction.action !== action) throw pathConflict('This request ID belongs to another filesystem action')
      if (transaction?.status === 'done') return this.review({...task,workspaceDraft:{...task.workspaceDraft!,filesystem:plan}})
      if (transaction?.status === 'error') throw pathConflict(transaction.error ?? 'This request conflicted; review before trying a new request')
      const other = Object.values(plan.requests).find(row => row.requestId !== requestId && ['prepared', 'committing'].includes(row.status))
      if (other) throw pathConflict('Resume the saved filesystem change before starting another')
      if (!transaction && action!=='apply' && plan.entries.some(row=>(full.entryStates?.[row.path]??full.status)!==(action==='undo'?'applied':'undone'))) throw pathConflict('The filesystem action is already applied or undone')
      if(!transaction&&action==='apply'&&plan.status!=='undone')throw pathConflict('The filesystem action is already applied')
      const states = await preflightPaths(this.engine, task, plan, action, requestId)
      if (!transaction) {
        transaction = { requestId, action, paths,...(selection?{selection}:{}), status: 'prepared', at: Date.now(), progress: plan.entries.map(row => ({ path: row.path, phase: 'pending', ...(states.get(row.path) ? { sourceIdentity: states.get(row.path)!.identity } : {}) })) }
        const saved = transaction
        task = await this.engine.options.journal.mutate(task.taskId, entry => {
          entry.workspaceDraft!.filesystem ??= structuredClone(full)
          entry.workspaceDraft!.filesystem!.requests[requestId] = saved
          if (action === 'apply') {
            entry.workspaceDraft!.status = 'applying'
            entry.workspaceDraft!.application = { requestId, phase: 'files', fingerprint: fingerprint!, at: Date.now(), files: plan.entries.filter(row => row.before?.kind === 'file' || row.after?.kind === 'file').map(row => ({ path: row.path, beforeChecksum: row.before?.kind === 'file' ? row.before.checksum : null, afterChecksum: row.after?.kind === 'file' ? row.after.checksum : null, beforeBytes: row.before?.kind === 'file' ? row.before.bytes : 0, afterBytes: row.after?.kind === 'file' ? row.after.bytes : 0, operationId: row.operationId })) }
          }
        }, { type: 'workspace.paths.prepared', payload: { requestId, action, paths: plan.entries.length } })
      }
      await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.filesystem!.requests[requestId]!.status = 'committing' })
      plan = {...(await this.engine.get(task.taskId)).workspaceDraft!.filesystem!,entries:plan.entries}
      const order = (row: PathEntry) => desiredVersion(row, action)?.kind === 'directory' ? 0 : desiredVersion(row, action)?.kind === 'file' ? 1 : row.before?.kind === 'directory' || row.after?.kind === 'directory' ? 3 : 2
      const entries = [...plan.entries].sort((a, b) => order(a) - order(b) || (order(a) === 3 ? pathDepth(b.path) - pathDepth(a.path) : pathDepth(a.path) - pathDepth(b.path)) || a.path.localeCompare(b.path))
      for (const row of entries) {
        task = await this.engine.get(task.taskId)
        const progress = task.workspaceDraft!.filesystem!.requests[requestId]!.progress.find(item => item.path === row.path)!
        if (progress.phase === 'done') continue
        const recovering = progress.phase === 'claimed'
        await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.filesystem!.requests[requestId]!.progress.find(item => item.path === row.path)!.phase = 'claimed' })
        const state = await writePath(this.engine, task, row, action, progress, recovering)
        await this.engine.options.journal.mutate(task.taskId, entry => {
          const item = entry.workspaceDraft!.filesystem!.requests[requestId]!.progress.find(item => item.path === row.path)!
          item.phase = 'done'; item.desiredIdentity = state?.identity
          if (action === 'apply') { const file = entry.workspaceDraft!.application!.files.find(item => item.path === row.path); if (file) { file.done = true; file.changeId = row.operationId } }
        }, { type: 'workspace.paths.committed', payload: { requestId, action, path: row.path, kind: state?.kind ?? 'missing' } })
      }
      const identities: NonNullable<DraftFilesystem['identities']> = {}
      for (const row of entries) { const state = await pathState(task.workspaceBinding!.root, row.path); if (state) identities[row.path] = state.identity }
      const updated = await this.engine.options.journal.mutate(task.taskId, entry => {
        const fs = entry.workspaceDraft!.filesystem!
        fs.entryStates??=Object.fromEntries(fs.entries.map(row=>[row.path,fs.status==='undone'?'undone':'applied']))
        for(const row of entries)fs.entryStates[row.path]=action==='undo'?'undone':'applied'
        const states=Object.values(fs.entryStates)
        fs.status=states.every(state=>state==='applied')?'applied':states.every(state=>state==='undone')?'undone':'mixed'
        fs.identities = {...fs.identities,...identities}
        fs.requests[requestId]!.status = 'done'; fs.requests[requestId]!.at = Date.now()
      }, { type: 'workspace.paths.completed', payload: { requestId, action, paths: entries.length } })
      return this.review({...updated,workspaceDraft:{...updated.workspaceDraft!,filesystem:{...updated.workspaceDraft!.filesystem!,entries:plan.entries}}})
    })
  }
}
