/** Host-owned result shape. Shared by closed-board and browser delivery. */
export interface AgentCanvasItemInput {
  itemId: string
  artifactId: string
  kind: 'image' | 'video' | 'audio' | 'text'
  x: number; y: number; w: number; h: number
  name: string
  text?: string; src?: string; mime?: string
  naturalWidth?: number; naturalHeight?: number; duration?: number
}

export function canonicalAgentCanvasItem(entry: AgentCanvasItemInput, taskId: string): Record<string, unknown> {
  const { itemId, artifactId, ...data } = entry
  // Internal slot metadata is not part of the persisted object.
  delete (data as Record<string, unknown>).slotId
  delete (data as Record<string, unknown>).index
  return JSON.parse(JSON.stringify({
    ...data, id: itemId, prompt: `Agent ${taskId}`,
    agentTaskId: taskId, agentOperationId: 'canvas.create_results', agentArtifactId: artifactId,
    ...(entry.kind === 'text' ? { fontSize: 15 } : {}),
  })) as Record<string, unknown>
}

/** Property order must not create conflicts; every persisted property counts. */
export function canvasVersion(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canvasVersion).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canvasVersion(item)}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

export interface WorkspaceCanvasChange {
  itemId: string
  operationId: string
  after: Record<string, unknown>
  /** Absent on legacy created objects. Existing content has an exact original. */
  before?: Record<string, unknown> | null
  linkedFile?: { path: string; beforeChecksum: string | null; afterChecksum?: string }
  delivered: boolean
  applied: boolean
  index?: number
}
