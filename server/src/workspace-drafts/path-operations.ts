import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskRecord } from '../agents/types.js'
import type { ToolExecutionContext } from '../agents/tool-shared.js'
import type { WorkspaceDraftEngine } from './engine.js'
import type { DraftPathOperation } from './path-types.js'
import { boundedRead, hash, relativePath, safePath } from '../workspace-exec/io.js'
import { putBlob } from './snapshot.js'
import { pathConflict, pathTree, removeKnownTree, underPath } from './path-io.js'

export type PathTool = 'workspace.inspect_path' | 'workspace.move_path' | 'workspace.delete_path'
export class WorkspaceDraftPathOperations {
  constructor(private readonly engine: WorkspaceDraftEngine) {}
  async execute(input: AgentTaskRecord, tool: PathTool, args: Record<string, unknown>, operationId: string, context?: ToolExecutionContext): Promise<Record<string, unknown>> {
    const task = await this.engine.get(input.taskId)
    if (task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.input.workspaceStage10 !== true || task.input.workspaceStage9 !== true || task.installationId || task.projectRef.source !== 'local' || !task.workspaceDraft || ['applied', 'discarded'].includes(task.workspaceDraft.status)) throw pathConflict('Path operations require a new local private-draft task')
    await this.engine.assertRoot(task); await this.engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
    await context?.assertTaskActive?.()
    if ((await this.engine.options.execution.runs.list(task.taskId)).some(row => row.status === 'running' || row.status === 'starting')) throw pathConflict('Wait for or stop the active draft command')
    const allowed = tool === 'workspace.inspect_path' ? ['path'] : tool === 'workspace.move_path' ? ['path', 'targetPath', 'expectedVersion'] : ['path', 'expectedVersion', 'recursive']
    if (Object.keys(args).some(key => !allowed.includes(key))) throw pathConflict('Unexpected path-operation argument')
    const source = relativePath(args.path), root = task.workspaceDraft.root
    if (tool === 'workspace.inspect_path') {
      const tree = await pathTree(root, source, true)
      return { path: source, kind: tree.kind, version: tree.version, entries: tree.entries.slice(0, 128).map(row => ({ path: row.path, kind: row.kind, ...(row.checksum ? { checksum: row.checksum, bytes: row.bytes } : {}) })), count: tree.entries.length, truncated: tree.entries.length > 128 }
    }
    if (typeof args.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/u.test(args.expectedVersion)) throw pathConflict('Inspect the path and supply its current expectedVersion first')
    const target = tool === 'workspace.move_path' ? relativePath(args.targetPath) : undefined
    if (target && (source.toLowerCase() === target.toLowerCase() || underPath(target, source))) throw pathConflict('Use a distinct target outside the source folder')
    const argumentsHash = hash(JSON.stringify({ tool, source, target, version: args.expectedVersion, recursive: args.recursive ?? false }))
    let saved = task.workspaceDraft.pathOperations?.[operationId]
    if (saved && saved.argumentsHash !== argumentsHash) throw pathConflict('This path operation ID was already used with other arguments')
    if (saved?.status === 'done') return this.result(saved)
    if (!saved) {
      if (Object.keys(task.workspaceDraft.pathOperations ?? {}).length >= 32) throw pathConflict('The task reached its 32 path-operation allowance')
      const tree = await pathTree(root, source, true)
      if (tree.kind === 'missing' || tree.version !== args.expectedVersion) throw pathConflict('The draft source changed; inspect it again')
      if (tree.kind === 'directory' && tool === 'workspace.delete_path' && args.recursive !== true) throw pathConflict('Deleting a folder requires recursive: true after inspecting its complete inventory')
      if (target && (await pathTree(root, target, true)).kind !== 'missing') throw pathConflict('The target already exists; path moves never overwrite it')
      if (tree.entries.filter(row => row.kind === 'file').length > (target ? 32 : 64) || tree.entries.filter(row => row.kind === 'directory').length > (target ? 32 : 64)) throw pathConflict('The path operation exceeds the task change allowance')
      // A private copy omits hidden/ignored content. Refuse an incomplete whole-folder action.
      if (tree.kind === 'directory') await pathTree(task.workspaceBinding!.root, source)
      const entries: DraftPathOperation['entries'] = []
      for (const row of tree.entries) {
        if (row.kind === 'directory') entries.push({ path: row.path, version: { kind: 'directory' } })
        else {
          const body = await boundedRead(await safePath(root, row.path))
          if (hash(body) !== row.checksum) throw pathConflict('A draft file changed while its path operation was prepared')
          entries.push({ path: row.path, version: { kind: 'file', checksum: row.checksum!, bytes: body.length, blob: await putBlob(this.engine.owner(task), body) } })
        }
      }
      saved = { operationId, tool: target ? 'move' : 'delete', source, ...(target ? { target } : {}), kind: tree.kind, argumentsHash, version: tree.version, entries, status: 'prepared', at: Date.now() }
      const prepared = saved
      await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.pathOperations ??= {}; entry.workspaceDraft!.pathOperations[operationId] = prepared }, { type: 'workspace.path_operation.prepared', payload: { operationId, action: saved.tool, source, target, entries: entries.length } })
    }
    const operation = saved
    const commit = async () => {
      await this.engine.assertRoot(task)
      if (operation.tool === 'move') {
        const from = await pathTree(root, operation.source, true), to = await pathTree(root, operation.target!, true)
        if (from.kind === 'missing' && to.version === operation.version) return
        if (from.version !== operation.version || to.kind !== 'missing') throw pathConflict('A draft source or target changed during the saved move')
        const destination = await safePath(root, operation.target!, true), parent = path.posix.dirname(operation.target!)
        if (parent !== '.') { await safePath(root, parent, true); await fs.mkdir(path.dirname(destination), { recursive: true }) }
        await fs.rename(await safePath(root, operation.source), destination)
      } else {
        await removeKnownTree(root, operation.source, operation.entries.map(row => ({ path: row.path, kind: row.version.kind, ...(row.version.kind === 'file' ? { checksum: row.version.checksum } : {}) })))
      }
    }
    if (context?.canCommit) await context.canCommit(commit); else await commit()
    const done = { ...operation, status: 'done' as const }
    await this.engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.pathOperations![operationId] = done }, { type: 'workspace.path_operation.completed', payload: { operationId, action: operation.tool, source: operation.source, target: operation.target, entries: operation.entries.length } })
    return this.result(done)
  }
  private result(row: DraftPathOperation): Record<string, unknown> {
    return { operationId: row.operationId, action: row.tool, path: row.source, ...(row.target ? { targetPath: row.target } : {}), kind: row.kind, files: row.entries.filter(item => item.version.kind === 'file').length, status: 'done', draftOnly: true, version: row.version }
  }
}
