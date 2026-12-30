import React, {useRef,useState} from 'react'
import type {WorkspaceImageSeriesReview} from '../../../../packages/workspace-changes/image'
import {decideWorkspaceReview,type WorkspaceReviewLocation} from './assistantWorkspaceReview'
import {useT} from '../../i18n/context'
import {newId} from '../../ui/ids'

export function AssistantImageSeriesReview({taskId,review,...location}:{taskId:string;review:WorkspaceImageSeriesReview}&WorkspaceReviewLocation){
  const t=useT(),requestId=useRef(newId()),[busy,setBusy]=useState(false),[error,setError]=useState('')
  async function decide(decision:'approved'|'rejected'){
    if(busy)return
    setBusy(true);setError('')
    try{
      await decideWorkspaceReview(location,'imageSeriesReview',review,requestId.current,decision,decision==='rejected'?t('Image preview declined in chat.'):'')
    }catch(reason){setError(reason instanceof Error?reason.message:t('Could not approve the image preview'))}finally{setBusy(false)}
  }
  return <section aria-label={t(review.materialRevision?'Review material revision':'Review image series')}>
    <h4>{t(review.materialRevision?'Review material revision':'Review image series')}</h4>
    <p>{t('Images: {0} · Total preview price: ${1}',{0:review.items.length,1:(review.estimateMicros/1_000_000).toFixed(3)})}</p>
    <p>{t(review.materialRevision?'Only this image, its caption and linked files will change. Other series materials stay untouched. Compare the current version and the new preview before Apply.':'Approve the complete plan before any image generation. Originals stay unchanged until Apply. Saved previews resume without another payment.')}</p>
    <ol>{review.items.map(item=><li key={item.itemId}><strong>{item.path}</strong><p>{item.modelName} · ${(item.estimateMicros/1_000_000).toFixed(3)}</p><img src={item.sourceSrc} alt={t('Current image')} style={{maxWidth:'100%',maxHeight:120,objectFit:'contain'}}/><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item.prompt}</pre>{item.caption&&<p><code>{item.caption.path}</code> · {item.caption.text}</p>}</li>)}</ol>
    {error&&<p role="alert">{error}</p>}
    <button type="button" className="ui-btn" disabled={busy} onClick={()=>void decide('approved')}>{t(review.materialRevision?'Generate revision preview · ${0}':'Generate series previews · ${0}',{0:(review.estimateMicros/1_000_000).toFixed(3)})}</button>
    <button type="button" className="ui-btn quiet" disabled={busy} onClick={()=>void decide('rejected')}>{t(review.materialRevision?'Reject revision':'Reject series')}</button>
  </section>
}
