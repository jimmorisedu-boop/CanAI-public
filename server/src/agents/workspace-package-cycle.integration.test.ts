import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import {batchFixture,fixture as freshFixture} from './workspace-package.fixture.js'
import {WorkspacePackageCycle,type CycleTextProvider} from '../workspace-drafts/cycle.js'
import {PackageVisualQuality} from '../workspace-drafts/quality-vision.js'
import type {QualityVisionProvider} from '../workspace-drafts/quality-vision-provider.js'
import type {ContentPackageQuote} from '../../../packages/workspace-changes/contentPackage.js'
import type {AgentTaskRecord} from './types.js'
import {packageCycleEstimate,packageCycleRequested} from '../workspace-drafts/cycle-model.js'
import {WorkspaceChatAgent} from './workspace-chat.js'
import {savedVisualReport} from '../workspace-drafts/quality-vision-model.js'

const brief='Измени второй и третий материалы пакета 9:16. Автоматически проверь качество и исправь замечания, не более 1 доработки. Вся чашка должна быть видна.'
async function fixture(t:Parameters<typeof batchFixture>[0],fresh=false){
  const f=fresh?await freshFixture(t,{packageFit:'cover'}):await batchFixture(t,[{materialIndex:1,format:'9:16',caption:'Second candidate',fit:'cover'},{materialIndex:2,format:'9:16',caption:'Third candidate',fit:'contain'}],'Измени второй и третий материалы пакета 9:16 одной задачей.')
  const pending=fresh?f.pending:(f as Awaited<ReturnType<typeof batchFixture>>).task,id=pending.taskId,parent=(await f.journal.get(id))!,model={...parent.llmOperations![0]!.modelSnapshot!,inputModalities:['text','image'] as ('text'|'image')[],maxImageRefs:2},catalog={models:()=>[model],view:()=>({revision:17})}
  let visualSubmits=0,visualResumes=0,repairSubmits=0,repairResumes=0;const perMaterial=new Map<string,number>()
  const passed=JSON.stringify({status:'pass',summary:'Complete object visible',issues:[]}),failed=JSON.stringify({status:'issues',summary:'Important object cropped',issues:[{severity:'error',observation:'Object cut at the edge',feedback:'Use contain with the complete object visible.'}]})
  const vision:QualityVisionProvider={prepare:async images=>{assert.equal(images.length,2);assert.deepEqual(images[0],f.original);return['https://fixture/original','https://fixture/proposal']},submit:async(_m,prompt,_urls,enqueued)=>{visualSubmits++;const data=JSON.parse(prompt.split('\n').at(-1)!),key=data.material+data.format,count=(perMaterial.get(key)??0)+1;perMaterial.set(key,count);await enqueued('cycle-vision-'+visualSubmits,'openrouter/router/vision');return{text:data.material==='Image 2'&&count===1?failed:passed,usage:{inputTokens:100,outputTokens:100,costMicros:1000}}},resume:async()=>{visualResumes++;return{text:failed,usage:{inputTokens:100,outputTokens:100,costMicros:1000}}}}
  const text:CycleTextProvider={submit:async(_m,prompt,enqueued)=>{repairSubmits++;await enqueued('cycle-text-'+repairSubmits,'openrouter/router');const data=JSON.parse(prompt.split('\n').at(-1)!);return JSON.stringify({caption:data.variants[0].caption,variants:data.variants.map((v:{format:string;parameters:{background:string}})=>({format:v.format,fit:'contain',position:'centre',background:v.parameters.background}))})},resume:async()=>{repairResumes++;throw Error('A saved repair must not be submitted again')}}
  const host={get:(...args:Parameters<typeof f.host.get>)=>f.host.get(...args),decide:(...args:Parameters<typeof f.host.decide>)=>f.host.decide(...args),control:(...args:Parameters<typeof f.host.control>)=>f.host.control(...args)}
  const service=()=>{const visual=new PackageVisualQuality(f.drafts,{catalog,provider:vision,ready:()=>true});return new WorkspacePackageCycle(f.drafts,visual,host,text)}
  const pin=packageCycleEstimate(brief,parent.input.workspaceContentPackage as unknown as ContentPackageQuote,model,parent.llmBudget!.maxCostMicros).pin
  await f.journal.mutate(id,t=>{t.workspaceBinding!.packageCycle=pin})
  const wait=async(predicate:(t:AgentTaskRecord)=>boolean)=>{for(let i=0;i<800;i++){const task=(await f.journal.get(id))!;if(predicate(task))return task;if(task.packageCycle?.status==='blocked')throw Error(JSON.stringify({error:task.packageCycle.error,phase:task.packageCycle.phase}));await new Promise(r=>setTimeout(r,15))}throw Error('Cycle timeout: '+JSON.stringify((await f.journal.get(id))!.packageCycle))}
  return{...f,savedFiles:(f as Partial<Awaited<ReturnType<typeof batchFixture>>>).savedFiles??[],get host(){return f.host},id,model,vision,text,pin,service,wait,current:async()=>(await f.journal.get(id))!,get visualSubmits(){return visualSubmits},get visualResumes(){return visualResumes},get repairSubmits(){return repairSubmits},get repairResumes(){return repairResumes}}
}

