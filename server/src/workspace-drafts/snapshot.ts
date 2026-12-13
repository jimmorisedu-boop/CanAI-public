import fs from 'node:fs/promises'
import path from 'node:path'
import { WorkspaceError } from '../projectWorkspace.js'
import { boundedRead, hash, safePath, atomicJson } from '../workspace-exec/io.js'
import { isWorkspaceSecretName, isWorkspaceServiceName, readWorkspaceIgnoreSnapshot, workspacePathPolicy, workspaceMayContainNegation } from '../workspaceProjectContextVisibility.js'
import type { DraftChange, DraftManifest } from './types.js'

const MAX_FILES = 7000, MAX_BYTES = 512 * 1024 * 1024, MAX_FILE = 64 * 1024 * 1024
const fail = (text: string) => new WorkspaceError(text, 409, 'WORKSPACE_DRAFT_LIMIT')
const SOURCE_LINK_RETRY_DELAYS_MS = [100, 200, 400, 800, 1000] as const
const SOURCE_LINK_RETRY = Symbol('source-link-retry')
const isErrorCode = (error: unknown, code: string): boolean => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code
const wait = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))
export async function putBlob(owner: string, body: Buffer): Promise<string> {
  const checksum = hash(body), file = path.join(owner, 'blobs', checksum)
  await fs.mkdir(path.dirname(file), { recursive: true })
  try { await fs.writeFile(file, body, { flag: 'wx', mode: 0o600 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  return checksum
}
export async function readBlob(owner: string, checksum: string): Promise<Buffer> {
  if (!/^[a-f0-9]{64}$/u.test(checksum)) throw fail('Invalid private draft version')
  const body = await boundedRead(path.join(owner, 'blobs', checksum), MAX_FILE)
  if (hash(body) !== checksum) throw fail('The saved draft version is corrupt')
  return body
}

/** Physical copies only. Dependencies are never linked back to the original. */
export async function captureDraft(source: string, project: string, withDependencies: boolean, assertActive?: () => Promise<void>): Promise<DraftManifest> {
  const owner = path.dirname(project), policy = path.join(owner, 'policy')
  const progress = path.join(owner, 'capture-progress.json')
  const manifest: DraftManifest = await fs.readFile(progress, 'utf8').then(text => JSON.parse(text) as DraftManifest).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { version: 1 as const, files: [], policyDirectories: [], copiedFiles: 0, copiedBytes: 0 }
  })
  if (manifest.version !== 1 || !Array.isArray(manifest.files)) throw fail('The draft capture progress is invalid')
  manifest.copiedFiles = manifest.files.length; manifest.copiedBytes = manifest.files.reduce((sum, row) => sum + row.bytes, 0)
  const frozen = new Map(manifest.files.map(row => [row.path, row]))
  type SourceInspection = { path: string; info: Awaited<ReturnType<typeof fs.lstat>> } | null | typeof SOURCE_LINK_RETRY
  /**
   * A folder sync can replace a generated file while safePath is walking it.
   * In that small window safePath may report the old inode as linked, while a
   * subsequent lstat already sees the replacement as an ordinary file.  Keep
   * the retry narrow to regular files (never symlinks), and let the bounded
   * retry loop still reject a hardlink that remains in place.
   */
  const isRetryableSourceFile = async (file: string): Promise<boolean> => {
    const info = await fs.lstat(file).catch(() => null)
    return Boolean(info?.isFile() && !info.isSymbolicLink())
  }
  const inspectSource = async (input: string, relative: string, missing: boolean): Promise<SourceInspection> => {
    let resolved: string
    try { resolved = await safePath(source, relative, missing, true) } catch (error) {
      if (isErrorCode(error, 'WORKSPACE_EXEC_LINK_BLOCKED') && await isRetryableSourceFile(input)) return SOURCE_LINK_RETRY
      throw error
    }
    const info = await fs.lstat(resolved).catch(error => {
      if (missing && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (!info) return null
    if (info.isSymbolicLink()) throw fail(`A draft dependency or file is a link: ${relative}`)
    if (info.isFile() && info.nlink > 1) return SOURCE_LINK_RETRY
    return { path: resolved, info }
  }
  const settleSourcePath = async (input: string, relative: string, missing: boolean): Promise<Exclude<SourceInspection, typeof SOURCE_LINK_RETRY>> => {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) { await wait(SOURCE_LINK_RETRY_DELAYS_MS[attempt - 1]); await assertActive?.() }
      const inspected = await inspectSource(input, relative, missing)
      if (inspected !== SOURCE_LINK_RETRY) return inspected
      if (attempt >= SOURCE_LINK_RETRY_DELAYS_MS.length) throw fail(`A draft dependency or file is a link: ${relative}`)
    }
  }
  const readSourceFile = async (input: string, relative: string, maxBytes: number, missing = false): Promise<Buffer | null> => {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) { await wait(SOURCE_LINK_RETRY_DELAYS_MS[attempt - 1]); await assertActive?.() }
      const inspected = await inspectSource(input, relative, missing)
      if (inspected === SOURCE_LINK_RETRY) {
        if (attempt >= SOURCE_LINK_RETRY_DELAYS_MS.length) throw fail(`A draft dependency or file is a link: ${relative}`)
        continue
      }
      if (!inspected || !inspected.info.isFile()) return null
      if (maxBytes === MAX_FILE && inspected.info.size > maxBytes) throw fail(`A project file exceeds the 64 MB draft limit: ${relative}`)
      let body: Buffer
      try { body = await boundedRead(inspected.path, maxBytes) } catch (error) {
        if ((isErrorCode(error, 'WORKSPACE_EXEC_LINK_BLOCKED') || isErrorCode(error, 'WORKSPACE_EXEC_FILE_INVALID') || isErrorCode(error, 'WORKSPACE_EXEC_FILE_CHANGED') || isErrorCode(error, 'ENOENT')) && await isRetryableSourceFile(input)) {
          // Sync can replace a regular file between lstat and open. A changed
          // read is not evidence that the source is a link.
          const current = await inspectSource(input, relative, missing)
          if (current && current !== SOURCE_LINK_RETRY && current.info.size > maxBytes) throw error
          if (attempt >= SOURCE_LINK_RETRY_DELAYS_MS.length) {
            if (current === SOURCE_LINK_RETRY) throw fail(`A draft dependency or file is a link: ${relative}`)
            throw fail(`The project changed while its draft was copied: ${relative}`)
          }
          continue
        }
        throw error
      }
      const after = await fs.lstat(inspected.path)
      if (after.isFile() && !after.isSymbolicLink() && after.nlink > 1) {
        if (attempt >= SOURCE_LINK_RETRY_DELAYS_MS.length) throw fail(`A draft dependency or file is a link: ${relative}`)
        continue
      }
      if (!after.isFile() || after.isSymbolicLink()) throw fail(`A draft dependency or file is a link: ${relative}`)
      if (inspected.info.size !== after.size || inspected.info.mtimeMs !== after.mtimeMs || inspected.info.ino !== after.ino) {
        if (attempt >= SOURCE_LINK_RETRY_DELAYS_MS.length) throw fail(`The project changed while its draft was copied: ${relative}`)
        continue
      }
      return body
    }
  }
  const copyFile = async (input: string, output: string, relative: string, base: boolean) => {
    await assertActive?.()
    const sourcePath = await settleSourcePath(input, relative, false)
    await safePath(project, relative, true, true)
    const existing = base ? frozen.get(relative) : undefined
    if (existing) {
      const body = await readBlob(owner, existing.blob)
      if (!(await fs.readFile(output).then(bytes => hash(bytes) === existing.checksum).catch(() => false))) {
        await fs.mkdir(path.dirname(output), { recursive: true }); await fs.writeFile(output, body)
      }
      return
    }
    if (!sourcePath || !sourcePath.info.isFile()) throw fail(`A draft dependency or file is a link: ${relative}`)
    const body = await readSourceFile(input, relative, MAX_FILE)
    if (!body) throw fail(`A draft dependency or file is a link: ${relative}`)
    manifest.copiedBytes += body.length; manifest.copiedFiles++
    if (manifest.copiedBytes > MAX_BYTES || manifest.copiedFiles > MAX_FILES) throw fail('The draft exceeds 7000 files or 512 MB. Select a smaller project folder.')
    if (base) {
      const row = { path: relative, checksum: hash(body), bytes: body.length, blob: await putBlob(owner, body) }
      manifest.files.push(row); frozen.set(relative, row); await atomicJson(progress, manifest)
    }
    await fs.mkdir(path.dirname(output), { recursive: true })
    if (!(await fs.readFile(output).then(bytes => hash(bytes) === hash(body)).catch(() => false))) await fs.writeFile(output, body)
  }
  const copyDependencies = async (input: string, output: string, relative: string, depth: number): Promise<void> => {
    if (depth > 40) throw fail('Dependency nesting exceeds the draft limit')
    const directory = await fs.lstat(input)
    if (!directory.isDirectory() || directory.isSymbolicLink() || await fs.realpath(input) !== path.resolve(input)) throw fail(`Linked dependencies cannot be copied safely: ${relative}`)
    await safePath(project, relative, true, true)
    await fs.mkdir(output, { recursive: true })
    for (const entry of await fs.readdir(input, { withFileTypes: true })) {
      if (isWorkspaceSecretName(entry.name) || ['.cache', '.git', '__pycache__'].includes(entry.name)) continue
      if (entry.isSymbolicLink()) throw fail(`Linked dependencies cannot be copied safely: ${relative}/${entry.name}`)
      const src = path.join(input, entry.name), dst = path.join(output, entry.name), rel = `${relative}/${entry.name}`
      if (entry.isDirectory()) await copyDependencies(src, dst, rel, depth + 1)
      else if (entry.isFile()) await copyFile(src, dst, rel, false)
    }
  }
  const walk = async (directory: string, relative: string, depth: number): Promise<void> => {
    await assertActive?.()
    if (depth > 30) throw fail('Project nesting exceeds the draft limit')
    if (relative) { await safePath(source, relative, false, true); await safePath(project, relative, true, true) }
    manifest.directories ??= []
    if (relative && !manifest.directories.includes(relative)) manifest.directories.push(relative)
    await fs.mkdir(path.join(policy, relative), { recursive: true })
    manifest.policyDirectories ??= []
    if (!manifest.policyDirectories.includes(relative)) {
      const ignoreRelative = relative ? `${relative}/.gitignore` : '.gitignore', data = await readSourceFile(path.join(source, ignoreRelative), ignoreRelative, 256 * 1024, true)
      if (data) {
        await safePath(project, ignoreRelative, true, true)
        await fs.mkdir(path.join(project, relative), { recursive: true })
        await fs.writeFile(path.join(project, relative, '.gitignore'), data)
        await fs.writeFile(path.join(policy, relative, '.gitignore'), data)
      }
      manifest.policyDirectories.push(relative); await atomicJson(progress, manifest)
    }
    const ignore = await readWorkspaceIgnoreSnapshot(policy, path.join(policy, relative), policy)
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const input = path.join(directory, entry.name), rel = relative ? `${relative}/${entry.name}` : entry.name, output = path.join(project, rel)
      if (entry.name === '.gitignore') continue
      if (withDependencies && entry.name === 'node_modules' && entry.isDirectory()) { await copyDependencies(input, output, rel, 0); continue }
      const visibility = workspacePathPolicy(policy, path.join(policy, rel), ignore, entry.isDirectory())
      if (entry.isSymbolicLink() || isWorkspaceServiceName(entry.name) || visibility === 'protected' || visibility === 'ignored' && !(entry.isDirectory() && workspaceMayContainNegation(ignore, path.join(policy, rel)))) continue
      if (entry.isDirectory()) { await safePath(project, rel, true, true); await fs.mkdir(output, { recursive: true }); await walk(input, rel, depth + 1) }
      else if (entry.isFile()) await copyFile(input, output, rel, true)
    }
  }
  await fs.mkdir(project, { recursive: true }); await walk(source, '', 0)
  manifest.files.sort((a, b) => a.path.localeCompare(b.path))
  manifest.complete = true
  await atomicJson(path.join(owner, 'manifest.json'), manifest)
  return manifest
}

