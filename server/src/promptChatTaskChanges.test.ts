import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { PromptChatTaskChanges } from './promptChatTaskChanges.js'
import { mountPromptChatTaskChangeRoutes } from './promptChatTaskChangeRoutes.js'
import { WorkspaceError } from './projectWorkspace.js'
import type { AgentTaskRecord } from './agents/types.js'
import type { WorkspaceTaskChangesView } from '../../packages/workspace-changes/taskContract.js'

const input = { projectId: 'project01', conversationId: 'chat01', messageId: 'reply01' }
function fixture() {
  const task = {
    taskId: 'task01', packageId: 'canai.workspace-assistant', taskType: 'workspace-chat', state: 'succeeded',
    projectRef: { source: 'local', id: input.projectId }, input: { conversationId: input.conversationId, responseMessageId: input.messageId },
    workspaceBinding: { projectId: input.projectId, root: 'C:/private-folder', bindingId: 'binding01' },
    receipts: ['write_text', 'patch_text', 'patch_text'].map((tool, index) => ({ tool: 'workspace.' + tool, operationId: 'op' + index, status: 'succeeded', result: { changeId: 'change' + index } })),
    operationIntents: Object.fromEntries(['write_text', 'patch_text', 'patch_text'].map((tool,index) => ['op' + index, { tool: 'workspace.' + tool }])),
  } as unknown as AgentTaskRecord
  const events: string[] = []; const fileCalls: string[][] = []
  const view = { status: 'applied', files: [], canUndo: true, canRedo: false, history: [] } as Omit<WorkspaceTaskChangesView, 'taskId'>
  const service = new PromptChatTaskChanges({
    repository: { findMessage: async (project,chat,message) => project === input.projectId && chat === input.conversationId && message === input.messageId
      ? { id:message,role:'assistant',agentTaskId:task.taskId,text:'',createdAt:1 } : null },
    journal: {
      get: async () => structuredClone(task), withTaskLock: async <T>(_id: string,run: () => Promise<T>) => run(),
      mutate: async (_id: string,update: (entry: AgentTaskRecord) => unknown,event?: {type: string}) => { await update(task); if (event) events.push(event.type); return structuredClone(task) },
    } as never,
    files: {
      reviewChanges: async (_project: string,operations: string[]) => { fileCalls.push(operations); return structuredClone(view) },
      revertChanges: async (_project: string,operations: string[],action: 'undo' | 'redo') => { fileCalls.push(operations); return { ...structuredClone(view), status: action === 'undo' ? 'undone' : 'applied' } },
    },
  })
  return { task,service,events,fileCalls }
}

test('task changes derive write and patch membership from Host receipts only', async () => {
  const value = fixture()
  value.task.receipts.push({ operationId: 'forged',tool:'workspace.patch_text',status:'succeeded',result:{changeId:'private'},argumentsHash:'',createdAt:1,receiptId:'r' })
  await value.service.review(input)
  assert.deepEqual(value.fileCalls, [['op0','op1','op2']])
  for (const location of [{ ...input,projectId:'other' },{ ...input,conversationId:'other' },{ ...input,messageId:'other' }]) await assert.rejects(value.service.revert(location,'undo','undo01'),WorkspaceError)
  assert.equal(value.fileCalls.length,1)
})

test('active, Cloud, installed and wrongly bound tasks cannot grant group undo access', async () => {
  for(const mutate of [
    (task:AgentTaskRecord)=>{task.state='paused'}, (task:AgentTaskRecord)=>{task.projectRef.source='cloud'},
    (task:AgentTaskRecord)=>{task.installationId='installed'}, (task:AgentTaskRecord)=>{task.workspaceBinding!.projectId='other'},
    (task:AgentTaskRecord)=>{task.input.responseMessageId='other'},
  ]) {
    const value=fixture();mutate(value.task)
    await assert.rejects(value.service.revert(input,'undo','undo01'),WorkspaceError)
    assert.equal(value.fileCalls.length,0)
  }
})

test('task request IDs pin action and exact operation set; logs contain metadata only', async () => {
  const value=fixture()
  await value.service.revert(input,'undo','request01')
  await value.service.revert(input,'undo','request01')
  assert.deepEqual(value.events,['workspace.task_changes.requested','workspace.task_changes.undone'])
  await assert.rejects(value.service.revert(input,'redo','request01'),/another task change/u)
  value.task.receipts.pop()
  await assert.rejects(value.service.revert(input,'undo','request01'),/another task change/u)
  assert.doesNotMatch(JSON.stringify(value.events),/private-folder/u)
})

test('group HTTP routes reject tablet and malformed actions without file effects',async t=>{
  for(const tablet of [true,false]) {
    const app=express();app.use(express.json());app.use((_req,res,next)=>{res.locals.remoteTablet=tablet;next()})
    const router=express.Router();let calls=0
    mountPromptChatTaskChangeRoutes(router,{
      changes:{review:async()=>{calls++;return {} as WorkspaceTaskChangesView},revert:async()=>{calls++;return {} as WorkspaceTaskChangesView}},
      requireProject:async()=>input.projectId,sendError:(res,error)=>res.status(500).json({error:String(error)}),
    });app.use('/api',router)
    const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve))
    t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())))
    const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/prompt-chats/chat01/messages/reply01/task-changes`
    const read=await fetch(base);assert.equal(read.status,tablet?403:200);assert.equal(read.headers.get('cache-control'),'no-store')
    const bad=await fetch(base+'/delete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestId:'r'})});assert.equal(bad.status,tablet?403:400)
    assert.equal(calls,tablet?0:1)
  }
})
