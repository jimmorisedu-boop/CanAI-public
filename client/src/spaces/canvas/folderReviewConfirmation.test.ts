import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantCostConfirmation, workspaceContinuationConfirmation } from './folderReviewConfirmation'
import type { PromptChatEstimate } from './promptChatTypes'
import type { WorkspaceBudgetQuote } from '../../../../packages/workspace-tasks/contract.js'

test('package cycle quote discloses total allowance, visual image transfer, repair count and manual Apply',()=>{
  const request=assistantCostConfirmation({costUsd:1.2,workspaceAgent:{supported:true,maxCalls:8,estimatedCostUsd:1.2,quoteId:'cycle',packageCycle:{modelName:'Vision model',maxRepairs:1,maxVisualCalls:3,maxCostMicros:1200000}}} as PromptChatEstimate)
  assert.ok(request.rows?.some(row=>row[0]==='Maximum visual checks'&&row[1]==='3'))
  assert.ok(request.rows?.some(row=>row[0]==='Maximum automatic repairs'&&row[1]==='1'))
  assert.ok(request.rows?.some(row=>row[0]==='Total task cost cap'&&row[1]==='$1.2000'))
  assert.match(request.detail??'',/Each new visual check sends two images/u);assert.match(request.detail??'',/manual Apply/u)
})

test('project check admission discloses script execution, permissions, output transfer and run cap',()=>{
  const request=assistantCostConfirmation({costUsd:.253,workspaceAgent:{supported:true,maxCalls:8,estimatedCostUsd:.253,quoteId:'quote',checksEnabled:true,maxCheckRuns:6}} as PromptChatEstimate)
  assert.match(request.detail??'',/with your user permissions/u)
  assert.match(request.detail??'',/bounded check output/u)
  assert.match(request.detail??'',/No dependency installation/u)
  assert.deepEqual(request.rows,[['Maximum model calls','8'],['Maximum project checks','6']])
})

test('linked image task quote separates its one preview cost and requires exact prompt approval before spending',()=>{
  const request=assistantCostConfirmation({costUsd:.4,workspaceAgent:{supported:true,maxCalls:24,estimatedCostUsd:.4,quoteId:'image-quote',draftEnabled:true,pathOperations:true,imageEdit:{version:1,itemId:'hero',modelId:'nano-banana-edit',modelName:'Nano Banana 2',catalogRevision:1,params:{},estimateMicros:80000}}} as PromptChatEstimate)
  assert.ok(request.rows?.some(row=>row[0]==='Maximum paid image previews'&&row[1]==='1'))
  assert.ok(request.rows?.some(row=>row[0]==='Image preview cost'&&row[1]==='$0.080'))
  assert.match(request.detail??'',/exact prompt and price/u)
  assert.match(request.detail??'',/only after approval/u)
})

test('series admission shows the full paid image count and combined preview price',()=>{
  const request=assistantCostConfirmation({costUsd:.7,workspaceAgent:{supported:true,maxCalls:24,estimatedCostUsd:.7,quoteId:'series-quote',draftEnabled:true,imageSeries:{version:1,estimateMicros:240000,items:[0,1,2].map(index=>({version:1,itemId:'image-'+index,modelId:'edit',modelName:'Pinned model',catalogRevision:1,params:{},estimateMicros:80000}))}}} as PromptChatEstimate)
  assert.ok(request.rows?.some(row=>row[0]==='Maximum paid image previews'&&row[1]==='3'))
  assert.ok(request.rows?.some(row=>row[0]==='Total series preview price'&&row[1]==='$0.240'))
  assert.match(request.detail??'',/every prompt and the total price before generation/u)
  assert.match(request.detail??'',/only after approval/u)
})

