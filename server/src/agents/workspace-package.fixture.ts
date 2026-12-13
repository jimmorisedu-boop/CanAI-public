import { after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'

const owner=path.resolve(import.meta.dirname,'../../../artifacts/.tmp'),configured=process.env.CANAI_DATA_DIR?.trim(),data=path.join(owner,'workspace-package-'+crypto.randomUUID())
await fs.mkdir(data,{recursive:true})
if(!configured){process.env.CANAI_DATA_DIR=path.join(data,'data');process.env.CANAI_ENV_FILE=path.join(data,'none.env')}
process.env.CANAI_MOCK='0'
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
const {WorkspaceChatAgent}=await import('./workspace-chat.js')
const {workspaceChatTaskView}=await import('../promptChatWorkspaceTasks.js')
const {isWorkspaceChatTaskView}=await import('../../../packages/workspace-tasks/contract.js')
const {resolveContentPackage}=await import('./workspace-content-package.js')
await ensureProjects();await fs.mkdir(config.mediaDir,{recursive:true})
after(async()=>{assert.ok(data.startsWith(owner+path.sep));assert.equal(await fs.realpath(data),data);await fs.rm(data,{recursive:true,force:true,maxRetries:8,retryDelay:50})})

export async function fixture(t:TestContext,fixtureOptions:{packageFit?:'contain'|'cover'}={}){
  const root=path.join(data,crypto.randomUUID()),source=path.join(root,'project'),work=path.join(root,'tasks')
  await fs.mkdir(source,{recursive:true});await fs.mkdir(work)
  const original=await sharp({create:{width:160,height:90,channels:3,background:'#882200'}}).png().toBuffer(),name=crypto.randomUUID()+'.png'
  await fs.writeFile(path.join(config.mediaDir,name),original);await fs.writeFile(path.join(source,'original.png'),original)
  await fs.writeFile(path.join(source,'AGENTS.md'),'Prepare a local content package. Preserve original cards and files.\n')
  await fs.writeFile(path.join(source,'manual.md'),'MANUAL KEEP')
  const cards=[1,2,3].map(index=>({id:'image-'+index,kind:'image',src:'/media/'+name,mime:'image/png',name:'Image '+index,x:index*200,y:40,w:160,h:90,naturalWidth:160,naturalHeight:90}))
  const project=await createProject('Owned package verification',{version:1,items:cards,camera:{x:0,y:0,scale:1},archive:[],assets:[]})
  const folders=new WorkspaceFolderService({dataRoot:path.join(root,'folders'),platform:'win32',picker:async()=>source}),selection=await folders.browse(project.id)
  if(selection.cancelled)throw Error('Cancelled');await folders.bind(project.id,selection.selectionId)
  const journal=new AgentTaskJournal(path.join(root,'journal.json'),{workspaceRoot:work,checkpointRoot:path.join(root,'checkpoints')})
  const validator=new AgentProtocolValidator(path.resolve(import.meta.dirname,'../../../docs/agents')),packages=new AgentPackageRegistry(validator,path.join(import.meta.dirname,'bundled'));await packages.loadBundled()
  const model={id:'text-model',name:'Text fixture',kind:'text' as const,endpoint:'openrouter/router',lifecycle:'active' as const,defaults:{model:'workspace/test'},textPricing:{inputPerMillion:1,outputPerMillion:1,checkedAt:'2026-11-01T00:00:00Z'},contextWindowTokens:64000}
  const catalog={models:()=>[model],view:()=>({revision:17,defaults:{assistant:model.id}}),defaultModelId:()=>model.id}
  let calls=0,expectedCalls=1,revising=false,revisionArgs:Record<string,unknown>={}
  const llm=new AgentLlmBroker({journal,catalog:catalog as never,connectionReady:()=>true,mockMode:false,provider:{submit:async(_m,_messages,_tokens,enqueued)=>{
    calls++;assert.equal(calls,expectedCalls,'No extra planning/summary payment');await enqueued('package-llm-'+calls,'fixture')
    if(revising){const board=(await loadProjectSnapshot(project.id))!.snapshot as {items:Array<Record<string,unknown>>};const target=board.items.find(i=>(i.workspaceImageFile as {path?:string})?.path==='Публикации/02/9x16.jpg')!;return{text:JSON.stringify({toolCalls:[{tool:'workspace.prepare_content_package',arguments:revisionArgs.edits?revisionArgs:{itemId:target.id,format:'9:16',caption:'Новый кофе',fit:'cover',position:'centre',background:'#b8dcf4',...revisionArgs}}]}),usage:{inputTokens:200,outputTokens:100,costMicros:1000}}}
    return{text:JSON.stringify({toolCalls:[{tool:'workspace.prepare_content_package',arguments:{directory:'Публикации',fit:fixtureOptions.packageFit??'contain',background:'b8dcf4',items:cards.map((card,index)=>({itemId:card.id,caption:'Кофе — '+(index+1)}))}}]}),usage:{inputTokens:200,outputTokens:100,costMicros:1000}}
  },resume:async()=>{throw Error('Never repeat a completed provider request')},cancel:async()=>{}}})
  const bindings=new WorkspaceDraftBindings(folders,journal,work),files=new WorkspaceFileTools({folderService:bindings,receiptRoot:path.join(root,'receipts'),syncAfterWrite:false})
  const execution=new WorkspaceExecution({folders:bindings,files,stateRoot:path.join(root,'exec'),mediaDir:config.mediaDir}),drafts=new WorkspaceDraftEngine({journal,folders,files,execution,workspaceRoot:work,mediaDir:config.mediaDir})
  const broker=new AgentToolBroker({mediaDir:config.mediaDir,workspaceRoot:work,llm,workspaceFiles:files,workspaceDrafts:drafts,workspaceExecution:execution,workspaceProjectContext:new WorkspaceProjectContext({folderService:bindings})})
  const options={journal,packages,broker,validator,workspaceRoot:work,mediaDir:config.mediaDir};let host=new AgentHost(options)
  t.after(async()=>{await host.close();folders.dispose()})
  const agent=new WorkspaceChatAgent(host,folders,Date.now,execution,drafts),text='Собери пакет контента для публикации: 1:1 и 9:16, подписи и ZIP.',request={projectId:project.id,conversationId:'package-chat',modelId:model.id,text,attachments:cards.map(card=>({kind:'image' as const,shapeId:card.id,src:card.src,label:card.name}))}
  const quote=await agent.estimate(request),admitted=await agent.createTask({requestId:'package-task',...request,instruction:text,requestText:text,responseMessageId:'package-reply',quoteId:quote.quoteId})
  await host.start(admitted.task.taskId)
  const wait=async(predicate:(task:NonNullable<Awaited<ReturnType<typeof host.get>>>)=>boolean,taskId=admitted.task.taskId)=>{for(let i=0;i<400;i++){const task=(await host.get(taskId))!;if(predicate(task))return task;if(task.state==='failed')throw Error(JSON.stringify({error:task.error,receipts:task.receipts}));await new Promise(r=>setTimeout(r,20))}throw Error('Package timeout: '+JSON.stringify(await host.get(admitted.task.taskId)))}
  const pending=await wait(task=>task.state==='awaiting_review')
  const decide=async(decision:'approved'|'rejected',taskId=pending.taskId)=>{const task=(await host.get(taskId))!,review=task.reviews.find(row=>row.status==='pending')!;return host.decide(task.taskId,review.reviewId,{requestId:'package-decision',expectedRevision:task.revision,revision:review.revision,decision,comment:decision==='rejected'?'Declined by the fixture user.':'',answers:{}})}
  const startRevision=async(args:Record<string,unknown>={},text='Измени во втором материале готового пакета подпись и кадрирование 9:16.',expectedState='awaiting_review')=>{revising=true;expectedCalls++;revisionArgs=args;const req={...request,text,attachments:[]},agent=new WorkspaceChatAgent(host,folders,Date.now,execution,drafts),quote=await agent.estimate(req),created=await agent.createTask({requestId:'package-revision-task',...req,instruction:text,requestText:text,responseMessageId:'package-revision-reply',quoteId:quote.quoteId});await host.start(created.task.taskId);return{quote,task:await wait(t=>t.state===expectedState,created.task.taskId)}}
  const startRefinement=async(parentId:string,itemId:string,revision:number,args:Record<string,unknown>,text='Refine this material proposal: use contain and a new caption.')=>{revising=true;expectedCalls++;revisionArgs=args;const req={...request,text,attachments:[],packageRefinement:{taskId:parentId,itemId,revision}},agent=new WorkspaceChatAgent(host,folders,Date.now,execution,drafts),quote=await agent.estimate(req),created=await agent.createTask({requestId:'refine-'+expectedCalls,...req,instruction:text,requestText:text,responseMessageId:'refine-reply-'+expectedCalls,quoteId:quote.quoteId});await host.start(created.task.taskId);return{quote,task:await wait(t=>t.state==='awaiting_review',created.task.taskId)}}
  return{source,original,cards,project,quote,request,pending,journal,files,drafts,broker,wait,decide,startRevision,startRefinement,get calls(){return calls},get host(){return host},async restart(taskId=pending.taskId){await host.close();host=new AgentHost(options);await host.restore();const task=(await host.get(taskId))!;if(task.state==='paused')await host.control(task.taskId,'resume',{requestId:'resume-package-'+task.revision,expectedRevision:task.revision,reason:'Resume package'});},loadBoard:()=>loadProjectSnapshot(project.id)}
}

export async function batchFixture(t:TestContext,edits:Array<{materialIndex:number;format:'1:1'|'9:16';caption:string;fit:'contain'|'cover';position?:string}>,text:string){
  const f=await fixture(t);await f.decide('approved');const base=await f.wait(t=>t.state==='succeeded');await f.drafts.actions.apply(base,'batch-base',(await f.loadBoard())!.revision)
  const board=(await f.loadBoard())!,items=(board.snapshot as {items:Record<string,unknown>[]}).items,parent=base.workspaceDraft!.contentPackage!
  const files=await Promise.all(parent.files.map(async name=>({name,bytes:await fs.readFile(path.join(f.source,name)),mtime:(await fs.stat(path.join(f.source,name))).mtimeMs})))
  const args={edits:edits.map(edit=>({itemId:items.find(i=>(i.workspaceImageFile as {path?:string})?.path===parent.directory+'/'+String(edit.materialIndex+1).padStart(2,'0')+'/'+edit.format.replace(':','x')+'.jpg')!.id,format:edit.format,caption:edit.caption,fit:edit.fit,position:edit.position??'centre',background:'#b8dcf4'}))}
  const revision=await f.startRevision(args,text)
  return {...f,...revision,get host(){return f.host},get calls(){return f.calls},base,beforeBoard:board,savedFiles:files,args}
}


export {config,resolveContentPackage,workspaceChatTaskView,isWorkspaceChatTaskView,data as fixtureScratchRoot}
