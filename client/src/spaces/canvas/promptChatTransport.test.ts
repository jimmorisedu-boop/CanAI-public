import assert from 'node:assert/strict'
import test from 'node:test'
import { createPromptChatTransport } from './promptChatTransport.js'

test('prompt chat transport различает local/cloud даже при одинаковом id', async () => {
  const calls: string[] = []
  const adapter = (name: string) => new Proxy({}, {
    get: (_target, method: string) => async (projectId: string) => {
      calls.push(`${name}:${method}:${projectId}`)
      return { index: { version: 2, revision: 0, activeConversationId: null, conversations: [], hasTrash: false } }
    },
  })
  const transport = createPromptChatTransport(adapter('local') as never, adapter('cloud') as never)
  await transport.listPromptChats('local:same')
  await transport.listPromptChats('cloud:same')
  await transport.listPromptChats('legacy-id')
  assert.deepEqual(calls, [
    'local:listPromptChats:same',
    'cloud:listPromptChats:same',
    'local:listPromptChats:legacy-id',
  ])
})

test('cloud transport можно заменить после создания store для прямого tablet-сеанса', async () => {
  const calls: string[] = []
  const adapter = (name: string) => new Proxy({}, {
    get: () => async (projectId: string) => {
      calls.push(`${name}:${projectId}`)
      return { index: { version: 2, revision: 0, activeConversationId: null, conversations: [], hasTrash: false } }
    },
  })
  let cloud = adapter('desktop') as never
  const transport = createPromptChatTransport(adapter('local') as never, () => cloud)
  await transport.listPromptChats('cloud:same')
  cloud = adapter('tablet') as never
  await transport.listPromptChats('cloud:same')
  assert.deepEqual(calls, ['desktop:same', 'tablet:same'])
})

test('local file-task estimate keeps its flag and never falls through to a Cloud transport', async () => {
  const calls: unknown[][] = []
  const local = { estimatePromptChatMessage: async (...args: unknown[]) => { calls.push(args); return {} } }
  const cloud = { estimatePromptChatMessage: async () => { throw new Error('unexpected Cloud fallback') } }
  const transport = createPromptChatTransport(local as never, cloud as never)
  await transport.estimatePromptChatMessage('local:p1', 'c1', 'Save a summary', [], true, false, false, undefined, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'p1')
  assert.equal(calls[0][8], true)
  assert.equal(calls[0][5], false)
})

test('material refinement pins the same draft, material and revision in estimate and send',async()=>{
  const calls:Array<{method:string;args:unknown[]}>=[],adapter=new Proxy({},{get:(_target,method:string)=>async(...args:unknown[])=>{calls.push({method,args});return {}}})
  const transport=createPromptChatTransport(adapter as never,{} as never),ref={taskId:'agent-task-parent',itemId:'material-2',revision:7}
  await transport.estimatePromptChatMessage('local:p1','c1','Crop to the right',[],true,false,false,undefined,true,ref)
  await transport.sendPromptChatMessage('local:p1','c1',{requestId:'feedback-1',text:'Crop to the right',attachments:[],workspaceAgent:true,packageRefinement:ref})
  assert.equal(calls[0]!.method,'estimatePromptChatMessage');assert.deepEqual(calls[0]!.args[9],ref)
  assert.equal(calls[1]!.method,'sendPromptChatMessage');assert.deepEqual((calls[1]!.args[2] as {packageRefinement:unknown}).packageRefinement,ref)
})
