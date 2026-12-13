import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

test('the shared generation queue clears a native board and media context for local jobs',async t=>{
  const owner=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../artifacts/.tmp')
  await fs.mkdir(owner,{recursive:true})
  const root=await fs.mkdtemp(path.join(owner,'queue-scope-'))
  process.env.CANAI_DATA_DIR=root
  process.env.CANAI_ENV_FILE=path.join(root,'missing.env')
  process.env.CANAI_MOCK='1'
  const [{jobs},runner,projects,{withWorkspaceBoardPort},{withWorkspaceMedia},{saveBuffer,mediaFilePathAsync},{generationGate}]=await Promise.all([
    import('./jobs.js'),import('./runner.js'),import('./projects.js'),import('./workspaceBoardPort.js'),import('./workspaceMediaPort.js'),import('./storage.js'),import('./generationGate.js'),
  ])
  t.after(async()=>{await generationGate.closeAndWait();for(const job of jobs.all())jobs.remove(job.id);await jobs.persistNow();await fs.rm(root,{recursive:true,force:true})})
  const project=await projects.createProject('Queue scope isolation',{version:1,items:[],pending:[],archive:[],assets:[]})
  const target={kind:'canvas' as const,projectId:project.id,placeholderId:'native-test-slot',source:'local' as const}
  const first=jobs.create('image','Local delivery',[],'nano-banana',{},target)
  const media=await saveBuffer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>'),'image/svg+xml',first.id)
  Object.assign(first,{status:'done',result:{url:media.url,width:16,height:16,mime:media.mime}})
  let escaped=0
  const foreign={load:async()=>{escaped++;throw new Error('Native board scope escaped')},mutate:async()=>{escaped++;throw new Error('Native board scope escaped')}}
  await withWorkspaceBoardPort(foreign,()=>withWorkspaceMedia('d'.repeat(64),()=>runner.deliverJobResult(first)))
  assert.equal(escaped,0)
  assert.equal((await projects.loadProjectSnapshot(project.id))?.snapshot&&((await projects.loadProjectSnapshot(project.id))!.snapshot as {items:unknown[]}).items.length,1)
  const second=jobs.create('image','Local generation',[],'nano-banana',{},target)
  await withWorkspaceBoardPort(foreign,()=>withWorkspaceMedia('d'.repeat(64),()=>runner.runJob(second)))
  assert.equal(second.status,'done')
  assert.equal(escaped,0)
  assert.equal(((await projects.loadProjectSnapshot(project.id))!.snapshot as {items:unknown[]}).items.length,2)
  const file=await mediaFilePathAsync(second.result!.url!)
  assert.ok(!path.relative(path.join(root,'media'),file).startsWith('..'))
  await fs.stat(file)
  await assert.rejects(fs.stat(path.join(root,'network-assistant')),/ENOENT/u)
})
