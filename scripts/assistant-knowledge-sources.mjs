import { readFile, realpath, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'

// Read-only authoring check. Production ships the reviewed snapshot and never reads a source checkout.
const index = process.argv.indexOf('--source')
if (index < 0 || !process.argv[index + 1]) throw new Error('Specify the source checkout: --source <PromptBase directory>')
const root = await realpath(path.resolve(process.argv[index + 1]))
const source = await readFile(new URL('../packages/assistant-knowledge/cards.ts', import.meta.url), 'utf8')
const array = source.match(/export const PROMPTBASE_CARDS = ([\s\S]*) as const/u)?.[1]
if (!array) throw new Error('Knowledge cards must remain a reviewable JSON literal')
const cards = JSON.parse(array)
for (const card of cards) {
  if (!/^(?:techniques|antipatterns)\/[a-z0-9-]+\.md$/u.test(card.sourcePath)) throw new Error('Unapproved knowledge source path')
  const file = path.join(root, card.sourcePath)
  const resolved = await realpath(file)
  if (path.relative(root, resolved).replaceAll('\\', '/') !== card.sourcePath || (await lstat(file)).isSymbolicLink()) throw new Error('Knowledge source must be a regular allowlisted file')
  const text = (await readFile(file, 'utf8')).replace(/\r\n?/gu, '\n')
  if (createHash('sha256').update(text).digest('hex') !== card.sourceSha256) throw new Error(`Source changed; review its adaptation: ${card.sourcePath}`)
  const front = text.split('\n---')[0]
  const value = key => front.match(new RegExp(`^${key}:\\s*(.*)$`, 'mu'))?.[1].trim().replace(/^"(.*)"$/u, '$1')
  if (value('confidence') !== card.sourceConfidence || value('authority') !== card.sourceAuthority
    || (value('verified_on') ?? '') !== card.sourceVerifiedOn || value('title') !== card.sourceTitle) throw new Error(`Curation metadata mismatch: ${card.sourcePath}`)
}
console.log(`Reviewed PromptBase sources match: ${cards.length}`)
