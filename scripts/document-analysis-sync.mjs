import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const index = args.indexOf('--cloud')
if (index < 0 || !args[index + 1]) throw new Error('Usage: node scripts/document-analysis-sync.mjs --cloud <checkout> [--check]')
const cloud = path.resolve(args[index + 1])
if (JSON.parse(await fs.readFile(path.join(cloud, 'package.json'), 'utf8')).name !== 'canai-cloud') throw new Error('Expected the CanAI Cloud checkout')
const check = args.includes('--check')
const groups = { 'document-analysis': ['types', 'ocr', 'parser', 'worker', 'process', 'documents'], 'personal-memory': ['types', 'entry'], 'project-context': ['retrieval', 'folder', 'media'] }
for (const [group, names] of Object.entries(groups)) {
const target = path.join(cloud, 'vendor', group)
if (!check) await fs.mkdir(target, { recursive: true })
for (const name of names) {
  const source = await fs.readFile(path.join(root, 'packages', group, `${name}.ts`))
  const file = path.join(target, `${name}.ts`)
  const current = await fs.readFile(file).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (current?.equals(source)) continue
  if (check) throw new Error(`Shared workspace vendor differs: ${group}/${name}.ts`)
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (stat?.isSymbolicLink()) throw new Error('Vendor files must not be links')
  await fs.writeFile(file, source)
}
}
console.log(check ? 'Shared workspace vendor matches.' : 'Shared workspace vendor synchronized.')
