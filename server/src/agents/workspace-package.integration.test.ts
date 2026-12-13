import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import {packageZip} from '../workspace-drafts/package-zip.js'
import {fixture,batchFixture,resolveContentPackage,workspaceChatTaskView,isWorkspaceChatTaskView} from './workspace-package.fixture.js'

test('content package: main-chat plan, restart, local files/ZIP, atomic Apply and original preservation',{timeout:30000},async t=>{
  const f=await fixture(t),view=workspaceChatTaskView(f.pending)
  assert.equal(f.quote.contentPackage?.imageCalls,0);assert.equal(f.quote.imageSeries,undefined);assert.equal(f.pending.generationBudget,undefined);assert.equal(f.quote.execEnabled,false)
  assert.equal(f.pending.workspaceDraft!.contentPackage!.background,'#b8dcf4');  assert.equal(view.contentPackageReview?.files.length,11);assert.ok(isWorkspaceChatTaskView(view));assert.equal(f.calls,1)
  const unsafe=structuredClone(view);unsafe.contentPackageReview!.items[0]!.sourceSrc='https://example.com/tracker';assert.equal(isWorkspaceChatTaskView(unsafe),false)
  await f.restart();await f.wait(task=>task.state==='awaiting_review');assert.equal(f.calls,1)
  await assert.rejects(f.broker.execute(f.pending,'workspace.write_text',{path:'manual.md',text:'forged'},'forbidden'),/approved variants/u)
  await f.decide('approved');const done=await f.wait(task=>task.state==='succeeded'),plan=done.workspaceDraft!.contentPackage!
  assert.equal(f.calls,1);assert.equal(done.workspaceCanvasChanges?.length,9);assert.equal(Object.keys(plan.ready).length,11)
  assert.deepEqual(((await f.loadBoard())!.snapshot as {items:unknown[]}).items,f.cards)
  const root=done.workspaceDraft!.root
  for(const item of plan.items){for(const [index,format]of plan.formats.entries()){const image=await sharp(await fs.readFile(path.join(root,item.paths[index]!))).metadata();assert.equal(image.width,format.width);assert.equal(image.height,format.height)}assert.equal(await fs.readFile(path.join(root,item.paths.at(-1)!),'utf8'),item.caption)}
  // Independent ZIP parser from the existing client dependency checks CRC and UTF-8 entries.
  const zipModule='../../../client/node_modules/jszip/lib/index.js'
  const {default:JSZip}=await import(zipModule) as {default:{loadAsync:(bytes:Buffer,options:unknown)=>Promise<{files:Record<string,{dir:boolean;async:(kind:string)=>Promise<Buffer>}>}>}}
  const zip=await JSZip.loadAsync(await fs.readFile(path.join(root,plan.archivePath)),{checkCRC32:true}),names=Object.keys(zip.files).filter(name=>!zip.files[name]!.dir)
  assert.deepEqual(names.sort(),plan.files.filter(name=>name!==plan.archivePath).sort())
  for(const name of names)assert.deepEqual(await zip.files[name]!.async('nodebuffer'),await fs.readFile(path.join(root,name)))
  const stats=await Promise.all(plan.files.map(async name=>[name,(await fs.stat(path.join(root,name))).mtimeMs]))
  await f.restart();assert.equal(f.calls,1);assert.deepEqual(await Promise.all(plan.files.map(async name=>[name,(await fs.stat(path.join(root,name))).mtimeMs])),stats)
  assert.throws(()=>f.drafts.actions.keep(done,plan.files[0]!,'keep-package'),/applied together/u)
  await fs.mkdir(path.join(f.source,plan.directory));await fs.writeFile(path.join(f.source,plan.directory,'manual.txt'),'KEEP')
  await assert.rejects(f.drafts.actions.apply(done,'conflicting-package',(await f.loadBoard())!.revision),/already exists/u)
  assert.deepEqual(((await f.loadBoard())!.snapshot as {items:unknown[]}).items,f.cards);await assert.rejects(fs.stat(path.join(f.source,plan.archivePath)),{code:'ENOENT'})
  await fs.unlink(path.join(f.source,plan.directory,'manual.txt'));await fs.rmdir(path.join(f.source,plan.directory))
  await f.drafts.actions.apply((await f.host.get(done.taskId))!,'apply-package',(await f.loadBoard())!.revision)
  const applied=(await f.loadBoard())!.snapshot as {items:Record<string,unknown>[]};assert.equal(applied.items.length,12);assert.deepEqual(applied.items.slice(0,3),f.cards)
  assert.deepEqual(await fs.readFile(path.join(f.source,'original.png')),f.original);assert.equal(await fs.readFile(path.join(f.source,'manual.md'),'utf8'),'MANUAL KEEP')
  for(const name of plan.files)assert.deepEqual(await fs.readFile(path.join(f.source,name)),await fs.readFile(path.join(root,name)))
  assert.equal(f.calls,1)
})

