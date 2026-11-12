import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const exec = promisify(execFile)

/** Git is a Host preparation tool. No hooks, filters, checkout or network. */
export async function prepareGitWorktree(source: string, root: string): Promise<{ executable: string; repository: string; head: string } | undefined> {
  let executable: string | undefined
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory || path.resolve(directory).startsWith(path.resolve(source) + path.sep)) continue
    const candidate = path.resolve(directory, process.platform === 'win32' ? 'git.exe' : 'git')
    const info = await fs.lstat(candidate).catch(() => null)
    if (info?.isFile() && !info.isSymbolicLink()) { executable = await fs.realpath(candidate); break }
  }
  if (!executable) return undefined
  const privateDir = path.dirname(root), hooks = path.join(privateDir, 'empty-hooks'), globalConfig = path.join(privateDir, 'empty-git-config')
  await fs.mkdir(hooks, { recursive: true }); await fs.writeFile(globalConfig, '')
  const env = {
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.WINDIR ?? 'C:\\Windows',
    PATH: path.dirname(executable), TEMP: privateDir, TMP: privateDir, USERPROFILE: privateDir, HOME: privateDir,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  }
  const run = (args: string[]) => exec(executable!, ['-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', source, ...args], { env, windowsHide: true, timeout: 10000, maxBuffer: 16000 })
  const repository = await run(['rev-parse', '--show-toplevel']).then(row => path.resolve(row.stdout.trim())).catch(() => undefined)
  if (!repository || repository.toLowerCase() !== path.resolve(source).toLowerCase()) return undefined
  const head = (await run(['rev-parse', 'HEAD'])).stdout.trim()
  if (!/^[a-f0-9]{40,64}$/u.test(head)) return undefined
  // A crash during preparation can leave the already registered empty tree.
  if (await fs.lstat(path.join(root, '.git')).then(info => info.isFile()).catch(() => false)) {
    const savedHead = (await run(['-C', root, 'rev-parse', 'HEAD'])).stdout.trim()
    return { executable, repository, head: savedHead }
  }
  await run(['worktree', 'add', '--detach', '--no-checkout', root, head])
  return { executable, repository, head }
}
