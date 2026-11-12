import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import {batchFixture} from './workspace-package.fixture.js'
import {PackageVisualQuality} from '../workspace-drafts/quality-vision.js'
import type {QualityVisionProvider} from '../workspace-drafts/quality-vision-provider.js'
import {parseVisualQuality} from '../workspace-drafts/quality-vision-model.js'
import {PromptChatDrafts} from '../promptChatDrafts.js'

async function fixture(t:Parameters<typeof batchFixture>[0]){
  const f=await batchFixture(t,[{materialIndex:1,format:'9:16',caption:'Second proposal',fit:'cover'},{materialIndex:2,format:'9:16',caption:'Third proposal',fit:'contain'}],'Измени второй и третий материалы пакета 9:16 одной задачей.')
  await f.decide('approved',f.task.taskId);const parent=await f.wait(t=>t.state==='succeeded',f.task.taskId),view=await f.drafts.review(parent)
  const model={...parent.llmOperations![0]!.modelSnapshot!,inputModalities:['text','image'] as ('text'|'image')[],maxImageRefs:2},catalog={models:()=>[model],view:()=>({revision:1})}
  let submits=0,resumes=0,prepared=0
  const result={text:JSON.stringify({status:'pass',summary:'Both objects visible',issues:[]}),usage:{inputTokens:123,outputTokens:50,costMicros:200}}
  const provider:QualityVisionProvider={prepare:async images=>{assert.equal(images.length,2);assert.deepEqual(images[0],f.original);assert.notDeepEqual(images[0],images[1]);prepared++;return['https://fixture/original','https://fixture/proposal']},submit:async(_model,prompt,images,enqueued)=>{submits++;assert.equal(images.length,2);assert.match(prompt,/ACTUAL pixels/u);await enqueued('vision-'+submits,'openrouter/router/vision');return result},resume:async(_model,id)=>{assert.match(id,/^vision-/u);resumes++;return result}}
  const service=()=>new PackageVisualQuality(f.drafts,{catalog,provider,ready:()=>true})
  return {...f,get host(){return f.host},parent,view,model,provider,service,result,get submits(){return submits},get resumes(){return resumes},get prepared(){return prepared},current:()=>f.host.get(parent.taskId)}
}

test('stage21 local checks, scoped paid review, finding refinement, selective recheck and restart reuse',{timeout:40000},async t=>{
  const f=await fixture(t),service=f.service(),task=(await f.current())!,id=task.taskId
  const local=await f.drafts.packageQuality.check(task);assert.equal(local.passed,true,JSON.stringify(local))
  const before=await Promise.all(f.savedFiles.map(async x=>({name:x.name,bytes:await fs.readFile(path.join(f.source,x.name)),mtime:(await fs.stat(path.join(f.source,x.name))).mtimeMs})))
  const originalSubmit=f.provider.submit
  t.mock.method(f.provider,'submit',async(...args:Parameters<typeof originalSubmit>)=>{const response=await originalSubmit(...args);return f.submits===1?{...response,text:JSON.stringify({status:'issues',summary:'Crop cuts the important object',issues:[{severity:'error',observation:'Object cut at frame edge',feedback:'Use contain and keep the complete object visible.'}]})}:response})
  const q=await service.quote(task,'Keep complete object visible',f.model.id);assert.equal(q.newCalls,2);assert.equal(q.images,4)
  await assert.rejects(service.start(task,'visual','wrong-quote',q.estimatedCostUsd,true),/Confirm/u)
  await assert.rejects(service.start(task,'visual',q.quoteId,q.estimatedCostUsd,false),/Confirm/u)
  await service.start(task,'visual',q.quoteId,q.estimatedCostUsd,true);await service.settle(id,'visual')
  const checked=await service.get(task);assert.equal(f.submits,2);assert.equal(checked.pendingRequestId,undefined);assert.equal(checked.reports[0]!.result!.status,'issues');assert.equal(checked.reports[1]!.result!.status,'pass')
  await service.start(task,'visual',q.quoteId,q.estimatedCostUsd,true);await service.settle(id,'visual');assert.equal(f.submits,2)
  for(const saved of before){assert.deepEqual(await fs.readFile(path.join(f.source,saved.name)),saved.bytes);assert.equal((await fs.stat(path.join(f.source,saved.name))).mtimeMs,saved.mtime)}
  const group=f.view.packageSelection!.materials[0]!,child=await f.startRefinement(id,group.itemId,1,{itemId:group.itemId,format:'9:16',caption:'Complete second',fit:'contain',position:'centre',background:'#f5dcc5'})
  await f.decide('approved',child.task.taskId);const refined=await f.wait(t=>t.state==='succeeded',child.task.taskId);await f.drafts.packageRefinements.adopt(refined,'adopt-quality-fix')
  let current=(await f.current())!;assert.equal((await f.drafts.packageQuality.check(current)).passed,true)
  await f.restart(id);const recovered=f.service(),recheck=await recovered.quote((await f.current())!,'Keep complete object visible',f.model.id)
  assert.equal(recheck.newCalls,1);assert.equal(recheck.reused,1)
  await recovered.start((await f.current())!,'visual-recheck',recheck.quoteId,recheck.estimatedCostUsd,true);await recovered.settle(id,'visual-recheck');assert.equal(f.submits,3)
  current=(await f.current())!;const third=f.view.packageSelection!.materials[1]!
  await f.drafts.packageSelections.select(current,third.itemId,false,'keep-third-quality',current.workspaceDraft!.contentPackage!.selection!.revision)
  current=(await f.current())!;const applied=await f.drafts.actions.apply(current,'apply-quality',(await f.loadBoard())!.revision)
  assert.equal(applied.files.length,4);assert.equal(applied.canvas.length,2)
  await f.restart(id);const after=await f.service().get((await f.current())!);assert.equal(after.reports.length,1);assert.equal(after.reports[0]!.result!.status,'pass');assert.equal(after.visualModelCalls,3);assert.equal(f.submits,3);assert.equal(f.resumes,0)
  for(const saved of before.filter(x=>!['Публикации/02/9x16.jpg','Публикации/02/caption.md','Публикации/manifest.json','Публикации.zip'].includes(x.name))){assert.deepEqual(await fs.readFile(path.join(f.source,saved.name)),saved.bytes);assert.equal((await fs.stat(path.join(f.source,saved.name))).mtimeMs,saved.mtime)}
})