test('partial package resumes saved outputs and the same paid model receipt',{timeout:30000},async t=>{
  const f=await fixture(t),publish=f.files.publishOutput.bind(f.files);let interrupt=true,writes=0
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(interrupt&&writes===1)throw Object.assign(Error('Disk busy after first durable output'),{code:'EBUSY'});writes++;return publish(...args)})
  await f.decide('approved');const paused=await f.wait(task=>task.state==='paused'),plan=paused.workspaceDraft!.contentPackage!,first=Object.keys(plan.ready)[0]!
  assert.equal(f.calls,1);assert.equal(Object.keys(plan.ready).length,1)
  const mtime=(await fs.stat(path.join(paused.workspaceDraft!.root,first))).mtimeMs,llm=structuredClone(paused.llmOperations)
  interrupt=false;await f.restart();const done=await f.wait(task=>task.state==='succeeded')
  assert.equal(f.calls,1);assert.equal(writes,11);assert.deepEqual(done.llmOperations,llm);assert.equal((await fs.stat(path.join(done.workspaceDraft!.root,first))).mtimeMs,mtime)
})

test('occupied package destination and invalid inputs do not write',{timeout:30000},async t=>{
  const f=await fixture(t)
  await assert.rejects(resolveContentPackage(f.host,f.drafts,{...f.request,conversationId:'another',attachments:[]}),/Attach 1 to 6/u)
  await assert.rejects(resolveContentPackage(f.host,f.drafts,{...f.request,attachments:[...f.request.attachments,f.request.attachments[0]!]}),/Attach 1 to 6/u)
  await fs.mkdir(path.join(f.source,'Публикации'));await fs.writeFile(path.join(f.source,'Публикации','manual.txt'),'KEEP')
  await f.decide('approved');const failed=await f.wait(task=>task.state==='failed')
  assert.equal(Object.keys(failed.workspaceDraft!.contentPackage!.ready).length,0);assert.equal(f.calls,1)
})

test('manual source changes and review rejection cannot create outputs',{timeout:30000},async t=>{
  const f=await fixture(t),before=(await f.loadBoard())!
  await f.drafts.boards.mutate(f.project.id,async snapshot=>({...(snapshot as object),items:f.cards.map((card,index)=>index===1?{...card,name:'Manual new version'}:card)}))
  await f.decide('approved');const failed=await f.wait(task=>task.state==='failed')
  assert.equal(Object.keys(failed.workspaceDraft!.contentPackage!.ready).length,0);assert.equal(f.calls,1)
  assert.notDeepEqual(await f.loadBoard(),before)
  const g=await fixture(t);await g.decide('rejected');const rejected=await g.wait(task=>task.state==='failed')
  assert.equal(Object.keys(rejected.workspaceDraft!.contentPackage!.ready).length,0);assert.equal(g.calls,1)
})

test('complete saved package recovers without another model turn after losing its tool receipt',{timeout:30000},async t=>{
  const f=await fixture(t),stage=f.drafts.contentPackages.stage.bind(f.drafts.contentPackages)
  t.mock.method(f.drafts.contentPackages,'stage',async(...args:Parameters<typeof stage>)=>{await stage(...args);throw Object.assign(Error('Lost completion receipt'),{code:'EBUSY'})})
  await f.decide('approved');const paused=await f.wait(task=>task.state==='paused'),llm=structuredClone(paused.llmOperations)
  assert.equal(paused.workspaceDraft!.contentPackage!.status,'ready');await f.restart();const done=await f.wait(task=>task.state==='succeeded')
  assert.equal(f.calls,1);assert.deepEqual(done.llmOperations,llm);assert.equal(done.workspaceDraft!.status,'ready')
})

