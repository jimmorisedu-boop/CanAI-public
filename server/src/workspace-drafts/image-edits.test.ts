import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { draftFixture } from './test-fixture.js'
import { PromptChatTaskChanges } from '../promptChatTaskChanges.js'
import { WorkspaceCombinedChanges } from '../workspaceCombinedChanges.js'

async function setup(t:Parameters<typeof draftFixture>[0],linked=false) {
  const f=await draftFixture(t,{paths:true}),media=path.join(f.root,'media')
  await fs.mkdir(media)
  const original=await sharp({create:{width:96,height:64,channels:3,background:'#ac3020'}}).png().toBuffer()
  const result=await sharp({create:{width:96,height:64,channels:3,background:'#e2f0fc'}}).png().toBuffer()
  await fs.writeFile(path.join(media,'original.png'),original);await fs.writeFile(path.join(media,'paid.png'),result);await fs.writeFile(path.join(f.source,'hero.png'),original)
  const before:Record<string,unknown>={id:'image-card',kind:'image',src:'/media/original.png',mime:'image/png',name:'Campaign visual',x:40,y:60,w:480,h:320,naturalWidth:96,naturalHeight:64,rotation:3,mark:7,modelId:'old-model',prompt:'Old prompt',...(linked?{workspaceImageFile:{version:1,projectId:f.projectId,bindingId:(await f.task()).workspaceBinding!.bindingId,path:'hero.png'}}:{})}
  await f.boards.mutate(f.projectId,raw=>({...raw as object,items:[before,f.original]}))
  const source={artifactId:'frozen-image',revision:1,checksum:f.hash(original),kind:'image' as const,caption:'Campaign visual',mimeType:'image/png',sizeBytes:original.length,mediaSrc:'/media/original.png' as const,provenance:'reference' as const}
  const paid={artifactId:'paid-image',revision:1,checksum:f.hash(result),kind:'image' as const,caption:'Edited image',mimeType:'image/png',sizeBytes:result.length,mediaSrc:'/media/paid.png' as const,provenance:'generated' as const}
  await f.journal.mutate(f.taskId,entry=>{
    entry.input.workspaceStage13=true;entry.input.workspaceImageEdit={version:1,itemId:before.id,modelId:'edit-model',modelName:'Image edit',catalogRevision:1,params:{},estimateMicros:80_000}
    entry.inputs=[{itemId:'image-card',...source,canvasImageSource:structuredClone(before)}];entry.artifacts=[source]
  })
  await f.engine.scope(await f.task())
  const prepare=async(args:Record<string,unknown>={itemId:'image-card',path:'hero.png',prompt:'Lighten the background, preserve the subject'},id='image-edit')=>f.engine.imageEdits.prepare(await f.task(),args,id)
  const stage=async(format='hero.png')=>{
    const prepared=await prepare({itemId:'image-card',path:format,prompt:'Lighten the background, preserve the subject'})
    await f.journal.mutate(f.taskId,entry=>{entry.artifacts.push(paid);entry.generationOperations=[{operationId:'image-edit-generate',status:'succeeded',jobId:'paid-job',result:{artifacts:[paid]}} as never]})
    return f.engine.imageEdits.stage(await f.task(),{preparationId:prepared.preparationId,artifact:{artifactId:paid.artifactId,revision:paid.revision,checksum:paid.checksum}},'image-edit-stage')
  }
  const location={projectId:f.projectId,conversationId:'chat01',messageId:'reply01'}
  const history=()=>new PromptChatTaskChanges({repository:{findMessage:async()=>({role:'assistant',agentTaskId:f.taskId}) as never},journal:f.journal,files:f.files,drafts:f.engine,combined:new WorkspaceCombinedChanges(f.journal,f.boards)})
  const card=async()=>((await f.boards.load()).snapshot as {items:Record<string,unknown>[]}).items[0]!
  const apply=async()=>f.engine.actions.apply(await f.task(),'apply-image',(await f.boards.load()).revision)
  const change=async(action:'undo'|'redo')=>history().revert(location,action,action+'-image',(await f.boards.load()).revision)
  return{f,original,result,before,source,paid,prepare,stage,card,apply,change,history,location,media}
}

