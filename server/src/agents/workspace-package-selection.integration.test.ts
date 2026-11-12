import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import {batchFixture,fixture as baseFixture} from './workspace-package.fixture.js'

async function fixture(t:Parameters<typeof batchFixture>[0],options?:{edits:Parameters<typeof batchFixture>[1];text:string}){
  const f=await batchFixture(t,options?.edits??[{materialIndex:1,format:'9:16',caption:'Второе принято',fit:'cover'},{materialIndex:2,format:'9:16',caption:'Третье предложено',fit:'cover'}],options?.text??'Измени второй и третий материалы готового пакета 9:16. Первую и квадратные изображения сохрани.')
  await f.decide('approved',f.task.taskId);const done=await f.wait(t=>t.state==='succeeded',f.task.taskId)
  const {PromptChatDrafts}=await import('../promptChatDrafts.js'),{PromptChatTaskChanges}=await import('../promptChatTaskChanges.js'),{WorkspaceCombinedChanges}=await import('../workspaceCombinedChanges.js')
  const location={projectId:f.project.id,conversationId:'package-chat',messageId:'package-revision-reply'},repository={findMessage:async()=>({role:'assistant',agentTaskId:done.taskId})} as never
  const drafts=new PromptChatDrafts({repository,journal:f.journal,drafts:f.drafts}),changes=new PromptChatTaskChanges({repository,journal:f.journal,files:f.files,drafts:f.drafts,combined:new WorkspaceCombinedChanges(f.journal)})
  const view=await drafts.review(location),materials=view.packageSelection!.materials
  assert.equal(done.input.workspaceStage19,true);assert.equal(materials.length,options?new Set(options.edits.map(e=>e.materialIndex)).size:2)
  return {...f,get host(){return f.host},get calls(){return f.calls},id:done.taskId,done,location,draftApi:drafts,changeApi:changes,materials,view}
}
async function zipMatches(root:string,archive:string){
  const module='../../../client/node_modules/jszip/lib/index.js',JSZip=(await import(module)).default,zip=await JSZip.loadAsync(await fs.readFile(path.join(root,archive)),{checkCRC32:true})
  for(const name of Object.keys(zip.files))assert.deepEqual(await zip.files[name].async('nodebuffer'),await fs.readFile(path.join(root,name)))
}

test('stage19 keeps the third material, applies only the second, and restores it after restart without model calls',{timeout:30000},async t=>{
  const f=await fixture(t),second=f.materials[0]!,third=f.materials[1]!,paid=structuredClone(f.done.llmOperations)
  const kept=await f.draftApi.action(f.location,'exclude-material','keep-third',1,third.itemId)
  assert.equal(kept.files.length,4);assert.equal(kept.canvas.length,2);assert.equal(kept.packageSelection!.materials[1]!.selected,false);assert.deepEqual(await f.loadBoard(),f.beforeBoard)
  for(const file of f.savedFiles)assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes)
  await assert.rejects(f.draftApi.action(f.location,'include-material','stale-choice',1,third.itemId),/selection changed/u)
  const included=await f.draftApi.action(f.location,'include-material','include-third',kept.packageSelection!.revision,third.itemId)
  assert.equal(included.files.length,6);assert.equal(included.canvas.length,4)
  await f.draftApi.action(f.location,'exclude-material','keep-third-final',included.packageSelection!.revision,third.itemId)
  await f.restart(f.id);const afterRestart=await f.draftApi.review(f.location);assert.equal(afterRestart.files.length,4);assert.equal(afterRestart.packageSelection!.materials[1]!.selected,false)
  const applied=await f.draftApi.action(f.location,'apply','apply-selected',(await f.loadBoard())!.revision);assert.equal(applied.status,'applied');assert.equal(applied.canvas.length,2)
  const after=(await f.loadBoard())!,rows=(after.snapshot as {items:Record<string,unknown>[]}).items,changed=new Set(applied.canvas.map(c=>c.itemId))
  for(const item of (f.beforeBoard.snapshot as {items:Record<string,unknown>[]}).items.filter(i=>!changed.has(String(i.id))))assert.deepEqual(rows.find(i=>i.id===item.id),item)
  for(const file of f.savedFiles.filter(file=>!['Публикации/02/9x16.jpg','Публикации/02/caption.md','Публикации/manifest.json','Публикации.zip'].includes(file.name))){assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes);assert.equal((await fs.stat(path.join(f.source,file.name))).mtimeMs,file.mtime)}
  await zipMatches(f.source,'Публикации.zip')
  const manifest=JSON.parse(await fs.readFile(path.join(f.source,'Публикации/manifest.json'),'utf8')),before=JSON.parse(f.savedFiles.find(f=>f.name==='Публикации/manifest.json')!.bytes.toString());assert.deepEqual(manifest.items[2],before.items[2]);assert.equal(manifest.items[1].caption,'Второе принято')
  await assert.rejects(f.changeApi.revert(f.location,'undo','reject-unaccepted',(await f.loadBoard())!.revision,third.itemId),/Only accepted/u)
  await f.changeApi.revert(f.location,'undo','undo-second',(await f.loadBoard())!.revision,second.itemId)
  assert.deepEqual((await f.loadBoard())!.snapshot,f.beforeBoard.snapshot);for(const file of f.savedFiles)assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes)
  await f.restart(f.id);await f.changeApi.revert(f.location,'redo','redo-second',(await f.loadBoard())!.revision,second.itemId)
  assert.deepEqual((await f.loadBoard())!.snapshot,after.snapshot);await zipMatches(f.source,'Публикации.zip')
  const times=await Promise.all(f.savedFiles.map(async file=>(await fs.stat(path.join(f.source,file.name))).mtimeMs))
  await f.changeApi.revert(f.location,'redo','redo-second',undefined,second.itemId)
  assert.deepEqual(await Promise.all(f.savedFiles.map(async file=>(await fs.stat(path.join(f.source,file.name))).mtimeMs)),times)
  assert.equal(f.calls,2);assert.deepEqual((await f.host.get(f.id))!.llmOperations,paid)
})

