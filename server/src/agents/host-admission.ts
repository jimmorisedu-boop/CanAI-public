import { AgentHostError } from './host-shared.js'

export interface AdmissionPackage { manifest: { id: string; runtime: { maxParallelTasks: number } }; installationId?: string }

/** Serializes request creation and reserves capacity slots per installed package. */
export class AgentHostAdmission {
  private readonly packageReservations = new Map<string, Set<string>>()
  private readonly requestLocks = new Map<string, Promise<void>>()
  private readonly startLocks = new Map<string, Promise<void>>()
  private packageLifecycleLock: Promise<void> = Promise.resolve()

  packageKey(pkg: Pick<AdmissionPackage, 'manifest' | 'installationId'>): string {
    return pkg.installationId ?? `bundled:${pkg.manifest.id}`
  }

  reservePackage(key: string, owner: string, maxParallelTasks: number): void {
    const limit = Math.max(1, Math.floor(maxParallelTasks || 1))
    let owners = this.packageReservations.get(key)
    if (!owners) {
      owners = new Set()
      this.packageReservations.set(key, owners)
    }
    if (owners.has(owner)) return
    if (owners.size >= limit) throw new AgentHostError('PACKAGE_BUSY', 'A task is already running for this installation', 409)
    owners.add(owner)
  }

  transferPackage(key: string, from: string, to: string, maxParallelTasks: number): void {
    const limit = Math.max(1, Math.floor(maxParallelTasks || 1))
    const owners = this.packageReservations.get(key)
    if (!owners || !owners.has(from)) throw new AgentHostError('PACKAGE_BUSY', 'A task is already running for this installation', 409)
    owners.delete(from)
    if (!owners.has(to) && owners.size >= limit) {
      owners.add(from)
      throw new AgentHostError('PACKAGE_BUSY', 'A task is already running for this installation', 409)
    }
    owners.add(to)
  }

  release(owner: string): void {
    for (const [key, owners] of this.packageReservations) {
      owners.delete(owner)
      if (owners.size === 0) this.packageReservations.delete(key)
    }
  }

  clear(): void { this.packageReservations.clear(); this.requestLocks.clear(); this.startLocks.clear() }

  /** Serializes registry lifecycle changes with Host create/start pinning. */
  async withPackageLifecycleLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.packageLifecycleLock
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.packageLifecycleLock = previous.then(() => current)
    await previous
    try { return await operation() } finally { release() }
  }

  async withRequestLock<T>(requestId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.requestLocks.get(requestId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const chain = previous.then(() => current)
    this.requestLocks.set(requestId, chain)
    await previous
    try { return await operation() } finally {
      release()
      if (this.requestLocks.get(requestId) === chain) this.requestLocks.delete(requestId)
    }
  }

  async withStartLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.startLocks.get(taskId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const chain = previous.then(() => current)
    this.startLocks.set(taskId, chain)
    await previous
    try { return await operation() } finally {
      release()
      if (this.startLocks.get(taskId) === chain) this.startLocks.delete(taskId)
    }
  }
}
