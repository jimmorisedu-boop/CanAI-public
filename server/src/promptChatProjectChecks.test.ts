import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { PromptChatProjectChecks, mountPromptChatProjectCheckRoutes } from './promptChatProjectChecks.js'
import { WorkspaceError } from './projectWorkspace.js'
import type { AgentTaskRecord } from './agents/types.js'

const location={projectId:'project01',conversationId:'chat01',messageId:'reply01'}
function fixture(){
  const task={taskId:'task01',packageId:'canai.workspace-assistant',taskType:'workspace-chat',projectRef:{source:'local',id:'project01'},
    input:{conversationId:'chat01',responseMessageId:'reply01',checksEnabled:true},workspaceBinding:{projectId:'project01',root:'C:/private',bindingId:'binding01',checksEnabled:true},
  } as unknown as AgentTaskRecord
  let reads=0
  const service=new PromptChatProjectChecks({
    repository:{findMessage:async(project,chat,message)=>project==='project01'&&chat==='chat01'&&message==='reply01'?{id:message,role:'assistant',text:'',createdAt:1,agentTaskId:task.taskId}:null},
    journal:{get:async()=>structuredClone(task)},checks:{listRuns:async()=>{reads++;return []}},
  })
  return {task,service,reads:()=>reads}
}
test('project check output requires the exact message and an admitted local built-in task',async()=>{
  const value=fixture();assert.deepEqual(await value.service.list(location),[])
  for(const input of [{...location,projectId:'other'},{...location,conversationId:'other'},{...location,messageId:'other'}])await assert.rejects(value.service.list(input),WorkspaceError)
  assert.equal(value.reads(),1)
  for(const change of [
    (task:AgentTaskRecord)=>{task.installationId='installed'},(task:AgentTaskRecord)=>{task.projectRef.source='cloud'},
    (task:AgentTaskRecord)=>{delete task.workspaceBinding!.checksEnabled},(task:AgentTaskRecord)=>{delete task.input.checksEnabled},(task:AgentTaskRecord)=>{task.input.responseMessageId='other'},
    (task:AgentTaskRecord)=>{task.workspaceBinding!.projectId='other'},
  ]){const current=fixture();change(current.task);await assert.rejects(current.service.list(location),WorkspaceError);assert.equal(current.reads(),0)}
})
test('project check HTTP log is read-only, uncached and rejects the tablet surface',async t=>{
  for(const tablet of [true,false]){
    const app=express();let calls=0
    app.use((_req,res,next)=>{res.locals.remoteTablet=tablet;next()})
    const router=express.Router();mountPromptChatProjectCheckRoutes(router,{checks:{list:async()=>{calls++;return []}},requireProject:async()=>location.projectId,sendError:(res,error)=>res.status(500).json({error:String(error)})})
    app.use('/api',router);const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve))
    t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())))
    const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/prompt-chats/chat01/messages/reply01/project-checks`
    const response=await fetch(url);assert.equal(response.status,tablet?403:200);assert.equal(response.headers.get('cache-control'),'no-store')
    assert.equal((await fetch(url,{method:'POST'})).status,404);assert.equal(calls,tablet?0:1)
  }
})