test('stage19 undo of one accepted material retains the other and builds a coherent mixed ZIP',{timeout:30000},async t=>{
  const f=await fixture(t),second=f.materials[0]!,third=f.materials[1]!
  await f.draftApi.action(f.location,'apply','apply-both',(await f.loadBoard())!.revision)
  const thirdFiles=await Promise.all(third.paths.map(async name=>({name,bytes:await fs.readFile(path.join(f.source,name)),mtime:(await fs.stat(path.join(f.source,name))).mtimeMs})))
  const after=(await f.loadBoard())!,raw=structuredClone(after.snapshot) as {items:Record<string,unknown>[]}
  raw.items.find(i=>i.id===third.itemId)!.x=777
  await f.drafts.boards.mutate(f.project.id,()=>raw)
  await assert.rejects(f.changeApi.revert(f.location,'undo','manual-other-material',(await f.loadBoard())!.revision,second.itemId),/manual version is preserved/u)
  assert.equal(((await f.loadBoard())!.snapshot as typeof raw).items.find(i=>i.id===third.itemId)!.x,777)
  await f.drafts.boards.mutate(f.project.id,()=>after.snapshot)
  await f.changeApi.revert(f.location,'undo','undo-only-second',(await f.loadBoard())!.revision,second.itemId)
  const view=await f.changeApi.review(f.location);assert.equal(view.status,'mixed');assert.equal(view.canUndo,true);assert.equal(view.canRedo,true)
  for(const file of thirdFiles){assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes);assert.equal((await fs.stat(path.join(f.source,file.name))).mtimeMs,file.mtime)}
  for(const name of second.paths)assert.deepEqual(await fs.readFile(path.join(f.source,name)),f.savedFiles.find(f=>f.name===name)!.bytes)
  await zipMatches(f.source,'Публикации.zip')
  const {resolvePackageRevision}=await import('./workspace-package-revision.js'),next=await resolvePackageRevision(f.host,f.drafts,{...f.request,attachments:[],text:'Измени второй материал готового пакета 9:16.'});assert.equal(next!.quote.edit!.versionTaskId,f.id)
  await f.restart(f.id);await f.changeApi.revert(f.location,'redo','restore-second',(await f.loadBoard())!.revision,second.itemId)
  for(const file of thirdFiles)assert.equal((await fs.stat(path.join(f.source,file.name))).mtimeMs,file.mtime)
  assert.deepEqual((await f.loadBoard())!.snapshot,after.snapshot);assert.equal(f.calls,2)
})