test('stage22 one admitted cycle prepares, checks, repairs only material two and waits for manual Apply',{timeout:40000},async t=>{
  const f=await fixture(t),cycle=f.service();t.after(()=>cycle.close());await cycle.admit(await f.current())
  const ready=await f.wait(t=>t.packageCycle?.status==='ready'),state=ready.workspaceDraft!.contentPackage!.selection!
  assert.equal(f.visualSubmits,3);assert.equal(f.repairSubmits,1);assert.equal(f.visualResumes,0);assert.equal(ready.workspaceDraft!.status,'ready');assert.equal(ready.packageCycle!.repairOperations.length,1)
  assert.ok(ready.packageCycle!.reservedMicros<=ready.packageCycle!.maxCostMicros);assert.equal(state.versions![state.groups[0]!.itemId]!.length,2)
  assert.ok(ready.packageCycle!.repairOperations[0]!.instructions?.some(source=>source.path==='AGENTS.md'))
  for(const saved of f.savedFiles){assert.deepEqual(await fs.readFile(path.join(f.source,saved.name)),saved.bytes);assert.equal((await fs.stat(path.join(f.source,saved.name))).mtimeMs,saved.mtime)}
  const q=Object.values(ready.workspaceDraft!.contentPackage!.quality!.requests);assert.equal(q.length,2);assert.equal(q[1]!.items.length,1);assert.equal(q[1]!.reused,1)
  const report=q[1]!.items[0]!,legacy={...report,key:'legacy-stage21-report',variant:{...report.variant,sourceChecksum:report.sourceChecksum}},oldRecord={requests:{legacy:{...q[1]!,items:[legacy]}},reports:{[legacy.key]:legacy}}
  assert.equal(savedVisualReport(oldRecord,report,q[1]!.modelHash,q[1]!.requirements)?.providerRequestId,report.providerRequestId,'Old report indexing never forces another paid request')
  const third=state.groups[1]!;await f.drafts.packageSelections.select(ready,third.itemId,false,'cycle-keep-third',state.revision)
  const applied=await f.drafts.actions.apply(await f.current(),'cycle-apply',(await f.loadBoard())!.revision)
  assert.equal(applied.files.length,3,'Only image, manifest and ZIP change when the caption is preserved');assert.equal(applied.canvas.length,2)
  await f.drafts.packageSelections.revert(await f.current(),'undo','cycle-undo',(await f.loadBoard())!.revision)
  await f.drafts.packageSelections.revert(await f.current(),'redo','cycle-redo',(await f.loadBoard())!.revision)
  assert.equal(f.visualSubmits,3);assert.equal(f.repairSubmits,1)
})

test('stage22 pause survives restart; queued visual work and completed repairs do not replay',{timeout:40000},async t=>{
  const f=await fixture(t);let cycle=f.service(),paused=false;const submit=f.vision.submit
  t.after(()=>cycle.close())
  t.mock.method(f.vision,'submit',async(...args:Parameters<typeof submit>)=>{const result=await submit(...args);if(!paused){paused=true;await cycle.control(await f.current(),'pause','pause-cycle')}return result})
  await cycle.admit(await f.current());await f.wait(t=>t.packageCycle?.status==='paused');await cycle.settle(f.id)
  assert.equal(f.visualSubmits,1);assert.equal(f.repairSubmits,0);const privateBefore=(await f.current()).workspaceDraft!.root
  const file=path.join(privateBefore,'Публикации/03/9x16.jpg'),mtime=(await fs.stat(file)).mtimeMs
  cycle.close();await f.restart(f.id);cycle=f.service();await cycle.restore()
  await f.journal.mutate(f.id,task=>{task.state='paused'})
  let resumed=false
  const control=f.host.control.bind(f.host)
  t.mock.method(f.host,'control',async(...args:Parameters<typeof control>)=>{
    if(args[1]!=='resume')return control(...args)
    await cycle.settle(f.id)
    assert.equal((await f.current()).packageCycle!.status,'paused','The cycle must stay paused until native resume completes')
    resumed=true
    await f.journal.mutate(f.id,task=>{task.state='succeeded'})
    return f.current()
  })
  await cycle.control(await f.current(),'resume','resume-cycle');assert.equal(resumed,true)
  const ready=await f.wait(t=>t.packageCycle?.status==='ready');assert.equal(f.visualSubmits,3);assert.equal(f.repairSubmits,1);assert.equal((await fs.stat(file)).mtimeMs,mtime)
  const paid=structuredClone(ready.workspaceDraft!.contentPackage!.quality!.requests);cycle.close();await f.restart(f.id);cycle=f.service();await cycle.restore();await cycle.settle(f.id)
  assert.deepEqual((await f.current()).workspaceDraft!.contentPackage!.quality!.requests,paid);assert.equal(f.visualSubmits,3);assert.equal(f.repairSubmits,1)
})

