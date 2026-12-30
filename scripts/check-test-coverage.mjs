#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const workspaces = Object.fromEntries(['root', 'client', 'server'].map((name) => {
  const directory = name === 'root' ? root : path.join(root, name)
  return [name, JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))]
}))
const registered = []

function ownerAndPath(workspace, value) {
  if (value.startsWith('../packages/')) return { owner: 'root', file: value.slice('../'.length) }
  if (value.startsWith('client/')) return { owner: 'client', file: value.slice('client/'.length) }
  if (value.startsWith('server/')) return { owner: 'server', file: value.slice('server/'.length) }
  return { owner: workspace, file: value }
}

function runScript(workspace, name, stack = []) {
  const key = `${workspace}:${name}`
  if (stack.includes(key)) throw new Error(`npm script recursion detected at ${key}`)
  const command = workspaces[workspace]?.scripts?.[name]
  if (!command) return

  const nextStack = [...stack, key]
  const filePattern = /((?:\.\.\/packages\/[\w./-]+|(?:(?:client|server)\/)?(?:src|scripts|runtime)\/[\w./-]+|web-demo\/[\w./-]+)\.test\.(?:tsx?|jsx?|mjs|cjs))/g
  for (const match of command.matchAll(filePattern)) {
    registered.push({ ...ownerAndPath(workspace, match[1]), from: key })
  }

  for (const match of command.matchAll(/npm (?:--prefix (client|server) )?run ([\w:-]+)/g)) {
    runScript(match[1] || workspace, match[2], nextStack)
  }
  for (const match of command.matchAll(/npm --prefix (client|server) (?:test|run test)(?:\s|$)/g)) {
    runWorkspaceLifecycle(match[1], nextStack)
  }
}

function runWorkspaceLifecycle(workspace, stack = []) {
  for (const name of ['pretest', 'test', 'posttest']) runScript(workspace, name, stack)
}

function discoverTests(directory, prefix, files = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      discoverTests(fullPath, path.posix.join(prefix, entry.name), files)
      continue
    }
    if (/\.test\.(?:ts|tsx|js|jsx|mjs|cjs)$/u.test(entry.name)) {
      files.push(path.posix.join(prefix, entry.name))
    }
  }
  return files
}

runWorkspaceLifecycle('root')
const sourceTests = [
  ...discoverTests(path.join(root, 'client', 'src'), 'client/src'),
  ...discoverTests(path.join(root, 'server', 'src'), 'server/src'),
  ...discoverTests(path.join(root, 'scripts'), 'scripts'),
  ...discoverTests(path.join(root, 'packages'), 'packages'),
  ...(fs.existsSync(path.join(root, 'web-demo')) ? [
    ...discoverTests(path.join(root, 'web-demo'), 'web-demo'),
  ] : []),
]
const registeredCounts = new Map()
for (const item of registered) {
  const fullPath = item.owner === 'root' ? item.file : `${item.owner}/${item.file}`
  registeredCounts.set(fullPath, [...(registeredCounts.get(fullPath) ?? []), item.from])
}
const duplicates = [...registeredCounts].filter(([, sources]) => sources.length > 1)
const missing = sourceTests.filter((file) => !registeredCounts.has(file))
const stale = [...registeredCounts.keys()].filter((file) => !sourceTests.includes(file))

console.log(`Проверки, запускаемые стандартным npm test. Файлов ${registeredCounts.size}, исходников ${sourceTests.length}.`)
if (duplicates.length || missing.length || stale.length) {
  for (const [file, sources] of duplicates) console.error(`Повторный запуск ${file} через ${sources.join(', ')}`)
  for (const file of missing) console.error(`Не подключён к npm test ${file}`)
  for (const file of stale) console.error(`В npm test указан отсутствующий тест ${file}`)
  process.exitCode = 1
} else {
  console.log('Все тестовые файлы подключены ровно один раз.')
}
