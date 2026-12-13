import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import { ProjectWorkspaceRepository } from './projectWorkspace.js'
import { WorkspaceFolderService } from './workspaceFolder.js'
import { WorkspaceFileTools } from './workspaceFileTools.js'
import { WorkspaceExecution } from './workspaceExecution.js'
import { WorkspaceExecRuntime } from './workspace-exec/runtime.js'
import { hash, safePath } from './workspace-exec/io.js'
import { serverRootDir } from './config.js'
import type { AgentTaskRecord } from './agents/types.js'
import { PromptChatWorkspaceCommands } from './promptChatWorkspaceCommands.js'

async function fixture(options: { deepState?: boolean } = {}) {
  const parent = path.resolve(serverRootDir, '../artifacts/.tmp')
  await fs.mkdir(parent, { recursive: true })
  const root = await fs.mkdtemp(path.join(parent, 'workspace-stage7-'))
  const project = path.join(root, 'project'), dataRoot = path.join(root, 'data'), workspacePath = path.join(root, 'task')
  await Promise.all([fs.mkdir(project), fs.mkdir(dataRoot), fs.mkdir(workspacePath)])
  const projectId = 'stage7-project', repository = new ProjectWorkspaceRepository({ dataRoot, actorId: 'stage7', id: () => 'stage7-material' })
  await repository.create(projectId, { requestId: 'seed', title: 'Seed', kind: 'brief', format: 'markdown', text: 'Seed' })
  const folders = new WorkspaceFolderService({ dataRoot, repository, platform: 'win32', picker: async () => project, id: () => 'stage7-selection' })
  const selected = await folders.browse(projectId)
  if (selected.cancelled) throw new Error('Expected project selection')
  await folders.bind(projectId, selected.selectionId)
  const binding = { ...await folders.captureBinding(projectId), execEnabled: true }
  const files = new WorkspaceFileTools({ folderService: folders, receiptRoot: path.join(root, 'receipts'), syncAfterWrite: false })
  const runtime = new WorkspaceExecRuntime(path.join(root, 'runtime'))
  const stateRoot = path.join(root, 'execution', ...(options.deepState ? ['long-records-' + 'x'.repeat(48)] : []))
  const execution = new WorkspaceExecution({ folders, files, runtime, stateRoot, mediaDir: path.join(root, 'media') })
  const task = { taskId: 'stage7-task', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat', projectRef: { source: 'local', id: projectId }, workspacePath,
    workspaceBinding: binding, input: { workspaceStage7: true, workspaceExecEnabled: true, workspacePrograms: ['node'], conversationId: 'chat', responseMessageId: 'reply' },
    inputs: [{ itemId: 'source', artifactId: 'source-text', revision: 1, checksum: hash('Canvas source'), kind: 'text', caption: 'Selected text', text: 'Canvas source' }], artifacts: [],
  } as unknown as AgentTaskRecord
  const call = (tool: string, args: Record<string, unknown>, operationId: string) => execution.execute(task, tool, args, operationId)
  const cleanup = async () => { await execution.stop(task.taskId); folders.dispose(); assert.ok(path.resolve(root).startsWith(parent + path.sep)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
  return { root, project, task, binding, files, runtime, execution, stateRoot, call, cleanup, work: path.join(workspacePath, 'exec-work') }
}
const windows = { skip: process.platform !== 'win32', timeout: 60000 }

test('native commands finish and replay once when receipt paths exceed Windows MAX_PATH', windows, async t => {
  const f = await fixture({ deepState: true }); t.after(f.cleanup)
  const run = await f.call('workspace.run_command', { program: 'node', args: ['-e', "require('node:fs').appendFileSync('once.txt','1');console.log('LONG_RECEIPT_OK')"] }, 'long-receipt')
  assert.equal(run.status, 'passed', JSON.stringify(run)); assert.match(String(run.stdout), /LONG_RECEIPT_OK/u)
  const restarted = new WorkspaceExecution({ folders: (f.execution as any).options.folders, files: f.files, runtime: f.runtime, stateRoot: f.stateRoot })
  const replay = await restarted.execute(f.task, 'workspace.run_command', { program: 'node', args: ['-e', "require('node:fs').appendFileSync('once.txt','1');console.log('LONG_RECEIPT_OK')"] }, 'long-receipt')
  assert.equal(replay.runId, run.runId); assert.equal(await fs.readFile(path.join(f.work, 'once.txt'), 'utf8'), '1')
})

test('stage7 copies canvas text, runs a real isolated process, publishes binary/text versions and replays without writes', windows, async t => {
  const f = await fixture(); t.after(f.cleanup)
  const imported = await f.call('workspace.import_canvas', {}, 'import')
  assert.equal(imported.count, 1)
  const script = "const fs=require('node:fs');if(fs.readFileSync('inputs/input-1.txt','utf8')!=='Canvas source')process.exit(1);fs.writeFileSync('result.txt','Processed canvas');fs.writeFileSync('result.bin',Buffer.from([0,255,128,7]));fs.appendFileSync('count.txt','1');console.log('CANAI_STAGE7_NATIVE_OK');"
  await fs.writeFile(path.join(f.project, 'process.cjs'), script)
  await f.call('workspace.stage_files', { paths: ['process.cjs'] }, 'stage')
  const run = await f.call('workspace.run_command', { program: 'node', args: ['process.cjs'] }, 'run')
  assert.equal(run.status, 'passed', JSON.stringify(run)); assert.equal(run.exitCode, 0); assert.match(String(run.stdout), /CANAI_STAGE7_NATIVE_OK/u)
  const before = await fs.stat(path.join(f.work, 'count.txt'))
  const restored = new WorkspaceExecution({ folders: (f.execution as any).options.folders, files: f.files, runtime: f.runtime, stateRoot: path.join(f.root, 'execution') })
  const replay = await restored.execute(f.task, 'workspace.run_command', { program: 'node', args: ['process.cjs'] }, 'run')
  assert.equal(replay.runId, run.runId); assert.equal(await fs.readFile(path.join(f.work, 'count.txt'), 'utf8'), '1')
  assert.equal((await fs.stat(path.join(f.work, 'count.txt'))).mtimeMs, before.mtimeMs)
  await f.files.execute(f.task.projectRef.id, 'workspace.create_directory', { path: 'results' }, 'mkdir-results', f.binding)
  const binary = await f.call('workspace.publish_output', { path: 'result.bin', targetPath: 'results/result.bin' }, 'publish-binary')
  const text = await f.call('workspace.publish_output', { path: 'result.txt', targetPath: 'results/result.txt' }, 'publish-text')
  const mtime = (await fs.stat(path.join(f.project, 'results/result.bin'))).mtimeMs
  await fs.writeFile(path.join(f.work, 'result.bin'), 'changed after publication')
  assert.deepEqual(await f.call('workspace.publish_output', { path: 'result.bin', targetPath: 'results/result.bin' }, 'publish-binary'), binary)
  assert.equal((await fs.stat(path.join(f.project, 'results/result.bin'))).mtimeMs, mtime)
  assert.equal((await f.files.reviewChange(f.task.projectRef.id, 'publish-binary', f.binding))!.diff.binary, true)
  assert.equal((await f.files.reviewChange(f.task.projectRef.id, 'publish-text', f.binding))!.diff.lines[0]!.text, 'Processed canvas')
  await f.files.revertChanges(f.task.projectRef.id, ['publish-binary', 'publish-text'], 'undo', 'undo-group', f.binding)
  assert.equal(await fs.stat(path.join(f.project, 'results/result.bin')).catch(() => null), null)
  await f.files.revertChanges(f.task.projectRef.id, ['publish-binary', 'publish-text'], 'redo', 'redo-group', f.binding)
  assert.equal(hash(await fs.readFile(path.join(f.project, 'results/result.bin'))), binary.checksum)
  assert.equal(await fs.readFile(path.join(f.project, 'results/result.txt'), 'utf8'), 'Processed canvas')
  assert.ok(text.artifactPath)
})

test('stage7 AppContainer denies outside reads/writes, network and inherited secrets', windows, async t => {
  const f = await fixture(); t.after(f.cleanup)
  const server = net.createServer(socket => socket.end('not allowed'))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close())
  const port = (server.address() as net.AddressInfo).port, outside = path.join(f.root, 'outside.txt')
  await fs.writeFile(outside, 'PRIVATE_CANARY')
  process.env.CANAI_STAGE7_SECRET_PROBE = 'SECRET_CANARY'; t.after(() => { delete process.env.CANAI_STAGE7_SECRET_PROBE })
  await fs.mkdir(f.work)
  const code = `const fs=require('node:fs'),net=require('node:net');let r=false,w=false,n=false;try{fs.readFileSync(${JSON.stringify(outside)});r=true}catch{};try{fs.writeFileSync(${JSON.stringify(outside)},'BAD');w=true}catch{};const s=net.connect(${port},'127.0.0.1');s.on('connect',()=>{n=true;s.destroy()});s.on('error',()=>{});setTimeout(()=>{console.log(JSON.stringify({r,w,n,secret:!!process.env.CANAI_STAGE7_SECRET_PROBE}));process.exit(r||w||n||process.env.CANAI_STAGE7_SECRET_PROBE?9:0)},300)`
  const result = await f.call('workspace.run_command', { program: 'node', args: ['-e', code] }, 'isolation')
  assert.equal(result.status, 'passed', JSON.stringify(result))
  assert.deepEqual(JSON.parse(String(result.stdout)), { r: false, w: false, n: false, secret: false })
  assert.equal(await fs.readFile(outside, 'utf8'), 'PRIVATE_CANARY')
})

test('stage7 stopping and timeout stop the isolated command; active files cannot be published', windows, async t => {
  const f = await fixture(); t.after(f.cleanup)
  const pending = f.call('workspace.run_command', { program: 'node', args: ['-e', "const fs=require('node:fs');fs.writeFileSync('ready.txt','ready');setInterval(()=>fs.appendFileSync('pulse.txt','x'),50)"], timeoutMs: 20000 }, 'long')
  for (let n = 0; n < 150 && !(await fs.stat(path.join(f.work, 'ready.txt')).catch(() => null)); n++) await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(await fs.stat(path.join(f.work, 'ready.txt')))
  await assert.rejects(f.call('workspace.publish_output', { path: 'ready.txt', targetPath: 'unsafe.txt' }, 'early'), /Wait for or stop/u)
  await f.execution.stop(f.task.taskId)
  const result = await pending
  assert.equal(result.status, 'cancelled', JSON.stringify(result))
  const pulse = await fs.readFile(path.join(f.work, 'pulse.txt'), 'utf8').catch(() => '')
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(await fs.readFile(path.join(f.work, 'pulse.txt'), 'utf8').catch(() => ''), pulse)
  const timeout = await f.call('workspace.run_command', { program: 'node', args: ['-e', 'setInterval(()=>{},100)'], timeoutMs: 200 }, 'timeout')
  assert.equal(timeout.status, 'timed_out')
  const oversized = await f.call('workspace.run_command', { program: 'node', args: ['-e', "process.stdout.write('x'.repeat(1200000))"] }, 'output-limit')
  assert.equal(oversized.status, 'output_limit', JSON.stringify(oversized))
})

test('stage7 rejects linked staging/output and permission escalation, and scopes command log to original chat', windows, async t => {
  const f = await fixture(); t.after(f.cleanup)
  const outside = path.join(f.root, 'outside'); await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'secret.txt'), 'secret')
  await fs.symlink(outside, path.join(f.project, 'linked'), 'junction')
  await assert.rejects(f.call('workspace.stage_files', { paths: ['linked/secret.txt'] }, 'link'), /link/iu)
  await fs.mkdir(f.work, { recursive: true }); await fs.symlink(outside, path.join(f.work, 'escape'), 'junction')
  await assert.rejects(safePath(f.work, 'escape/secret.txt'), /link/iu)
  await assert.rejects(f.call('workspace.run_command', { program: 'node', args: ['-e', '0'] }, 'bad-work'), /link/iu)
  await assert.rejects(f.execution.execute({ ...f.task, input: {} }, 'workspace.run_command', {}, 'unauthorized'), /permission/u)
  const commands = new PromptChatWorkspaceCommands({ repository: { findMessage: async (_project, conversation) => conversation === 'chat' ? { role: 'assistant', agentTaskId: f.task.taskId } as any : null }, journal: { get: async () => f.task }, execution: f.execution })
  assert.deepEqual(await commands.list({ projectId: f.task.projectRef.id, conversationId: 'chat', messageId: 'reply' }), [])
  await assert.rejects(commands.list({ projectId: f.task.projectRef.id, conversationId: 'other', messageId: 'reply' }), /not found/u)
})


