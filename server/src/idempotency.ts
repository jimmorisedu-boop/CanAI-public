import { createHash } from 'node:crypto'
import type { Job } from './jobs.js'
import type { GenerationRoute } from './generationGate.js'

export interface GenerationRequestIdentity {
  key: string
  route: GenerationRoute
  projectId?: string
  hash: string
}

export type IdempotencyReplay =
  | { kind: 'miss' }
  | { kind: 'replay'; job: Job }
  | { kind: 'conflict' }

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, item]) => [key, stable(item)]),
    )
  }
  return value
}

export function generationRequestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

export function idempotencyScope(identity: Pick<GenerationRequestIdentity, 'key' | 'route' | 'projectId'>): string {
  return JSON.stringify([identity.route, identity.projectId ?? null, identity.key])
}

function jobProjectId(job: Job): string | undefined {
  if (job.target?.kind === 'canvas') return job.target.projectId
  return undefined
}

/** Returns the existing task only when key, route, board and request match. */
export function findGenerationReplay(jobs: readonly Job[], identity: GenerationRequestIdentity): IdempotencyReplay {
  for (const job of jobs) {
    const jobKey = job.idempotencyKey
    if (jobKey !== identity.key || job.generationRoute !== identity.route) continue
    if (jobProjectId(job) !== identity.projectId) continue
    if (job.idempotencyHash === identity.hash) return { kind: 'replay', job }
    // Older persisted rows have no digest. Compare their complete normalized
    // request before replaying, so a reused key cannot silently change payload.
    if (!job.idempotencyHash) {
      const oldHash = generationRequestHash({
        kind: job.kind,
        prompt: job.prompt,
        refs: job.refs,
        model: job.model ?? '',
        params: job.params ?? {},
        projectId: jobProjectId(job),
        source: job.target?.kind === 'canvas' ? (job.target.source ?? 'local') : 'local',
      })
      if (oldHash === identity.hash) return { kind: 'replay', job }
    }
    return { kind: 'conflict' }
  }
  return { kind: 'miss' }
}

// Compatibility helpers used by older route and test callers.
export function findIdempotentReplay(
  candidates: readonly Job[],
  input: { idempotencyKey: string; generationRoute: Job['generationRoute']; projectId?: string },
): Job | undefined {
  return candidates.find((candidate) => {
    const key = candidate.idempotencyKey
    return key === input.idempotencyKey
      && candidate.generationRoute === input.generationRoute
      && (input.projectId === undefined || jobProjectId(candidate) === input.projectId)
  })
}

export function idempotencyAppliesTo(route: Job['generationRoute']): boolean {
  return route === 'mock' || route === 'local'
}

const locks = new Map<string, Promise<void>>()

/** Serialize the final replay lookup and persistence path for one request key. */
export async function withGenerationIdempotencyLock<T>(scope: string, operation: () => Promise<T>): Promise<T> {
  const prior = locks.get(scope) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const tail = prior.catch(() => {}).then(() => gate)
  locks.set(scope, tail)
  await prior.catch(() => {})
  try {
    return await operation()
  } finally {
    release()
    if (locks.get(scope) === tail) locks.delete(scope)
  }
}
