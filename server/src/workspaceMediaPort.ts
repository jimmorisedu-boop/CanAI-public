import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import { config } from './config.js'

const scopes = new AsyncLocalStorage<string | undefined>()
export function workspaceMediaRoot(scope = scopes.getStore()): string {
  if (scope === undefined) return config.mediaDir
  if (!/^[a-f0-9]{64}$/u.test(scope)) throw new Error('Invalid private workspace media scope')
  return path.join(path.dirname(config.projectFile), 'network-assistant', scope.slice(0,20), 'media')
}
export function withWorkspaceMedia<T>(scope: string | undefined, operation: () => T): T {
  workspaceMediaRoot(scope)
  return scopes.run(scope, operation)
}
