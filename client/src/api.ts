import { workspaceApi } from './apiWorkspace'
import { projectsApi } from './apiProjects'
import { generationApi } from './apiGeneration'
import { mediaApi } from './apiMedia'
import { editionApiMethods } from './apiEditionAdapter'

export * from './apiTypes'
export {
  uploadMimeFromName,
  ApiError,
  LOCAL_SERVICE_UNAVAILABLE,
  LOCAL_SERVICE_UNAVAILABLE_MESSAGE,
  isLocalServiceUnavailable,
  apiRequest,
  JOB_WAIT_MS,
} from './apiTransport'

export const api = {
  ...workspaceApi,
  ...projectsApi,
  ...generationApi,
  ...mediaApi,
  ...editionApiMethods,
}
