import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskRecord } from '../agents/types.js'
import type { ToolExecutionContext } from '../agents/tool-shared.js'
import { AgentToolError } from '../agents/tool-shared.js'
import type { WorkspaceFileTools } from '../workspaceFileTools.js'
import { hash, boundedRead, safePath, readJson, atomicJson, relativePath } from './io.js'

export class WorkspaceOutputPublication {
  constructor(private readonly root: string, private readonly files: WorkspaceFileTools) {}
  async publish(task: AgentTaskRecord, work: string, args: Record<string, unknown>, operationId: string, execution?: ToolExecutionContext): Promise<Record<string, unknown>> {
    const source = relativePath(args.path), target = relativePath(args.targetPath)
    if (args.expectedChecksum !== undefined && (typeof args.expectedChecksum !== 'string' || !/^[a-f0-9]{64}$/iu.test(args.expectedChecksum))) throw new AgentToolError('WORKSPACE_EXEC_ARGUMENTS_INVALID', 'expectedChecksum must match the current target file')
    const root = path.join(this.root, hash(task.taskId), hash(operationId)), metadata = path.join(root, 'publication.json'), payload = path.join(root, 'payload')
    const argsHash = hash(JSON.stringify({ source, target, expectedChecksum: args.expectedChecksum }))
    let prior = await readJson<{ argsHash: string; checksum: string; result?: Record<string, unknown> }>(metadata)
    if (prior && prior.argsHash !== argsHash) throw new AgentToolError('OPERATION_CONFLICT', 'This publication already refers to different output files')
    if (prior?.result) return prior.result
    if (!prior) {
      const bytes = await boundedRead(await safePath(work, source))
      await fs.mkdir(root, { recursive: true })
      await fs.writeFile(payload, bytes, { flag: 'wx', mode: 0o600 }).catch(async error => { if (error.code !== 'EEXIST') throw error; if (hash(await boundedRead(payload)) !== hash(bytes)) throw new AgentToolError('OPERATION_CONFLICT', 'The output changed during publication') })
      prior = { argsHash, checksum: hash(bytes) }
      await atomicJson(metadata, prior)
    }
    const bytes = await boundedRead(payload)
    if (hash(bytes) !== prior.checksum) throw new AgentToolError('WORKSPACE_EXEC_FILE_CHANGED', 'The captured output version changed')
    const result = await this.files.publishOutput(task.projectRef.id, target, bytes, operationId, task.workspaceBinding!, args.expectedChecksum as string | undefined, execution)
    // The usual artifact.publish tool accepts this relative task path. It is
    // a private immutable copy, so later commands cannot change the canvas bytes.
    const artifactPath = `published/${hash(operationId).slice(0, 32)}${path.extname(source)}`
    const artifactFile = path.join(task.workspacePath, artifactPath)
    await fs.mkdir(path.dirname(artifactFile), { recursive: true })
    await fs.writeFile(artifactFile, bytes, { flag: 'wx' }).catch(async error => { if (error.code !== 'EEXIST') throw error; if (hash(await boundedRead(artifactFile)) !== prior!.checksum) throw new AgentToolError('OPERATION_CONFLICT', 'The published task artifact changed') })
    const published = { ...result, artifactPath, outputPath: source, committedAt: Date.now() }
    await atomicJson(metadata, { ...prior, result: published })
    return published
  }
}
