import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { config } from '../config.js'
import { AgentToolError } from '../agents/tool-shared.js'
import type { WorkspaceProgram } from '../../../packages/workspace-exec/contract.js'
import { hash, readJson, atomicJson, safePath } from './io.js'

const exec = promisify(execFile)
const sourceRoot = fileURLToPath(new URL('./windows/', import.meta.url))
export class WorkspaceExecRuntime {
  private prepared?: Promise<string>
  constructor(private readonly root = path.join(config.runtimeDir, 'workspace-exec')) {}
  async helper(): Promise<string> {
    if (!this.prepared) {
      const pending = this.compile().catch((error) => {
        if (this.prepared === pending) this.prepared = undefined
        throw error
      })
      this.prepared = pending
    }
    return this.prepared
  }
  private async compileInto(baseRoot: string, files: string[], digest: string): Promise<string> {
    const dir = path.join(baseRoot, digest.slice(0, 24)), binary = path.join(dir, 'canai-workspace-sandbox.exe')
    const pin = await readJson<{ hash: string }>(path.join(dir, 'pin.json'))
    if (pin && await fs.readFile(binary).then(bytes => hash(bytes) === pin.hash).catch(() => false)) return binary
    const compiler = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    await fs.access(compiler).catch(() => { throw new AgentToolError('WORKSPACE_EXEC_UNAVAILABLE', 'Windows .NET Framework compiler is unavailable; commands remain disabled') })
    await fs.mkdir(dir, { recursive: true })
    const tmpBinary = path.join(dir, `canai-workspace-sandbox.${process.pid}.${Date.now()}.tmp.exe`)
    try {
      await exec(compiler, ['/nologo', '/target:exe', '/platform:x64', '/reference:System.Web.Extensions.dll', `/out:${tmpBinary}`, ...files], { windowsHide: true, timeout: 30000, maxBuffer: 200_000 })
      const compiledHash = hash(await fs.readFile(tmpBinary))
      await fs.rename(tmpBinary, binary).catch(async () => {
        const existing = await fs.readFile(binary).catch(() => null)
        if (!existing || hash(existing) !== compiledHash) {
          await fs.copyFile(tmpBinary, binary)
        }
      })
      await atomicJson(path.join(dir, 'pin.json'), { sourceHash: digest, hash: compiledHash })
    } finally {
      await fs.rm(tmpBinary, { force: true }).catch(() => undefined)
    }
    return binary
  }
  private async canRunAtMediumIntegrity(binary: string): Promise<boolean> {
    return exec(binary, ['--check-integrity'], { windowsHide: true, timeout: 5000 }).then(() => true).catch(() => false)
  }
  private async compile(): Promise<string> {
    if (process.platform !== 'win32') throw new AgentToolError('WORKSPACE_EXEC_UNAVAILABLE', 'Isolated project commands are currently supported on Windows')
    const files = ['Native.cs', 'Container.cs', 'Program.cs'].map(name => path.join(sourceRoot, name))
    const digest = hash(Buffer.concat(await Promise.all(files.map(file => fs.readFile(file)))))
    const primary = await this.compileInto(this.root, files, digest)
    if (await this.canRunAtMediumIntegrity(primary)) return primary
    const fallbackRoot = path.join(os.tmpdir(), 'canai-workspace-exec')
    if (path.resolve(fallbackRoot).toLowerCase() !== path.resolve(this.root).toLowerCase()) {
      const fallback = await this.compileInto(fallbackRoot, files, digest)
      if (await this.canRunAtMediumIntegrity(fallback)) return fallback
    }
    return primary
  }
  async programs(): Promise<Array<{ id: WorkspaceProgram; label: string }>> {
    if (process.platform !== 'win32') return []
    const rows: Array<{ id: WorkspaceProgram; label: string }> = [{ id: 'node', label: 'Node.js' }]
    if (await this.program('ffmpeg').catch(() => null)) rows.push({ id: 'ffmpeg', label: 'FFmpeg' })
    if (await this.program('python').catch(() => null)) rows.push({ id: 'python', label: 'Python' })
    return rows
  }
  async program(program: WorkspaceProgram): Promise<string> {
    let candidates: string[]
    if (program === 'node') candidates = [process.execPath]
    else if (program === 'ffmpeg') candidates = [path.join(config.runtimeDir, 'media-tools', 'ffmpeg.exe'), path.join(process.env.SystemRoot ?? 'C:\\Windows', 'ffmpeg.exe')]
    else {
      candidates = []
      for (const dir of (process.env.PATH ?? '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, 'python.exe'))
    }
    for (const candidate of candidates) {
      const info = await fs.lstat(candidate).catch(() => null)
      if (info?.isFile() && !info.isSymbolicLink() && path.extname(candidate).toLowerCase() === '.exe') return fs.realpath(candidate)
    }
    throw new AgentToolError('WORKSPACE_EXEC_PROGRAM_UNAVAILABLE', `The installed ${program} runtime is unavailable`)
  }
  async stage(program: WorkspaceProgram, work: string): Promise<string> {
    const source = await this.program(program), targetDir = path.join(work, '.canai-runtime', program)
    await safePath(work, `.canai-runtime/${program}`, true, true)
    await fs.mkdir(targetDir, { recursive: true })
    // Python needs its adjacent standard library; use an actual installation,
    // never a store alias, npm wrapper, downloader or implicit package install.
    if (program === 'python') {
      let copied = 0, total = 0
      const copy = async (from: string, to: string, depth: number): Promise<void> => {
        if (depth > 24) throw new AgentToolError('WORKSPACE_EXEC_PROGRAM_UNAVAILABLE', 'The Python installation exceeds its staging depth limit')
        await fs.mkdir(to, { recursive: true })
        for (const item of await fs.readdir(from, { withFileTypes: true })) {
          if (['__pycache__', 'Scripts', '.git', 'pip', 'pip-*.dist-info'].includes(item.name)) continue
          const input = path.join(from, item.name), output = path.join(to, item.name)
          if (item.isSymbolicLink()) continue
          await safePath(work, path.relative(work, output).split(path.sep).join('/'), true, true)
          if (item.isDirectory()) await copy(input, output, depth + 1)
          else if (item.isFile()) {
            const info = await fs.stat(input); total += info.size; copied++
            if (copied > 20000 || total > 512 * 1024 * 1024) throw new AgentToolError('WORKSPACE_EXEC_PROGRAM_UNAVAILABLE', 'The Python installation exceeds its staging limit')
            await fs.copyFile(input, output)
          }
        }
      }
      await copy(path.dirname(source), targetDir, 0)
      return path.join(targetDir, path.basename(source))
    }
    const target = path.join(targetDir, path.basename(source))
    await safePath(work, path.relative(work, target).split(path.sep).join('/'), true, true)
    if(program==='node'){
      const preload=path.join(targetDir,'sandbox-node-preload.cjs'),bytes=await fs.readFile(new URL('./sandbox-node-preload.cjs',import.meta.url))
      await safePath(work,'.canai-runtime/node/sandbox-node-preload.cjs',true,true)
      if(!await fs.readFile(preload).then(current=>hash(current)===hash(bytes)).catch(()=>false))await fs.writeFile(preload,bytes)
    }
    const sourceHash = hash(await fs.readFile(source))
    if (await fs.readFile(target).then(bytes => hash(bytes) === sourceHash).catch(() => false)) return target
    await fs.rm(target, { force: true })
    await fs.copyFile(source, target)
    return target
  }
  environment(work: string, executable: string): Record<string, string> {
    return {
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.WINDIR ?? 'C:\\Windows',
      TEMP: path.join(work, '.canai-home'), TMP: path.join(work, '.canai-home'), USERPROFILE: path.join(work, '.canai-home'),
      APPDATA: path.join(work, '.canai-home'), LOCALAPPDATA: path.join(work, '.canai-home'), PATH: path.dirname(executable),
      ComSpec: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      npm_config_cache: path.join(work, '.canai-home', 'npm-cache'),
      npm_config_update_notifier: 'false',
      NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main'+(path.basename(executable).toLowerCase()==='node.exe'?' --require='+JSON.stringify(path.join(path.dirname(executable),'sandbox-node-preload.cjs').replace(/\\/gu,'/')):''),
      CANAI_WORKSPACE_SANDBOX: 'windows-appcontainer',
      NODE_DISABLE_COMPILE_CACHE: '1',
      NODE_ENV: 'production', NO_COLOR: '1', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
    }
  }
  async alive(pid: number, ticks: string, executable: string): Promise<boolean> {
    if (!Number.isInteger(pid) || pid < 1 || !/^\d{10,20}$/u.test(ticks)) return false
    const helper = await this.helper()
    return exec(helper, ['--alive', String(pid), ticks, executable], { windowsHide: true, timeout: 3000 }).then(() => true).catch(() => false)
  }
  async cleanup(runId: string): Promise<void> {
    if (!/^[a-f0-9]{32}$/u.test(runId)) return
    await exec(await this.helper(), ['--cleanup', runId], { windowsHide: true, timeout: 3000 }).catch(() => undefined)
  }
}