test('stage19 interrupted private selection resumes exact receipts and preserves the prepared variants',{timeout:30000},async t=>{
  const f=await fixture(t),third=f.materials[1]!,publish=f.files.publishOutput.bind(f.files);let writes=0,interrupt=true
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(String(args[3]).startsWith('package-choice-')){if(interrupt&&writes===1)throw Object.assign(Error('Disk busy in selection'),{code:'EBUSY'});writes++}return publish(...args)})
  await assert.rejects(f.draftApi.action(f.location,'exclude-material','saved-choice',1,third.itemId),/Disk busy/u)
  const stopped=(await f.host.get(f.id))!,state=stopped.workspaceDraft!.contentPackage!.selection!,first=state.requests['saved-choice']!.files.find(r=>r.done)!,mtime=(await fs.stat(path.join(stopped.workspaceDraft!.root,first.path))).mtimeMs
  assert.equal(state.pending,'saved-choice');assert.deepEqual(await f.loadBoard(),f.beforeBoard)
  interrupt=false;await f.restart(f.id);const resumed=await f.draftApi.review(f.location)
  assert.equal(resumed.files.length,4);assert.equal(resumed.pendingRequestId,undefined);assert.equal(writes,4)
  assert.equal((await fs.stat(path.join(stopped.workspaceDraft!.root,first.path))).mtimeMs,mtime)
  await f.draftApi.action(f.location,'include-material','reaccept-cached',resumed.packageSelection!.revision,third.itemId)
  assert.equal((await f.draftApi.review(f.location)).files.length,6);assert.equal(f.calls,2)
})

test('stage19 interrupted material undo protects a human edit and resumes without replaying its first write',{timeout:30000},async t=>{
  const f=await fixture(t),second=f.materials[0]!
  await f.draftApi.action(f.location,'apply','apply-before-fault',(await f.loadBoard())!.revision)
  const publish=f.files.publishOutput.bind(f.files);let writes=0,interrupt=true
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(String(args[3]).startsWith('package-choice-')){if(interrupt&&writes===1)throw Object.assign(Error('Disk busy in undo'),{code:'EBUSY'});writes++}return publish(...args)})
  await assert.rejects(f.changeApi.revert(f.location,'undo','saved-undo',(await f.loadBoard())!.revision,second.itemId),/Disk busy/u)
  const stopped=(await f.host.get(f.id))!,request=stopped.workspaceDraft!.contentPackage!.selection!.requests['saved-undo']!,first=request.files.find(r=>r.done)!,file=path.join(f.source,first.path),committed=await fs.readFile(file)
  await fs.writeFile(file,'human correction during recovery');interrupt=false;await f.restart(f.id)
  const conflict=await f.changeApi.review(f.location);assert.equal(conflict.canUndo,false);assert.ok(conflict.pendingAction);assert.equal(await fs.readFile(file,'utf8'),'human correction during recovery');assert.equal(writes,1)
  await fs.writeFile(file,committed);const mtime=(await fs.stat(file)).mtimeMs
  const resumed=await f.changeApi.review(f.location);assert.equal(resumed.status,'mixed');assert.equal(resumed.pendingAction,undefined);assert.equal(writes,4);assert.equal((await fs.stat(file)).mtimeMs,mtime);assert.equal(f.calls,2)
  await zipMatches(f.source,'Публикации.zip')
})

test('stage19 empty selection stays reviewable and can reaccept a material without a model request',{timeout:30000},async t=>{
  const f=await fixture(t)
  const one=await f.draftApi.action(f.location,'exclude-material','empty-one',1,f.materials[0]!.itemId),empty=await f.draftApi.action(f.location,'exclude-material','empty-two',one.packageSelection!.revision,f.materials[1]!.itemId)
  assert.equal(empty.files.length,0);assert.equal(empty.canApply,false);assert.equal(empty.packageSelection!.canSelect,true)
  const {workspaceChatTaskView,isWorkspaceChatTaskView}=await import('./workspace-package.fixture.js');assert.ok(isWorkspaceChatTaskView(workspaceChatTaskView((await f.host.get(f.id))!)))
  await assert.rejects(f.draftApi.action(f.location,'apply','apply-empty',(await f.loadBoard())!.revision),/Choose the package materials/u)
  const selected=await f.draftApi.action(f.location,'include-material','reaccept-one',empty.packageSelection!.revision,f.materials[0]!.itemId)
  assert.equal(selected.files.length,4);assert.equal(selected.canApply,true);assert.equal(f.calls,2)
})

test('stage19 caption-only material groups both formats and undo retains all image mtimes',{timeout:30000},async t=>{
  const f=await fixture(t,{edits:[{materialIndex:1,format:'1:1',caption:'Общая подпись',fit:'contain'},{materialIndex:1,format:'9:16',caption:'Общая подпись',fit:'contain'}],text:'Измени второй материал пакета 1:1 и 9:16.'})
  assert.equal(f.view.files.length,3);assert.equal(f.view.canvas.length,1);assert.equal(f.materials[0]!.formats.length,2)
  await f.draftApi.action(f.location,'apply','caption-choice',(await f.loadBoard())!.revision)
  await f.changeApi.revert(f.location,'undo','caption-choice-undo',(await f.loadBoard())!.revision,f.materials[0]!.itemId)
  await f.changeApi.revert(f.location,'redo','caption-choice-redo',(await f.loadBoard())!.revision,f.materials[0]!.itemId)
  for(const file of f.savedFiles.filter(f=>f.name.endsWith('.jpg'))){assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes);assert.equal((await fs.stat(path.join(f.source,file.name))).mtimeMs,file.mtime)}
  assert.equal(f.calls,2)
})

