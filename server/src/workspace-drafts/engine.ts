import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskJournal } from '../agents/journal.js'
import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceFolderService } from '../workspaceFolder.js'
import type { WorkspaceFileTools } from '../workspaceFileTools.js'
import type { WorkspaceExecution } from '../workspaceExecution.js'
import { WorkspaceError } from '../projectWorkspace.js'
import { captureDraft } from './snapshot.js'
import { prepareGitWorktree } from './git.js'
import { WorkspaceDraftChecks } from './checks.js'
import { reviewDraft } from './review.js'
import { WorkspaceDraftActions } from './actions.js'
import { loadProjectSnapshot, mutateProjectSnapshot } from '../projects.js'
import { WorkspaceDraftFilesystem } from './filesystem.js'
import { WorkspaceDraftPathOperations } from './path-operations.js'
import { WorkspaceDraftTextEdits } from './text-edits.js'
import { WorkspaceDraftImageEdits } from './image-edits.js'
import { WorkspaceContentPackages } from './content-package.js'
import { WorkspaceContentPackageRevisions } from './package-revision.js'
import { WorkspacePackageSelections } from './package-selection.js'
import {WorkspacePackageRefinements} from './package-refinement.js'
import {WorkspacePackageQuality} from './quality-local.js'

export interface WorkspaceDraftOptions {
  journal: AgentTaskJournal
  folders: WorkspaceFolderService
  files: WorkspaceFileTools
  execution: WorkspaceExecution
  workspaceRoot: string
  mediaDir?: string
  boards?: { load: typeof loadProjectSnapshot; mutate: typeof mutateProjectSnapshot }
}
export class WorkspaceDraftEngine {
  readonly contentPackages: WorkspaceContentPackages
  readonly contentPackageRevisions: WorkspaceContentPackageRevisions
  readonly packageRefinements:WorkspacePackageRefinements
  readonly packageSelections: WorkspacePackageSelections
  readonly packageQuality: WorkspacePackageQuality
  readonly checks: WorkspaceDraftChecks
  readonly actions: WorkspaceDraftActions
  readonly filesystem: WorkspaceDraftFilesystem
  readonly pathOperations: WorkspaceDraftPathOperations
  readonly textEdits: WorkspaceDraftTextEdits
  readonly imageEdits: WorkspaceDraftImageEdits
  readonly boards: NonNullable<WorkspaceDraftOptions['boards']>
  private readonly preparations = new Map<string, Promise<AgentTaskRecord>>()
  constructor(readonly options: WorkspaceDraftOptions) {
    this.contentPackages = new WorkspaceContentPackages(this)
    this.contentPackageRevisions = new WorkspaceContentPackageRevisions(this)
    this.packageSelections = new WorkspacePackageSelections(this)
    this.packageRefinements = new WorkspacePackageRefinements(this)
    this.packageQuality = new WorkspacePackageQuality(this)
    this.checks = new WorkspaceDraftChecks(options.execution)
    this.actions = new WorkspaceDraftActions(this)
    this.filesystem = new WorkspaceDraftFilesystem(this)
    this.pathOperations = new WorkspaceDraftPathOperations(this)
    this.textEdits = new WorkspaceDraftTextEdits(this)
    this.imageEdits = new WorkspaceDraftImageEdits(this)
    this.boards = options.boards ?? { load: loadProjectSnapshot, mutate: mutateProjectSnapshot }
  }
  owner(task: AgentTaskRecord): string {
    const workspace = path.resolve(this.options.workspaceRoot, task.workspacePath), relative = path.relative(this.options.workspaceRoot, workspace)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new WorkspaceError('Invalid task workspace', 409, 'WORKSPACE_DRAFT_SCOPE')
    return path.join(workspace, 'draft')
  }
  async get(taskId: string): Promise<AgentTaskRecord> {
    const task = await this.options.journal.get(taskId)
    if (!task) throw new WorkspaceError('Draft task not found', 404, 'WORKSPACE_DRAFT_NOT_FOUND')
    return task
  }
  async prepare(task: AgentTaskRecord, assertActive?: () => Promise<void>): Promise<AgentTaskRecord> {
    if (task.input.workspaceStage9 !== true || !task.workspaceBinding || task.projectRef.source !== 'local' || task.installationId) throw new WorkspaceError('Draft work is not authorized for this task', 403, 'WORKSPACE_DRAFT_FORBIDDEN')
    const existing = this.preparations.get(task.taskId)
    if (existing) return existing
    const work = this.prepareOnce(task, assertActive)
    this.preparations.set(task.taskId, work)
    try { return await work } finally { this.preparations.delete(task.taskId) }
  }
  private async prepareOnce(task: AgentTaskRecord, assertActive?: () => Promise<void>): Promise<AgentTaskRecord> {
    const latest = await this.get(task.taskId), root = path.join(this.owner(latest), 'project')
    await this.options.folders.assertBinding(latest.projectRef.id, latest.workspaceBinding!)
    if (latest.workspaceDraft && latest.workspaceDraft.status !== 'preparing') {
      if (['discarded', 'applied'].includes(latest.workspaceDraft.status)) throw new WorkspaceError('This draft is closed', 409, 'WORKSPACE_DRAFT_CLOSED')
      await this.assertRoot(latest); return latest
    }
    await fs.mkdir(root, { recursive: true })
    const info = await fs.lstat(root)
    if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(root) !== root) throw new WorkspaceError('The draft folder is not a physical directory', 409, 'WORKSPACE_DRAFT_SCOPE')
    if (!latest.workspaceDraft) await this.options.journal.mutate(latest.taskId, entry => {
      entry.workspaceDraft = { version: 1, root, identity: { dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs }, mode: 'copy', status: 'preparing', createdAt: Date.now(), baseFileCount: 0, copiedBytes: 0, history: [] }
    }, { type: 'workspace.draft.preparing', payload: {} })
    return this.options.folders.withBinding(latest.projectRef.id, latest.workspaceBinding!, async () => {
      const current = await this.get(latest.taskId)
      const git = current.workspaceDraft?.git ?? await prepareGitWorktree(latest.workspaceBinding!.root, root)
      if (git && !current.workspaceDraft?.git) await this.options.journal.mutate(latest.taskId, entry => { entry.workspaceDraft!.git = git; entry.workspaceDraft!.mode = 'git-worktree' }, { type: 'workspace.draft.worktree', payload: { head: git.head } })
      const manifest = await captureDraft(latest.workspaceBinding!.root, root, latest.input.checksEnabled === true, assertActive)
      return this.options.journal.mutate(latest.taskId, entry => {
        entry.workspaceDraft!.status = 'working'; entry.workspaceDraft!.baseFileCount = manifest.files.length; entry.workspaceDraft!.copiedBytes = manifest.copiedBytes
      }, { type: 'workspace.draft.prepared', payload: { mode: git ? 'git-worktree' : 'copy', files: manifest.files.length, copiedFiles: manifest.copiedFiles, copiedBytes: manifest.copiedBytes } })
    })
  }
  async assertRoot(task: AgentTaskRecord): Promise<void> {
    const draft = task.workspaceDraft, root = path.join(this.owner(task), 'project')
    const info = await fs.lstat(root).catch(() => null)
    if (!draft || draft.root !== root || !info?.isDirectory() || info.isSymbolicLink() || await fs.realpath(root) !== root
      || info.dev !== draft.identity.dev || info.ino !== draft.identity.ino || info.birthtimeMs !== draft.identity.birthtimeMs) throw new WorkspaceError('The private draft folder changed', 409, 'WORKSPACE_DRAFT_SCOPE')
  }
  async scope(task: AgentTaskRecord, assertActive?: () => Promise<void>): Promise<AgentTaskRecord> {
    const current = await this.prepare(task, assertActive)
    return { ...current, workspacePath: path.resolve(this.options.workspaceRoot, current.workspacePath), workspaceBinding: {
      ...current.workspaceBinding!, root: current.workspaceDraft!.root, bindingId: `${current.workspaceBinding!.bindingId}:draft:${current.taskId}`,
      draftTaskId: current.taskId, rootIdentity: current.workspaceDraft!.identity,
    } }
  }
  async review(task: AgentTaskRecord) { const view=await reviewDraft(this, task);if(task.packageCycle){view.packageCycle=true;view.cycleActive=!['ready','stopped'].includes(task.packageCycle.status);if(view.cycleActive)view.canApply=false}return view }
}
