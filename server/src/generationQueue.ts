/** Limit local execution and remote submission, not time spent waiting on a team job. */
export function createGenerationQueue<T>(
  concurrency: number,
  canStart: () => boolean,
  execute: (job: T, remoteAccepted: () => void) => Promise<void>,
  onError: (error: unknown) => void,
) {
  const pending: T[] = []
  let active = 0
  function pump(): void {
    while (canStart() && active < concurrency && pending.length) {
      const job = pending.shift()!
      active++
      let released = false
      const release = () => {
        if (released) return
        released = true
        active--
        pump()
      }
      void Promise.resolve().then(() => execute(job, release)).finally(release).catch(onError)
    }
  }
  return { enqueue(job: T) { pending.push(job); pump() } }
}
