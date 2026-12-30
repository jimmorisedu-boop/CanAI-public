import React,{useEffect,useRef,useState} from 'react'
import type {WorkspaceDraftView} from '../../../../packages/workspace-drafts/contract'
import {useT} from '../../i18n/context'
import {promptChatStore} from './promptChatStore'
import {getActiveCanvasStore} from './activeCanvasStore'
import {AssistantImageComparison} from './AssistantImageComparison'

export function AssistantPackageRefinement({projectId,conversationId,view,busy,onVersion,onComplete,feedbackSuggestion}:{projectId:string;conversationId:string;view:WorkspaceDraftView;busy:boolean;onVersion(id:string):void;onComplete?():void;feedbackSuggestion?:{itemId:string;text:string;token:string}}){
  const t=useT(),[itemId,setItemId]=useState(''),[feedback,setFeedback]=useState(''),[sending,setSending]=useState(false),[error,setError]=useState(''),guard=useRef(false),selection=view.packageSelection
  const feedbackField=useRef<HTMLTextAreaElement>(null)
  useEffect(()=>{if(feedbackSuggestion){setItemId(feedbackSuggestion.itemId);setFeedback(feedbackSuggestion.text);setError('');requestAnimationFrame(()=>feedbackField.current?.focus())}},[feedbackSuggestion?.token])
  if(!selection)return null
  const material=selection.materials.find(m=>m.itemId===itemId),enabled=selection.canSelect&&!busy&&!sending
  const fromCanvas=()=>{
    const selected=getActiveCanvasStore()?.getSelectedItems()??[],groups=selection.materials.filter(g=>selected.some(i=>i.id===g.itemId||g.paths.includes((i.workspaceImageFile??i.workspaceTextFile)?.path??'')))
    if(groups.length!==1){setError(t('Select one draft material on the canvas.'));return}
    setItemId(groups[0]!.itemId);setError('')
  }
  const send=async()=>{
    if(!material||!feedback.trim()||!enabled||guard.current)return
    guard.current=true;setSending(true);setError('')
    try{
      await promptChatStore.sendToConversation(projectId,conversationId,feedback.trim(),[],undefined,undefined,true,{taskId:view.taskId,itemId:material.itemId,revision:selection.revision})
      setFeedback('');onComplete?.()
    }catch(reason){setError(reason instanceof Error?reason.message:String(reason))}
    finally{guard.current=false;setSending(false)}
  }
  return <section aria-label={t('Draft material versions')}>
    {selection.canSelect&&<>
      <h4>{t('Refine one draft material')}</h4>
      <p>{t('Describe changes to its current proposal. Review the new request price before sending; other materials stay saved.')}</p>
      <button type="button" className="ui-btn quiet" disabled={!enabled} onClick={fromCanvas}>{t('Use canvas material selection')}</button>
      <div role="group" aria-label={t('Material to refine')}>{selection.materials.map(m=><button type="button" key={m.itemId} className="ui-btn quiet" aria-pressed={m.itemId===itemId} disabled={!enabled} onClick={()=>{setItemId(m.itemId);setError('')}}>{t('Refine material · {0}',{0:m.name})}</button>)}</div>
      {material&&<form onSubmit={event=>{event.preventDefault();void send()}}>
        <label>{t('Material feedback')}<textarea ref={feedbackField} aria-label={t('Material feedback')} value={feedback} maxLength={12000} disabled={!enabled} onChange={event=>setFeedback(event.target.value)} /></label>
        <button className="ui-btn" disabled={!enabled||!feedback.trim()} type="submit">{t(sending?'Working…':'Send material feedback')}</button>
      </form>}
    </>}
    {error&&<p role="alert">{error}</p>}
    {selection.materials.map(m=>{const versions=selection.versions?.filter(v=>v.itemId===m.itemId)??[];return versions.length>1&&<section key={m.itemId} aria-label={t('Saved versions · {0}',{0:m.name})}>
      <h4>{m.name} · {t('Saved material versions')}</h4>
      {versions.map(v=><details key={v.id}>
        <summary>{t('Version {0}',{0:v.number})}{v.chosen?' · '+t('Selected version'):''}</summary>
        {v.canvas.map(row=><div key={row.itemId}>{row.snapshot.kind==='image'?<AssistantImageComparison before={view.canvas.find(c=>c.itemId===row.itemId)?.before} after={row.snapshot}/>:<p>{String(row.snapshot.text??'')}</p>}</div>)}
        <button type="button" className="ui-btn quiet" disabled={!enabled||v.chosen} onClick={()=>onVersion(v.id)}>{t('Use version {0} · {1}',{0:v.number,1:m.name})}</button>
      </details>)}
    </section>})}
  </section>
}

export function AssistantRefinementComparison({view}:{view:WorkspaceDraftView}){
  const t=useT()
  if(!view.refinement)return null
  return <section aria-label={t('Previous proposal and revision')}>
    <h4>{t('Previous proposal and revision')}</h4>
    {view.canvas.map(row=>{const previous=view.refinement!.previous.find(p=>p.itemId===row.itemId)?.snapshot;return <div key={row.itemId}>{row.kind==='image'?<AssistantImageComparison before={previous} after={row.snapshot}/>:<><p>{t('Previous proposal')}: {String(previous?.text??'')}</p><p>{t('Revision')}: {String(row.snapshot.text??'')}</p></>}</div>})}
  </section>
}
