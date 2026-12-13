import type { Job } from './jobs.js'
import type { PromptChatRepository } from './promptChatStorage.js'

interface Authority { repository:PromptChatRepository; assert(job:Job):Promise<void> }
const scopes=new Map<string,Authority>()
export function registerWorkspaceJobAuthority(scope:string,authority:Authority){
  if(!/^[a-f0-9]{64}$/u.test(scope))throw new Error('Invalid workspace job authority')
  scopes.set(scope,authority)
  return ()=>{if(scopes.get(scope)===authority)scopes.delete(scope)}
}
export async function assertWorkspaceJobAuthority(job:Job){
  if(!job.workspaceMediaScope)return
  const authority=scopes.get(job.workspaceMediaScope)
  if(!authority)throw new Error('Return to the connected account on this computer to continue the saved request')
  await authority.assert(job)
}
export async function workspaceJobRepository(job:Job,fallback:PromptChatRepository):Promise<PromptChatRepository>{
  if(!job.workspaceMediaScope)return fallback
  await assertWorkspaceJobAuthority(job)
  return scopes.get(job.workspaceMediaScope)!.repository
}
