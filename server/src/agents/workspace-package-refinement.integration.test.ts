import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import {batchFixture} from './workspace-package.fixture.js'
import {WorkspaceChatAgent} from './workspace-chat.js'
import {PromptChatDrafts} from '../promptChatDrafts.js'

async function fixture(t:Parameters<typeof batchFixture>[0]){
  const f=await batchFixture(t,[{materialIndex:1,format:'9:16',caption:'First second',fit:'cover'},{materialIndex:2,format:'9:16',caption:'First third',fit:'contain'}],'Измени второй и третий материалы пакета 9:16 одной задачей.')
  await f.decide('approved',f.task.taskId);const parent=await f.wait(t=>t.state==='succeeded',f.task.taskId)
  const view=await f.drafts.review(parent),group=view.packageSelection!.materials[0]!,third=view.packageSelection!.materials[1]!
  const refine=async(args:Record<string,unknown>={caption:'Revised second',fit:'contain',position:'north',background:'#f5dcc5'})=>{
    const current=(await f.host.get(parent.taskId))!,state=current.workspaceDraft!.contentPackage!.selection!
    const child=await f.startRefinement(parent.taskId,group.itemId,state.revision,{itemId:group.itemId,format:'9:16',...args})
    assert.equal(child.quote.maxCalls,1);assert.equal(child.quote.contentPackage!.imageCalls,0)
    await f.decide('approved',child.task.taskId)
    return await f.wait(t=>t.state==='succeeded',child.task.taskId)
  }
  return {...f,get host(){return f.host},get calls(){return f.calls},parent,view,group,third,refine}
}
async function bytes(root:string,names:string[]){return Promise.all(names.map(async name=>({name,bytes:await fs.readFile(path.join(root,name)),mtime:(await fs.stat(path.join(root,name))).mtimeMs})))}
async function zipMatches(root:string){const name='../../../client/node_modules/jszip/lib/index.js',JSZip=(await import(name)).default,zip=await JSZip.loadAsync(await fs.readFile(path.join(root,'Публикации.zip')),{checkCRC32:true});for(const name of Object.keys(zip.files))assert.deepEqual(await zip.files[name].async('nodebuffer'),await fs.readFile(path.join(root,name)))}

