import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { WorkspaceError } from './projectWorkspace.js'
import { config } from './config.js'

/** A parsed .gitignore rule.  Rules are kept in file order because later
 * rules (including negations) override earlier ones. */
export interface WorkspaceIgnoreRule {
  base: string
  pattern: string
  negated: boolean
  directoryOnly: boolean
  regex: RegExp
}

export type WorkspacePathPolicy = 'visible' | 'ignored' | 'protected'

const BUILTIN_IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'build',
  'dist',
  'coverage',
  '.cache',
  '.next',
  '.vite',
  'out',
  'target',
])

const BUILTIN_SERVICE_RE = /^(?:\.canai(?:-|$)|conversations|memory)$/iu
const SECRET_FILE_RE = /^(?:\.env(?:\..*)?|.*\.env(?:\..*)?|.*\.(?:key|pem|p12|pfx|secret|secrets)|id_(?:rsa|dsa|ecdsa|ed25519)|credentials?(?:\..*)?|keys?(?:\..*)?|secrets?(?:\..*)?|tokens?(?:\..*)?)$/iu

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function within(root: string, target: string): boolean {
  const parent = path.resolve(root)
  const child = path.resolve(target)
  const relative = path.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** Built-in names are deliberately stricter than .gitignore.  A dotfile is
 * never exposed to an assistant, while .gitignore itself remains an internal
 * source for the policy parser. */
export function isWorkspaceServiceName(name: string): boolean {
  return name.startsWith('.') || name.startsWith('~$') || name.endsWith('~') || BUILTIN_SERVICE_RE.test(name)
}

export function isWorkspaceBuiltinIgnoredDirectory(name: string): boolean {
  return BUILTIN_IGNORED_DIRECTORIES.has(name.toLocaleLowerCase())
}

export function isWorkspaceSecretName(name: string): boolean {
  return SECRET_FILE_RE.test(name)
}

export function isWorkspaceProtectedName(name: string): boolean {
  return isWorkspaceServiceName(name) || isWorkspaceSecretName(name)
}

function globRegex(pattern: string, directoryOnly: boolean, matchBasename: boolean): RegExp {
  let source = ''
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        while (pattern[index + 1] === '*') index++
        source += '.*'
      } else source += '[^/]*'
    } else if (char === '?') source += '[^/]'
    else if ('\\.^$+{}()|[]'.includes(char)) source += `\\${char}`
    else source += char
  }
  const prefix = matchBasename ? '(?:^|.*/)' : '^'
  const suffix = directoryOnly ? '(?:/.*)?$' : '$'
  return new RegExp(`${prefix}${source}${suffix}`, 'iu')
}

function parseRule(raw: string, base: string): WorkspaceIgnoreRule | null {
  let value = raw.trim()
  if (!value || value.startsWith('#')) return null
  // Git treats a backslash before #/! as an escaped literal marker.  Keep the
  // behaviour useful for portable project paths without implementing every
  // shell-quoting edge case.
  if (value.startsWith('\\#') || value.startsWith('\\!')) value = value.slice(1)
  let negated = false
  if (value.startsWith('!')) {
    negated = true
    value = value.slice(1)
  }
  if (!value) return null
  const directoryOnly = value.endsWith('/')
  if (directoryOnly) value = value.slice(0, -1)
  const anchored = value.startsWith('/')
  if (anchored) value = value.slice(1)
  value = value.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
  if (!value) return null
  // A pattern without a slash applies to any basename under its .gitignore.
  const matchBasename = !anchored && !value.includes('/')
  return { base, pattern: value, negated, directoryOnly, regex: globRegex(value, directoryOnly, matchBasename) }
}

async function readIgnoreFile(file: string, base: string): Promise<{ rules: WorkspaceIgnoreRule[]; checksum: string } | null> {
  let buffer: Buffer
  try {
    const info = await fs.lstat(file)
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1 || info.size > 256 * 1024) return null
    buffer = await fs.readFile(file)
  } catch (error) {
    if (isNotFound(error)) return null
    return null
  }
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer) } catch { return null }
  const rules = text.split(/\r?\n/u).map(line => parseRule(line, base)).filter((rule): rule is WorkspaceIgnoreRule => Boolean(rule))
  return { rules, checksum: createSha256(buffer) }
}

function createSha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

export interface WorkspaceIgnoreSnapshot {
  /** Explicit Host scope for a validated private task copy, never model JSON. */
  privateRoot?: string
  rules: WorkspaceIgnoreRule[]
  /** Checksums of every .gitignore that contributed rules, in path order. */
  files: Array<{ path: string; checksum: string }>
}

/** Read all root-to-target .gitignore files.  The caller may then use the
 * returned rules for any candidate below target without touching the disk
 * again. */