test('linked image draft previews binary/card versions and applies the SAME card; common undo/redo survives restart',async t=>{
  const{f,original,before,stage,card,apply,change,media}=await setup(t)
  await stage();await f.finish()
  assert.deepEqual(await card(),before);assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),original)
  const view=await f.engine.review(await f.task());assert.equal(view.canApply,true,view.conflict);assert.equal(view.canvas[0]!.linkedPath,'hero.png');assert.deepEqual(view.canvas[0]!.before,before);assert.equal(view.files[0]!.diff.binary,true)
  await apply();const after=await card(),file=await fs.readFile(path.join(f.source,'hero.png'))
  for(const key of ['id','name','x','y','w','h','rotation','mark'])assert.deepEqual(after[key],before[key],key)
  assert.equal(after.modelId,'edit-model');assert.equal((after.workspaceImageFile as any).path,'hero.png')
  assert.notEqual(after.src,before.src);assert.deepEqual(await fs.readFile(path.join(media,String(after.src).slice('/media/'.length))),file)
  const stat=await fs.stat(path.join(f.source,'hero.png'));f.restart();await f.engine.actions.apply(await f.task(),'apply-image',0)
  assert.equal((await fs.stat(path.join(f.source,'hero.png'))).mtimeMs,stat.mtimeMs)
  await change('undo');assert.deepEqual(await card(),before);assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),original)
  f.restart();await change('redo');assert.deepEqual(await card(),after);assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),file)
  assert.deepEqual(await fs.readFile(path.join(media,'original.png')),original)
})

test('first JPEG link transcodes the preview consistently and undo removes only that new file',async t=>{
  const{f,stage,apply,change,card,before,original}=await setup(t)
  await stage('new-visual.jpg');await f.finish();await apply()
  const bytes=await fs.readFile(path.join(f.source,'new-visual.jpg'));assert.equal(bytes[0],0xff);assert.equal(bytes[1],0xd8);assert.equal((await card()).mime,'image/jpeg')
  await change('undo');await assert.rejects(fs.stat(path.join(f.source,'new-visual.jpg')),{code:'ENOENT'});assert.deepEqual(await card(),before)
  assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),original)
})

test('a requested nested image path prepares its folder privately before spending',async t=>{
  const{f,stage,apply,change}=await setup(t)
  await stage('images/campaign.png');await f.finish()
  await assert.rejects(fs.stat(path.join(f.source,'images')),{code:'ENOENT'})
  await apply();assert.ok((await fs.stat(path.join(f.source,'images/campaign.png'))).isFile())
  await change('undo');await assert.rejects(fs.stat(path.join(f.source,'images')),{code:'ENOENT'})
})

for(const target of ['card','file'] as const)test(`manual ${target} change blocks spending before a generation request`,async t=>{
  const{f,prepare,before}=await setup(t),prepared=await prepare()
  if(target==='file')await fs.writeFile(path.join(f.source,'hero.png'),'Manual binary version')
  else await f.boards.mutate(f.projectId,raw=>({...raw as object,items:[{...before,name:'My manual rename'},f.original]}))
  await assert.rejects(f.engine.imageEdits.assertGeneration(await f.task(),prepared.generationArguments),/changed/iu)
  assert.equal((await f.task()).generationOperations?.length??0,0)
})

test('existing image link resolves its path; changed model params and a different source cannot spend',async t=>{
  const{f,prepare}=await setup(t,true),prepared=await prepare({itemId:'image-card',prompt:'Make the background brighter'})
  assert.equal(prepared.path,'hero.png')
  await assert.rejects(f.engine.imageEdits.assertGeneration(await f.task(),{...prepared.generationArguments,params:{resolution:'4K'}}),/quoted/iu)
  await assert.rejects(prepare({itemId:'unattached',path:'hero.png',prompt:'Edit'}))
  await assert.rejects(prepare({itemId:'image-card',path:'different.png',prompt:'Edit'}))
})