test('ZIP is deterministic, rejects traversal, preserves Unicode and binary data',()=>{
  const entries=[{name:'Пакет/подпись.md',bytes:Buffer.from('Кофе — 1')},{name:'Пакет/image.jpg',bytes:Buffer.from([0,255,4,17])}]
  assert.deepEqual(packageZip(entries),packageZip(entries));assert.throws(()=>packageZip([{name:'../escape',bytes:Buffer.alloc(0)}]))
})

test('stage17 changes one variant/caption plus manifest/ZIP, restores receipts, and undoes the whole revision',{timeout:30000},async t=>{
  const f=await fixture(t);await f.decide('approved');const created=await f.wait(task=>task.state==='succeeded')
  await f.drafts.actions.apply(created,'apply-package-base',(await f.loadBoard())!.revision)
  const before=(await f.loadBoard())!,parent=created.workspaceDraft!.contentPackage!,files=await Promise.all(parent.files.map(async name=>({name,bytes:await fs.readFile(path.join(f.source,name)),mtime:(await fs.stat(path.join(f.source,name))).mtimeMs})))
  const {quote,task:pending}=await f.startRevision(),id=pending.taskId
  assert.equal(pending.input.workspaceStage17,true);assert.equal(quote.contentPackage?.edit?.format,'9:16');assert.equal(quote.contentPackage?.edit?.materialIndex,1);assert.equal(pending.generationBudget,undefined)
  const publicView=workspaceChatTaskView(pending);assert.ok(publicView.contentPackageReview?.edit);assert.ok(isWorkspaceChatTaskView(publicView))
  const imageId=quote.contentPackage!.edit!.imageItemId,captionId=quote.contentPackage!.edit!.captionItemId
  await assert.rejects(f.drafts.contentPackages.prepare(pending,{itemId:'image-1',format:'1:1'},'forged-target'),/admitted package/u)
  await f.restart(id);await f.wait(task=>task.state==='awaiting_review',id)
  await f.decide('approved',id);const done=await f.wait(task=>task.state==='succeeded',id),review=await f.drafts.review(done)
  assert.equal(f.calls,2);assert.equal(done.llmOperations?.length,1);assert.equal(review.files.length,4);assert.equal(review.canvas.length,2)
  const changed=['Публикации/02/9x16.jpg','Публикации/02/caption.md','Публикации/manifest.json','Публикации.zip']
  assert.deepEqual(review.files.map(row=>row.path).sort(),[...changed].sort());assert.deepEqual(review.canvas.map(c=>c.itemId).sort(),[imageId,captionId].sort())
  assert.deepEqual(await f.loadBoard(),before)
  const privateTimes=await Promise.all(changed.map(async name=>(await fs.stat(path.join(done.workspaceDraft!.root,name))).mtimeMs)),llm=structuredClone(done.llmOperations)
  await f.restart(id);assert.equal(f.calls,2);assert.deepEqual((await f.host.get(id))!.llmOperations,llm)
  assert.deepEqual(await Promise.all(changed.map(async name=>(await fs.stat(path.join(done.workspaceDraft!.root,name))).mtimeMs)),privateTimes)
  const selectedBefore=files.find(file=>file.name==='Публикации/02/9x16.jpg')!
  await fs.writeFile(path.join(f.source,selectedBefore.name),'Manual target image edit')
  await assert.rejects(f.drafts.actions.apply((await f.host.get(id))!,'blocked-package-apply',(await f.loadBoard())!.revision),/manual version is preserved/u)
  assert.equal(await fs.readFile(path.join(f.source,selectedBefore.name),'utf8'),'Manual target image edit');assert.deepEqual(await f.loadBoard(),before)
  await fs.writeFile(path.join(f.source,selectedBefore.name),selectedBefore.bytes)
  await f.drafts.actions.apply((await f.host.get(id))!,'apply-package-revision',(await f.loadBoard())!.revision)
  const after=(await f.loadBoard())!,afterItems=(after.snapshot as {items:Record<string,unknown>[]}).items
  for(const old of (before.snapshot as {items:Record<string,unknown>[]}).items.filter(row=>![imageId,captionId].includes(String(row.id))))assert.deepEqual(afterItems.find(row=>row.id===old.id),old)
  for(const file of files.filter(f=>!changed.includes(f.name))){assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes);assert.equal((await fs.stat(path.join(f.source,file.name))).mtimeMs,file.mtime)}
  const manifest=JSON.parse(await fs.readFile(path.join(f.source,'Публикации/manifest.json'),'utf8')),originalManifest=JSON.parse(files.find(f=>f.name==='Публикации/manifest.json')!.bytes.toString())
  assert.deepEqual(manifest.items[0],originalManifest.items[0]);assert.deepEqual(manifest.items[2],originalManifest.items[2]);assert.equal(manifest.items[1].caption,'Новый кофе');assert.equal(manifest.items[1].variants['9:16'].fit,'cover')
  const zipModule='../../../client/node_modules/jszip/lib/index.js',JSZip=(await import(zipModule)).default,zip=await JSZip.loadAsync(await fs.readFile(path.join(f.source,'Публикации.zip')),{checkCRC32:true})
  for(const name of parent.files.filter(name=>name!==parent.archivePath))assert.deepEqual(await zip.files[name].async('nodebuffer'),await fs.readFile(path.join(f.source,name)))
  const {PromptChatTaskChanges}=await import('../promptChatTaskChanges.js'),{WorkspaceCombinedChanges}=await import('../workspaceCombinedChanges.js')
  const service=new PromptChatTaskChanges({repository:{findMessage:async()=>({role:'assistant',agentTaskId:id})} as never,journal:f.journal,files:f.files,drafts:f.drafts,combined:new WorkspaceCombinedChanges(f.journal)}),location={projectId:f.project.id,conversationId:'package-chat',messageId:'package-revision-reply'}
  const manual=files.find(file=>file.name==='Публикации/01/caption.md')!
  await fs.writeFile(path.join(f.source,manual.name),'Manual protected edit')
  const blocked=await service.review(location);assert.equal(blocked.canUndo,false);assert.equal(blocked.status,'conflict')
  await assert.rejects(service.revert(location,'undo','blocked-undo',(await f.loadBoard())!.revision),/manual version is preserved/u)
  assert.equal(await fs.readFile(path.join(f.source,manual.name),'utf8'),'Manual protected edit');assert.deepEqual(await f.loadBoard(),after)
  await fs.writeFile(path.join(f.source,manual.name),manual.bytes)
  await service.revert(location,'undo','undo-package-revision',(await f.loadBoard())!.revision)
  assert.deepEqual((await f.loadBoard())!.snapshot,before.snapshot)
  for(const file of files)assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes)
  const {resolvePackageRevision}=await import('./workspace-package-revision.js'),request={...f.request,text:'Измени второй материал готового пакета 9:16',attachments:[]}
  assert.equal((await resolvePackageRevision(f.host,f.drafts,request))!.quote.edit!.versionTaskId,created.taskId)
  await service.revert(location,'redo','redo-package-revision',(await f.loadBoard())!.revision)
  assert.deepEqual((await f.loadBoard())!.snapshot,after.snapshot);assert.equal(f.calls,2)
  assert.equal((await resolvePackageRevision(f.host,f.drafts,request))!.quote.edit!.versionTaskId,id)
})