test('stage20 refines one private proposal, compares versions, survives restart, applies only it and undoes without replay',{timeout:40000},async t=>{
  const f=await fixture(t),id=f.parent.taskId,before=(await f.host.get(id))!,thirdBefore=await bytes(before.workspaceDraft!.root,f.third.paths),parentPaid=structuredClone(before.llmOperations)
  const child=await f.refine(),review=await f.drafts.review(child)
  assert.equal(f.calls,3);assert.equal(review.canApply,false);assert.equal(review.refinement!.canAdopt,true);assert.equal(review.refinement!.previous.find(r=>r.snapshot.kind==='text')!.snapshot.text,'First second')
  assert.deepEqual(await bytes(before.workspaceDraft!.root,f.third.paths),thirdBefore)
  assert.deepEqual((await f.loadBoard())!.snapshot,f.beforeBoard.snapshot)
  await assert.rejects(f.drafts.actions.apply(child,'illegal-child-apply',(await f.loadBoard())!.revision),/source draft/u)
  await f.drafts.packageRefinements.adopt(child,'adopt-second')
  assert.equal((await f.drafts.review((await f.host.get(child.taskId))!)).refinement!.previous.find(r=>r.snapshot.kind==='text')!.snapshot.text,'First second','Comparison keeps its original proposal after acceptance')
  const adopted=(await f.host.get(id))!,state=adopted.workspaceDraft!.contentPackage!.selection!,versions=state.versions![f.group.itemId]!
  assert.equal(versions.length,2);assert.equal(state.chosen![f.group.itemId],child.taskId)
  assert.deepEqual(await bytes(before.workspaceDraft!.root,f.third.paths),thirdBefore)
  await f.drafts.packageRefinements.choose(adopted,versions[0]!,'choose-v1',state.revision)
  assert.equal((await f.drafts.review((await f.host.get(id))!)).canvas.find(r=>r.snapshot.kind==='text'&&r.linkedPath===f.group.paths[1])!.snapshot.text,'First second')
  let current=(await f.host.get(id))!
  await f.drafts.packageRefinements.choose(current,versions[1]!,'choose-v2',current.workspaceDraft!.contentPackage!.selection!.revision)
  current=(await f.host.get(id))!;await f.drafts.packageSelections.select(current,f.third.itemId,false,'keep-third',current.workspaceDraft!.contentPackage!.selection!.revision)
  const privateBefore=await bytes(before.workspaceDraft!.root,Object.keys(state.baseFiles)),childPaid=structuredClone(child.llmOperations)
  await f.restart(child.taskId)
  assert.deepEqual(await bytes(before.workspaceDraft!.root,Object.keys(state.baseFiles)),privateBefore)
  current=(await f.host.get(id))!;assert.equal(current.workspaceDraft!.contentPackage!.selection!.chosen![f.group.itemId],child.taskId)
  const applied=await f.drafts.actions.apply(current,'apply-refined',(await f.loadBoard())!.revision)
  assert.equal(applied.files.length,4);assert.equal(applied.canvas.length,2)
  assert.equal(applied.canvas.find(c=>c.kind==='text')!.snapshot.text,'Revised second')
  for(const saved of f.savedFiles.filter(x=>!['Публикации/02/9x16.jpg','Публикации/02/caption.md','Публикации/manifest.json','Публикации.zip'].includes(x.name))){assert.deepEqual(await fs.readFile(path.join(f.source,saved.name)),saved.bytes);assert.equal((await fs.stat(path.join(f.source,saved.name))).mtimeMs,saved.mtime)}
  await zipMatches(f.source);await f.restart(id)
  await f.drafts.packageSelections.revert((await f.host.get(id))!,'undo','undo-refined',(await f.loadBoard())!.revision,f.group.itemId)
  for(const saved of f.savedFiles)assert.deepEqual(await fs.readFile(path.join(f.source,saved.name)),saved.bytes)
  assert.deepEqual((await f.loadBoard())!.snapshot,f.beforeBoard.snapshot)
  await f.drafts.packageSelections.revert((await f.host.get(id))!,'redo','redo-refined',(await f.loadBoard())!.revision,f.group.itemId)
  await zipMatches(f.source)
  const after=await bytes(f.source,Object.keys(state.baseFiles));await f.restart(id)
  await f.drafts.packageRefinements.adopt((await f.host.get(child.taskId))!,'adopt-second')
  assert.deepEqual(await bytes(f.source,Object.keys(state.baseFiles)),after)
  assert.deepEqual((await f.host.get(id))!.llmOperations,parentPaid);assert.deepEqual((await f.host.get(child.taskId))!.llmOperations,childPaid);assert.equal(f.calls,3)
})

test('stage20 rejects stale/cross-chat admission and changed private outputs before accepting a revision',{timeout:30000},async t=>{
  const f=await fixture(t),agent=new WorkspaceChatAgent(f.host,{captureBinding:async()=>f.parent.workspaceBinding!} as never,Date.now,undefined,f.drafts),ref={taskId:f.parent.taskId,itemId:f.group.itemId,revision:1}
  await assert.rejects(agent.estimate({...f.request,text:'Refine',attachments:[],conversationId:'other-chat',packageRefinement:ref}),/unavailable/u)
  await assert.rejects(agent.estimate({...f.request,text:'Refine',attachments:[],packageRefinement:{...ref,revision:999}}),/changed/u)
  const child=await f.refine(),name=child.workspaceDraft!.contentPackage!.files[0]!,file=path.join(child.workspaceDraft!.root,name)
  await fs.writeFile(file,'MANUAL PRIVATE VERSION')
  await assert.rejects(f.drafts.packageRefinements.adopt(child,'reject-manual-output'),/complete package revision/u)
  assert.equal(await fs.readFile(file,'utf8'),'MANUAL PRIVATE VERSION')
  assert.equal((await f.host.get(f.parent.taskId))!.workspaceDraft!.contentPackage!.selection!.versions,undefined)
  assert.equal(f.calls,3)
})