/** Frozen visibility rules keep a command from hiding edits with .gitignore. */
export interface DraftScan { changes: DraftChange[]; fingerprint: string; directories: Array<{ path: string; before: boolean; after: boolean }> }
export async function scanDraft(project: string): Promise<DraftScan> {
  const owner = path.dirname(project), policy = path.join(owner, 'policy')
  const manifest = JSON.parse(await fs.readFile(path.join(owner, 'manifest.json'), 'utf8')) as DraftManifest
  if (manifest.version !== 1 || manifest.complete !== true || !Array.isArray(manifest.files) || manifest.files.length > MAX_FILES) throw fail('The saved draft manifest is invalid')
  const current = new Map<string, { checksum: string; bytes: number; blob: string }>()
  const currentDirectories = new Set<string>()
  let totalBytes = 0
  const walk = async (directory: string, relative: string, depth: number): Promise<void> => {
    if (depth > 30 || current.size > MAX_FILES) throw fail('Draft inventory exceeds its limit')
    if (relative) currentDirectories.add(relative)
    const policyDirectory = path.join(policy, relative), ignore = await readWorkspaceIgnoreSnapshot(policy, policyDirectory, policy)
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      const visibility = workspacePathPolicy(policy, path.join(policy, rel), ignore, entry.isDirectory())
      if (isWorkspaceServiceName(entry.name) || visibility === 'protected' || visibility === 'ignored' && !(entry.isDirectory() && workspaceMayContainNegation(ignore, path.join(policy, rel)))) continue
      if (entry.isSymbolicLink()) throw fail(`A draft output is a link: ${rel}`)
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), rel, depth + 1)
      else if (entry.isFile()) {
        totalBytes += (await fs.lstat(path.join(directory, entry.name))).size
        if (totalBytes > MAX_BYTES) throw fail('The draft exceeds its 512 MB output limit')
        const body = await boundedRead(await safePath(project, rel), MAX_FILE), checksum = hash(body)
        current.set(rel, { checksum, bytes: body.length, blob: await putBlob(owner, body) })
      }
    }
  }
  await walk(project, '', 0)
  const before = new Map(manifest.files.map(row => [row.path, row])), changes: DraftChange[] = []
  for (const rel of new Set([...before.keys(), ...current.keys()])) {
    const base = before.get(rel), after = current.get(rel)
    if (base?.checksum === after?.checksum) continue
    changes.push({ path: rel, beforeChecksum: base?.checksum ?? null, afterChecksum: after?.checksum ?? null,
      beforeBytes: base?.bytes ?? 0, afterBytes: after?.bytes ?? 0, ...(base ? { beforeBlob: base.blob } : {}), ...(after ? { afterBlob: after.blob } : {}) })
  }
  const directories = manifest.directories ? [...new Set([...manifest.directories, ...currentDirectories])].filter(name => manifest.directories!.includes(name) !== currentDirectories.has(name)).map(name => ({ path: name, before: manifest.directories!.includes(name), after: currentDirectories.has(name) })) : []
  const fileVersions = [...current].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, value.checksum])
  const fingerprint = hash(JSON.stringify(manifest.directories ? [fileVersions, [...currentDirectories].sort()] : fileVersions))
  return { changes: changes.sort((a, b) => a.path.localeCompare(b.path)), fingerprint, directories }
}