test('stage17 resumes a partially saved variant without new model requests or rewriting it',{timeout:30000},async t=>{
  const f=await fixture(t);await f.decide('approved');const base=await f.wait(task=>task.state==='succeeded');await f.drafts.actions.apply(base,'base-for-resume',(await f.loadBoard())!.revision)
  const {task:pending}=await f.startRevision(),publish=f.files.publishOutput.bind(f.files);let writes=0,interrupt=true
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(interrupt&&writes===1)throw Object.assign(Error('Interrupted after saved image'),{code:'EBUSY'});writes++;return publish(...args)})
  await f.decide('approved',pending.taskId);const paused=await f.wait(task=>task.state==='paused',pending.taskId),first=Object.keys(paused.workspaceDraft!.contentPackage!.ready)[0]!,mtime=(await fs.stat(path.join(paused.workspaceDraft!.root,first))).mtimeMs
  interrupt=false;await f.restart(pending.taskId);const done=await f.wait(task=>task.state==='succeeded',pending.taskId)
  assert.equal(f.calls,2);assert.equal(writes,4);assert.equal((await fs.stat(path.join(done.workspaceDraft!.root,first))).mtimeMs,mtime)
})

test('stage17 caption-only revision keeps the existing image bytes, mtime and canvas card',{timeout:30000},async t=>{
  const f=await fixture(t);await f.decide('approved');const base=await f.wait(t=>t.state==='succeeded');await f.drafts.actions.apply(base,'base-caption-only',(await f.loadBoard())!.revision)
  const name=path.join(f.source,'Публикации/02/9x16.jpg'),before=await fs.readFile(name),mtime=(await fs.stat(name)).mtimeMs,board=(await f.loadBoard())!.snapshot
  const {task:pending}=await f.startRevision({fit:'contain'});await f.decide('approved',pending.taskId);const done=await f.wait(t=>t.state==='succeeded',pending.taskId),view=await f.drafts.review(done)
  assert.equal(view.files.length,3);assert.equal(view.canvas.length,1);assert.equal(view.canvas[0]!.kind,'text');assert.ok(isWorkspaceChatTaskView(workspaceChatTaskView(done)))
  await f.drafts.actions.apply(done,'apply-caption-only',(await f.loadBoard())!.revision)
  assert.deepEqual(await fs.readFile(name),before);assert.equal((await fs.stat(name)).mtimeMs,mtime)
  const image=(items:unknown)=>((items as {items:Record<string,unknown>[]}).items).find(item=>(item.workspaceImageFile as {path?:string})?.path==='Публикации/02/9x16.jpg')
  assert.deepEqual(image((await f.loadBoard())!.snapshot),image(board));assert.equal(f.calls,2)
})

