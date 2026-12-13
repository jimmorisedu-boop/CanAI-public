import { fork, type ForkOptions } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { DocumentAnalysis } from './types.js'

/** Keep native image decoding and OCR out of Express and bound the whole task. */
export function analyzeInProcess(input: {
  file: string; mime: string; packageJson: string; runtime: string; pagesDir?: string; timeoutMs?: number; signal?: AbortSignal
}): Promise<DocumentAnalysis> {
  const require = createRequire(input.packageJson)
  const environment: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LANG']) {
    if (process.env[key]) environment[key] = process.env[key]
  }
  return new Promise((resolve, reject) => {
    const options: ForkOptions & { windowsHide: boolean } = {
      execArgv: ['--max-old-space-size=384', '--import', pathToFileURL(require.resolve('tsx')).href],
      env: environment, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
    }
    const child = fork(
      fileURLToPath(new URL('./worker.ts', import.meta.url)),
      [input.file, input.mime, input.packageJson, input.runtime, input.pagesDir ?? ''],
      options,
    )
    let diagnostic = ''
    child.stderr?.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-8192) })
    let settled = false
    const finish = (error?: Error, result?: DocumentAnalysis) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', abort)
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill()
        } catch {}
        const forceKill = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL') } catch {}
          }
        }, 2_000)
        forceKill.unref?.()
        child.once('exit', () => clearTimeout(forceKill))
      }
      if (error) reject(error)
      else resolve(result!)
    }
    const abort = () => finish(new Error('Document analysis was interrupted. The original is preserved.'))
    const timer = setTimeout(() => finish(new Error('Document analysis took too long. Split the document into smaller files and retry.')), input.timeoutMs ?? 240_000)
    input.signal?.addEventListener('abort', abort, { once: true })
    if (input.signal?.aborted) { abort(); return }
    child.once('message', (message: { ok?: boolean; result?: DocumentAnalysis; error?: string }) => {
      if (message.ok && message.result?.parserVersion && Array.isArray(message.result.pages)) finish(undefined, message.result)
      else finish(new Error(message.error || 'Could not read this document. The original is preserved.'))
    })
    child.once('error', error => finish(error))
    child.once('exit', () => { if (!settled) finish(new Error('Document analysis stopped unexpectedly. The original is preserved.', { cause: diagnostic })) })
  })
}
