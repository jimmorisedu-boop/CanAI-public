import fs from 'node:fs/promises'

/** Preserve the destination until atomic replacement succeeds, including when
 * Windows indexers or sync clients briefly hold it open. */
export async function renameWorkspaceFile(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(source, destination); return }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!['EPERM', 'EBUSY'].includes(code ?? '') || attempt >= 4) throw error
      await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
}