test('stage18 revises two materials together, preserves others, restarts and shares Apply/Undo/Redo',{timeout:30000},async t=>{
  const f=await batchFixture(t,[{materialIndex:1,format:'9:16',caption:'Кофе крупным планом',fit:'cover',position:'north'},{materialIndex:2,format:'9:16',caption:'Третье утро',fit:'cover',position:'south'}],'Измени второй и третий материалы готового пакета 9:16. Первую и квадратные изображения сохрани.')
  const id=f.task.taskId,targets=f.quote.contentPackage!.edit!.targets!
  assert.equal(targets.length,2);assert.equal(f.quote.execEnabled,false);assert.equal(f.task.generationBudget,undefined)
  assert.ok(isWorkspaceChatTaskView(workspaceChatTaskView(f.task)))
  const malformed=structuredClone(workspaceChatTaskView(f.task));malformed.contentPackageReview!.items[1]!.variant!.format='1:1';assert.equal(isWorkspaceChatTaskView(malformed),false)
  await assert.rejects(f.drafts.contentPackages.prepare(f.task,{edits:[f.args.edits[0]]},'incomplete-batch'),/every admitted/u)
  await assert.rejects(f.drafts.contentPackages.prepare(f.task,{edits:[f.args.edits[0],{...f.args.edits[1],itemId:'image-1'}]},'expanded-batch'),/admitted package/u)
  const paid=structuredClone(f.task.llmOperations);await f.restart(id);await f.wait(task=>task.state==='awaiting_review',id);assert.deepEqual((await f.host.get(id))!.llmOperations,paid)
  await f.decide('approved',id);const done=await f.wait(task=>task.state==='succeeded',id),view=await f.drafts.review(done),plan=done.workspaceDraft!.contentPackage!
  const changed=['Публикации/02/9x16.jpg','Публикации/02/caption.md','Публикации/03/9x16.jpg','Публикации/03/caption.md','Публикации/manifest.json','Публикации.zip']
  assert.deepEqual(view.files.map(f=>f.path).sort(),[...changed].sort());assert.equal(view.canvas.length,4);assert.deepEqual(await f.loadBoard(),f.beforeBoard);assert.equal(f.calls,2)
  const privateTimes=await Promise.all(changed.map(async name=>(await fs.stat(path.join(done.workspaceDraft!.root,name))).mtimeMs));await f.restart(id)
  assert.deepEqual((await f.host.get(id))!.llmOperations,paid);assert.deepEqual(await Promise.all(changed.map(async name=>(await fs.stat(path.join(done.workspaceDraft!.root,name))).mtimeMs)),privateTimes)
  const manual=f.savedFiles.find(file=>file.name==='Публикации/01/1x1.jpg')!;await fs.writeFile(path.join(f.source,manual.name),'manual first image')
  await assert.rejects(f.drafts.actions.apply((await f.host.get(id))!,'manual-batch',(await f.loadBoard())!.revision),/manual version is preserved/u);assert.deepEqual(await f.loadBoard(),f.beforeBoard)
  assert.equal(await fs.readFile(path.join(f.source,manual.name),'utf8'),'manual first image');await fs.writeFile(path.join(f.source,manual.name),manual.bytes)
  await f.drafts.actions.apply((await f.host.get(id))!,'apply-batch',(await f.loadBoard())!.revision)
  const after=(await f.loadBoard())!,afterItems=(after.snapshot as {items:Record<string,unknown>[]}).items,ids=targets.flatMap(t=>[t.imageItemId,t.captionItemId])
  for(const item of (f.beforeBoard.snapshot as {items:Record<string,unknown>[]}).items.filter(i=>!ids.includes(String(i.id))))assert.deepEqual(afterItems.find(i=>i.id===item.id),item)
  for(const file of f.savedFiles.filter(f=>!changed.includes(f.name))){assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes);if(file!==manual)assert.equal((await fs.stat(path.join(f.source,file.name))).mtimeMs,file.mtime)}
  const manifest=JSON.parse(await fs.readFile(path.join(f.source,'Публикации/manifest.json'),'utf8'));assert.deepEqual(manifest.items[0],JSON.parse(f.savedFiles.find(f=>f.name==='Публикации/manifest.json')!.bytes.toString()).items[0]);assert.equal(manifest.items[1].variants['9:16'].position,'north');assert.equal(manifest.items[2].variants['9:16'].position,'south');assert.equal(manifest.items[2].caption,'Третье утро')
  const zipModule='../../../client/node_modules/jszip/lib/index.js',JSZip=(await import(zipModule)).default,zip=await JSZip.loadAsync(await fs.readFile(path.join(f.source,plan.archivePath)),{checkCRC32:true})
  for(const name of f.base.workspaceDraft!.contentPackage!.files.filter(name=>name!==plan.archivePath))assert.deepEqual(await zip.files[name].async('nodebuffer'),await fs.readFile(path.join(f.source,name)))
  const {PromptChatTaskChanges}=await import('../promptChatTaskChanges.js'),{WorkspaceCombinedChanges}=await import('../workspaceCombinedChanges.js')
  const service=new PromptChatTaskChanges({repository:{findMessage:async()=>({role:'assistant',agentTaskId:id})} as never,journal:f.journal,files:f.files,drafts:f.drafts,combined:new WorkspaceCombinedChanges(f.journal)}),location={projectId:f.project.id,conversationId:'package-chat',messageId:'package-revision-reply'}
  const note=afterItems.find(i=>(i.workspaceTextFile as {path?:string})?.path==='Публикации/01/caption.md')!,boards=f.drafts.boards,manualBoard=structuredClone(after.snapshot) as {items:Record<string,unknown>[]};manualBoard.items.find(i=>i.id===note.id)!.text='manual untouched card'
  await boards.mutate(f.project.id,()=>manualBoard)
  assert.equal((await service.review(location)).canUndo,false);await assert.rejects(service.revert(location,'undo','manual-card-batch',(await f.loadBoard())!.revision),/manual version is preserved/u)
  await boards.mutate(f.project.id,()=>after.snapshot)
  await service.revert(location,'undo','undo-batch',(await f.loadBoard())!.revision);assert.deepEqual((await f.loadBoard())!.snapshot,f.beforeBoard.snapshot)
  for(const file of f.savedFiles)assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes)
  await f.restart(id);await service.revert(location,'redo','redo-batch',(await f.loadBoard())!.revision);assert.deepEqual((await f.loadBoard())!.snapshot,after.snapshot);assert.equal(f.calls,2)
})

