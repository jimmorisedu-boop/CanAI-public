import assert from 'node:assert/strict'
import test from 'node:test'
import { assertWorkspaceJobAuthority,registerWorkspaceJobAuthority,workspaceJobRepository } from './workspaceJobAuthority.js'
import type { Job } from './jobs.js'
import type { PromptChatRepository } from './promptChatStorage.js'

test('private paid jobs require the live scope and use its own chat repository',async()=>{
  const scope='b'.repeat(64),fallback={} as PromptChatRepository,privateRepo={} as PromptChatRepository
  const job={workspaceMediaScope:scope,workspaceProjectId:'board-native'} as Job
  await assert.rejects(assertWorkspaceJobAuthority(job),/connected account/u)
  let live=true,calls=0
  const stop=registerWorkspaceJobAuthority(scope,{repository:privateRepo,assert:async current=>{calls++;assert.equal(current.workspaceProjectId,'board-native');if(!live)throw new Error('Account changed')}})
  assert.equal(await workspaceJobRepository(job,fallback),privateRepo)
  assert.equal(calls,1)
  live=false
  await assert.rejects(assertWorkspaceJobAuthority(job),/Account changed/u)
  stop()
  await assert.rejects(assertWorkspaceJobAuthority(job),/connected account/u)
  assert.equal(await workspaceJobRepository({} as Job,fallback),fallback)
})
