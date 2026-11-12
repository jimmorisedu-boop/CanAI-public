import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DraftDetails } from './AssistantTaskDraftDetails'
import { AssistantCanvasChanges } from './AssistantCanvasChanges'
import { AssistantImageComparison } from './AssistantImageComparison'
import { AssistantImageReview } from './AssistantImageReview'
import { AssistantImageSeriesReview } from './AssistantImageSeriesReview'
import { runDraftOnBoard } from './AssistantTaskDraft'
import { registerTaskChangeBoard } from './taskChangeBoardBridge'
import type { WorkspaceDraftView } from '../../../../packages/workspace-drafts/contract'

const view: WorkspaceDraftView = { taskId: 'task01', status: 'conflict', mode: 'copy', createdAt: 1, files: [{ path: 'a.txt', kind: 'modified', beforeChecksum: 'a', afterChecksum: 'b', beforeBytes: 1, afterBytes: 1, diff: { lines: [{ kind: 'added', text: '<unsafe html>', newLine: 1 }], truncated: false }, conflict: 'Manual edit' }], canvas: [{ itemId: 'result', name: 'Report', kind: 'text', snapshot: { text: 'Proposed canvas text' } }], canApply: false, canDiscard: true, requiredChecks: [], checksCurrent: true, history: [] }
test('linked text review shows exact original/proposed text and file safely in draft and history', () => {
  const before = { text: 'Original <card>' }, after = { kind: 'text', text: 'Revised <content>', w: 300, h: 150, x: 10, y: 20 }
  const draft = renderToStaticMarkup(<DraftDetails view={{ ...view, canvas: [{ itemId: 'same-card', name: 'Brief', kind: 'text', before, snapshot: after, linkedPath: 'brief.md' }] }} busy={false} onKeep={() => {}} />)
  const history = renderToStaticMarkup(<AssistantCanvasChanges changes={[{ itemId: 'same-card', name: 'Brief', kind: 'text', before, after, linkedPath: 'brief.md', status: 'applied' }]} />)
  for (const html of [draft, history]) {
    for (const content of ['Modified', 'Linked file', 'brief.md', 'Before', 'After', 'Original &lt;card&gt;', 'Revised &lt;content&gt;']) assert.ok(html.includes(content), content)
    assert.doesNotMatch(html, /<card>|<content>/u)
  }
})

test('image review discloses model, exact price, prompt and file before the Generate preview action',()=>{
  const html=renderToStaticMarkup(<AssistantImageReview taskId="image-task" review={{reviewId:'review',revision:1,modelName:'Nano Banana 2',path:'hero.png',prompt:'Lighten <background>',estimateMicros:80000,sourceSrc:'/media/original.png'}} />)
  for(const value of ['Nano Banana 2','$0.080','hero.png','Lighten &lt;background&gt;','Generate preview','Reject preview','original card and file stay unchanged'])assert.ok(html.includes(value),value)
  assert.doesNotMatch(html,/<background>/u)
})
test('image comparisons show both native media versions and reject external image URLs',()=>{
  const html=renderToStaticMarkup(<AssistantImageComparison before={{src:'/media/original.png'}} after={{src:'/media/proposal.png'}} />)
  for(const value of ['Before','After','/media/original.png','/media/proposal.png','Original image','Proposed image'])assert.ok(html.includes(value),value)
  const unsafe=renderToStaticMarkup(<AssistantImageComparison before={{src:'https://external.invalid/image.png'}} after={{src:'data:image/png;base64,invalid'}} />)
  assert.doesNotMatch(unsafe,/<img/u)
})

test('series approval discloses every prompt, caption and the combined price before generation',()=>{
  const html=renderToStaticMarkup(<AssistantImageSeriesReview taskId="series-task" review={{reviewId:'series-review',revision:1,estimateMicros:240000,items:[0,1,2].map(index=>({itemId:'image-'+index,modelName:'Pinned image model',path:'hero-'+index+'.png',prompt:'Edit <subject> '+index,estimateMicros:80000,sourceSrc:'/media/source-'+index+'.png',caption:{itemId:'caption-'+index,path:'caption-'+index+'.txt',text:'Caption <text> '+index}}))}} />)
  for(const value of ['$0.240','hero-0.png','hero-1.png','hero-2.png','caption-2.txt','Edit &lt;subject&gt; 2','Caption &lt;text&gt; 2','Generate series previews','Reject series'])assert.ok(html.includes(value),value)
  assert.doesNotMatch(html,/<subject>|<text>/u)
})

test('material revision approval shows one source, its new caption and one-preview action',()=>{
  const html=renderToStaticMarkup(<AssistantImageSeriesReview taskId="revision-task" review={{materialRevision:true,reviewId:'revision-review',revision:1,estimateMicros:80000,items:[{itemId:'image-2',modelName:'Pinned model',path:'image-2.png',prompt:'Change only the table',estimateMicros:80000,sourceSrc:'/media/current-second.png',caption:{itemId:'caption-2',path:'caption-2.md',text:'New short caption'}}]}} />)
  for(const value of ['Review material revision','Generate revision preview','Reject revision','image-2.png','caption-2.md','New short caption','$0.080','Other series materials stay untouched'])assert.ok(html.includes(value),value)
  assert.doesNotMatch(html,/Generate series previews|image-1.png|image-3.png/u)
})
test('draft review presents pending file and canvas content safely and removes Keep during partial apply', () => {
  const html = renderToStaticMarkup(<DraftDetails view={view} busy={false} onKeep={() => {}} />)
  assert.match(html, /Keep my version/u); assert.match(html, /a.txt/u); assert.match(html, /Proposed canvas text/u); assert.match(html, /&lt;unsafe html&gt;/u)
  const pending = renderToStaticMarkup(<DraftDetails view={{ ...view, pendingRequestId: 'apply-1' }} busy={false} onKeep={() => {}} />)
  assert.doesNotMatch(pending, /Keep my version/u)
})
test('apply and saved recovery go through the board revision and reconciliation gate', async () => {
  const board = { snapshot: { items: [{ id: 'result' }] }, revision: 9 }
  let reconciled: unknown
  const unregister = registerTaskChangeBoard('local:p1', async run => { const result = await run(8); reconciled = result.changes.board; return result })
  try {
    const result = await runDraftOnBoard('p1', async revision => { assert.equal(revision, 8); return { draft: { ...view, status: 'applied', board } } })
    assert.deepEqual(reconciled, board); assert.equal(result.status, 'applied')
    await assert.rejects(runDraftOnBoard('p2', async () => ({ draft: view })), /loading/u)
  } finally { unregister() }
})