test('stage22 known visual request resumes after lost response; unknown repair outcome blocks any resubmission',{timeout:40000},async t=>{
  const f=await fixture(t);let cycle=f.service(),lost=true;const submit=f.vision.submit
  t.after(()=>cycle.close())
  t.mock.method(f.vision,'submit',async(...args:Parameters<typeof submit>)=>{const result=await submit(...args);if(lost){lost=false;throw Error('Lost response after durable visual enqueue')}return result})
  await cycle.admit(await f.current());for(let i=0;i<500&&(await f.current()).packageCycle?.status!=='blocked';i++)await new Promise(r=>setTimeout(r,15))
  assert.equal((await f.current()).packageCycle!.status,'blocked');assert.equal(f.visualSubmits,1)
  let repairAttempts=0;t.mock.method(f.text,'submit',async()=>{repairAttempts++;throw Error('Unknown text submission')})
  cycle.close();await f.restart(f.id);cycle=f.service();await cycle.restore();await cycle.control(await f.current(),'resume','resume-known')
  for(let i=0;i<500&&(await f.current()).packageCycle?.status!=='blocked';i++)await new Promise(r=>setTimeout(r,15))
  assert.equal(f.visualResumes,1);assert.equal(repairAttempts,1);assert.equal((await f.current()).packageCycle!.repairOperations[0]!.status,'uncertain')
  await cycle.control(await f.current(),'resume','do-not-repay');await cycle.settle(f.id);assert.equal(repairAttempts,1);assert.equal((await f.current()).packageCycle!.status,'blocked')
  await assert.rejects(f.drafts.actions.apply(await f.current(),'blocked-apply',(await f.loadBoard())!.revision),/cycle/u)
})

test('stage22 the repair limit stops the cycle without Apply or additional provider calls',{timeout:40000},async t=>{
  const f=await fixture(t),cycle=f.service();t.after(()=>cycle.close());await f.journal.mutate(f.id,t=>{t.workspaceBinding!.packageCycle!.maxRepairs=0})
  await cycle.admit(await f.current());for(let i=0;i<500&&(await f.current()).packageCycle?.status!=='blocked';i++)await new Promise(r=>setTimeout(r,15))
  assert.match((await f.current()).packageCycle!.error!,/limit/u);assert.equal(f.visualSubmits,2);assert.equal(f.repairSubmits,0)
  assert.equal((await f.drafts.review(await f.current())).canApply,false)
  await cycle.control(await f.current(),'stop','stop-limit');assert.equal((await f.current()).packageCycle!.status,'stopped');assert.equal((await f.drafts.review(await f.current())).canApply,true)
})

test('stage22 fresh packages use the same private cycle and one explicit Apply',{timeout:40000},async t=>{
  const f=await fixture(t,true),cycle=f.service();t.after(()=>cycle.close());await cycle.admit(await f.current())
  const ready=await f.wait(t=>t.packageCycle?.status==='ready');assert.equal(f.repairSubmits,1);assert.equal(f.visualSubmits,8)
  assert.equal(await fs.stat(path.join(f.source,'Публикации')).then(()=>true,()=>false),false)
  assert.equal((await f.drafts.packageQuality.check(ready)).passed,true)
  const applied=await f.drafts.actions.apply(ready,'fresh-cycle-apply',(await f.loadBoard())!.revision);assert.equal(applied.canvas.length,9);assert.equal(applied.files.length,11)
})

test('stage22 interrupted private writes recover receipts without paying for the repair again',{timeout:40000},async t=>{
  const f=await fixture(t),publish=f.files.publishOutput.bind(f.files);let cycle=f.service(),fail=true,writes=0
  t.after(()=>cycle.close())
  t.mock.method(f.files,'publishOutput',async(...args:Parameters<typeof publish>)=>{if(String(args[3]).startsWith('package-choice-')){if(fail&&writes===1)throw Error('Interrupted private version write');writes++}return publish(...args)})
  await cycle.admit(await f.current());for(let i=0;i<800&&(await f.current()).packageCycle?.status!=='blocked';i++)await new Promise(r=>setTimeout(r,15))
  const interrupted=await f.current(),state=interrupted.workspaceDraft!.contentPackage!.selection!,transaction=state.requests[state.pending!]!,completed=transaction.files.find(f=>f.done)!
  const donePath=path.join(interrupted.workspaceDraft!.root,completed.path),mtime=(await fs.stat(donePath)).mtimeMs
  assert.equal(f.repairSubmits,1);fail=false;cycle.close();await f.restart(f.id);cycle=f.service();await cycle.restore();await cycle.control(await f.current(),'resume','continue-private-write')
  await f.wait(t=>t.packageCycle?.status==='ready');assert.equal(f.repairSubmits,1);assert.equal(f.repairResumes,0);assert.equal((await fs.stat(donePath)).mtimeMs,mtime);assert.equal(f.visualSubmits,3)
})

