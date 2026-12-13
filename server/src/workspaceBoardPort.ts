import { AsyncLocalStorage } from 'node:async_hooks'
import type { LoadedProjectSnapshot } from './projects.js'

/** A task's board authority follows its async calls, never a global project ID. */
export interface WorkspaceBoardPort {
  load(id: string): Promise<LoadedProjectSnapshot | null>
  mutate(id: string, change: (snapshot: unknown, revision: number) => unknown | null | Promise<unknown | null>): Promise<'saved' | 'not-found' | 'skipped'>
}
const ports = new AsyncLocalStorage<WorkspaceBoardPort|undefined>()
export const workspaceBoardPort = () => ports.getStore()
export function withWorkspaceBoardPort<T>(port: WorkspaceBoardPort|undefined, operation: () => T): T {
  return ports.run(port, operation)
}
