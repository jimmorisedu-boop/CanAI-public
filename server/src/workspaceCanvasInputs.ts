import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentInputItem, AgentGenerationCaptureReceipt } from '../../packages/agent-protocol/index.js'
import type { PromptChatAttachment } from './promptChatTypes.js'
import type { AgentTaskRecord } from './agents/types.js'
import { captureGenerationInputs } from './agents/generation-input-capture.js'
import { loadProjectSnapshot } from './projects.js'
import { mediaFileName, resolveMediaInAsync } from './mediaLayout.js'
import { AgentToolError } from './agents/tool-shared.js'
import { boundedRead, hash, safePath } from './workspace-exec/io.js'

export interface WorkspaceCanvasCapture { inputs: AgentInputItem[]; capturedArtifacts: AgentGenerationCaptureReceipt[]; placement: { x: number; y: number } }
export class WorkspaceCanvasInputs {
  constructor(private readonly mediaDir: string) {}
  async capture(projectId: string, attachments: unknown[]): Promise<WorkspaceCanvasCapture> {
    const saved = await loadProjectSnapshot(projectId)
    const snapshot = saved?.snapshot as { items?: Array<Record<string, unknown>> } | undefined
    if (!saved || !Array.isArray(snapshot?.items)) throw new AgentToolError('WORKSPACE_CANVAS_UNSAVED', 'Save the local board before using its objects in a file task')
    const refs = attachments as PromptChatAttachment[], items = snapshot.items
    const inputs: AgentInputItem[] = [], media: Array<{ itemId: string; kind: 'image' | 'video' | 'audio' }> = [], selected: Array<Record<string, unknown>> = []
    for (const ref of refs) {
      const item = items.find(row => row.id === ref.shapeId)
      if (!item || item.kind !== ref.kind || (ref.kind === 'text' ? String(item.text ?? '').trim() !== ref.text?.trim() : item.src !== ref.src)) throw new AgentToolError('WORKSPACE_CANVAS_CHANGED', 'An attached canvas object changed. Attach its current version again.')
      selected.push(item)
      if (ref.kind === 'text') {
        const text = String(item.text ?? '').trim(), checksum = hash(text)
        inputs.push({ itemId: ref.shapeId, artifactId: `canvas-text-${checksum.slice(0, 40)}`, checksum, revision: 1, kind: 'text', caption: String(item.name || ref.label || 'Canvas text').slice(0, 200), text, canvasTextSource: structuredClone(item) })
      } else media.push({ itemId: ref.shapeId, kind: ref.kind })
    }
    const capturedArtifacts = media.length ? await captureGenerationInputs({ projectRef: { source: 'local', id: projectId }, projectRevision: saved.revision, inputs: media }, this.mediaDir) : []
    for (const row of capturedArtifacts) {
      const item = selected.find(value => value.id === row.itemId)!
      inputs.push({ itemId: row.itemId, artifactId: row.artifact.artifactId, revision: row.artifact.revision, checksum: row.artifact.checksum, kind: row.artifact.kind, caption: row.artifact.caption,
        ...(row.artifact.kind === 'image' ? { canvasImageSource: structuredClone(item) } : {}),
        ...(typeof item.naturalWidth === 'number' || typeof item.w === 'number' ? { width: Number(item.naturalWidth ?? item.w) } : {}),
        ...(typeof item.naturalHeight === 'number' || typeof item.h === 'number' ? { height: Number(item.naturalHeight ?? item.h) } : {}),
      })
    }
    const anchor = selected.length ? selected : items
    const x = anchor.reduce((right, item) => Math.max(right, Number(item.x ?? 0) + Number(item.w ?? 0)), 0) + 80
    const y = anchor.length ? Math.min(...anchor.map(item => Number(item.y ?? 0))) : 80
    return { inputs, capturedArtifacts, placement: { x: Number.isFinite(x) && Math.abs(x) < 9_000_000 ? x : 80, y: Number.isFinite(y) && Math.abs(y) < 9_000_000 ? y : 80 } }
  }
  async stage(task: AgentTaskRecord, work: string): Promise<Record<string, unknown>> {
    const files = []
    await fs.mkdir(path.join(work, 'inputs'), { recursive: true })
    for (let index = 0; index < task.inputs.length; index++) {
      const input = task.inputs[index]!, artifact = task.artifacts.find(row => row.artifactId === input.artifactId && row.revision === input.revision && row.checksum === input.checksum)
      let bytes: Buffer, extension: string
      if (input.kind === 'text' && typeof input.text === 'string') { bytes = Buffer.from(input.text); extension = 'txt' }
      else {
        if (!artifact) throw new AgentToolError('WORKSPACE_CANVAS_INPUT_MISSING', 'The frozen canvas input is unavailable')
        const source = await resolveMediaInAsync(this.mediaDir, mediaFileName(artifact.mediaSrc))
        bytes = await boundedRead(source)
        extension = path.extname(mediaFileName(artifact.mediaSrc)).slice(1)
      }
      if (hash(bytes) !== input.checksum) throw new AgentToolError('WORKSPACE_CANVAS_INPUT_CHANGED', 'The frozen canvas input failed its checksum')
      const relative = `inputs/input-${index + 1}.${/^[a-z0-9]{1,10}$/iu.test(extension) ? extension : 'bin'}`
      const file = await safePath(work, relative, true)
      await fs.writeFile(file, bytes)
      files.push({ path: relative, itemId: input.itemId, kind: input.kind, caption: input.caption, checksum: input.checksum, bytes: bytes.length, ...(input.width ? { width: input.width } : {}), ...(input.height ? { height: input.height } : {}) })
    }
    return { files, count: files.length, originalCanvasObjectsUnchanged: true }
  }
}
