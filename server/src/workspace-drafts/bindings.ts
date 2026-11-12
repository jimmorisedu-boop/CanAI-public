import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskJournal } from '../agents/journal.js'
import type { AgentTaskRecord } from '../agents/types.js'
import { WorkspaceError } from '../projectWorkspace.js'
import type { WorkspaceFolderBinding, WorkspaceFolderService } from '../workspaceFolder.js'

const denied = () => new WorkspaceError('The private task draft changed or is unavailable', 409, 'WORKSPACE_DRAFT_BINDING_CHANGED')
export class WorkspaceDraftBindings {
  constructor(private readonly folders: WorkspaceFolderService, private readonly journal: Pick<AgentTaskJournal, 'get'>, private readonly workspaceRoot: string) {}
  captureBinding = (projectId: string) => this.folders.captureBinding(projectId)
  requestSync = (projectId: string) => this.folders.requestSync(projectId)

  private async resolve(projectId: string, expected: WorkspaceFolderBinding): Promise<AgentTaskRecord> {
    const task = expected.draftTaskId ? await this.journal.get(expected.draftTaskId) : null
    if (!task?.workspaceDraft || task.projectRef.source !== 'local' || task.projectRef.id !== projectId || !task.workspaceBinding
      || task.workspaceDraft.status === 'discarded' || task.workspaceDraft.status === 'applied') throw denied()
    const owner = path.resolve(this.workspaceRoot, task.workspacePath), relative = path.relative(this.workspaceRoot, owner)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw denied()
    const root = path.join(owner, 'draft', 'project')
    if (path.resolve(expected.root) !== root || path.resolve(task.workspaceDraft.root) !== root
      || expected.bindingId !== `${task.workspaceBinding.bindingId}:draft:${task.taskId}`) throw denied()
    const info = await fs.lstat(root).catch(() => null), real = await fs.realpath(root).catch(() => null)
    const identity = task.workspaceDraft.identity
    if (!info?.isDirectory() || info.isSymbolicLink() || real !== root || info.dev !== identity.dev || info.ino !== identity.ino || info.birthtimeMs !== identity.birthtimeMs) throw denied()
    return task
  }
  async assertBinding(projectId: string, expected: WorkspaceFolderBinding): Promise<string> {
    if (!expected.draftTaskId) return this.folders.assertBinding(projectId, expected)
    const task = await this.resolve(projectId, expected)
    await this.folders.assertBinding(projectId, task.workspaceBinding!)
    return expected.root
  }
  async withBinding<T>(projectId: string, expected: WorkspaceFolderBinding, operation: () => Promise<T>): Promise<T> {
    if (!expected.draftTaskId) return this.folders.withBinding(projectId, expected, operation)
    const task = await this.resolve(projectId, expected)
    return this.folders.withBinding(projectId, task.workspaceBinding!, async () => { await this.resolve(projectId, expected); return operation() })
  }
}