test('stage20 pending version resumes saved writes after restart and never repeats a completed output',{timeout:30000},async t=>{
  const f=await fixture(t),child=await f.refine(),publish=f.files.publishOutput.bind(f.files);let interrupt=true,writes=0
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(String(args[3]).startsWith('package-choice-')){if(interrupt&&writes===1)throw Error('Interrupted material version');writes++}return publish(...args)})
  await assert.rejects(f.drafts.packageRefinements.adopt(child,'resume-version'),/Interrupted/u)
  const parent=(await f.host.get(f.parent.taskId))!,state=parent.workspaceDraft!.contentPackage!.selection!,first=state.requests['resume-version']!.files.find(f=>f.done)!,time=(await fs.stat(path.join(parent.workspaceDraft!.root,first.path))).mtimeMs
  assert.equal(state.pending,'resume-version');interrupt=false;await f.restart(child.taskId)
  const api=new PromptChatDrafts({repository:{findMessage:async()=>({role:'assistant',agentTaskId:parent.taskId})} as never,journal:f.journal,drafts:f.drafts})
  await api.review({projectId:f.project.id,conversationId:f.request.conversationId,messageId:'package-revision-reply'})
  assert.equal((await f.host.get(parent.taskId))!.workspaceDraft!.contentPackage!.selection!.pending,undefined)
  assert.equal((await fs.stat(path.join(parent.workspaceDraft!.root,first.path))).mtimeMs,time)
  assert.equal(writes,4);assert.equal(f.calls,3)
})

test('stage20 refines every admitted format of one material with one shared caption and rejects a stale quote before payment',{timeout:40000},async t=>{
  const f=await batchFixture(t,[{materialIndex:1,format:'1:1',caption:'First second',fit:'cover'},{materialIndex:1,format:'9:16',caption:'First second',fit:'cover'},{materialIndex:2,format:'9:16',caption:'First third',fit:'contain'}],'Измени второй материал 1:1 и 9:16, третий материал 9:16 пакета вместе.')
  await f.decide('approved',f.task.taskId);const parent=await f.wait(t=>t.state==='succeeded',f.task.taskId),view=await f.drafts.review(parent),group=view.packageSelection!.materials[0]!,third=view.packageSelection!.materials[1]!
  const state=(await f.host.get(parent.taskId))!.workspaceDraft!.contentPackage!.selection!,pin=parent.input.workspaceContentPackage as unknown as import('../../../packages/workspace-changes/contentPackage.js').ContentPackageQuote
  const edits=pin.edit!.targets!.filter(t=>t.materialIndex===group.materialIndex).map(target=>({itemId:target.imageItemId,format:target.format,caption:'Shared refined caption',fit:'contain',position:'south',background:'#cde4d0'}))
  const child=await f.startRefinement(parent.taskId,group.itemId,state.revision,{edits})
  assert.equal(child.quote.maxCalls,1);assert.equal(child.quote.contentPackage!.edit!.targets!.length,2)
  await f.decide('approved',child.task.taskId);const done=await f.wait(t=>t.state==='succeeded',child.task.taskId)
  await f.drafts.packageRefinements.adopt(done,'adopt-multiple-formats')
  const accepted=(await f.host.get(parent.taskId))!,manifest=JSON.parse(await fs.readFile(path.join(accepted.workspaceDraft!.root,'Публикации/manifest.json'),'utf8'))
  assert.equal(manifest.items[1].caption,'Shared refined caption');assert.equal(manifest.items[1].variants['1:1'].position,'south');assert.equal(manifest.items[1].variants['9:16'].position,'south');assert.equal(manifest.items[2].caption,'First third')
  const agent=new WorkspaceChatAgent(f.host,{captureBinding:async()=>parent.workspaceBinding!} as never,Date.now,undefined,f.drafts),request={...f.request,text:'Refine again',attachments:[],packageRefinement:{taskId:parent.taskId,itemId:group.itemId,revision:accepted.workspaceDraft!.contentPackage!.selection!.revision}},quote=await agent.estimate(request)
  await f.drafts.packageSelections.select(accepted,third.itemId,false,'change-before-admission',request.packageRefinement.revision)
  await assert.rejects(agent.createTask({requestId:'stale-refinement',...request,instruction:request.text,requestText:request.text,responseMessageId:'stale-response',quoteId:quote.quoteId}),/changed/u)
  assert.equal(f.calls,3)
})
