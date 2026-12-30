import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('../packages/model-catalog/', import.meta.url)
const names = ['catalog.ts', 'gpt26Models.ts', 'imageCapacity.ts', 'imageParams.ts', 'gptImagePricing.ts', 'mediaCost.ts', 'canonBridge.ts', 'macroModels.ts', 'parameterRules.ts', 'version.ts', 'package.json']
const files = {}
const canonicalText = async (name) => (await readFile(new URL(name, root), 'utf8')).replace(/\r\n?/gu, '\n')
const versionSource = await canonicalText('version.ts')
const revisionMatch = versionSource.match(/^export const CATALOG_REVISION = '([^'\n]+)'$/mu)
if (!revisionMatch) throw new Error('version.ts must contain a string CATALOG_REVISION')
for (const name of names) files[name] = createHash('sha256').update(await canonicalText(name), 'utf8').digest('hex')
const manifest = { schemaVersion: 1, revision: revisionMatch[1], files }
const target = new URL('release.json', root)
if (process.argv.includes('--check')) {
  const saved = JSON.parse(await readFile(target, 'utf8'))
  if (JSON.stringify(saved) !== JSON.stringify(manifest)) throw new Error('Catalog release changed without updating the manifest')
  console.log(`Catalog ${saved.revision}: files match the pinned release`)
} else {
  await writeFile(target, JSON.stringify(manifest, null, 2) + '\n')
  console.log(fileURLToPath(target))
}
