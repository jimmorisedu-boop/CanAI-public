import {api} from '../../api'
import type {WorkspaceChatTaskView} from '../../../../packages/workspace-tasks/contract'

export interface WorkspaceReviewLocation {projectId?:string;conversationId?:string;messageId?:string}
type ReviewKey='imageReview'|'imageSeriesReview'|'contentPackageReview'
/** Approve only the proposal the user saw, through its authorized chat scope. */
export async function decideWorkspaceReview(location:WorkspaceReviewLocation,key:ReviewKey,shown:NonNullable<WorkspaceChatTaskView[ReviewKey]>,requestId:string,decision:'approved'|'rejected',comment:string) {
  const {projectId,conversationId,messageId}=location
  if(!projectId||!conversationId||!messageId)throw Error('The review chat is unavailable. Reopen the project chat.')
  const {task}=await api.workspaceTask(projectId,conversationId,messageId)
  if(!Number.isSafeInteger(task.revision)||JSON.stringify(task[key])!==JSON.stringify(shown))throw Error('The image review changed. Refresh it before approving.')
  return api.decideWorkspaceTaskReview(projectId,conversationId,messageId,shown.reviewId,{requestId,expectedRevision:task.revision!,revision:shown.revision,decision,comment,answers:{}})
}