test('stage19 recovery after canvas commit reuses every file receipt and the same application',{timeout:30000},async t=>{
  const f=await fixture(t),mutate=f.journal.mutate.bind(f.journal),publish=f.files.publishOutput.bind(f.files);let stop=true,writes=0
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(String(args[3]).startsWith('package-choice-'))writes++;return publish(...args)})
  t.mock.method(f.journal,'mutate',async(...args:Parameters<typeof mutate>)=>{if(stop&&args[2]?.type==='workspace.package_selection.applied')throw Error('Crash after board commit');return mutate(...args)})
  await assert.rejects(f.draftApi.action(f.location,'apply','canvas-committed',(await f.loadBoard())!.revision),/Crash after board/u)
  const committed=(await f.loadBoard())!,times=await Promise.all(f.savedFiles.map(async file=>(await fs.stat(path.join(f.source,file.name))).mtimeMs))
  stop=false;await f.restart(f.id);const recovered=await f.draftApi.review(f.location)
  assert.equal(recovered.status,'applied');assert.equal(recovered.pendingRequestId,undefined);assert.equal(writes,6)
  assert.deepEqual((await f.loadBoard())!.snapshot,committed.snapshot);assert.deepEqual(await Promise.all(f.savedFiles.map(async file=>(await fs.stat(path.join(f.source,file.name))).mtimeMs)),times);assert.equal(f.calls,2)
})

test('stage19 a rejected bare HEX plan resumes its saved model response and retains the original failure',{timeout:30000},async t=>{
  const f=await baseFixture(t);await f.decide('approved');const base=await f.wait(t=>t.state==='succeeded');await f.drafts.actions.apply(base,'colour-base',(await f.loadBoard())!.revision)
  const rows=((await f.loadBoard())!.snapshot as {items:Record<string,unknown>[]}).items,edits=[1,2].map(i=>({itemId:rows.find(row=>(row.workspaceImageFile as {path?:string})?.path==='Публикации/0'+(i+1)+'/9x16.jpg')!.id,format:'9:16',caption:'Цвет '+i,fit:'cover',position:'centre',background:'b8dcf4'}))
  const prepare=f.drafts.contentPackages.prepare.bind(f.drafts.contentPackages);let oldValidation=true
  t.mock.method(f.drafts.contentPackages,'prepare',async(...args:Parameters<typeof prepare>)=>{if(oldValidation&&args[0].input.workspaceStage19)throw Error('Use a short caption, contain/cover, an admitted crop position and a six-digit colour');return prepare(...args)})
  const {task:failed}=await f.startRevision({edits},'Измени второй и третий материалы пакета 9:16.','failed'),paid=structuredClone(failed.llmOperations)
  const {recoverablePackageColourPlan}=await import('./workspace-package-plan-recovery.js');assert.ok(recoverablePackageColourPlan(failed))
  assert.equal(recoverablePackageColourPlan({...failed,state:'cancelled'}),undefined)
  assert.equal(recoverablePackageColourPlan({...failed,checkpointFile:undefined}),undefined)
  const malformed=structuredClone(failed);(malformed.checkpoint!.state as {pendingToolPlan:{args:{edits:Record<string,unknown>[]}}[]}).pendingToolPlan[0]!.args.edits[0]!.itemId='another-image';assert.equal(recoverablePackageColourPlan(malformed),undefined)
  oldValidation=false;await f.restart(failed.taskId);const pending=await f.wait(t=>t.state==='awaiting_review',failed.taskId)
  assert.equal(pending.workspaceDraft!.contentPackage!.items[0]!.variant!.background,'#b8dcf4')
  await f.decide('approved',failed.taskId);const done=await f.wait(t=>t.state==='succeeded',failed.taskId)
  assert.equal(f.calls,2);assert.deepEqual(done.llmOperations,paid);assert.ok(done.receipts.some(r=>r.tool==='workspace.prepare_content_package'&&r.status==='failed'));assert.ok(done.receipts.some(r=>r.tool==='workspace.prepare_content_package'&&r.status==='succeeded'))
})