test('unrelated target file, changed folder identity, unsafe path and old task authority are rejected',async t=>{
  const{f,prepare}=await setup(t)
  for(const name of ['a.txt','../outside.png','.env','nested/../hero.png'])await assert.rejects(prepare({itemId:'image-card',path:name,prompt:'Edit'}))
  await fs.writeFile(path.join((await f.task()).workspaceDraft!.root,'hero.png'),'A different file')
  await assert.rejects(prepare(),/differs/iu)
  await f.journal.mutate(f.taskId,entry=>{entry.input.workspaceStage13=false})
  await assert.rejects(prepare(),/authority/iu)
})

test('only this task’s exact generated artifact can be staged',async t=>{
  const{f,prepare,source}=await setup(t);await prepare()
  await assert.rejects(f.engine.imageEdits.stage(await f.task(),{preparationId:'image-edit',artifact:source},'stage-foreign'),/paid generation/iu)
})

for(const target of ['card','file'] as const)test(`manual ${target} edit after Apply blocks common undo before any write`,async t=>{
  const{f,stage,apply,change,card}=await setup(t);await stage();await f.finish();await apply();const after=await card()
  if(target==='file')await fs.writeFile(path.join(f.source,'hero.png'),'Later manual file')
  else await f.boards.mutate(f.projectId,raw=>({...raw as object,items:[{...after,x:900},f.original]}))
  const board=await f.boards.load(),bytes=await fs.readFile(path.join(f.source,'hero.png')),stat=await fs.stat(path.join(f.source,'hero.png'))
  await assert.rejects(change('undo'),/changed|conflict/iu);assert.deepEqual(await f.boards.load(),board);assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),bytes);assert.equal((await fs.stat(path.join(f.source,'hero.png'))).mtimeMs,stat.mtimeMs)
})

test('identical retry keeps the same paid preparation and staging does not rewrite its private file',async t=>{
  const{f,prepare,stage,paid}=await setup(t);await stage()
  const file=path.join((await f.task()).workspaceDraft!.root,'hero.png'),stat=await fs.stat(file);f.restart()
  const again=await prepare(undefined,'retry-operation');assert.equal(again.preparationId,'image-edit')
  await f.engine.imageEdits.stage(await f.task(),{preparationId:again.preparationId,artifact:paid},'image-edit-stage')
  assert.equal((await fs.stat(file)).mtimeMs,stat.mtimeMs);assert.equal(Object.keys((await f.task()).workspaceDraft!.imageEdits!).length,1)
})

test('torn binary file/card commit resumes after restart without repeating the file write',async t=>{
  const{f,stage,apply,card,before}=await setup(t);await stage();await f.finish();f.interruptNextCommit()
  await assert.rejects(apply(),/Injected crash/u);assert.deepEqual(await card(),before)
  const stat=await fs.stat(path.join(f.source,'hero.png'));f.restart();await f.engine.actions.apply(await f.task(),'apply-image',0)
  assert.notEqual((await card()).src,before.src);assert.equal((await fs.stat(path.join(f.source,'hero.png'))).mtimeMs,stat.mtimeMs)
})

test('binary drift blocks Apply and keeping the original file excludes its image proposal',async t=>{
  const{f,stage}=await setup(t);await stage();await f.write('a.txt','Other proposal');await f.finish()
  await fs.writeFile(path.join((await f.task()).workspaceDraft!.root,'hero.png'),'Private drift')
  assert.equal((await f.engine.review(await f.task())).canApply,false)
  const view=await f.engine.actions.keep(await f.task(),'hero.png','keep-image')
  assert.equal(view.canvas.length,0);assert.equal(view.files.length,1);assert.equal(view.files[0]!.path,'a.txt')
})