test('one-material follow-up admission names only its image and caption and caps one new preview',()=>{
  const request=assistantCostConfirmation({costUsd:.4,workspaceAgent:{supported:true,maxCalls:24,estimatedCostUsd:.4,quoteId:'revision',draftEnabled:true,imageSeries:{version:1,estimateMicros:80000,materialRevision:{sourceTaskId:'series-task',itemId:'image-2',path:'image-2.png',caption:{itemId:'caption-2',path:'caption-2.md'}},items:[{version:1,itemId:'image-2',modelId:'edit',modelName:'Pinned model',catalogRevision:1,params:{},estimateMicros:80000}]}}} as PromptChatEstimate)
  for(const row of [['Material to revise','image-2.png'],['Linked caption','caption-2.md'],['Maximum paid image previews','1']])assert.ok(request.rows?.some(value=>value[0]===row[0]&&value[1]===row[1]))
  assert.match(request.detail??'',/Other materials stay unchanged/u)
  assert.match(request.detail??'',/one new preview price/u)
})

test('continuation quote separates the added allowance from the total task cap',()=>{
  const quote:WorkspaceBudgetQuote={quoteId:'quote-2',taskId:'task-1',additionalCalls:8,estimatedCostUsd:.253,maxCalls:32,maxCostMicros:1_012_000,issuedAt:1,expiresAt:100}
  const request=workspaceContinuationConfirmation(quote)
  assert.match(request.title,/0\.253/u)
  assert.deepEqual(request.rows,[['Additional model calls','8'],['Total model call limit','32'],['Total task cost cap','$1.012']])
  assert.match(request.detail??'',/same paused task/u)
  assert.throws(()=>workspaceContinuationConfirmation({...quote,estimatedCostUsd:null}),/Could not estimate/u)
  assert.throws(()=>workspaceContinuationConfirmation({...quote,maxCostMicros:NaN}),/Could not estimate/u)
})
test('ordinary file quotes do not silently admit execution of project scripts',()=>{
  const request=assistantCostConfirmation({costUsd:.127,workspaceAgent:{supported:true,maxCalls:4,estimatedCostUsd:.127,quoteId:'quote'}} as PromptChatEstimate)
  assert.doesNotMatch(request.detail??'',/user permissions/u)
  assert.deepEqual(request.rows,[['Maximum model calls','4']])
})

test('folder image quote names selected paths and discloses visual transfer',()=>{
  const request=assistantCostConfirmation({costUsd:.2,workspaceAgent:{supported:true,maxCalls:4,estimatedCostUsd:.2,quoteId:'folder-image',folderImageSelection:'sole',folderImages:[{path:'refs/logo.jpg',name:'logo.jpg',bytes:82000,mime:'image/jpeg'}]}} as PromptChatEstimate)
  assert.ok(request.rows?.some(row=>row[0]==='Folder image references'&&row[1]==='1: refs/logo.jpg'))
  assert.match(request.detail??'',/listed folder image files are sent/u)
  assert.match(request.detail??'',/separate approved media action/u)
})

test('ambiguous folder image quote keeps transfer pending',()=>{
  const request=assistantCostConfirmation({costUsd:.2,workspaceAgent:{supported:true,maxCalls:4,estimatedCostUsd:.2,quoteId:'folder-image-ambiguous',folderImageSelection:'ambiguous',folderImageCandidates:[{path:'refs/a.jpg',name:'a.jpg',bytes:82000,mime:'image/jpeg'},{path:'refs/b.png',name:'b.png',bytes:90000,mime:'image/png'}]}} as PromptChatEstimate)
  assert.ok(request.rows?.some(row=>row[0]==='Folder image candidates'&&row[1]==='2'))
  assert.match(request.detail??'',/No folder image is sent yet/u)
})

test('path-task quote explains private move/delete proposals and review before Apply', () => {
  const request = assistantCostConfirmation({ costUsd: .2, workspaceAgent: { supported: true, maxCalls: 24, estimatedCostUsd: .2, quoteId: 'paths', pathOperations: true, draftEnabled: true } } as PromptChatEstimate)
  assert.match(request.detail ?? '', /renaming, moving and deleting/u)
  assert.match(request.detail ?? '', /Originals stay unchanged until then/u)
  assert.match(request.detail ?? '', /saved versions support task Undo/u)
})