test('stage18 resumes after one material and writes each output once',{timeout:30000},async t=>{
  const f=await batchFixture(t,[{materialIndex:1,format:'9:16',caption:'Второе',fit:'cover'},{materialIndex:2,format:'1:1',caption:'Третье',fit:'cover'}],'Измени второй материал готового пакета 9:16; третий материал 1:1.')
  const publish=f.files.publishOutput.bind(f.files);let writes=0,interrupt=true
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(interrupt&&writes===2)throw Object.assign(Error('Interrupted between materials'),{code:'EBUSY'});writes++;return publish(...args)})
  await f.decide('approved',f.task.taskId);const paused=await f.wait(t=>t.state==='paused',f.task.taskId),saved=Object.keys(paused.workspaceDraft!.contentPackage!.ready),times=await Promise.all(saved.map(async name=>(await fs.stat(path.join(paused.workspaceDraft!.root,name))).mtimeMs))
  assert.equal(saved.length,2);interrupt=false;await f.restart(f.task.taskId);const done=await f.wait(t=>t.state==='succeeded',f.task.taskId)
  assert.equal(writes,6);assert.equal(f.calls,2);assert.deepEqual(done.llmOperations,f.task.llmOperations);assert.deepEqual(await Promise.all(saved.map(async name=>(await fs.stat(path.join(done.workspaceDraft!.root,name))).mtimeMs)),times)
  assert.equal((await f.drafts.review(done)).canvas.length,4)
})