test('AppContainer rejects unsupported Node IPC promptly and supports tests without child isolation', windows, async t => {
  const f=await fixture();t.after(f.cleanup)
  const started=Date.now()
  const pipe=await f.call('workspace.run_command',{program:'node',args:['-e',"require('node:child_process').spawnSync(process.execPath,['-e','0'],{encoding:'utf8'})"],timeoutMs:8000},'unsupported-pipes')
  assert.equal(pipe.status,'failed',JSON.stringify(pipe));assert.match(String(pipe.stderr),/ERR_CANAI_SANDBOX_NODE_IPC/u)
  assert.ok(Date.now()-started<7000,'IPC must fail before the command deadline')
  await fs.writeFile(path.join(f.project,'calc.test.mjs'),"import test from 'node:test';import assert from 'node:assert/strict';test('works',()=>assert.equal(2+3,5))")
  await f.call('workspace.stage_files',{paths:['calc.test.mjs']},'stage-test')
  const passed=await f.call('workspace.run_command',{program:'node',args:['--experimental-test-isolation=none','--test','calc.test.mjs'],timeoutMs:8000},'in-process-tests')
  assert.equal(passed.status,'passed',JSON.stringify(passed));assert.match(String(passed.stdout),/# pass 1/u)
  const forked=await f.call('workspace.run_command',{program:'node',args:['--test','calc.test.mjs'],timeoutMs:8000},'forked-tests')
  assert.equal(forked.status,'passed',JSON.stringify(forked));assert.match(String(forked.stdout),/# pass 1/u)
  assert.ok((forked.args as string[]).includes('--experimental-test-isolation=none'))
})


test('npm style Node tests inherit safe test-worker mode inside the same OS sandbox', windows, async t=>{
  const f=await fixture();t.after(f.cleanup)
  await fs.writeFile(path.join(f.project,'calc.test.mjs'),"import test from 'node:test';import assert from 'node:assert/strict';test('works',()=>assert.equal(2+3,5))")
  await f.call('workspace.stage_files',{paths:['calc.test.mjs']},'stage-npm-test')
  const code="const cp=require('node:child_process');const r=cp.spawnSync(process.env.ComSpec,['/d','/s','/c','node --test calc.test.mjs'],{stdio:'inherit'});process.exit(r.status??1)"
  const result=await f.call('workspace.run_command',{program:'node',args:['-e',code],timeoutMs:8000},'npm-style-test')
  assert.equal(result.status,'passed',JSON.stringify(result));assert.match(String(result.stdout),/# pass 1/u)
})
