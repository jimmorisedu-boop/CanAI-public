import React,{useEffect,useRef,useState} from 'react'
import type {PackageCycleView} from '../../../../packages/workspace-drafts/cycle'
import {api} from '../../api'
import {useT} from '../../i18n/context'
import {newId} from '../../ui/ids'

export function AssistantPackageCycle({projectId,conversationId,messageId,onChange}:{projectId:string;conversationId:string;messageId:string;onChange?():void}){
  const t=useT(),[view,setView]=useState<PackageCycleView|null>(),[error,setError]=useState(''),[busy,setBusy]=useState(false),guard=useRef(false),status=useRef(''),request=useRef<{action:string;id:string}>()
  useEffect(()=>{let alive=true;let timer:number|undefined;const load=async()=>{try{const result=await api.workspacePackageCycle(projectId,conversationId,messageId);if(!alive)return;setView(result.cycle);if(!result.cycle||['ready','stopped'].includes(result.cycle.status))window.clearInterval(timer);setError('');const next=result.cycle?.status+':'+result.cycle?.phase+':'+result.cycle?.repairs;if(status.current&&status.current!==next)onChange?.();status.current=next}catch(reason){if(alive)setError(reason instanceof Error?reason.message:String(reason))}};void load();timer=window.setInterval(()=>void load(),1500);return()=>{alive=false;window.clearInterval(timer)}},[projectId,conversationId,messageId])
  const control=async(action:'pause'|'resume'|'stop')=>{if(guard.current)return;guard.current=true;setBusy(true);setError('');if(request.current?.action!==action)request.current={action,id:newId()};try{setView((await api.controlWorkspacePackageCycle(projectId,conversationId,messageId,action,request.current.id)).cycle);request.current=undefined;onChange?.()}catch(reason){setError(reason instanceof Error?reason.message:String(reason))}finally{guard.current=false;setBusy(false)}}
  if(!view)return null
  return <section aria-label={t('Package cycle')}>
    <h4>{t('Package cycle')} · {t(view.status==='ready'?'Ready for Apply':view.status==='paused'?'Cycle paused':view.status==='blocked'?'Cycle needs attention':view.status==='stopped'?'Cycle stopped':'Cycle running')}</h4>
    <p>{t(view.phase==='preparing'?'Preparing the private package':view.phase==='checking'?'Checking package quality':view.phase==='repairing'?'Repairing one material':'Review the package before Apply')}</p>
    <p>{t('Automatic repairs: {0} / {1}',{0:view.repairs,1:view.maxRepairs})} · {t('Agreed allowance: ${0}',{0:(view.maxCostMicros/1_000_000).toFixed(4)})} · {t('Reserved allowance: ${0}',{0:(view.reservedMicros/1_000_000).toFixed(4)})}</p>
    <p>{t('Pause saves the current request. Resume uses saved responses and file receipts. Apply stays manual.')}</p>
    {view.status==='running'&&<button type="button" className="ui-btn quiet" disabled={busy} onClick={()=>void control('pause')}>{t('Pause package cycle')}</button>}
    {['paused','blocked'].includes(view.status)&&<button type="button" className="ui-btn" disabled={busy} onClick={()=>void control('resume')}>{t('Resume package cycle')}</button>}
    {!['ready','stopped'].includes(view.status)&&<button type="button" className="ui-btn quiet" disabled={busy} onClick={()=>void control('stop')}>{t('Stop package cycle')}</button>}
    {(error||view.error)&&<p role="alert">{error||view.error}</p>}
    <details><summary>{t('Package cycle journal')}</summary><ol>{view.history.map((entry,i)=><li key={i}>{new Date(entry.at).toLocaleString()} · {t(entry.action)}<p>{t(entry.detail)}</p></li>)}</ol></details>
  </section>
}
