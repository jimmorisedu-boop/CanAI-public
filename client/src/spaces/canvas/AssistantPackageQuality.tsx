import React,{useEffect,useRef,useState} from 'react'
import type {PackageQualityQuote,PackageQualityView} from '../../../../packages/workspace-drafts/quality'
import {api} from '../../api'
import {useT} from '../../i18n/context'
import {newId} from '../../ui/ids'

export function AssistantPackageQuality({projectId,conversationId,messageId,revision,onRefine,onPending,managed,refreshToken}:{projectId:string;conversationId:string;messageId:string;revision:number;onRefine(itemId:string,text:string):void;onPending(value:boolean):void;managed?:boolean;refreshToken?:number}){
  const t=useT(),[view,setView]=useState<PackageQualityView>(),[requirements,setRequirements]=useState(''),[quote,setQuote]=useState<PackageQualityQuote>(),[busy,setBusy]=useState(false),[error,setError]=useState(''),guard=useRef(false),requestId=useRef(''),mounted=useRef(true)
  const load=async()=>{const {quality}=await api.workspacePackageQuality(projectId,conversationId,messageId);if(mounted.current){setView(quality);setError('');setRequirements(previous=>previous||quality.requirements);onPending(Boolean(quality.pendingRequestId))}}
  useEffect(()=>{mounted.current=true;setQuote(undefined);void load().catch(e=>setError(String(e)));return()=>{mounted.current=false}},[projectId,conversationId,messageId,revision,refreshToken])
  useEffect(()=>{if(!view?.pendingRequestId)return;const timer=window.setInterval(()=>void load().catch(e=>setError(String(e))),2000);return()=>window.clearInterval(timer)},[view?.pendingRequestId,revision])
  const run=async(action:'local'|'quote'|'start'|'resume')=>{
    if(guard.current)return;guard.current=true;setBusy(true);setError('')
    try{
      if(action==='quote'){const result=await api.quoteWorkspacePackage(projectId,conversationId,messageId,requirements);setQuote(result.quote);requestId.current=newId();await load()}
      else{
        const body=action==='start'&&quote?{requestId:requestId.current,quoteId:quote.quoteId,estimatedCostUsd:quote.estimatedCostUsd,consent:true}:action==='resume'?{requestId:view?.pendingRequestId}:{}
        const {quality}=await api.checkWorkspacePackage(projectId,conversationId,messageId,action,body);setView(quality);onPending(Boolean(quality.pendingRequestId));if(action==='start')setQuote(undefined)
      }
    }catch(reason){await load().catch(()=>{});setError(reason instanceof Error?reason.message:String(reason))}
    finally{guard.current=false;setBusy(false)}
  }
  const briefChanged=Boolean(view&&requirements.trim()!==view.requirements)
  return <section aria-label={t('Package quality')}>
    <h4>{t('Package quality')}</h4>
    <p>{t('Local checks verify image sizes, captions, canvas links, manifest and ZIP before Apply.')}</p>
    <button type="button" className="ui-btn quiet" disabled={busy||!view?.canCheck} onClick={()=>void run('local')}>{t('Check package locally')}</button>
    {view?.local&&<div role="status"><strong>{t(!view.local.current?'Package changed: check again':view.local.passed?'Local package checks passed':'Local package checks failed')}</strong><ul>{view.local.checks.map((check,index)=><li key={index}>{check.passed?'✓':'!'} {t(check.name)}{check.message&&' · '+check.message}</li>)}</ul></div>}
    {view?.canCheck&&!managed&&<>
      <label>{t('Quality brief')}<textarea aria-label={t('Quality brief')} value={requirements} maxLength={4000} disabled={busy||Boolean(view.pendingRequestId)} onChange={event=>{setRequirements(event.target.value);setQuote(undefined)}}/></label>
      <p>{t('Visual review sends the original and proposal to the assistant model. It is a separate paid request; findings do not change files.')}</p>
      <button type="button" className="ui-btn quiet" disabled={busy||Boolean(view.pendingRequestId)} onClick={()=>void run('quote')}>{t('Estimate visual review')}</button>
      {quote&&<div role="group" aria-label={t('Visual review price')}>
        <p>{quote.modelName} · {t('New checks: {0}; saved reports reused: {1}',{0:quote.newCalls,1:quote.reused})} · {t('Images sent: {0}',{0:quote.images})} · {t('Estimated cost: ${0}',{0:quote.estimatedCostUsd.toFixed(4)})}</p>
        <button type="button" className="ui-btn" disabled={busy||Boolean(view.pendingRequestId)} onClick={()=>void run('start')}>{t('Confirm visual review')}</button>
        <button type="button" className="ui-btn quiet" disabled={busy} onClick={()=>setQuote(undefined)}>{t('Cancel')}</button>
      </div>}
    </>}
    {view?.pendingRequestId&&<p role="status">{t('Visual check saved. Recovery uses the same provider request; an uncertain submission is never repeated.')} <button type="button" className="ui-btn quiet" disabled={busy} onClick={()=>void run('resume')}>{t('Resume visual review')}</button></p>}
    {(error||view?.pendingError)&&<p role="alert">{error||view?.pendingError}</p>}
    {briefChanged&&<p role="status">{t('Quality brief changed: request a new visual review')}</p>}
    <ul>{!briefChanged&&view?.reports.map(report=><li key={report.key||report.itemId+report.format}>
      <strong>{report.name} · {report.format}</strong> · {t(report.result?.status==='pass'?'Visual review passed':report.result?'Visual findings':report.error?'Visual report unavailable':'Not visually checked')}
      {report.result&&<><p>{report.result.summary}</p><ul>{report.result.issues.map((issue,index)=><li key={index}><p>{issue.observation}</p><p>{issue.feedback}</p>{view.canCheck&&<button type="button" className="ui-btn quiet" disabled={busy||Boolean(view.pendingRequestId)} onClick={()=>onRefine(report.itemId,issue.feedback)}>{t('Use finding as material feedback')}</button>}</li>)}</ul></>}
      {report.error&&<p role="alert">{report.error}</p>}
    </li>)}</ul>
    {view&&view.history.length>0&&<details><summary>{t('Quality history')}</summary><ol>{view.history.map(entry=><li key={entry.requestId}>{new Date(entry.at).toLocaleString()} · {entry.modelName} · {t(entry.status==='done'?'Done':entry.status==='outdated'?'Outdated':entry.status==='uncertain'?'Provider outcome uncertain':entry.status==='error'?'Failed':'In progress')} · {t('New checks: {0}; saved reports reused: {1}',{0:entry.checks,1:entry.reused})}<p><code>{entry.requestId}</code>{entry.error&&' · '+entry.error}</p></li>)}</ol></details>}
    <p>{t('Saved reports follow exact image, caption, brief and model versions. Only changed inputs need a new review.')}</p>
  </section>
}