export async function readWorkspaceIgnoreSnapshot(root: string, target: string, privateRoot?: string): Promise<WorkspaceIgnoreSnapshot> {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  if (!within(resolvedRoot, resolvedTarget)) throw new WorkspaceError('Workspace path escaped its project folder', 400, 'WORKSPACE_FILE_PATH_INVALID')
  const relative = path.relative(resolvedRoot, resolvedTarget)
  const parts = relative ? relative.split(path.sep).filter(Boolean) : []
  const directories = [resolvedRoot]
  let current = resolvedRoot
  for (const part of parts) {
    current = path.join(current, part)
    const info = await fs.lstat(current).catch(error => isNotFound(error) ? null : Promise.reject(error))
    if (!info || !info.isDirectory() || info.isSymbolicLink()) break
    directories.push(current)
  }
  const rules: WorkspaceIgnoreRule[] = []
  const files: Array<{ path: string; checksum: string }> = []
  for (const directory of directories) {
    const loaded = await readIgnoreFile(path.join(directory, '.gitignore'), directory)
    if (!loaded) continue
    rules.push(...loaded.rules)
    files.push({ path: relativeOutput(resolvedRoot, path.join(directory, '.gitignore')), checksum: loaded.checksum })
  }
  return { rules, files, ...(privateRoot && path.resolve(privateRoot) === resolvedRoot ? { privateRoot: resolvedRoot } : {}) }
}

function relativeOutput(root: string, absolute: string): string {
  const value = path.relative(root, absolute).split(path.sep).join('/')
  return value || '.'
}

function ruleMatches(rule: WorkspaceIgnoreRule, candidate: string, isDirectory: boolean): boolean {
  if (!within(rule.base, candidate)) return false
  const relative = path.relative(rule.base, candidate).split(path.sep).join('/')
  // A trailing slash marks a directory and everything below it; the regex
  // already carries an optional descendant suffix.  The `isDirectory` bit is
  // retained for future parity with git's file-vs-directory edge cases.
  void isDirectory
  return rule.regex.test(relative)
}

/** Apply built-in restrictions and .gitignore rules to a candidate. */
export function workspacePathPolicy(root: string, absolute: string, snapshot: WorkspaceIgnoreSnapshot, isDirectory = false): WorkspacePathPolicy {
  const resolvedRoot = path.resolve(root)
  const candidate = path.resolve(absolute)
  const canonical = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
  const guarded = canonical(candidate)
  if (snapshot.privateRoot !== resolvedRoot && [config.runtimeDir, path.dirname(config.agentTasksFile)].some(value => guarded === canonical(value) || guarded.startsWith(canonical(value) + path.sep))) return 'protected'
  if (!within(resolvedRoot, candidate)) return 'protected'
  const relative = path.relative(resolvedRoot, candidate)
  const parts = relative ? relative.split(path.sep).filter(Boolean) : []
  if (parts.some(part => isWorkspaceProtectedName(part))) return 'protected'
  if (parts.some(part => isWorkspaceBuiltinIgnoredDirectory(part))) return 'ignored'
  let ignored = false
  for (const rule of snapshot.rules) {
    if (ruleMatches(rule, candidate, isDirectory)) ignored = !rule.negated
  }
  return ignored ? 'ignored' : 'visible'
}

/** Direct file operations use this guard.  Inventory code should call
 * workspacePathPolicy and omit protected/ignored rows instead. */
export function assertWorkspacePathVisible(root: string, absolute: string, snapshot: WorkspaceIgnoreSnapshot, isDirectory = false): void {
  const policy = workspacePathPolicy(root, absolute, snapshot, isDirectory)
  if (policy === 'protected') throw new WorkspaceError('This workspace path is protected from the assistant', 403, 'WORKSPACE_FILE_PROTECTED')
  if (policy === 'ignored') throw new WorkspaceError('This workspace path is ignored by project visibility rules', 403, 'WORKSPACE_FILE_PROTECTED')
}

/** Whether a negated rule may re-introduce something below an ignored
 * directory.  It is intentionally conservative: false positives cost a
 * bounded traversal, while false negatives would hide explicitly unignored
 * files. */
export function workspaceMayContainNegation(snapshot: WorkspaceIgnoreSnapshot, absolute: string): boolean {
  const candidate = path.resolve(absolute)
  return snapshot.rules.some(rule => {
    if (!rule.negated || !within(rule.base, candidate)) return false
    const relative = path.relative(rule.base, candidate).split(path.sep).join('/')
    const prefix = rule.pattern.split('/')[0] ?? ''
    return !prefix || prefix.startsWith('*') || relative === prefix || relative.startsWith(`${prefix}/`)
  })
}

