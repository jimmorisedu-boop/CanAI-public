import { apiRequest } from '../../api'
import { workspacePath } from '../../projects/workspace/api'
import { parseProjectKey } from '../../projects/projectRef'
import { boardMediaUploader } from './konva/boardUploader'
import type { SelectionRef } from './konva/selection'
import type { CheckedFolderReference } from '../../../../packages/prompt-chat/actions.js'

const post = (references: CheckedFolderReference[]): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ references }) })
export async function previewFolderReference(projectId: string, reference: CheckedFolderReference, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(`${workspacePath(projectId)}/folder/references/preview`, { ...post([reference]), signal })
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? 'Could not preview project reference')
  return response.blob()
}
export async function prepareFolderReferences(projectId: string, references: CheckedFolderReference[], signal: AbortSignal, deps?: {
  prepare(projectId: string, references: CheckedFolderReference[], signal: AbortSignal): Promise<{ refs: SelectionRef[] }>
  fetch: typeof fetch
  upload: ReturnType<typeof boardMediaUploader>
}): Promise<SelectionRef[]> {
  if (!references.length) return []
  const value = deps ? await deps.prepare(projectId, references, signal)
    : await apiRequest<{ refs: SelectionRef[] }>(`${workspacePath(projectId)}/folder/references/prepare`, { ...post(references), signal }, 180_000)
  if (!Array.isArray(value?.refs) || value.refs.length !== references.length || value.refs.some((ref, index) => ref.kind !== references[index]!.kind
    || typeof ref.src !== 'string' || !/^\/media\/[A-Za-z0-9_.-]+$/u.test(ref.src))) throw new Error('The server returned incomplete project references')
  return publishPreparedReferences(projectId, value.refs, signal, deps)
}
export async function publishPreparedReferences(projectId: string, refs: SelectionRef[], signal: AbortSignal, deps?: {
  fetch: typeof fetch; upload: ReturnType<typeof boardMediaUploader>
}): Promise<SelectionRef[]> {
  const project = parseProjectKey(projectId)
  if (project.source !== 'cloud') return refs
  const upload = deps?.upload ?? boardMediaUploader(project)
  const result: SelectionRef[] = []
  for (const ref of refs) {
    signal.throwIfAborted()
    if (ref.assetId) { result.push({ ...ref }); continue }
    const response = await (deps?.fetch ?? fetch)(ref.src!, { signal })
    if (!response.ok) throw new Error('A selected project reference is unavailable')
    const uploaded = await upload(new File([await response.blob()], ref.label.split('/').at(-1)!, { type: ref.mime }), signal)
    signal.throwIfAborted()
    if (!uploaded.assetId) throw new Error('The project reference did not reach the team server')
    result.push({ ...ref, assetId: uploaded.assetId, src: uploaded.url, mime: uploaded.mime ?? ref.mime })
  }
  return result
}