test('stage21 resumes durable provider identity after restart without another paid submit',{timeout:30000},async t=>{
  const f=await fixture(t),service=f.service(),original=f.provider.submit
  t.mock.method(f.provider,'submit',async(...args:Parameters<typeof original>)=>{await original(...args);throw Error('connection lost after submit')})
  const task=(await f.current())!,q=await service.quote(task,'Keep objects',f.model.id)
  await service.start(task,'recover-visual',q.quoteId,q.estimatedCostUsd,true);await service.settle(task.taskId,'recover-visual');assert.equal(f.submits,1)
  await assert.rejects(f.drafts.actions.apply((await f.current())!,'blocked-quality',(await f.loadBoard())!.revision),/visual quality/u)
  await f.restart(task.taskId);t.mock.restoreAll();const restored=f.service()
  await restored.resume((await f.current())!,'recover-visual');await restored.settle(task.taskId,'recover-visual')
  assert.equal(f.resumes,1);assert.equal(f.submits,2);assert.equal((await restored.get(task)).reports.every(r=>r.result?.status==='pass'),true)
  await f.restart(task.taskId);await f.service().get(task);assert.equal(f.submits,2);assert.equal(f.resumes,1)
})

test('stage21 unknown submission never repeats and incomplete findings are rejected',{timeout:30000},async t=>{
  const f=await fixture(t),service=f.service();let attempts=0
  t.mock.method(f.provider,'submit',async()=>{attempts++;throw Error('unknown provider outcome')})
  let task=(await f.current())!;const q=await service.quote(task,'Keep objects',f.model.id)
  await service.start(task,'unknown',q.quoteId,q.estimatedCostUsd,true);await service.settle(task.taskId,'unknown')
  assert.equal(attempts,1);await f.restart(task.taskId);const restored=f.service();await restored.resume((await f.current())!,'unknown');await restored.settle(task.taskId,'unknown');assert.equal(attempts,1)
  await assert.rejects(restored.quote((await f.current())!,'Keep objects',f.model.id),/Resume/u)
  assert.equal((await restored.get(task)).pendingRequestId,'unknown')
  assert.throws(()=>parseVisualQuality('{"status":"pass"}'),/complete/u);assert.throws(()=>parseVisualQuality('{"status":"issues","summary":"Bad","issues":[]}'),/evidence/u)
})

test('stage21 invalid paid response is retained as unavailable, reused without payment and survives restart',{timeout:30000},async t=>{
  const f=await fixture(t),service=f.service(),task=(await f.current())!
  f.result.text='{"status":"pass"}'
  const q=await service.quote(task,'Keep objects',f.model.id);await service.start(task,'invalid-report',q.quoteId,q.estimatedCostUsd,true);await service.settle(task.taskId,'invalid-report')
  const checked=await service.get(task);assert.equal(checked.pendingRequestId,undefined);assert.equal(checked.reports.every(r=>r.status==='error'&&!r.result&&r.error),true);assert.equal(f.submits,2)
  await f.restart(task.taskId);const restored=f.service(),cached=await restored.quote((await f.current())!,'Keep objects',f.model.id)
  assert.equal(cached.newCalls,0);assert.equal(cached.reused,2);assert.equal(cached.estimatedCostUsd,0)
  await restored.start((await f.current())!,'reuse-invalid',cached.quoteId,0,true);await restored.settle(task.taskId,'reuse-invalid');assert.equal(f.submits,2);assert.equal(f.resumes,0)
})

test('stage21 stale quote and manual files block paid requests and Apply; chat authorization is preserved',{timeout:30000},async t=>{
  const f=await fixture(t),service=f.service(),task=(await f.current())!,q=await service.quote(task,'Keep objects',f.model.id),group=f.view.packageSelection!.materials[1]!
  await f.drafts.packageSelections.select(task,group.itemId,false,'exclude-before-start',1)
  await assert.rejects(service.start((await f.current())!,'stale',q.quoteId,q.estimatedCostUsd,true),/changed/u);assert.equal(f.submits,0)
  const name='Публикации/02/9x16.jpg';await fs.writeFile(path.join(task.workspaceDraft!.root,name),'manual protected')
  const local=await f.drafts.packageQuality.check((await f.current())!);assert.equal(local.passed,false)
  await assert.rejects(service.quote((await f.current())!,'Keep objects',f.model.id),/manual version|changed/u)
  await assert.rejects(f.drafts.actions.apply((await f.current())!,'manual-block',(await f.loadBoard())!.revision),/changed/u)
  assert.equal(await fs.readFile(path.join(task.workspaceDraft!.root,name),'utf8'),'manual protected');assert.equal(f.submits,0)
  const api=new PromptChatDrafts({repository:{findMessage:async()=>({role:'assistant',agentTaskId:task.taskId})} as never,journal:f.journal,drafts:f.drafts,visualQuality:service})
  await assert.rejects(api.quality({projectId:f.project.id,conversationId:'other-chat',messageId:'package-revision-reply'}),/not found/u)
})
