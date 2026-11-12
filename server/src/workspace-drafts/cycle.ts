import type {AgentHost} from '../agents/host.js'
import type {AgentTaskRecord} from '../agents/types.js'
import type {WorkspaceDraftEngine} from './engine.js'
import type {PackageVisualQuality} from './quality-vision.js'
import type {PackageCyclePin,PackageCycleState,CycleRepair} from './cycle-types.js'
import type {PackageCycleView} from '../../../packages/workspace-drafts/cycle.js'
import type {CatalogModel} from '../../../packages/model-catalog/catalog.js'
import {resolveCatalogPreset} from '../../../packages/model-catalog/catalog.js'
import {generateTextForAgent,resumeTextForAgent} from '../fal.js'
import {packageCycleEstimate,cycleRepairPrompt,parseCycleRepair} from './cycle-model.js'
import {qualityModelHash} from './quality-vision-model.js'
import {qualityFingerprint} from './quality-local.js'
import {generationGate} from '../generationGate.js'
import {pathConflict} from './path-io.js'
import {renderCycleRepair} from './cycle-render.js'
import {boundedRead,safePath,hash} from '../workspace-exec/io.js'

export interface CycleTextProvider {submit(model:CatalogModel,prompt:string,enqueued:(id:string,endpoint:string)=>Promise<void>):Promise<string>;resume(model:CatalogModel,id:string):Promise<string>}
const textProvider:CycleTextProvider={async submit(model,prompt,enqueued){return(await generateTextForAgent(resolveCatalogPreset(model),[{role:'user',text:prompt}],2048,enqueued)).text},async resume(model,id){return(await resumeTextForAgent(resolveCatalogPreset(model),id)).text}}
const activeTask=(task:AgentTaskRecord)=>['created','queued','running','pausing'].includes(task.state)

