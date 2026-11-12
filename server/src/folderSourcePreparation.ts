import type { FolderReadProgress } from '../../packages/project-context/folder.js'
/** File I/O and uploads outlive short HTTP polls; never launches generation. */
export class FolderSourcesPreparing extends Error {
  readonly status = 425
  readonly code = 'PROMPT_CHAT_SOURCES_PREPARING'
  constructor(progress?: FolderReadProgress) { super(progress ? `${progress.phase === 'uploading' ? 'Uploading' : 'Preparing'} project files (${progress.completed}/${progress.total})…` : 'Preparing project media for analysis…') }
}
type Preparing = { promise: Promise<unknown>; at: number; done: boolean; progress?: FolderReadProgress }
const pending = new Map<string, Preparing>()
export async function prepareFolderSources<T>(key: string, operation: (progress: (value: FolderReadProgress) => void) => Promise<T>): Promise<T> {
  for (const [id, item] of pending) if (item.done && Date.now() - item.at > 5000) pending.delete(id)
  let item = pending.get(key)
  if (!item) {
    if (pending.size >= 100) throw new Error('Too many project folders are being prepared. Try again shortly.')
    const created: Preparing = { promise: Promise.resolve(), at: Date.now(), done: false }
    created.promise = Promise.resolve().then(() => operation(value => { created.progress = value }))
    created.promise = created.promise.then(value => { created.done = true; created.at = Date.now(); return value }, error => { created.done = true; created.at = Date.now(); throw error })
    pending.set(key, created); item = created
  }
  let timer: NodeJS.Timeout | undefined
  try {
    const value = await Promise.race([item.promise as Promise<T>, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new FolderSourcesPreparing(item.progress)), 750) })])
    pending.delete(key)
    return value
  }
  catch (error) { if (!(error instanceof FolderSourcesPreparing)) pending.delete(key); throw error }
  finally { clearTimeout(timer) }
}
