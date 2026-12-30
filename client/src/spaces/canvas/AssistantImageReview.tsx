import React, {  useRef, useState } from 'react'
import type { WorkspaceImageReview } from '../../../../packages/workspace-changes/image'
import {decideWorkspaceReview,type WorkspaceReviewLocation} from './assistantWorkspaceReview'
import { useT } from '../../i18n/context'
import { newId } from '../../ui/ids'

export function AssistantImageReview({ taskId, review,...location }: { taskId: string; review: WorkspaceImageReview }&WorkspaceReviewLocation) {
  const t=useT(), requestId=useRef(newId())
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  async function decide(decision:'approved'|'rejected') {
    if(busy)return
    setBusy(true);setError('')
    try {
      await decideWorkspaceReview(location,'imageReview',review,requestId.current,decision,decision==='rejected'?t('Image preview declined in chat.'):'')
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
    <button type="button" className="ui-btn" disabled={busy} onClick={()=>void decide('approved')}>{t('Generate preview · ${0}',{0:(review.estimateMicros/1_000_000).toFixed(3)})}</button>
    <button type="button" className="ui-btn quiet" disabled={busy} onClick={()=>void decide('rejected')}>{t('Reject preview')}</button>
  </section>
}
