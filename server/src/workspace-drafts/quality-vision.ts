import {randomUUID} from 'node:crypto'
import type {CatalogModel} from '../../../packages/model-catalog/catalog.js'
import type {PackageQualityQuote,PackageQualityView,PackageVisualResult} from '../../../packages/workspace-drafts/quality.js'
import type {AgentTaskRecord} from '../agents/types.js'
import type {WorkspaceDraftEngine} from './engine.js'
import type {QualityRequest,QualityOperation,QualityMaterial} from './quality-types.js'
import {qualityRequestPending} from './quality-types.js'
import type {QualityVisionProvider} from './quality-vision-provider.js'
import {packageQualityProvider} from './quality-vision-provider.js'
import {DEFAULT_QUALITY_REQUIREMENTS,qualityRequirements,qualityModelHash,visualQualityKey,visualQualityPrompt,parseVisualQuality,savedVisualReport} from './quality-vision-model.js'
import {qualityFingerprint} from './quality-local.js'
import {readBlob} from './snapshot.js'
import {boundedRead,hash} from '../workspace-exec/io.js'
import {resolveMediaInAsync,mediaFileName} from '../mediaLayout.js'
import {config} from '../config.js'
import {generationGate,type GenerationGate} from '../generationGate.js'
import {pathConflict} from './path-io.js'

