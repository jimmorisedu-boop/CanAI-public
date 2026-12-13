import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import type { TestContext } from 'node:test'
import { serverRootDir } from '../config.js'
import { WorkspaceFolderService } from '../workspaceFolder.js'
import { WorkspaceFileTools } from '../workspaceFileTools.js'
import { WorkspaceExecution } from '../workspaceExecution.js'
import { WorkspaceDraftEngine } from './engine.js'
import { WorkspaceDraftBindings } from './bindings.js'
import type { AgentTaskJournal } from '../agents/journal.js'
import type { AgentTaskRecord } from '../agents/types.js'
import { atomicJson, hash } from '../workspace-exec/io.js'

export async function draftFixture(t: TestContext, options: { checks?: boolean; git?: boolean; paths?: boolean } = {}) {
  const tempRoot = path.resolve(serverRootDir, '../artifacts/.tmp')
  await fs.mkdir(tempRoot, { recursive: true })
  const root = await fs.mkdtemp(path.join(tempRoot, 'draft-')), source = path.join(root, 'source'), workspaceRoot = path.join(root, 'tasks')
  await fs.mkdir(source, { recursive: true }); await fs.mkdir(workspaceRoot, { recursive: true })
  await fs.writeFile(path.join(source, 'AGENTS.md'), 'Preserve manual content. Verify source before claiming success.\n')
  await fs.writeFile(path.join(source, 'a.txt'), 'original A\n'); await fs.writeFile(path.join(source, 'b.txt'), 'original B\n')
  await fs.writeFile(path.join(source, 'manual.txt'), 'manual original\n')
  await fs.writeFile(path.join(source, '.env'), 'DO_NOT_COPY_THIS_FIXTURE_SECRET=yes\n')
  await fs.writeFile(path.join(source, '.gitignore'), 'ignored/\ndist/\n')
  await fs.mkdir(path.join(source, 'ignored')); await fs.writeFile(path.join(source, 'ignored/file.txt'), 'Ignored')
  const folders = new WorkspaceFolderService({ dataRoot: path.join(root, 'data'), platform: 'win32', picker: async () => source })
  const projectId = crypto.randomUUID(), selection = await folders.browse(projectId)
  if ('cancelled' in selection && selection.cancelled) throw new Error('Fixture selection cancelled')
  await folders.bind(projectId, selection.selectionId)
  const binding = await folders.captureBinding(projectId), taskId = 'agent-task-' + crypto.randomUUID()
  const task = {
    taskId, workspaceId: 'workspace-' + crypto.randomUUID(), workspacePath: 't-' + hash(taskId).slice(0, 16), state: 'running', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat',
    projectRef: { source: 'local', id: projectId }, input: { workspaceStage6: true, workspaceStage7: true, workspaceStage9: true, workspaceExecEnabled: true, workspacePrograms: ['node'],
      ...(options.paths ? { workspaceStage10: true } : {}),
      ...(options.checks ? { checksEnabled: true, requiredChecks: ['test', 'build'] } : {}), conversationId: 'chat01', responseMessageId: 'reply01' },
    workspaceBinding: { ...binding, execEnabled: true, ...(options.checks ? { checksEnabled: true } : {}) }, artifacts: [], canvasItems: [], pendingCanvasItems: [], receipts: [], operationIntents: {},
    createdAt: Date.now(), updatedAt: Date.now(),
  } as unknown as AgentTaskRecord
  const stateFile = path.join(root, 'journal.json'), events: Array<{ type: string; payload?: unknown }> = []
  await atomicJson(stateFile, task)
  let journalTail = Promise.resolve(), taskTail = Promise.resolve()
  const journal = {
    get: async (id: string) => id === taskId ? JSON.parse(await fs.readFile(stateFile, 'utf8')) as AgentTaskRecord : null,
    mutate: async (_id: string, change: (task: AgentTaskRecord) => unknown, event?: { type: string; payload: unknown }) => {
      const previous = journalTail; let release!: () => void; journalTail = new Promise<void>(resolve => { release = resolve }); await previous
      try { const value = JSON.parse(await fs.readFile(stateFile, 'utf8')) as AgentTaskRecord; await change(value); value.updatedAt = Date.now(); await atomicJson(stateFile, value); if (event) events.push(event); return structuredClone(value) } finally { release() }
    },
    withTaskLock: async <T>(_id: string, run: () => Promise<T>) => { const previous = taskTail; let release!: () => void; taskTail = new Promise<void>(resolve => { release = resolve }); await previous; try { return await run() } finally { release() } },
  } as unknown as AgentTaskJournal
  const adapter = new WorkspaceDraftBindings(folders, journal, workspaceRoot), files = new WorkspaceFileTools({ folderService: adapter, receiptRoot: path.join(root, 'receipts') })
  const execution = new WorkspaceExecution({ folders: adapter, files, stateRoot: path.join(root, 'exec') })
  const original = { id: 'original', kind: 'text', text: 'Manual canvas original', x: 30, y: 50, w: 400, h: 100 }
  const boardFile = path.join(root, 'board.json'); await atomicJson(boardFile, { snapshot: { version: 1, items: [original], archive: [], camera: { x: 0, y: 0, scale: 1 } }, revision: 1 })
  let crash = false
  const boards = {
    load: async () => JSON.parse(await fs.readFile(boardFile, 'utf8')) as { snapshot: unknown; revision: number },
    mutate: async (_id: string, mutate: (snapshot: unknown, revision: number) => unknown | Promise<unknown>) => {
      const current = await boards.load(), next = await mutate(current.snapshot, current.revision)
      if (crash) { crash = false; throw new Error('Injected crash between file and canvas commit') }
      if (next !== null && next !== undefined) { await atomicJson(boardFile, { snapshot: next, revision: current.revision + 1 }); return 'saved' as const }
      return 'skipped' as const
    },
  }
  const engine = () => new WorkspaceDraftEngine({ journal, folders, files, execution, workspaceRoot, boards, mediaDir: path.join(root, 'media') })
  let currentEngine = engine(), operation = 0
  const write = async (name: string, body: string) => {
    const scoped = await currentEngine.scope((await journal.get(taskId))!)
    const parent = path.posix.dirname(name)
    if (parent !== '.') await files.execute(projectId, 'workspace.create_directory', { path: parent }, 'dir-' + operation++, scoped.workspaceBinding)
    let checksum: string | undefined
    try { checksum = (await files.execute(projectId, 'workspace.read_text', { path: name }, 'read-' + operation++, scoped.workspaceBinding)).checksum as string } catch (error) { if ((error as { code?: string }).code !== 'WORKSPACE_FILE_NOT_FOUND') throw error }
    return files.execute(projectId, 'workspace.write_text', { path: name, text: body, ...(checksum ? { expectedChecksum: checksum } : {}) }, 'write-' + operation++, scoped.workspaceBinding)
  }
  const stageCanvas = async () => {
    await journal.mutate(taskId, value => {
      value.workspaceCanvasChanges = [{ itemId: 'new-result', operationId: 'canvas-op', after: { id: 'new-result', kind: 'text', text: 'Draft canvas result', name: 'Draft report', x: 500, y: 50, w: 400, h: 100 }, applied: false, delivered: false }]
      value.receipts.push({ operationId: 'canvas-op', tool: 'canvas.create_results', status: 'succeeded', result: { items: [{ slotId: 'report', itemId: 'new-result', artifactId: 'artifact1', revision: 1 }] }, receiptId: 'receipt1', argumentsHash: '', createdAt: Date.now() })
    })
  }
  const finish = () => journal.mutate(taskId, value => { value.state = 'succeeded'; value.workspaceDraft!.status = 'ready' })
  t.after(() => folders.dispose())
  return { root, source, workspaceRoot, taskId, projectId, files, folders, execution, journal, boards, original, write, finish, stageCanvas, events, hash,
    get engine() { return currentEngine }, restart() { currentEngine = engine() }, interruptNextCommit() { crash = true },
    task: async () => (await journal.get(taskId))!, sourceText: (name: string) => fs.readFile(path.join(source, name), 'utf8') }
}
