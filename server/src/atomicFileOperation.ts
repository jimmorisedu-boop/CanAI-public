/** Retry a brief file lock without repeating the mutation or deleting the
 * previous durable document. Permanent failures still propagate. */
export async function retryJournalFileOperation(operation: () => Promise<void>): Promise<void> {
  const delays = [10, 25, 50, 100, 200, 400]
  for (let attempt = 0; ; attempt++) {
    try { await operation(); return } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || attempt >= delays.length) throw error
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
    }
  }
}