test('stage22 budget exhaustion and manual original edits stop before a new paid visual request',{timeout:40000},async t=>{
  const f=await fixture(t),cycle=f.service();t.after(()=>cycle.close())
  await f.journal.mutate(f.id,t=>{const pin=t.workspaceBinding!.packageCycle!;pin.maxCostMicros=pin.initialCostMicros})
  await cycle.admit(await f.current());for(let i=0;i<800&&(await f.current()).packageCycle?.status!=='blocked';i++)await new Promise(r=>setTimeout(r,15))
  assert.match((await f.current()).packageCycle!.error!,/budget/u);assert.equal(f.visualSubmits,0);assert.equal(f.repairSubmits,0)
  await fs.writeFile(path.join(f.source,'Публикации/02/caption.md'),'Manual caption stays')
  await cycle.control(await f.current(),'resume','manual-conflict');await cycle.settle(f.id)
  assert.equal(f.visualSubmits,0);assert.equal(f.repairSubmits,0);assert.equal(await fs.readFile(path.join(f.source,'Публикации/02/caption.md'),'utf8'),'Manual caption stays')
  assert.match((await f.current()).packageCycle!.error!,/changed|manual/u)
})

test('stage22 changed AGENTS instructions stop before a paid automatic repair',{timeout:30000},async t=>{
  const f=await fixture(t),cycle=f.service(),submit=f.vision.submit;t.after(()=>cycle.close())
  t.mock.method(f.vision,'submit',async(...args:Parameters<typeof submit>)=>{const result=await submit(...args);if(f.visualSubmits===2)await fs.writeFile(path.join(f.source,'AGENTS.md'),'Manual updated instructions');return result})
  await cycle.admit(await f.current());for(let i=0;i<800&&(await f.current()).packageCycle?.status!=='blocked';i++)await new Promise(r=>setTimeout(r,15))
  assert.match((await f.current()).packageCycle!.error!,/instructions changed/u);assert.equal(f.repairSubmits,0);assert.equal(await fs.readFile(path.join(f.source,'AGENTS.md'),'utf8'),'Manual updated instructions')
})

test('stage22 main chat quotes and durably admits the complete allowance before preparation',{timeout:30000},async t=>{
  const f=await fixture(t),cycle=f.service();t.after(()=>cycle.close())
  await f.host.control(f.id,'cancel',{requestId:'close-earlier-preparation',expectedRevision:(await f.current()).revision,reason:'Finish the earlier test task before a new admission'})
  const agent=new WorkspaceChatAgent(f.host,{captureBinding:async()=>(await f.current()).workspaceBinding!} as never,Date.now,undefined,f.drafts,cycle),request={...f.request,text:brief,attachments:[]},quote=await agent.estimate(request)
  assert.ok(quote.packageCycle);assert.equal(quote.packageCycle.maxRepairs,1);assert.equal(quote.packageCycle.maxVisualCalls,3);assert.equal(Math.round(quote.estimatedCostUsd!*1e6),quote.packageCycle.maxCostMicros)
  const singleRequest={...request,text:'Измени только второй материал пакета 9:16. Автоматически проверь качество и исправь замечания, не более 1 доработки.'},single=await agent.estimate(singleRequest)
  assert.equal(single.contentPackage!.edit!.targets!.length,1);assert.equal(single.packageCycle!.maxVisualCalls,2)
  const created=await agent.createTask({...singleRequest,requestId:'admit-complete-cycle',instruction:singleRequest.text,requestText:singleRequest.text,responseMessageId:'cycle-message',quoteId:single.quoteId})
  assert.equal(created.task.workspaceBinding!.packageCycle!.maxCostMicros,single.packageCycle!.maxCostMicros)
  assert.equal(created.task.llmBudget!.maxCostMicros,single.packageCycle!.initialCostMicros)
  const replay=await agent.createTask({...singleRequest,requestId:'admit-complete-cycle',instruction:singleRequest.text,requestText:singleRequest.text,responseMessageId:'cycle-message',quoteId:'lost-on-restart'})
  assert.equal(replay.task.taskId,created.task.taskId);assert.equal(f.visualSubmits,0)
  assert.equal(packageCycleRequested('Автоматически не применяй. Затем проверим качество.'),false)
  assert.equal(packageCycleRequested('Не автоматически проверь качество и исправь.'),false)
})
