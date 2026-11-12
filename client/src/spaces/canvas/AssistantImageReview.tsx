import React, { useMemo, useRef, useState } from 'react'
import type { WorkspaceImageReview } from '../../../../packages/workspace-changes/image'
import { createAgentHostClient } from './agents/agentHostClient'
import { useT } from '../../i18n/context'
import { newId } from '../../ui/ids'

export function AssistantImageReview({ taskId, review }: { taskId: string; review: WorkspaceImageReview }) {
  const t=useT(), client=useMemo(()=>createAgentHostClient(),[]), requestId=useRef(newId())
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  async function decide(decision:'approved'|'rejected') {
    if(busy)return
    setBusy(true);setError('')
    try {
      const task=await client.getTask(taskId),current=task.reviews.find(row=>row.reviewId===review.reviewId&&row.revision===review.revision&&row.status==='pending')
      if(!current||current.generationSpec?.prompt!==review.prompt||current.generationSpec.estimateMicros!==review.estimateMicros)throw Error(t('The image review changed. Refresh it before approving.'))
      await client.decideReview(taskId,review.reviewId,{requestId:requestId.current,expectedRevision:task.revision,reviewId:review.reviewId,revision:review.revision,decision,comment:decision==='rejected'?t('Image preview declined in chat.'):'',answers:{},consent:decision==='approved'})
    }catch(reason){setError(reason instanceof Error?reason.message:t('Could not approve the image preview'))}
    finally{setBusy(false)}
  }
  return <section aria-label={t('Review image edit')}>
    <h4>{t('Review image edit')}</h4>
    <p>{review.modelName} · ${(review.estimateMicros/1_000_000).toFixed(3)} · <code>{review.path}</code></p>
    <p>{t('One paid image preview. The original card and file stay unchanged until Apply.')}</p>
    <img src={review.sourceSrc} alt={t('Current image')} style={{maxWidth:'100%',maxHeight:180,objectFit:'contain'}} />
    <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{review.prompt}</pre>
    {error&&<p role="alert">{error}</p>}
    <button className="ui-btn" disabled={busy} onClick={()=>void decide('approved')}>{t('Generate preview · ${0}',{0:(review.estimateMicros/1_000_000).toFixed(3)})}</button>
    <button className="ui-btn quiet" disabled={busy} onClick={()=>void decide('rejected')}>{t('Reject preview')}</button>
  </section>
}