interface QualityCatalog {models():CatalogModel[];view():{revision:number}}
interface VisionOptions {catalog:QualityCatalog;provider?:QualityVisionProvider;ready?:()=>boolean;gate?:GenerationGate}
interface QuoteSnapshot extends PackageQualityQuote {taskId:string;fingerprint:string;model:CatalogModel;modelHash:string;items:Array<QualityMaterial&{key:string}>;expires:number}
export class PackageVisualQuality{
  private readonly quotes=new Map<string,QuoteSnapshot>()
  private readonly running=new Map<string,Promise<void>>()
  private readonly provider:QualityVisionProvider
  constructor(readonly engine:WorkspaceDraftEngine,private readonly options:VisionOptions){this.provider=options.provider??packageQualityProvider}
  admitModel(id:string){this.ready();return structuredClone(this.model(id))}
  private model(id:string){const model=this.options.catalog.models().find(m=>m.id===id&&m.lifecycle==='active'),p=model?.textPricing;if(!model||model.kind!=='text'||model.endpoint!=='openrouter/router'||!model.inputModalities?.includes('image')||(model.maxImageRefs??0)<2||typeof model.defaults?.model!=='string'||!p||![p.inputPerMillion,p.outputPerMillion].every(n=>Number.isFinite(n)&&n>=0)||p.outputPerMillion<=0||!p.checkedAt)throw pathConflict('Choose an active assistant model with image input and verified token pricing');return model}
  private ready(){if(!(this.options.ready?.()??(!config.mockMode&&Boolean(config.falKey))))throw pathConflict('Visual quality is unavailable in mock mode or without a local provider connection')}
  private pending(task:AgentTaskRecord){return Object.entries(task.workspaceDraft?.contentPackage?.quality?.requests??{}).find(([,r])=>qualityRequestPending(r))}
  async view(input:AgentTaskRecord):Promise<PackageQualityView>{
    const task=await this.engine.get(input.taskId),record=task.workspaceDraft?.contentPackage?.quality,requirements=record?.requirements??DEFAULT_QUALITY_REQUIREMENTS
    let items:QualityMaterial[]=[];let valid=true
    try{items=await this.engine.packageQuality.materials(task)}catch{valid=false}
    const requests=Object.values(record?.requests??{}),last=requests.at(-1),modelHash=last?.modelHash
    const reports=items.map(item=>{const key=modelHash?visualQualityKey(item,modelHash,requirements):'',saved=modelHash?savedVisualReport(record,item,modelHash,requirements):undefined;return {itemId:item.itemId,name:item.name,format:item.format,key,status:saved?.status??'unchecked',...(saved?.result?{result:saved.result}:{}),...(saved?.error?{error:saved.error}:{}),...(saved?.providerRequestId?{providerRequestId:saved.providerRequestId}:{})}})
    const pending=this.pending(task)
    const history=Object.entries(record?.requests??{}).map(([requestId,r])=>({requestId,at:r.at,status:r.status,modelName:r.model.name,checks:r.items.length,submitted:r.items.filter(i=>i.providerRequestId).length,reused:r.reused,...(r.error?{error:r.error}:{})}))
    return {history,canCheck:valid&&task.workspaceDraft?.status!=='applied'&&!task.workspaceDraft?.application&&items.length>0,requirements,reports,...(record?.local?{local:{...record.local,current:valid&&record.local.fingerprint===qualityFingerprint(task)}}:{}),requests:requests.length,visualModelCalls:requests.flatMap(r=>r.items).filter(i=>i.providerRequestId).length,...(pending?{pendingRequestId:pending[0],pendingError:pending[1].error}:{})}
  }
  async get(input:AgentTaskRecord){const task=await this.engine.get(input.taskId),pending=this.pending(task);if(pending&&['queued','running'].includes(pending[1].status))this.kick(task.taskId,pending[0]);return this.view(task)}
  async quote(input:AgentTaskRecord,requirementsInput:unknown,modelId:string):Promise<PackageQualityQuote>{
    const report=await this.engine.packageQuality.check(input)
    if(!report.passed)throw pathConflict(report.checks.find(c=>!c.passed)?.message??'Fix the local package checks before a visual request')
    const {task,fingerprint}=await this.engine.packageQuality.context(input)
    if(task.workspaceDraft!.status==='applied'||task.workspaceDraft!.application)throw pathConflict('This package draft is already closed')
    if(this.pending(task))throw pathConflict('Resume the saved visual quality request before starting another')
    const requirements=qualityRequirements(requirementsInput),model=this.model(modelId),modelHash=qualityModelHash(model),items=(await this.engine.packageQuality.materials(task)).map(item=>({...item,key:visualQualityKey(item,modelHash,requirements)}))
    if(!items.length)throw pathConflict('Choose at least one package material before checking visually')
    const reused=items.filter(i=>savedVisualReport(task.workspaceDraft!.contentPackage!.quality,i,modelHash,requirements)).length,newCalls=items.length-reused
    if(newCalls)this.ready()
    // Two 768px image inputs and a bounded brief, with a conservative token reserve.
    const perCall=Math.ceil(64000*model.textPricing!.inputPerMillion+2048*model.textPricing!.outputPerMillion),quoteId=randomUUID(),snapshot:QuoteSnapshot={taskId:task.taskId,quoteId,modelId:model.id,modelName:model.name,estimatedCostUsd:newCalls*perCall/1_000_000,newCalls,reused,images:newCalls*2,requirements,fingerprint,model:structuredClone(model),modelHash,items,expires:Date.now()+600000}
    for(const [id,q]of this.quotes)if(q.expires<Date.now())this.quotes.delete(id)
    if(this.quotes.size>=200)throw pathConflict('Too many pending quality estimates')
    this.quotes.set(quoteId,snapshot)
    await this.engine.options.journal.mutate(task.taskId,()=>{},{type:'workspace.quality.quoted',payload:{quoteId,modelId:model.id,newCalls,reused,estimateMicros:newCalls*perCall}})
    return {quoteId,modelId:model.id,modelName:model.name,estimatedCostUsd:snapshot.estimatedCostUsd,newCalls,reused,images:snapshot.images,requirements}
  }
  async start(input:AgentTaskRecord,requestId:string,quoteId:string,cost:number,consent:boolean){
    if(!/^[A-Za-z0-9_.:-]{1,200}$/u.test(requestId))throw pathConflict('Invalid visual quality request')
    await this.engine.options.journal.withTaskLock(input.taskId,async()=>{
      const task=await this.engine.get(input.taskId),old=task.workspaceDraft?.contentPackage?.quality?.requests[requestId]
      if(old){if(old.quoteId!==quoteId||Math.round(cost*1_000_000)!==old.estimateMicros)throw pathConflict('This request belongs to another quality estimate');return}
      const q=this.quotes.get(quoteId)
      if(!q||q.taskId!==task.taskId||q.expires<Date.now()||cost!==q.estimatedCostUsd||consent!==true)throw pathConflict('Confirm this current visual estimate and the two image inputs per new check')
      if(this.pending(task))throw pathConflict('Resume the saved visual quality request first')
      const current=await this.engine.packageQuality.context(task)
      if(current.fingerprint!==q.fingerprint||task.workspaceDraft!.status==='applied'||task.workspaceDraft!.application||qualityModelHash(this.model(q.modelId))!==q.modelHash)throw pathConflict('The draft or model changed; request a new visual estimate')
      if(Object.keys(task.workspaceDraft!.contentPackage!.quality?.requests??{}).length>=100)throw pathConflict('This draft has reached its visual request history limit')
      const items=q.items.filter(i=>!savedVisualReport(task.workspaceDraft!.contentPackage!.quality,i,q.modelHash,q.requirements)).map(i=>({...i,status:'queued' as const}))
      if(items.length)this.ready()
      const saved:QualityRequest={quoteId,fingerprint:q.fingerprint,requirements:q.requirements,model:q.model,modelHash:q.modelHash,estimateMicros:Math.round(q.estimatedCostUsd*1_000_000),at:Date.now(),status:items.length?'queued':'done',items,reused:q.items.length-items.length}
      await this.engine.options.journal.mutate(task.taskId,t=>{const p=t.workspaceDraft!.contentPackage!;p.quality??={requests:{},reports:{}};p.quality.requests[requestId]=saved;p.quality.requirements=q.requirements},{type:'workspace.quality.visual_requested',payload:{requestId,quoteId,newCalls:items.length,reused:saved.reused,estimateMicros:saved.estimateMicros}})
      this.quotes.delete(quoteId)
    })
    this.kick(input.taskId,requestId);return this.view(await this.engine.get(input.taskId))
  }
  async resume(input:AgentTaskRecord,requestId:string){if(!input.workspaceDraft?.contentPackage?.quality?.requests[requestId])throw pathConflict('The saved quality request is unavailable');this.kick(input.taskId,requestId);return this.view(input)}
  private kick(taskId:string,requestId:string){const key=taskId+':'+requestId;if(this.running.has(key))return;const run=this.run(taskId,requestId).catch(()=>{});this.running.set(key,run);void run.finally(()=>{if(this.running.get(key)===run)this.running.delete(key)})}
  async settle(taskId:string,requestId:string){this.kick(taskId,requestId);await this.running.get(taskId+':'+requestId)}
  private async update(taskId:string,requestId:string,change:(request:QualityRequest,task:AgentTaskRecord)=>void,type?:string,payload?:Record<string,unknown>){return this.engine.options.journal.mutate(taskId,t=>change(t.workspaceDraft!.contentPackage!.quality!.requests[requestId]!,t),type?{type,payload:payload??{requestId}}:undefined)}
  private async run(taskId:string,requestId:string){
    let task=await this.engine.get(taskId),request=task.workspaceDraft?.contentPackage?.quality?.requests[requestId]
    if(!request||request.status==='done'||request.status==='outdated')return
    await this.update(taskId,requestId,r=>{r.status='running';r.error=undefined})
    for(let index=0;index<request.items.length;index++){
      task=await this.engine.get(taskId);request=task.workspaceDraft!.contentPackage!.quality!.requests[requestId]!;let op=request.items[index]!
      if(['succeeded','error'].includes(op.status))continue
      try{
        this.ready()
        let result
        if(op.rawResult!==undefined)result={text:op.rawResult,usage:op.usage!}
        else if(op.providerRequestId)result=await this.provider.resume(request.model,op.providerRequestId)
        else{
          if(op.status!=='queued')throw pathConflict('The provider outcome is uncertain; repeating the paid submission is forbidden')
          if(requestId.startsWith('cycle-quality-')&&task.packageCycle?.status!=='running')throw pathConflict('The package cycle is paused; unsubmitted checks remain saved')
          const current=await this.engine.packageQuality.context(task)
          if(current.fingerprint!==request.fingerprint||task.workspaceDraft!.status==='applied'||qualityModelHash(this.model(request.model.id))!==request.modelHash){await this.update(taskId,requestId,r=>{r.status='outdated';r.error='The saved visual inputs changed; unsubmitted checks were stopped'},'workspace.quality.outdated');return}
          const source=await boundedRead(await resolveMediaInAsync(this.engine.options.mediaDir??config.mediaDir,mediaFileName(op.sourceSrc)))
          if(hash(source)!==op.sourceChecksum)throw pathConflict('The frozen visual source changed')
          const urls=await this.provider.prepare([source,await readBlob(this.engine.owner(task),op.checksum)])
          const lease=(this.options.gate??generationGate).tryEnter()
          if(!lease)throw pathConflict('CanAI is shutting down; the unsubmitted check remains saved')
          try{
            await this.engine.options.journal.withTaskLock(taskId,async()=>{
              const fresh=await this.engine.get(taskId),context=await this.engine.packageQuality.context(fresh)
              if(context.fingerprint!==request!.fingerprint||fresh.workspaceDraft!.status==='applied')throw pathConflict('The approved visual inputs changed before submission')
              await this.update(taskId,requestId,r=>{r.items[index]!.status='submitting'},'workspace.quality.visual_intent',{requestId,key:op.key,modelId:request!.model.id})
            })
            result=await this.provider.submit(request.model,visualQualityPrompt(op,request.requirements),urls,async(id,endpoint)=>{
              if(typeof id!=='string'||!/^\S{1,300}$/u.test(id)||endpoint!=='openrouter/router/vision')throw pathConflict('The provider returned an invalid visual request identity')
              await this.update(taskId,requestId,r=>{const item=r.items[index]!;item.status='submitted';item.providerRequestId=id;item.endpoint=endpoint},'workspace.quality.visual_submitted',{requestId,key:op.key,providerRequestId:id,modelId:request!.model.id});lease.release()
            })
          }finally{lease.release()}
          const fresh=(await this.engine.get(taskId)).workspaceDraft!.contentPackage!.quality!.requests[requestId]!.items[index]!
          if(!fresh.providerRequestId)throw pathConflict('The visual request has no saved provider identity; resubmission is forbidden')
        }
        if(typeof result.text!=='string'||result.text.length>24000||!result.usage||![result.usage.inputTokens,result.usage.outputTokens,result.usage.costMicros].every(n=>Number.isFinite(n)&&n>=0))throw Error('The visual response or usage is invalid')
        await this.update(taskId,requestId,r=>{r.items[index]!.rawResult=result.text;r.items[index]!.usage=result.usage})
        let report:PackageVisualResult|undefined,error:string|undefined
        try{report=parseVisualQuality(result.text)}catch(e){error=e instanceof Error?e.message:'The visual report is incomplete'}
        await this.update(taskId,requestId,(r,t)=>{const item=r.items[index]!;item.status=report?'succeeded':'error';item.result=report;item.error=error;t.workspaceDraft!.contentPackage!.quality!.reports[item.key]=structuredClone(item)},'workspace.quality.visual_completed',{requestId,key:op.key,status:report?.status??'error',issues:report?.issues.length??0})
      }catch(error){
        await this.update(taskId,requestId,r=>{const item=r.items[index]!;if(['submitting','uncertain'].includes(item.status)&&!item.providerRequestId)item.status='uncertain';item.error=error instanceof Error?error.message.slice(0,1000):'Visual check interrupted';r.status=item.status==='uncertain'?'uncertain':'error';r.error=item.error},'workspace.quality.visual_stopped',{requestId,key:op.key})
        return
      }
    }
    await this.update(taskId,requestId,r=>{r.status='done';r.error=undefined},'workspace.quality.visual_done')
  }
}
