import React, {useMemo,useRef,useState} from 'react'
import type {ContentPackageReview} from '../../../../packages/workspace-changes/contentPackage'
import {createAgentHostClient} from './agents/agentHostClient'
import {newId} from '../../ui/ids'
import {useT} from '../../i18n/context'

export function AssistantContentPackageReview({taskId,review}:{taskId:string;review:ContentPackageReview}){
  const t=useT(),client=useMemo(()=>createAgentHostClient(),[]),requestId=useRef(newId()),[busy,setBusy]=useState(false),[error,setError]=useState('')
  const targets=review.edit?.targets
  async function decide(decision:'approved'|'rejected'){
    if(busy)return;setBusy(true);setError('')
    try{
      const task=await client.getTask(taskId),current=task.reviews.find(r=>r.reviewId===review.reviewId&&r.revision===review.revision&&r.status==='pending'&&r.stageId==='workspace-content-package')
      if(!current)throw Error(t('The image review changed. Refresh it before approving.'))
      await client.decideReview(taskId,review.reviewId,{requestId:requestId.current,expectedRevision:task.revision,reviewId:review.reviewId,revision:review.revision,decision,comment:decision==='rejected'?'Content package declined by the user.':'',answers:{}})
    }catch(reason){setError(reason instanceof Error?reason.message:String(reason))}finally{setBusy(false)}
  }
  return <section aria-label={t('Review content package')}>
    <h4>{t(targets?'Review package revisions':review.edit?'Review package revision':'Review content package')}</h4><p>{t('Local formatting · no image generation')}</p>
    <p>{t('Project folder')}: <code>{review.directory}</code> · ZIP: <code>{review.archivePath}</code></p>
    {!targets&&<p>{t('Fit mode')}: {t(review.fit==='contain'?'Full image with padding':'Centre crop')} · {review.background}</p>}
    <p>{t('Formats')}: {review.formats.map(f=>`${f.id} · ${f.width} × ${f.height}`).join(' / ')}</p>
    {review.edit&&!targets&&<p>{t('Material')}: {review.edit.materialIndex+1} · {t('Crop position')}: {t({centre:'Centre',north:'Top',south:'Bottom',east:'Right',west:'Left'}[review.edit.position])}</p>}
    <ol>{review.items.map((item,index)=><li key={item.itemId}><strong>{item.name}</strong>{item.variant&&<p>{t('Material')}: {targets![index]!.materialIndex+1} · {item.variant.format} · {t(item.variant.fit==='contain'?'Full image with padding':'Crop')} · {t('Crop position')}: {t({centre:'Centre',north:'Top',south:'Bottom',east:'Right',west:'Left'}[item.variant.position])} · {item.variant.background}</p>}<p><img src={item.sourceSrc} alt={t('Current image')} style={{maxWidth:'100%',maxHeight:120,objectFit:'contain'}}/></p><p>{item.caption}</p>{item.paths.map(p=><p key={p}><code>{p}</code></p>)}</li>)}</ol>
    <details><summary>{t('Files')} · {review.files.length}</summary>{review.files.map(p=><p key={p}><code>{p}</code></p>)}</details>
    <p>{t(review.edit?'Existing canvas objects':'New canvas copies')}: {targets?new Set(targets.flatMap(t=>[t.imageItemId,t.captionItemId])).size:review.items.length*(review.formats.length+1)}</p>
    {error&&<p role="alert">{error}</p>}
    <button className="ui-btn" disabled={busy} onClick={()=>void decide('approved')}>{t('Prepare package')}</button>
    <button className="ui-btn quiet" disabled={busy} onClick={()=>void decide('rejected')}>{t('Reject package')}</button>
  </section>
}
