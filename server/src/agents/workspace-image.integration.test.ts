import test, { after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'

const owner=path.resolve(import.meta.dirname,'../../../artifacts/.tmp'),data=path.join(owner,'workspace-image-host-'+crypto.randomUUID())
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

async function fixture(t:TestContext) {
  const root=path.join(data,crypto.randomUUID()),source=path.join(root,'project'),work=path.join(root,'tasks')
  await fs.mkdir(source,{recursive:true});await fs.mkdir(work)
  const original=await sharp({create:{width:100,height:80,channels:3,background:'#8d291c'}}).png().toBuffer(),paid=await sharp({create:{width:100,height:80,channels:3,background:'#e2eff7'}}).png().toBuffer()
  const name=crypto.randomUUID()+'.png',paidName=crypto.randomUUID()+'.png';await fs.writeFile(path.join(config.mediaDir,name),original);await fs.writeFile(path.join(config.mediaDir,paidName),paid)
  await fs.writeFile(path.join(source,'hero.png'),original);await fs.writeFile(path.join(source,'AGENTS.md'),'Preserve the existing image card and manual files. Use the linked image tool.\n')
  const card={id:'hero-card',kind:'image',src:'/media/'+name,mime:'image/png',name:'Hero',x:30,y:40,w:400,h:320,naturalWidth:100,naturalHeight:80}
  const project=await createProject('Owned image Host verification',{version:1,items:[card],camera:{x:0,y:0,scale:1},archive:[],assets:[]})
  const folders=new WorkspaceFolderService({dataRoot:path.join(root,'folders'),platform:'win32',picker:async()=>source}),selection=await folders.browse(project.id);if(selection.cancelled)throw Error('Cancelled fixture');await folders.bind(project.id,selection.selectionId)
  const journal=new AgentTaskJournal(path.join(root,'journal.json'),{workspaceRoot:work,checkpointRoot:path.join(root,'checkpoints')})
  const validator=new AgentProtocolValidator(path.resolve(import.meta.dirname,'../../../docs/agents'))
  const packages=new AgentPackageRegistry(validator,path.join(import.meta.dirname,'bundled'));await packages.loadBundled()
  const llmModel={id:'text-model',name:'Text fixture',kind:'text' as const,endpoint:'openrouter/router',lifecycle:'active' as const,defaults:{model:'workspace/test'},textPricing:{inputPerMillion:1,outputPerMillion:1,checkedAt:'2026-11-01T00:00:00Z'},contextWindowTokens:64000}
  const imageModel={id:'edit-model',name:'Image fixture',kind:'image' as const,endpoint:'fixture/edit',lifecycle:'active' as const,refs:true,maxImageRefs:1,defaults:{},params:[],pricing:{unit:'image' as const,usd:.08}}
  const catalog={models:()=>[llmModel,imageModel],view:()=>({revision:17,defaults:{assistant:llmModel.id}}),defaultModelId:()=>llmModel.id}
  let modelCalls=0,generations=0
  const llm=new AgentLlmBroker({journal,catalog:catalog as never,connectionReady:()=>true,mockMode:false,provider:{submit:async(_model,messages,_tokens,enqueued)=>{
    modelCalls++;await enqueued('llm-'+modelCalls,'fixture')
    const done=messages.some(row=>row.text.includes('workspace.edit_canvas_image:')&&row.text.includes('"staged":true'))
    return{text:JSON.stringify(done?{toolCalls:[],answer:'Image preview draft ready.'}:{toolCalls:[{tool:'workspace.edit_canvas_image',arguments:{itemId:card.id,path:'hero.png',prompt:'Lighten the background while preserving the subject.'}}]}),usage:{inputTokens:200,outputTokens:100,costMicros:1000}}
  },resume:async()=>{throw Error('A completed LLM request must not be repeated')},cancel:async()=>{}}})
  const generation=new AgentGenerationBroker({journal,catalog:catalog as never,mediaDir:config.mediaDir,connectionReady:()=>true,mockMode:false,pollMs:5,provider:{create:async()=>{generations++;return{jobId:'paid-image-job'}},get:()=>({id:'paid-image-job',status:'done',result:{url:'/media/'+paidName,mime:'image/png',width:100,height:80},chargedAmountUsd:.08}),cancel:async()=>{}}})
  const bindings=new WorkspaceDraftBindings(folders,journal,work),files=new WorkspaceFileTools({folderService:bindings,receiptRoot:path.join(root,'receipts'),syncAfterWrite:false})
  const execution=new WorkspaceExecution({folders:bindings,files,stateRoot:path.join(root,'exec'),mediaDir:config.mediaDir})
  const drafts=new WorkspaceDraftEngine({journal,folders,files,execution,workspaceRoot:work,mediaDir:config.mediaDir})
  const broker=new AgentToolBroker({journal,mediaDir:config.mediaDir,workspaceRoot:work,llm,generation,workspaceFiles:files,workspaceDrafts:drafts,workspaceExecution:execution,workspaceProjectContext:new WorkspaceProjectContext({folderService:bindings})} as never)
  const hostOptions={journal,packages,broker,validator,workspaceRoot:work,mediaDir:config.mediaDir}
  let host=new AgentHost(hostOptions)
  t.after(async()=>{await host.close();folders.dispose()})
  const agent=new WorkspaceChatAgent(host,folders,Date.now,execution,drafts),text='Edit the attached image background and save the same card and hero.png.',attachments=[{kind:'image',shapeId:card.id,src:card.src,label:'Hero'}]
  const quote=await agent.estimate({projectId:project.id,conversationId:'image-chat',modelId:llmModel.id,text,attachments})
  assert.equal(quote.imageEdit?.estimateMicros,80_000)
  const admitted=await agent.createTask({requestId:'image-task',projectId:project.id,conversationId:'image-chat',responseMessageId:'image-reply',instruction:text,requestText:text,modelId:llmModel.id,quoteId:quote.quoteId,attachments})
  await host.start(admitted.task.taskId)
  const wait=async(predicate:(value:NonNullable<Awaited<ReturnType<typeof host.get>>>)=>boolean)=>{for(let i=0;i<300;i++){const task=await host.get(admitted.task.taskId);if(!task)throw Error('Fixture task missing');if(predicate(task))return task;if(task.state==='failed')throw Error('Image Host failed: '+JSON.stringify({error:task.error,receipts:task.receipts.map(row=>({tool:row.tool,status:row.status,error:row.error}))}));await new Promise(resolve=>setTimeout(resolve,20))}throw Error('Image Host did not reach state: '+JSON.stringify((await host.get(admitted.task.taskId))?.error))}
  const pending=await wait(task=>task.state==='awaiting_review'&&task.progress?.label==='Review image edit')
  const decide=async(decision:'approved'|'rejected')=>{const task=(await host.get(admitted.task.taskId))!,review=task.reviews.find(row=>row.status==='pending')!;return host.decide(task.taskId,review.reviewId,{requestId:'image-decision',expectedRevision:task.revision,revision:review.revision,decision,comment:decision==='rejected'?'Declined by the fixture user.':'',answers:{}})}
  return{root,source,project,card,original,hostOptions,journal,drafts,files,quote,pending,wait,decide,get host(){return host},get modelCalls(){return modelCalls},get generations(){return generations},async restart(){await host.close();host=new AgentHost(hostOptions);await host.restore();let task=(await host.get(admitted.task.taskId))!;if(task.state==='paused')await host.control(task.taskId,'resume',{requestId:'resume-image',expectedRevision:task.revision,reason:'Resume owned image verification'});return host},loadBoard:()=>loadProjectSnapshot(project.id)}
}

test('stage13 main-chat Host restores the pending price review, pays once, stages binary/card preview and retains it after restart',{timeout:30000},async t=>{
  const f=await fixture(t)
  assert.equal(f.generations,0);assert.equal(workspaceChatTaskView(f.pending).imageReview?.path,'hero.png')
  await f.restart();await f.wait(task=>task.state==='awaiting_review'&&task.progress?.label==='Review image edit');await f.decide('approved')
  const task=await f.wait(task=>task.state==='succeeded'||task.state==='failed');assert.equal(task.state,'succeeded',task.error?.message)
  assert.equal(f.generations,1);assert.equal(f.modelCalls,2);assert.equal(task.generationOperations?.length,1)
  assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),f.original);assert.deepEqual(((await f.loadBoard())?.snapshot as {items:unknown[]}).items,[f.card])
  const view=await f.drafts.review(task);assert.equal(view.canApply,true,view.conflict);assert.equal(view.canvas[0]?.kind,'image')
  await f.drafts.actions.apply(task,'apply-image-host',(await f.loadBoard())!.revision)
  const bytes=await fs.readFile(path.join(f.source,'hero.png')),stat=await fs.stat(path.join(f.source,'hero.png')),board=await f.loadBoard()
  await f.restart();assert.equal(f.generations,1);assert.equal(f.modelCalls,2);assert.deepEqual(await f.loadBoard(),board);assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),bytes);assert.equal((await fs.stat(path.join(f.source,'hero.png'))).mtimeMs,stat.mtimeMs)
})

