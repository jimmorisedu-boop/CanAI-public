import { analyzeDocument } from './parser.js'

async function main() {
  const [file, mime, packageJson, runtime, pagesDir] = process.argv.slice(2)
  try {
    const result = await analyzeDocument({ file, mime, packageJson, runtime, ...(pagesDir ? { pagesDir } : {}) })
    process.send?.({ ok: true, result })
  } catch (error) {
    process.send?.({ ok: false, error: error instanceof Error ? error.message : 'Document analysis failed' })
  } finally { process.disconnect?.() }
}
void main()
