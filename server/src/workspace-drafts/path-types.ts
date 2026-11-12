import type { DraftBaseFile } from './types.js'

export interface PathIdentity { dev: number; ino: number; birthtimeMs: number; mtimeMs: number }
export type PathVersion = { kind: 'file'; checksum: string; bytes: number; blob: string } | { kind: 'directory' } | null
export interface PathEntry { path: string; before: PathVersion; after: PathVersion; operationId: string }
export interface PathProgress { path: string; phase: 'pending' | 'claimed' | 'done'; sourceIdentity?: PathIdentity; desiredIdentity?: PathIdentity }
export interface PathTransaction {
  requestId: string
  action: 'apply' | 'undo' | 'redo'
  status: 'prepared' | 'committing' | 'done' | 'error'
  progress: PathProgress[]
  at: number
  error?: string
  paths?: string[]
  selection?: string[]
}
export interface DraftFilesystem {
  version: 1
  entries: PathEntry[]
  status: 'applied' | 'undone' | 'mixed'
  entryStates?: Record<string, 'applied' | 'undone'>
  requests: Record<string, PathTransaction>
  identities?: Record<string, PathIdentity>
}
export interface DraftPathOperation {
  operationId: string
  tool: 'move' | 'delete'
  source: string
  target?: string
  kind: 'file' | 'directory'
  argumentsHash: string
  version: string
  entries: Array<{ path: string; version: Exclude<PathVersion, null> }>
  status: 'prepared' | 'done'
  kept?: boolean
  at: number
}
export interface DraftPathKeep {
  roots: string[]
  files: DraftBaseFile[]
  directories: string[]
  fingerprint: string
  versions: Array<[string, string]>
  state: 'prepared' | 'done'
  at: number
}