test('stage18 two formats share one caption write, and conflicting captions are rejected',{timeout:30000},async t=>{
  const f=await batchFixture(t,[{materialIndex:1,format:'1:1',caption:'Одна подпись',fit:'contain'},{materialIndex:1,format:'9:16',caption:'Одна подпись',fit:'contain'}],'Измени второй материал готового пакета 1:1 и 9:16.')
  const view=workspaceChatTaskView(f.task);assert.equal(view.contentPackageReview!.files.length,5);assert.ok(isWorkspaceChatTaskView(view))
  await assert.rejects(f.drafts.contentPackages.prepare(f.task,{edits:[f.args.edits[0],{...f.args.edits[1],caption:'Другая подпись'}]},'conflicting-caption'),/share one final caption/u)
  await f.decide('approved',f.task.taskId);const done=await f.wait(t=>t.state==='succeeded',f.task.taskId),review=await f.drafts.review(done)
  assert.equal(review.files.length,3);assert.equal(review.canvas.length,1);assert.equal(review.canvas[0]!.kind,'text')
  await f.drafts.actions.apply(done,'apply-batch-caption',(await f.loadBoard())!.revision)
  for(const file of f.savedFiles.filter(f=>f.name.endsWith('.jpg'))){assert.deepEqual(await fs.readFile(path.join(f.source,file.name)),file.bytes);assert.equal((await fs.stat(path.join(f.source,file.name))).mtimeMs,file.mtime)}
  const {resolvePackageRevision}=await import('./workspace-package-revision.js')
  const request={...f.request,attachments:[],text:'Измени второй и третий материалы пакета 9:16. Первую не трогай; квадратные сохрани.'}
  assert.equal((await resolvePackageRevision(f.host,f.drafts,request))!.quote.edit!.versionTaskId,done.taskId)
  const card=((await f.loadBoard())!.snapshot as {items:Record<string,unknown>[]}).items.find(i=>(i.workspaceImageFile as {path?:string})?.path==='Публикации/02/9x16.jpg')!
  await assert.rejects(resolvePackageRevision(f.host,f.drafts,{...request,text:'Измени квадратный вариант пакета.',attachments:[{kind:'image',shapeId:String(card.id),src:String(card.src),label:''}]}),/conflicts/u)
  assert.equal(f.calls,2)
})
