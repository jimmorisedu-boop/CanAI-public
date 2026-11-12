import type { AgentTaskRecord } from '../agents/types.js'
import type { ToolExecutionContext } from '../agents/tool-shared.js'
import type { WorkspaceDraftEngine } from './engine.js'
import { relativePath, hash } from '../workspace-exec/io.js'
import { pathConflict } from './path-io.js'

/** A single durable proposal binds an explicitly attached card to one UTF-8 file.
 * Originals are touched only by the common draft application. */
export class WorkspaceDraftTextEdits {
  constructor(private readonly engine: WorkspaceDraftEngine) {}
  async execute(input: AgentTaskRecord, args: Record<string, unknown>, operationId: string, context?: ToolExecutionContext): Promise<Record<string, unknown>> {
    const task = await this.engine.get(input.taskId)
    if (task.packageId !== 'canai.workspace-assistant' || task.taskType !== 'workspace-chat' || task.installationId || task.input.workspaceStage12 !== true || task.input.workspaceStage10 !== true || task.projectRef.source !== 'local' || !task.workspaceDraft || ['applied', 'discarded'].includes(task.workspaceDraft.status)) throw pathConflict('Linked text editing requires a new local draft with an attached text card')
    if (Object.keys(args).some(key => !['itemId', 'text', 'path'].includes(key)) || typeof args.itemId !== 'string' || typeof args.text !== 'string' || !args.text.trim() || args.text.length > 100_000) throw pathConflict('Supply an attached itemId, nonempty text (up to 100000 characters), and optional relative path')
    const source = task.inputs.find(row => row.itemId === args.itemId && row.kind === 'text')?.canvasTextSource
    if (!source || source.id !== args.itemId || source.kind !== 'text') throw pathConflict('Only the frozen explicitly attached text card can be edited')
    const link = source.workspaceTextFile as { projectId?: unknown; bindingId?: unknown; path?: unknown; version?: unknown } | undefined
    if (link && (link.version !== 1 || link.projectId !== task.projectRef.id || link.bindingId !== task.workspaceBinding!.bindingId)) throw pathConflict('The linked folder changed. Reconnect the original folder before editing this card')
    const name = relativePath(args.path ?? link?.path)
    if (link && name !== relativePath(link.path)) throw pathConflict('This card is linked to another file; use its existing path')
    await context?.assertTaskActive?.()
    await this.engine.assertRoot(task)
    await this.engine.options.folders.assertBinding(task.projectRef.id, task.workspaceBinding!)
    if ((await this.engine.options.execution.runs.list(task.taskId)).some(row => row.status === 'running' || row.status === 'starting')) throw pathConflict('Wait for the active draft command before editing linked text')
    const scoped = await this.engine.scope(task), files = this.engine.options.files
    const existing = task.workspaceCanvasChanges?.find(row => row.itemId === args.itemId || row.linkedFile?.path.toLowerCase() === name.toLowerCase())
    if (existing && (existing.operationId !== operationId || existing.itemId !== args.itemId || existing.after.text !== args.text || existing.linkedFile?.path !== name)) throw pathConflict('This card or file already has a proposal. Keep its original version before proposing another edit')
    const after = { ...structuredClone(source), text: args.text, workspaceTextFile: { version: 1, projectId: task.projectRef.id, bindingId: task.workspaceBinding!.bindingId, path: name } }
    let expectedChecksum = existing?.linkedFile?.beforeChecksum ?? null
    if (!existing) {
      try {
        const current = await files.execute(task.projectRef.id, 'workspace.read_text', { path: name, maxChars: 200_000 }, `${operationId}-read`, scoped.workspaceBinding)
        if (current.text !== String(source.text ?? '')) throw pathConflict('The file differs from the attached card. Review their versions before replacing either')
        expectedChecksum = String(current.checksum)
      } catch (error) { if (link || (error as { code?: string }).code !== 'WORKSPACE_FILE_NOT_FOUND') throw error }
    }
    const stage = async () => {
      if (!existing) await this.engine.options.journal.mutate(task.taskId, entry => {
        entry.workspaceCanvasChanges ??= []
        if (entry.workspaceCanvasChanges.some(row => row.itemId === args.itemId || row.linkedFile?.path.toLowerCase() === name.toLowerCase())) throw pathConflict('Another proposal already edits this card or file')
        entry.workspaceCanvasChanges.push({ itemId: args.itemId as string, operationId, before: structuredClone(source), after, linkedFile: { path: name, beforeChecksum: expectedChecksum }, applied: false, delivered: false })
      }, { type: 'workspace.text_edit.proposed', payload: { operationId, itemId: args.itemId, path: name, beforeChecksum: expectedChecksum, afterChecksum: hash(args.text as string) } })
      await files.execute(task.projectRef.id, 'workspace.write_text', { path: name, text: args.text, ...(expectedChecksum ? { expectedChecksum } : {}) }, `${operationId}-file`, scoped.workspaceBinding)
      return { itemId: args.itemId, path: name, beforeChecksum: expectedChecksum, afterChecksum: hash(args.text as string), staged: true, originalsUnchanged: true }
    }
    return context?.canCommit ? context.canCommit(stage) : stage()
  }
  /** Prevent independent file tools or Keep from separating the linked proposal. */
  async assertFiles(task: AgentTaskRecord): Promise<void> {
    for (const row of task.workspaceCanvasChanges ?? []) if (row.linkedFile) {
      const file = await this.engine.options.files.captureVersion(task.projectRef.id, { ...task.workspaceBinding!, root: task.workspaceDraft!.root, bindingId: `${task.workspaceBinding!.bindingId}:draft:${task.taskId}`, draftTaskId: task.taskId, rootIdentity: task.workspaceDraft!.identity }, row.linkedFile.path)
      if (file.checksum !== (row.linkedFile.afterChecksum ?? hash(String(row.after.text ?? '')))) throw pathConflict(`Linked card and draft file differ: ${row.linkedFile.path}`)
    }
  }
}