/** Trusted coordinator; the model cannot extend its budget or apply project files. */
export class WorkspacePackageCycle{
  private readonly watches=new Map<string,()=>void>()
  private readonly running=new Map<string,Promise<void>>()
  private readonly rerun=new Set<string>()
  private closed=false
  constructor(readonly engine:WorkspaceDraftEngine,readonly visual:PackageVisualQuality,private readonly host:Pick<AgentHost,'get'|'decide'|'control'>,private readonly provider:CycleTextProvider=textProvider){}
  estimate(text:string,plan:Parameters<typeof packageCycleEstimate>[1],modelId:string,initial:number){return packageCycleEstimate(text,plan,this.visual.admitModel(modelId),initial)}
  async admit(task:AgentTaskRecord){
    const pin=task.workspaceBinding?.packageCycle
    if(!pin)return
    if(task.packageId!=='canai.workspace-assistant'||task.installationId||task.taskType!=='workspace-chat'||task.projectRef.source!=='local'||task.input.workspaceStage16!==true||!task.workspaceBinding?.quoteVersion)throw pathConflict('The package cycle has no trusted local admission')
    if(!task.packageCycle)await this.engine.options.journal.mutate(task.taskId,t=>{t.packageCycle={version:1,pin,status:'running',phase:'preparing',requirements:pin.requirements,maxRepairs:pin.maxRepairs,repairs:0,maxCostMicros:pin.maxCostMicros,reservedMicros:pin.initialCostMicros,reservations:{initial:pin.initialCostMicros},qualityRequests:[],repairOperations:[],controls:{},history:[{at:Date.now(),action:'Cycle admitted',detail:'Preparation, visual checks and limited local repairs; Apply stays manual.'}]}},{type:'workspace.cycle.admitted',payload:{maxCostMicros:pin.maxCostMicros,maxRepairs:pin.maxRepairs,maxVisualCalls:pin.maxVisualCalls}})
    if(!this.watches.has(task.taskId))this.watches.set(task.taskId,this.engine.options.journal.subscribe(task.taskId,()=>this.kick(task.taskId)))
    this.kick(task.taskId)
  }
  async restore(){this.closed=false;for(const task of await this.engine.options.journal.list())if(task.workspaceBinding?.packageCycle)await this.admit(task)}
  close(){this.closed=true;for(const stop of this.watches.values())stop();this.watches.clear()}
  async view(input:AgentTaskRecord):Promise<PackageCycleView|null>{const task=await this.engine.get(input.taskId),s=task.packageCycle;if(!s)return null;return{status:s.status,phase:s.phase,maxRepairs:s.maxRepairs,repairs:s.repairs,maxCostMicros:s.maxCostMicros,reservedMicros:s.reservedMicros,requirements:s.requirements,history:s.history,...(s.error?{error:s.error}:{})}}
  async control(input:AgentTaskRecord,action:'pause'|'resume'|'stop',requestId:string){
    if(!/^[\w.:-]{1,200}$/u.test(requestId))throw pathConflict('Invalid package cycle control')
    let task=await this.engine.get(input.taskId),s=task.packageCycle
    if(!s)throw pathConflict('This task has no saved package cycle')
    if(s.controls[requestId]){if(s.controls[requestId]!==action)throw pathConflict('This request belongs to another cycle control');return this.view(task)}
    if(['ready','stopped'].includes(s.status))throw pathConflict('This package cycle is already closed')
    if(action==='pause'&&activeTask(task))await this.host.control(task.taskId,'pause',{requestId:'cycle-host-'+requestId,expectedRevision:task.revision,reason:'Pause the admitted package cycle'})
    if(action==='stop'&&activeTask(task))await this.host.control(task.taskId,'cancel',{requestId:'cycle-host-'+requestId,expectedRevision:task.revision,reason:'Stop the package cycle; preserve private results'})
    if(action==='resume'&&task.state==='paused')await this.host.control(task.taskId,'resume',{requestId:'cycle-host-'+requestId,expectedRevision:task.revision,reason:'Continue the same package preparation'})
    await this.update(task.taskId,action==='resume'?'Cycle resumed':action==='pause'?'Cycle paused':'Cycle stopped',action==='resume'?'Continue saved operations and provider identities.':'No further paid steps will start.',c=>{c.controls[requestId]=action;c.status=action==='resume'?'running':action==='pause'?'paused':'stopped';c.error=undefined})
    task=await this.engine.get(task.taskId)
    if(action==='resume')this.kick(task.taskId)
    return this.view(task)
  }
  private async update(taskId:string,action:string,detail:string,change?:(s:PackageCycleState)=>void){await this.engine.options.journal.mutate(taskId,t=>{const s=t.packageCycle!;change?.(s);s.history.push({at:Date.now(),action,detail})},{type:'workspace.cycle.step',payload:{action,detail}})}
  private async reserve(taskId:string,id:string,micros:number){await this.engine.options.journal.withTaskLock(taskId,async()=>{const t=await this.engine.get(taskId),s=t.packageCycle!;if(s.reservations[id]!==undefined){if(s.reservations[id]!==micros)throw pathConflict('The saved cycle reservation changed');return}if(s.status!=='running'||!Number.isSafeInteger(micros)||micros<0||s.reservedMicros+micros>s.maxCostMicros)throw pathConflict('The agreed package cycle budget is exhausted or paused');await this.update(taskId,'Budget reserved','$'+(micros/1_000_000).toFixed(4),c=>{c.reservations[id]=micros;c.reservedMicros+=micros})})}
  private kick(taskId:string){if(this.closed)return;if(this.running.has(taskId)){this.rerun.add(taskId);return}const work=this.run(taskId);this.running.set(taskId,work);void work.finally(()=>{this.running.delete(taskId);if(this.rerun.delete(taskId))this.kick(taskId)})}
  async settle(taskId:string){this.kick(taskId);for(let i=0;i<100;i++){const work=this.running.get(taskId);if(!work)return;await work}}
  private async run(taskId:string){try{while(!this.closed&&await this.step(taskId)){} }catch(error){const t=await this.engine.get(taskId);if(t.packageCycle?.status==='running')await this.update(taskId,'Cycle blocked',error instanceof Error?error.message:'Package cycle interrupted',s=>{s.status='blocked';s.error=error instanceof Error?error.message:'Package cycle interrupted'})}}
  private async step(taskId:string):Promise<boolean>{
    const task=await this.engine.get(taskId),s=task.packageCycle!
    if(s.status!=='running')return false
    if(task.state==='awaiting_review'){
      const review=task.reviews.find(r=>r.status==='pending')
      if(!review||review.stageId!=='workspace-content-package'||!task.workspaceDraft?.contentPackage)throw pathConflict('The package cycle reached an unexpected review; inspect it manually')
      await this.host.decide(taskId,review.reviewId,{requestId:'cycle-plan-'+review.reviewId,expectedRevision:task.revision,revision:review.revision,decision:'approved',comment:'Private preparation authorized by the saved package cycle quote. Apply remains manual.',answers:{}})
      return false
    }
    if(task.state!=='succeeded'){if(['failed','cancelled','paused'].includes(task.state))throw pathConflict(task.error?.message??'Package preparation stopped');return false}
    if(task.workspaceDraft?.status==='applied'||task.workspaceDraft?.status==='discarded')throw pathConflict('The source draft was closed')
    const pending=s.repairOperations.find(r=>r.status!=='done')
    if(pending){await this.repair(task,pending);return !this.closed}
    const context=await this.engine.packageQuality.context(task)
    if(s.lastFingerprint&&s.lastFingerprint!==context.fingerprint)throw pathConflict('The package selection changed outside this cycle; review it before continuing')
    if(!s.lastFingerprint)await this.engine.options.journal.mutate(taskId,t=>{t.packageCycle!.lastFingerprint=context.fingerprint})
    const lastId=s.qualityRequests.at(-1),last=lastId?task.workspaceDraft!.contentPackage!.quality?.requests[lastId]:undefined
    if(lastId&&(!last||last.status!=='done')){
      if(!last)await this.beginQuality(task,lastId)
      else{
        if(last.items.some(i=>i.status==='uncertain'||i.status==='submitting'&&!i.providerRequestId))throw pathConflict('A visual submission has an unknown outcome and cannot be repeated')
        await this.visual.resume(task,lastId)
      }
      await this.visual.settle(taskId,lastId)
      if(this.closed||(await this.engine.get(taskId)).packageCycle!.status!=='running')return false
      const finished=(await this.engine.get(taskId)).workspaceDraft!.contentPackage!.quality!.requests[lastId]!
      if(finished.status!=='done')throw pathConflict(finished.error??'The saved visual check needs attention')
      return true
    }
    const view=await this.visual.view(task)
    if(!view.reports.length)throw pathConflict('No admitted package images are available for review')
    if(view.reports.some(r=>!r.result&&!r.error)){
      const id='cycle-quality-'+taskId+'-'+(s.qualityRequests.length+1)
      await this.update(taskId,'Visual check planned','Only changed inputs will be sent; saved reports are reused.',c=>{c.phase='checking';c.qualityRequests.push(id)})
      return true
    }
    if(view.reports.some(r=>r.error))throw pathConflict('A visual report is unavailable; it will not be silently treated as passed or paid for again')
    if(view.reports.every(r=>r.result?.status==='pass')){
      const local=await this.engine.packageQuality.check(task);if(!local.passed)throw pathConflict(local.checks.find(c=>!c.passed)?.message??'Local checks failed')
      await this.update(taskId,'Ready for Apply','Local and visual checks passed. Review files and canvas before Apply.',c=>{c.status='ready';c.phase='ready'})
      return false
    }
    if(s.repairOperations.length>=s.maxRepairs)throw pathConflict('The agreed automatic repair limit is reached; review the remaining findings')
    const finding=view.reports.find(r=>r.result?.status==='issues')!,materials=(await this.engine.packageQuality.materials(task)).filter(m=>m.itemId===finding.itemId&&view.reports.some(r=>r.itemId===m.itemId&&r.format===m.format&&r.result?.status==='issues'))
    if(!materials.length)throw pathConflict('The finding no longer matches the selected material')
    const contextReceipt=[...task.receipts].reverse().find(r=>r.tool==='workspace.project_context'&&r.status==='succeeded'),sources=contextReceipt?.result?.instructions
    const instructions=Array.isArray(sources)?sources.filter((r):r is {path:string;text:string;checksum:string}=>Boolean(r&&typeof r==='object'&&typeof r.path==='string'&&typeof r.text==='string'&&typeof r.checksum==='string')).map(r=>({path:r.path,text:r.text,checksum:r.checksum})):[]
    const feedback=view.reports.filter(r=>r.itemId===finding.itemId&&r.result?.status==='issues').flatMap(r=>r.result!.issues.map(i=>r.format+': '+i.observation+' '+i.feedback)).join('\n'),op:CycleRepair={id:'cycle-repair-'+taskId+'-'+(s.repairOperations.length+1),fingerprint:context.fingerprint,itemId:finding.itemId,materials,feedback,instructions,status:'queued'}
    await this.update(taskId,'Material repair planned',finding.name+' · '+materials.map(m=>m.format).join(', '),c=>{c.phase='repairing';c.repairOperations.push(op);c.repairs=c.repairOperations.length})
    return true
  }
  private async beginQuality(task:AgentTaskRecord,id:string){
    const s=task.packageCycle!,pin=s.pin
    if(qualityModelHash(this.visual.admitModel(pin.model.id))!==pin.modelHash)throw pathConflict('The agreed visual model changed; a new approval is required')
    const q=await this.visual.quote(task,pin.requirements,pin.model.id)
    const count=Object.entries(task.workspaceDraft!.contentPackage!.quality?.requests??{}).filter(([id])=>s.qualityRequests.includes(id)).reduce((sum,[,r])=>sum+r.items.length,0)
    if(count+q.newCalls>pin.maxVisualCalls)throw pathConflict('The agreed visual check count is exhausted')
    await this.reserve(task.taskId,id,Math.round(q.estimatedCostUsd*1_000_000))
    if((await this.engine.get(task.taskId)).packageCycle!.status!=='running')return
    await this.visual.start(task,id,q.quoteId,q.estimatedCostUsd,true)
  }
  private async repair(input:AgentTaskRecord,operation:CycleRepair){
    let task=await this.engine.get(input.taskId),op=task.packageCycle!.repairOperations.find(o=>o.id===operation.id)!,pin=task.packageCycle!.pin
    if(op.status==='uncertain'||op.status==='submitting'&&!op.providerRequestId)throw pathConflict('The repair submission outcome is unknown; repeating payment is forbidden')
    if(op.raw===undefined){
      let raw:string
      if(op.providerRequestId)raw=await this.provider.resume(pin.model,op.providerRequestId)
      else{
        if(qualityFingerprint(task)!==op.fingerprint)throw pathConflict('The material changed before its paid repair')
        await this.engine.packageQuality.context(task)
        for(const source of op.instructions??[])if(hash(await boundedRead(await safePath(task.workspaceBinding!.root,source.path)))!==source.checksum)throw pathConflict('Project instructions changed after preparation; review the saved cycle before another paid repair')
        if(qualityModelHash(this.visual.admitModel(pin.model.id))!==pin.modelHash)throw pathConflict('The agreed repair model changed')
        const prompt=cycleRepairPrompt(op,pin.requirements)
        if(prompt.length>16000)throw pathConflict('The material feedback exceeds the agreed repair input limit; review it manually')
        const p=pin.model.textPricing!,cost=Math.ceil(64000*p.inputPerMillion+2048*p.outputPerMillion)
        await this.reserve(task.taskId,op.id,cost)
        const lease=generationGate.tryEnter();if(!lease)throw pathConflict('CanAI is stopping; the repair remains saved')
        try{
          await this.engine.options.journal.withTaskLock(task.taskId,async()=>{const fresh=await this.engine.get(task.taskId);if(fresh.packageCycle!.status!=='running'||qualityFingerprint(fresh)!==op.fingerprint)throw pathConflict('The cycle paused or its material changed');await this.engine.options.journal.mutate(task.taskId,t=>{t.packageCycle!.repairOperations.find(o=>o.id===op.id)!.status='submitting'},{type:'workspace.cycle.repair_intent',payload:{repairId:op.id}})})
          raw=await this.provider.submit(pin.model,prompt,async(id,endpoint)=>{if(typeof id!=='string'||!/^\S{1,300}$/u.test(id)||endpoint!=='openrouter/router')throw pathConflict('Invalid repair provider identity');await this.engine.options.journal.mutate(task.taskId,t=>{const saved=t.packageCycle!.repairOperations.find(o=>o.id===op.id)!;saved.providerRequestId=id;saved.status='submitted'},{type:'workspace.cycle.repair_submitted',payload:{repairId:op.id,providerRequestId:id}});lease.release()})
        }catch(error){const latest=(await this.engine.get(task.taskId)).packageCycle!.repairOperations.find(o=>o.id===op.id)!;if(latest.status==='submitting'&&!latest.providerRequestId)await this.engine.options.journal.mutate(task.taskId,t=>{t.packageCycle!.repairOperations.find(o=>o.id===op.id)!.status='uncertain'});throw error}finally{lease.release()}
        if(!(await this.engine.get(task.taskId)).packageCycle!.repairOperations.find(o=>o.id===op.id)!.providerRequestId)throw pathConflict('The repair provider identity was not saved; resubmission is forbidden')
      }
      if(typeof raw!=='string'||raw.length>24000)throw pathConflict('The repair response is invalid')
      await this.engine.options.journal.mutate(task.taskId,t=>{const saved=t.packageCycle!.repairOperations.find(o=>o.id===op.id)!;saved.raw=raw;saved.status='answered'},{type:'workspace.cycle.repair_answered',payload:{repairId:op.id}})
      task=await this.engine.get(task.taskId);op=task.packageCycle!.repairOperations.find(o=>o.id===op.id)!
    }
    if(!op.plan){const plan=parseCycleRepair(op.raw!,op);await this.engine.options.journal.mutate(task.taskId,t=>{t.packageCycle!.repairOperations.find(o=>o.id===op.id)!.plan=plan})}
    if(this.closed||(await this.engine.get(task.taskId)).packageCycle!.status!=='running')return
    for(const source of op.instructions??[])if(hash(await boundedRead(await safePath(task.workspaceBinding!.root,source.path)))!==source.checksum)throw pathConflict('Project instructions changed while the repair was being prepared; the saved response is retained')
    await renderCycleRepair(this.engine,task,op.id)
    const fresh=await this.engine.get(task.taskId)
    await this.update(task.taskId,'Material repair saved','The next review reuses reports for unchanged materials.',s=>{s.phase='checking';s.lastFingerprint=qualityFingerprint(fresh)})
  }
}
