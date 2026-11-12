/** Host-visible structured workspace plan metadata.
 *
 * This contract is deliberately data-only.  It is safe to persist in task
 * receipts and to expose in chat status views; it never carries checkpoint
 * messages, file contents, or model HTML.
 */
export type WorkspacePlanStepStatus = 'pending' | 'in_progress' | 'completed'

export interface WorkspacePlanStep {
  id: string
  title: string
  status: WorkspacePlanStepStatus
}

export interface WorkspacePlan {
  steps: WorkspacePlanStep[]
  updatedAt: number
  explanation?: string
}

export interface WorkspaceContextSource {
  path: string
  checksum: string
}

export interface WorkspaceContextView {
  sources: WorkspaceContextSource[]
  refreshedAt: number
  changed?: boolean
  truncated?: boolean
}

export interface WorkspaceBudgetExtensionQuote {
  quoteId: string
  taskId: string
  additionalCalls: number
  estimatedCostUsd: number | null
  maxCalls: number
  maxCostMicros: number
  issuedAt: number
  expiresAt: number
}

export function isWorkspacePlan(value: unknown): value is WorkspacePlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (!Number.isSafeInteger(row.updatedAt) || Number(row.updatedAt) < 0 || !Array.isArray(row.steps) || row.steps.length > 32) return false
  if (row.explanation !== undefined && (typeof row.explanation !== 'string' || row.explanation.length > 1_000)) return false
  return row.steps.every((step) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false
    const item = step as Record<string, unknown>
    return typeof item.id === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/u.test(item.id)
      && typeof item.title === 'string' && item.title.length >= 1 && item.title.length <= 240
      && (item.status === 'pending' || item.status === 'in_progress' || item.status === 'completed')
  })
}

export function isWorkspaceContextView(value: unknown): value is WorkspaceContextView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (!Number.isSafeInteger(row.refreshedAt) || Number(row.refreshedAt) < 0 || !Array.isArray(row.sources) || row.sources.length > 128) return false
  if (row.changed !== undefined && typeof row.changed !== 'boolean') return false
  if (row.truncated !== undefined && typeof row.truncated !== 'boolean') return false
  return row.sources.every((source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return false
    const item = source as Record<string, unknown>
    return typeof item.path === 'string' && item.path.length >= 1 && item.path.length <= 240
      && /^[A-Za-z0-9_.\-/]+$/u.test(item.path)
      && typeof item.checksum === 'string' && /^[a-f0-9]{64}$/u.test(item.checksum)
  })
}