test('stage13 rejection in the main chat ends the task before a paid generation',{timeout:30000},async t=>{
  const f=await fixture(t);await f.decide('rejected');const task=await f.wait(task=>task.state==='failed'||task.state==='cancelled')
  assert.equal(f.generations,0);assert.equal(f.modelCalls,1);assert.equal(task.generationOperations?.length??0,0)
  assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),f.original)
})

test('stage13 original file edited during price review stops before payment and avoids extra model turns',{timeout:30000},async t=>{
  const f=await fixture(t);await fs.writeFile(path.join(f.source,'hero.png'),'My manual file');await f.decide('approved')
  const task=await f.wait(task=>task.state==='failed');assert.match(task.error?.message??'',/changed/iu);assert.equal(f.generations,0);assert.equal(f.modelCalls,1)
  assert.equal(await fs.readFile(path.join(f.source,'hero.png'),'utf8'),'My manual file');assert.deepEqual(((await f.loadBoard())?.snapshot as {items:unknown[]}).items,[f.card])
})

test('stage13 lost staging receipt pauses and continues after restart with one payment and no repeated private write',{timeout:30000},async t=>{
  const f=await fixture(t),stage=f.drafts.imageEdits.stage.bind(f.drafts.imageEdits)
  let interrupted=true
  t.mock.method(f.drafts.imageEdits,'stage',async(...args:Parameters<typeof stage>)=>{
    const result=await stage(...args)
    if(interrupted){const error=Object.assign(Error('Injected lost receipt after image staging'),{code:'EBUSY'});throw error}
    return result
  })
  await f.decide('approved');const paused=await f.wait(task=>task.state==='paused')
  assert.equal(f.generations,1);assert.equal(f.modelCalls,1)
  const privateFile=path.join(paused.workspaceDraft!.root,'hero.png'),stat=await fs.stat(privateFile),ops=paused.generationOperations
  interrupted=false;await f.restart()
  const done=await f.wait(task=>task.state==='succeeded')
  assert.equal(f.generations,1);assert.equal(f.modelCalls,2);assert.deepEqual(done.generationOperations,ops)
  assert.equal((await fs.stat(privateFile)).mtimeMs,stat.mtimeMs)
  assert.deepEqual(await fs.readFile(path.join(f.source,'hero.png')),f.original)
})
