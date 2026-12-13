import test, { after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'

const owner=path.resolve(import.meta.dirname,'../../../artifacts/.tmp'),data=path.join(owner,'workspace-series-host-'+crypto.randomUUID())
await fs.mkdir(data,{recursive:true})
process.env.CANAI_DATA_DIR=path.join(data,'data');process.env.CANAI_ENV_FILE=path.join(data,'none.env');process.env.CANAI_MOCK='0'
const {config}=await import('../config.js')
const {createProject,ensureProjects,loadProjectSnapshot}=await import('../projects.js')
const {WorkspaceFolderService}=await import('../workspaceFolder.js')
const {WorkspaceFileTools}=await import('../workspaceFileTools.js')
const {WorkspaceProjectContext}=await import('../workspaceProjectContext.js')
const {WorkspaceExecution}=await import('../workspaceExecution.js')
const {WorkspaceDraftEngine}=await import('../workspace-drafts/engine.js')
const {WorkspaceDraftBindings}=await import('../workspace-drafts/bindings.js')
const {AgentTaskJournal}=await import('./journal.js')
const {AgentPackageRegistry}=await import('./packages.js')
const {AgentProtocolValidator}=await import('./validation.js')
const {AgentHost}=await import('./host.js')
const {AgentToolBroker}=await import('./tools.js')
const {AgentLlmBroker}=await import('./llm-broker.js')
const {AgentGenerationBroker}=await import('./generation-broker.js')
const {WorkspaceChatAgent}=await import('./workspace-chat.js')
const {workspaceChatTaskView}=await import('../promptChatWorkspaceTasks.js')
await ensureProjects();await fs.mkdir(config.mediaDir,{recursive:true})
after(async()=>{assert.ok(data.startsWith(owner+path.sep));assert.equal(await fs.realpath(data),data);await fs.rm(data,{recursive:true,force:true,maxRetries:8,retryDelay:50})})

async function fixture(t:TestContext,withCaptions=false,nested=false) {
  const root=path.join(data,crypto.randomUUID()),source=path.join(root,'project'),work=path.join(root,'tasks')
  await fs.mkdir(source,{recursive:true});await fs.mkdir(work)
  const original=await sharp({create:{width:100,height:80,channels:3,background:'#8d291c'}}).png().toBuffer(),paid=await sharp({create:{width:100,height:80,channels:3,background:'#e2eff7'}}).png().toBuffer()
  const name=crypto.randomUUID()+'.png',paidName=crypto.randomUUID()+'.png';await fs.writeFile(path.join(config.mediaDir,name),original);await fs.writeFile(path.join(config.mediaDir,paidName),paid)
  await fs.writeFile(path.join(source,'hero.png'),original);await fs.writeFile(path.join(source,'AGENTS.md'),'Preserve the existing image card and manual files. Use the linked image tool.\n')
  const card={id:'hero-card',kind:'image',src:'/media/'+name,mime:'image/png',name:'Hero',x:30,y:40,w:400,h:320,naturalWidth:100,naturalHeight:80}
  const cards=[card,...[2,3].map(index=>({...card,id:'hero-card-'+index,name:'Hero '+index,x:30+index*430}))]
  for(const index of [2,3])await fs.writeFile(path.join(source,'hero-'+index+'.png'),original)
  const captions=withCaptions?cards.map((card,index)=>({id:'caption-'+index,kind:'text' as const,name:'Caption '+index,text:'Original caption '+index,x:card.x,y:400,w:400,h:80})):[]
  const captionFile=(index:number)=>(nested?'captions/':'')+'caption-'+index+'.txt'
  for(const [index,caption]of captions.entries())await fs.writeFile(path.join(source,'caption-'+index+'.txt'),caption.text)
  const project=await createProject('Owned series Host verification',{version:1,items:[...cards,...captions],camera:{x:0,y:0,scale:1},archive:[],assets:[]})
  const folders=new WorkspaceFolderService({dataRoot:path.join(root,'folders'),platform:'win32',picker:async()=>source}),selection=await folders.browse(project.id);if(selection.cancelled)throw Error('Cancelled fixture');await folders.bind(project.id,selection.selectionId)
  const journal=new AgentTaskJournal(path.join(root,'journal.json'),{workspaceRoot:work,checkpointRoot:path.join(root,'checkpoints')})
  const validator=new AgentProtocolValidator(path.resolve(import.meta.dirname,'../../../docs/agents'))
  const packages=new AgentPackageRegistry(validator,path.join(import.meta.dirname,'bundled'));await packages.loadBundled()
  const llmModel={id:'text-model',name:'Text fixture',kind:'text' as const,endpoint:'openrouter/router',lifecycle:'active' as const,defaults:{model:'workspace/test'},textPricing:{inputPerMillion:1,outputPerMillion:1,checkedAt:'2026-11-01T00:00:00Z'},contextWindowTokens:64000}
  const imageModel={id:'edit-model',name:'Image fixture',kind:'image' as const,endpoint:'fixture/edit',lifecycle:'active' as const,refs:true,maxImageRefs:1,defaults:{},params:[],pricing:{unit:'image' as const,usd:.08}}
  const catalog={models:()=>[llmModel,imageModel],view:()=>({revision:17,defaults:{assistant:llmModel.id}}),defaultModelId:()=>llmModel.id}
  const revisedName=crypto.randomUUID()+'.png';await fs.writeFile(path.join(config.mediaDir,revisedName),await sharp({create:{width:100,height:80,channels:3,background:'#2b8a9f'}}).png().toBuffer())
  let modelCalls=0,generations=0,revising=false
  const llm=new AgentLlmBroker({journal,catalog:catalog as never,connectionReady:()=>true,mockMode:false,provider:{submit:async(_model,messages,_tokens,enqueued)=>{
    modelCalls++;await enqueued('llm-'+modelCalls,'fixture')
    const done=messages.some(row=>row.text.includes('workspace.edit_image_series:')&&row.text.includes('"staged":true'))
    return{text:JSON.stringify(done?{toolCalls:[],answer:'Image preview draft ready.'}:{toolCalls:[{tool:'workspace.edit_image_series',arguments:{items:cards.flatMap((card,index)=>revising&&index!==1?[]:[{itemId:card.id,path:index?'hero-'+(index+1)+'.png':'hero.png',prompt:revising?'Make the whole background pale blue. Preserve the cup.':'Lighten the background while preserving the subject.',...(withCaptions?{caption:{itemId:captions[index]!.id,path:captionFile(index),text:(revising?'Revised caption ':'Updated caption ')+index}}:{})}])}}]}),usage:{inputTokens:200,outputTokens:100,costMicros:1000}}
  },resume:async()=>{throw Error('A completed LLM request must not be repeated')},cancel:async()=>{}}})
  const generation=new AgentGenerationBroker({journal,catalog:catalog as never,mediaDir:config.mediaDir,connectionReady:()=>true,mockMode:false,pollMs:5,provider:{create:async()=>{generations++;return{jobId:'paid-image-job-'+generations}},get:(id)=>({id,status:'done',result:{url:'/media/'+(Number(id.split('-').at(-1))>3?revisedName:paidName),mime:'image/png',width:100,height:80},chargedAmountUsd:.08}),cancel:async()=>{}}})
  const bindings=new WorkspaceDraftBindings(folders,journal,work),files=new WorkspaceFileTools({folderService:bindings,receiptRoot:path.join(root,'receipts'),syncAfterWrite:false})
  const execution=new WorkspaceExecution({folders:bindings,files,stateRoot:path.join(root,'exec'),mediaDir:config.mediaDir})
  const drafts=new WorkspaceDraftEngine({journal,folders,files,execution,workspaceRoot:work,mediaDir:config.mediaDir})
  const broker=new AgentToolBroker({journal,mediaDir:config.mediaDir,workspaceRoot:work,llm,generation,workspaceFiles:files,workspaceDrafts:drafts,workspaceExecution:execution,workspaceProjectContext:new WorkspaceProjectContext({folderService:bindings})} as never)
  const hostOptions={journal,packages,broker,validator,workspaceRoot:work,mediaDir:config.mediaDir}
  let host=new AgentHost(hostOptions)
  t.after(async()=>{await host.close();folders.dispose()})
  const agent=new WorkspaceChatAgent(host,folders,Date.now,execution,drafts),text='Обработай три выбранные картинки одной серией в едином стиле и сохрани связанные файлы.',attachments=[...cards.map(card=>({kind:'image' as const,shapeId:card.id,src:card.src,label:card.name})),...captions.map(card=>({kind:'text' as const,shapeId:card.id,text:card.text,label:card.name}))]
  const quote=await agent.estimate({projectId:project.id,conversationId:'image-chat',modelId:llmModel.id,text,attachments})
  assert.equal(quote.imageSeries?.estimateMicros,240_000);assert.equal(quote.execEnabled,false)
  const admitted=await agent.createTask({requestId:'image-task',projectId:project.id,conversationId:'image-chat',responseMessageId:'image-reply',instruction:text,requestText:text,modelId:llmModel.id,quoteId:quote.quoteId,attachments})
  await host.start(admitted.task.taskId)
  const wait=async(predicate:(value:NonNullable<Awaited<ReturnType<typeof host.get>>>)=>boolean,taskId=admitted.task.taskId)=>{for(let i=0;i<300;i++){const task=await host.get(taskId);if(!task)throw Error('Fixture task missing');if(predicate(task))return task;if(task.state==='failed')throw Error('Image Host failed: '+JSON.stringify({error:task.error,receipts:task.receipts.map(row=>({tool:row.tool,status:row.status,error:row.error}))}));await new Promise(resolve=>setTimeout(resolve,20))}throw Error('Image Host did not reach state: '+JSON.stringify((await host.get(taskId))?.error))}
  const pending=await wait(task=>task.state==='awaiting_review'&&task.progress?.label==='Review image series')
  const decide=async(decision:'approved'|'rejected',taskId=admitted.task.taskId)=>{const task=(await host.get(taskId))!,review=task.reviews.find(row=>row.status==='pending')!;return host.decide(task.taskId,review.reviewId,{requestId:'image-decision',expectedRevision:task.revision,revision:review.revision,decision,comment:decision==='rejected'?'Declined by the fixture user.':'',answers:{}})}
  const startRevision=async(text='Измени только вторую картинку и её подпись.',refs:unknown[]=[])=>{
    revising=true
    const agent=new WorkspaceChatAgent(host,folders,Date.now,execution,drafts),request={projectId:project.id,conversationId:'image-chat',modelId:llmModel.id,text,attachments:refs},quote=await agent.estimate(request)
    const admitted=await agent.createTask({requestId:'revision-task',...request,instruction:text,requestText:text,responseMessageId:'revision-reply',quoteId:quote.quoteId})
    await host.start(admitted.task.taskId)
    return {quote,task:await wait(task=>task.state==='awaiting_review'&&task.progress?.label==='Review material revision',admitted.task.taskId)}
  }
  return{root,source,project,card,cards,captions,captionFile,original,generation,broker,hostOptions,journal,drafts,files,quote,pending,wait,decide,startRevision,get host(){return host},get modelCalls(){return modelCalls},get generations(){return generations},async restart(){await host.close();host=new AgentHost(hostOptions);await host.restore();let task=(await host.get(admitted.task.taskId))!;if(task.state==='paused')await host.control(task.taskId,'resume',{requestId:'resume-image',expectedRevision:task.revision,reason:'Resume owned image verification'});return host},loadBoard:()=>loadProjectSnapshot(project.id)}
}

test('stage14 three-image plan restores one approval and paid progress without rewriting the first preview',{timeout:30000},async t=>{
  const f=await fixture(t)
  assert.equal(f.generations,0);assert.equal(workspaceChatTaskView(f.pending).imageSeriesReview?.items.length,3)
  assert.equal(workspaceChatTaskView(f.pending).imageSeriesReview?.estimateMicros,240000)
  assert.equal(workspaceChatTaskView(f.pending).plan?.steps.length,3)
  await f.restart();await f.wait(task=>task.state==='awaiting_review'&&task.progress?.label==='Review image series')
  const stage=f.drafts.imageEdits.stage.bind(f.drafts.imageEdits);let interrupted=true
  t.mock.method(f.drafts.imageEdits,'stage',async(...args:Parameters<typeof stage>)=>{const result=await stage(...args);if(interrupted)throw Object.assign(Error('Lost first series staging receipt'),{code:'EBUSY'});return result})
  await f.decide('approved');const paused=await f.wait(task=>task.state==='paused')
  assert.equal(f.generations,1);assert.equal(f.modelCalls,1)
  const privateFile=path.join(paused.workspaceDraft!.root,'hero.png'),stat=await fs.stat(privateFile),first=paused.generationOperations![0]
  interrupted=false;await f.restart();const done=await f.wait(task=>task.state==='succeeded')
  assert.equal(f.generations,3);assert.equal(f.modelCalls,2);assert.equal(done.generationOperations?.length,3)
  assert.deepEqual(done.generationOperations![0],first);assert.equal((await fs.stat(privateFile)).mtimeMs,stat.mtimeMs)
  assert.equal(done.workspaceCanvasChanges?.length,3)
  assert.deepEqual(((await f.loadBoard())!.snapshot as {items:unknown[]}).items,f.cards)
  for(const name of ['hero.png','hero-2.png','hero-3.png'])assert.deepEqual(await fs.readFile(path.join(f.source,name)),f.original)
  assert.equal((await f.drafts.review(done)).canApply,true)
})

test('stage14 decline stops the complete series before image payment',{timeout:30000},async t=>{
  const f=await fixture(t);await f.decide('rejected');await f.wait(task=>task.state==='failed')
  assert.equal(f.generations,0);assert.equal(f.modelCalls,1)
})

test('stage14 one manual file edit before approval blocks every new generation',{timeout:30000},async t=>{
  const f=await fixture(t);await fs.writeFile(path.join(f.source,'hero-2.png'),'Manual change');await f.decide('approved')
  await f.wait(task=>task.state==='failed');assert.equal(f.generations,0);assert.equal(f.modelCalls,1)
  assert.equal(await fs.readFile(path.join(f.source,'hero-2.png'),'utf8'),'Manual change')
})

test('stage14 material undo, restart, group undo/redo and conflict isolation retain all saved versions',{timeout:30000},async t=>{
  const f=await fixture(t);await f.decide('approved');let task=await f.wait(task=>task.state==='succeeded')
  const {PromptChatTaskChanges}=await import('../promptChatTaskChanges.js'),{WorkspaceCombinedChanges}=await import('../workspaceCombinedChanges.js')
  const changes=new PromptChatTaskChanges({repository:{findMessage:async()=>({role:'assistant',agentTaskId:task.taskId})} as never,journal:f.journal,files:f.files,drafts:f.drafts,combined:new WorkspaceCombinedChanges(f.journal)})
  const location={projectId:f.project.id,conversationId:'image-chat',messageId:'image-reply'}
  await f.drafts.actions.apply(task,'apply-series',(await f.loadBoard())!.revision)
  const applied=await f.loadBoard(),bytes=await fs.readFile(path.join(f.source,'hero.png'))
  const mixed=await changes.revert(location,'undo','one-undo',applied!.revision,f.cards[1]!.id)
  assert.equal(mixed.status,'mixed');assert.equal(mixed.canUndo,true);assert.equal(mixed.canRedo,true)
  assert.deepEqual(await fs.readFile(path.join(f.source,'hero-2.png')),f.original)
  const items=((await f.loadBoard())!.snapshot as {items:Record<string,unknown>[]}).items
  assert.deepEqual(items[1],f.cards[1]);assert.deepEqual(items[0],(applied!.snapshot as {items:unknown[]}).items[0])
  await f.restart();const board=await f.loadBoard()
  await changes.revert(location,'undo','all-undo',board!.revision)
  assert.deepEqual(((await f.loadBoard())!.snapshot as {items:unknown[]}).items,f.cards)
  await changes.revert(location,'redo','all-redo',(await f.loadBoard())!.revision)
  assert.deepEqual((await f.loadBoard())!.snapshot,applied!.snapshot)
  await fs.writeFile(path.join(f.source,'hero-2.png'),'Manual file')
  const before=await f.loadBoard(),mtime=(await fs.stat(path.join(f.source,'hero.png'))).mtimeMs
  await assert.rejects(changes.revert(location,'undo','blocked-all',before!.revision),/changed/u)
  assert.deepEqual(await f.loadBoard(),before);assert.equal((await fs.stat(path.join(f.source,'hero.png'))).mtimeMs,mtime)
  await changes.revert(location,'undo','healthy-one',before!.revision,f.cards[0]!.id)
  assert.equal(await fs.readFile(path.join(f.source,'hero-2.png'),'utf8'),'Manual file')
  await assert.rejects(changes.revert(location,'redo','healthy-one',(await f.loadBoard())!.revision,f.cards[2]!.id),/already used/u)
  await assert.rejects(changes.revert(location,'undo','foreign-material',(await f.loadBoard())!.revision,'foreign-id'),/not part/u)
  assert.equal(f.generations,3);assert.equal(f.modelCalls,2)
  assert.deepEqual(await fs.readFile(path.join(f.source,'hero-3.png')),bytes)
})

test('stage14 exact batch approval cannot be forged, reused or swapped between materials',{timeout:30000},async t=>{
  const f=await fixture(t),{validateSeriesReview,generationReviewBinding}=await import('./workspace-series-review.js')
  const review=f.pending.reviews.find(row=>row.status==='pending')!,compute=(args:unknown)=>f.generation.computeGenerationSpec(f.pending,args)
  validateSeriesReview(f.pending,review,compute)
  await assert.rejects(f.host.decide(f.pending.taskId,review.reviewId,{requestId:'tablet-series',expectedRevision:f.pending.revision,revision:review.revision,decision:'approved',comment:'',answers:{},consent:true},{tablet:true}),/only on this computer/u)
  for(const mutate of [(r:typeof review)=>r.generationSpecs!.pop(),(r:typeof review)=>{r.generationSpecs![0]!.prompt='Different prompt'},(r:typeof review)=>{r.generationSpecs![1]=r.generationSpecs![0]!},(r:typeof review)=>{r.generationSpecs![0]!.estimateMicros=1}]){
    const changed=structuredClone(review);mutate(changed);assert.throws(()=>validateSeriesReview(f.pending,changed,compute))
  }
  assert.throws(()=>generationReviewBinding(f.pending,review.generationSpecs![0]!))
  await f.decide('approved');const done=await f.wait(task=>task.state==='succeeded')
  for(const spec of review.generationSpecs!)assert.throws(()=>generationReviewBinding(done,spec),/unused exact approval/u)
  const preparationId=Object.keys(done.workspaceDraft!.imageEdits!)[0]!,artifact=(done.generationOperations![1]!.result!.artifacts as Array<{artifactId:string;revision:number;checksum:string}>)[0]!
  await assert.rejects(f.drafts.imageEdits.stage(done,{preparationId,artifact},preparationId+'-stage'),/exact series item/u)
  assert.equal(f.generations,3)
})

test('stage15 revises only the second image/caption and resumes a saved paid preview without another payment',{timeout:30000},async t=>{
  const f=await fixture(t,true);await f.decide('approved');const originalTask=await f.wait(task=>task.state==='succeeded')
  await f.drafts.actions.apply(originalTask,'apply-before-revision',(await f.loadBoard())!.revision)
  const before=await f.loadBoard(),names=['hero.png','hero-2.png','hero-3.png','caption-0.txt','caption-1.txt','caption-2.txt'],versions=await Promise.all(names.map(async name=>({name,bytes:await fs.readFile(path.join(f.source,name)),mtime:(await fs.stat(path.join(f.source,name))).mtimeMs})))
  const {resolveImageRevision}=await import('./workspace-image-revision.js'),request={projectId:f.project.id,conversationId:'image-chat',modelId:'text-model',text:'Во второй картинке сделай весь фон голубым. Первую и третью оставь.',attachments:[]}
  assert.equal((await resolveImageRevision(f.host,f.drafts,request))?.revision.itemId,f.cards[1]!.id)
  await assert.rejects(resolveImageRevision(f.host,f.drafts,{...request,text:'Измени только шестую картинку'}),/no such material/u)
  await assert.rejects(resolveImageRevision(f.host,f.drafts,{...request,conversationId:'other-chat'}),/Apply an image series/u)
  await assert.rejects(resolveImageRevision(f.host,f.drafts,{...request,attachments:[{kind:'image',shapeId:f.cards[0]!.id,src:f.cards[0]!.src}]}),/does not match/u)
  const {quote,task:pending}=await f.startRevision()
  for(let count=0;count<5;count++){await f.restart();await f.wait(task=>task.state==='awaiting_review',pending.taskId)}
  assert.equal(quote.imageSeries?.items.length,1);assert.equal(quote.imageSeries?.estimateMicros,80000);assert.equal(quote.imageSeries?.materialRevision?.itemId,f.cards[1]!.id)
  assert.equal(pending.generationBudget?.maxCalls,1);assert.equal(pending.inputs.length,2);assert.equal(f.generations,3)
  assert.equal(workspaceChatTaskView(pending).imageSeriesReview?.materialRevision,true)
  for(const [tool,args]of [['workspace.write_text',{path:'hero.png',text:'forged'}],['workspace.edit_canvas_text',{itemId:f.captions[0]!.id,path:'caption-0.txt',text:'forged'}],['canvas.create_results',{}]] as const)await assert.rejects(f.broker.execute(pending,tool,args,'forbidden-'+tool),/only stage its admitted/u)
  await assert.rejects(f.drafts.imageEdits.prepareSeries(pending,{items:[{itemId:f.cards[0]!.id,path:'hero.png',prompt:'forged'}]},'wrong-target'),/only the admitted/u)
  await assert.rejects(f.drafts.imageEdits.prepareSeries(pending,{items:[{itemId:f.cards[1]!.id,path:'hero-2.png',prompt:'forged',caption:{itemId:f.captions[0]!.id,path:'caption-0.txt',text:'forged'}}]},'wrong-caption'),/only the admitted/u)
  const stage=f.drafts.imageEdits.stage.bind(f.drafts.imageEdits);let interrupted=true
  t.mock.method(f.drafts.imageEdits,'stage',async(...args:Parameters<typeof stage>)=>{const result=await stage(...args);if(interrupted)throw Object.assign(Error('Saved revision lost its staging receipt'),{code:'EBUSY'});return result})
  await f.decide('approved',pending.taskId);const paused=await f.wait(task=>task.state==='paused',pending.taskId)
  assert.equal(f.generations,4);assert.equal(f.modelCalls,3)
  const privateFile=path.join(paused.workspaceDraft!.root,'hero-2.png'),privateMtime=(await fs.stat(privateFile)).mtimeMs,paid=structuredClone(paused.generationOperations)
  interrupted=false;await f.restart();const restored=(await f.host.get(pending.taskId))!
  await f.host.control(pending.taskId,'resume',{requestId:'resume-revision',expectedRevision:restored.revision,reason:'Resume saved material revision'})
  const done=await f.wait(task=>task.state==='succeeded',pending.taskId)
  assert.equal((await fs.stat(privateFile)).mtimeMs,privateMtime);assert.deepEqual(done.generationOperations,paid)
  assert.equal(f.generations,4);assert.equal(f.modelCalls,4)
  assert.deepEqual(await f.loadBoard(),before)
  for(const row of versions){assert.deepEqual(await fs.readFile(path.join(f.source,row.name)),row.bytes);assert.equal((await fs.stat(path.join(f.source,row.name))).mtimeMs,row.mtime)}
  const review=await f.drafts.review(done)
  assert.equal(review.files.length,2);assert.equal(review.canvas?.length,2)
  await f.drafts.actions.apply(done,'apply-revision',(await f.loadBoard())!.revision)
  const after=await f.loadBoard(),items=(after!.snapshot as {items:Record<string,unknown>[]}).items
  assert.equal(items.find(row=>row.id===f.captions[1]!.id)?.text,'Revised caption 1')
  assert.notDeepEqual(await fs.readFile(path.join(f.source,'hero-2.png')),versions[1]!.bytes)
  for(const row of versions.filter(row=>!['hero-2.png','caption-1.txt'].includes(row.name))){assert.deepEqual(await fs.readFile(path.join(f.source,row.name)),row.bytes);assert.equal((await fs.stat(path.join(f.source,row.name))).mtimeMs,row.mtime)}
  for(const row of (before!.snapshot as {items:Record<string,unknown>[]}).items.filter(row=>![f.cards[1]!.id,f.captions[1]!.id].includes(String(row.id))))assert.deepEqual(items.find(item=>item.id===row.id),row)
  const appliedMtime=(await fs.stat(path.join(f.source,'hero-2.png'))).mtimeMs
  await f.restart();assert.deepEqual(await f.loadBoard(),after);assert.equal((await fs.stat(path.join(f.source,'hero-2.png'))).mtimeMs,appliedMtime)
  assert.equal(f.generations,4);assert.equal(f.modelCalls,4)
})

test('stage15 rejects a declined preview and changed original before new image spending',{timeout:30000},async t=>{
  for(const manual of [false,true]){
    const f=await fixture(t,true);await f.decide('approved');const task=await f.wait(task=>task.state==='succeeded');await f.drafts.actions.apply(task,'apply-series-'+manual,(await f.loadBoard())!.revision)
    const {task:pending}=await f.startRevision(),before=await f.loadBoard()
    if(manual)await fs.writeFile(path.join(f.source,'hero-2.png'),'Manual image edit')
    await f.decide(manual?'approved':'rejected',pending.taskId)
    await f.wait(task=>task.state==='failed',pending.taskId)
    assert.equal(f.generations,3);assert.deepEqual(await f.loadBoard(),before)
    if(manual)assert.equal(await fs.readFile(path.join(f.source,'hero-2.png'),'utf8'),'Manual image edit')
  }
})

test('recovered Host task reopens the same chat delivery job once and preserves cancelled or foreign jobs',async()=>{
  const {recoverWorkspaceChatJobs}=await import('../workspaceJobRecovery.js')
  const task={taskId:'saved-host',packageId:'canai.workspace-assistant',projectRef:{source:'local',id:'board'},input:{workspaceStage15:true,conversationId:'chat',responseMessageId:'reply'},state:'paused'} as unknown as import('./types.js').AgentTaskRecord
  const job={id:'saved-wrapper',status:'error',error:'old failure',deliveredAt:1,finishedAt:1,workspaceAgentTaskId:task.taskId,target:{kind:'prompt-chat',projectId:'board',conversationId:'chat',responseMessageId:'reply'}} as unknown as import('../jobs.js').Job
  const cancelled={...structuredClone(job),id:'cancelled',cancelled:true},foreign={...structuredClone(job),id:'foreign',target:{...job.target!,projectId:'different'}} as import('../jobs.js').Job
  let persists=0
  const store={all:()=>[job,cancelled,foreign],persistNow:async()=>{persists++}},host={get:async()=>task}
  assert.deepEqual(await recoverWorkspaceChatJobs(store,host),[job]);assert.equal(job.id,'saved-wrapper');assert.equal(job.workspaceAgentTaskId,'saved-host');assert.equal(job.status,'queued');assert.equal(job.error,undefined);assert.equal(job.deliveredAt,undefined)
  assert.equal(cancelled.status,'error');assert.equal(foreign.status,'error');assert.deepEqual(await recoverWorkspaceChatJobs(store,host),[]);assert.equal(persists,1)
  const old={...structuredClone(job),id:'legacy',status:'error' as const},legacyTask={...task,input:{...task.input,workspaceStage15:undefined}}
  assert.deepEqual(await recoverWorkspaceChatJobs({all:()=>[old],persistNow:async()=>{throw Error('Legacy startup must not write')}},{get:async()=>legacyTask}),[])
})

test('stage15 completes a fully staged material from its paid final answer even if an old checkpoint lost operation labels',{timeout:30000},async t=>{
  const f=await fixture(t,true);await f.decide('approved');const original=await f.wait(task=>task.state==='succeeded');await f.drafts.actions.apply(original,'base-apply',(await f.loadBoard())!.revision)
  const {task:pending}=await f.startRevision();await f.decide('approved',pending.taskId);const done=await f.wait(task=>task.state==='succeeded',pending.taskId),calls=f.modelCalls,images=f.generations,before=await f.loadBoard(),file=path.join(done.workspaceDraft!.root,'hero-2.png'),mtime=(await fs.stat(file)).mtimeMs
  await f.journal.mutate(done.taskId,entry=>{entry.state='paused';entry.workspaceDraft!.status='working';delete entry.output;entry.checkpoint!.state={...entry.checkpoint!.state,operations:['[truncated]']}})
  await f.restart();const saved=(await f.host.get(done.taskId))!;await f.host.control(done.taskId,'resume',{requestId:'recover-paid-final',expectedRevision:saved.revision,reason:'Recover a completed receipt-backed material'})
  const ready=await f.wait(task=>task.state==='succeeded',done.taskId)
  assert.equal(ready.workspaceDraft?.status,'ready');assert.equal(ready.output?.reply,'Image preview draft ready.');assert.equal(f.modelCalls,calls);assert.equal(f.generations,images);assert.deepEqual(await f.loadBoard(),before);assert.equal((await fs.stat(file)).mtimeMs,mtime)
})

test('stage14 caption files and text cards belong to their image material undo',{timeout:30000},async t=>{
  const f=await fixture(t,true)
  assert.equal(workspaceChatTaskView(f.pending).imageSeriesReview?.items[1]?.caption?.text,'Updated caption 1')
  await f.decide('approved');const task=await f.wait(task=>task.state==='succeeded')
  assert.equal(task.workspaceCanvasChanges?.length,6)
  await f.drafts.actions.apply(task,'apply-caption-series',(await f.loadBoard())!.revision)
  const {PromptChatTaskChanges}=await import('../promptChatTaskChanges.js'),{WorkspaceCombinedChanges}=await import('../workspaceCombinedChanges.js')
  const changes=new PromptChatTaskChanges({repository:{findMessage:async()=>({role:'assistant',agentTaskId:task.taskId})} as never,journal:f.journal,files:f.files,drafts:f.drafts,combined:new WorkspaceCombinedChanges(f.journal)})
  const location={projectId:f.project.id,conversationId:'image-chat',messageId:'image-reply'}
  const before=await f.loadBoard(),captionMtime=(await fs.stat(path.join(f.source,'caption-1.txt'))).mtimeMs
  await assert.rejects(changes.revert(location,'undo','caption-only-forbidden',before!.revision,f.captions[1]!.id),/not part/u)
  assert.deepEqual(await f.loadBoard(),before)
  assert.equal((await fs.stat(path.join(f.source,'caption-1.txt'))).mtimeMs,captionMtime)
  const result=await changes.revert(location,'undo','caption-material-undo',(await f.loadBoard())!.revision,f.cards[1]!.id)
  assert.equal(result.status,'mixed')
  assert.equal(await fs.readFile(path.join(f.source,'caption-1.txt'),'utf8'),'Original caption 1')
  assert.equal(await fs.readFile(path.join(f.source,'caption-0.txt'),'utf8'),'Updated caption 0')
  const items=((await f.loadBoard())!.snapshot as {items:Record<string,unknown>[]}).items
  assert.deepEqual(items.find(row=>row.id===f.captions[1]!.id),f.captions[1]);assert.deepEqual(items[1],f.cards[1])
  await f.restart();await changes.revert(location,'redo','caption-material-redo',(await f.loadBoard())!.revision,f.cards[1]!.id)
  assert.equal(await fs.readFile(path.join(f.source,'caption-1.txt'),'utf8'),'Updated caption 1')
  assert.equal(f.generations,3);assert.equal(f.modelCalls,2)
})

test('stage14 one material recovers a torn file/canvas undo without touching other materials',{timeout:30000},async t=>{
  const f=await fixture(t);await f.decide('approved');const task=await f.wait(task=>task.state==='succeeded')
  await f.drafts.actions.apply(task,'apply-torn-series',(await f.loadBoard())!.revision)
  const applied=(await f.loadBoard())!.snapshot as {items:unknown[]}
  const {PromptChatTaskChanges}=await import('../promptChatTaskChanges.js'),{WorkspaceCombinedChanges}=await import('../workspaceCombinedChanges.js'),{mutateProjectSnapshot}=await import('../projects.js')
  let interrupted=true
  const combined=new WorkspaceCombinedChanges(f.journal,{load:loadProjectSnapshot,mutate:async(id,update)=>{
    if(interrupted){interrupted=false;const board=(await loadProjectSnapshot(id))!;await update(board.snapshot,board.revision);throw Error('Injected stop after file commit')}
    return mutateProjectSnapshot(id,update)
  }})
  const changes=new PromptChatTaskChanges({repository:{findMessage:async()=>({role:'assistant',agentTaskId:task.taskId})} as never,journal:f.journal,files:f.files,drafts:f.drafts,combined}),location={projectId:f.project.id,conversationId:'image-chat',messageId:'image-reply'}
  await assert.rejects(changes.revert(location,'undo','torn-one',(await f.loadBoard())!.revision,f.cards[1]!.id),/Injected stop/u)
  const stat=await fs.stat(path.join(f.source,'hero-2.png'))
  await f.restart();const recovered=await changes.review(location)
  assert.equal(recovered.status,'mixed');assert.equal((await fs.stat(path.join(f.source,'hero-2.png'))).mtimeMs,stat.mtimeMs)
  const items=((await f.loadBoard())!.snapshot as {items:unknown[]}).items
  assert.deepEqual(items[0],applied.items[0]);assert.deepEqual(items[1],f.cards[1]);assert.deepEqual(items[2],applied.items[2])
  assert.equal(f.generations,3);assert.equal(f.modelCalls,2)
})

test('stage14 a material redo recreates its saved caption folder after group undo',{timeout:30000},async t=>{
  const f=await fixture(t,true,true);await f.decide('approved');const task=await f.wait(task=>task.state==='succeeded')
  await f.drafts.actions.apply(task,'apply-nested-series',(await f.loadBoard())!.revision)
  const {PromptChatTaskChanges}=await import('../promptChatTaskChanges.js'),{WorkspaceCombinedChanges}=await import('../workspaceCombinedChanges.js')
  const changes=new PromptChatTaskChanges({repository:{findMessage:async()=>({role:'assistant',agentTaskId:task.taskId})} as never,journal:f.journal,files:f.files,drafts:f.drafts,combined:new WorkspaceCombinedChanges(f.journal)}),location={projectId:f.project.id,conversationId:'image-chat',messageId:'image-reply'}
  await changes.revert(location,'undo','nested-undo',(await f.loadBoard())!.revision)
  await assert.rejects(fs.stat(path.join(f.source,'captions')),/ENOENT/u)
  await changes.revert(location,'redo','nested-one-redo',(await f.loadBoard())!.revision,f.cards[1]!.id)
  assert.equal(await fs.readFile(path.join(f.source,f.captionFile(1)),'utf8'),'Updated caption 1')
  await assert.rejects(fs.stat(path.join(f.source,f.captionFile(0))),/ENOENT/u)
  await changes.revert(location,'redo','nested-all-redo',(await f.loadBoard())!.revision)
  assert.equal(await fs.readFile(path.join(f.source,f.captionFile(0)),'utf8'),'Updated caption 0')
})
