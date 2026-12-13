/** One structured studio step shown inside an Assistant turn timeline. */
export interface WorkspaceTaskActivityItem {
  id: string
  kind: 'commentary' | 'explore' | 'read' | 'edit' | 'canvas' | 'media' | 'package' | 'plan' | 'context' | 'review' | 'system'
  label: string
  detail?: string
  status: 'running' | 'done' | 'error'
  startedAt?: number
  finishedAt?: number
}

/** Metadata only: file contents and private checkpoint state never enter chat views. */
export interface WorkspaceChatTaskView {
  cycleStatus?:'running'|'paused'|'blocked'|'ready'|'stopped'
  contentPackage?: {directory:string;archivePath:string;files:number;edit?:true;selectable?:true}
  contentPackageReview?: import('../workspace-changes/contentPackage.js').ContentPackageReview
  materialRevision?: boolean
  taskId: string
  /** Host revision used to approve the exact reviewed proposal. */
  revision?: number
  state: string
  canPause: boolean
  canResume: boolean
  canCancel: boolean
  completedOperations: number
  modelCallsUsed: number
  modelCallsLimit: number
  recoveryCount: number
  lastRecoveryAt?: number
  progressText?: string
  error?: string
  assistantMode?: 'act' | 'plan'
  effort?: 'low' | 'medium' | 'high'
  startedAt?: number
  finishedAt?: number
  commentary?: string
  activities?: WorkspaceTaskActivityItem[]
  /** Host-validated structured plan metadata; checkpoint contents never enter this view. */
  plan?: {
    steps: Array<{
      id: string
      title: string
      status: 'pending' | 'in_progress' | 'completed'
    }>
    updatedAt: number
    explanation?: string
  }
  /** Fresh Host-owned project-context provenance, without file contents. */
  context?: {
    sources: Array<{ path: string; checksum: string }>
    refreshedAt: number
    changed?: boolean
    truncated?: boolean
  }
  /** True when the fixed call/cost allowance stopped the task before completion. */
  budgetExhausted?: boolean
  /** True only while a paused workspace task can accept an explicit new quote. */
  canExtendBudget?: boolean
  commandsEnabled?: boolean
  canvasInputCount?: number
  canvasItemIds?: string[]
  filesystemChanges?: boolean
  draft?: { status: import('../workspace-drafts/contract.js').WorkspaceDraftStatus; mode: 'copy' | 'git-worktree' }
  imageReview?: import('../workspace-changes/image.js').WorkspaceImageReview
  imageSeriesReview?: import('../workspace-changes/image.js').WorkspaceImageSeriesReview
}

/** Short-lived Host quote for one explicit allowance extension. */
export interface WorkspaceBudgetQuote {
  quoteId: string
  taskId: string
  additionalCalls: number
  estimatedCostUsd: number | null
  maxCalls: number
  maxCostMicros: number
  issuedAt: number
  expiresAt: number
}

export function isWorkspaceChatTaskView(value: unknown): value is WorkspaceChatTaskView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row.taskId === 'string' && /^[A-Za-z0-9_-]{1,100}$/u.test(row.taskId)
    && (row.revision === undefined || typeof row.revision === 'number' && Number.isSafeInteger(row.revision) && row.revision >= 0)
    && typeof row.state === 'string' && row.state.length <= 100
    && ['canPause', 'canResume', 'canCancel'].every(key => typeof row[key] === 'boolean')
    && ['completedOperations', 'modelCallsUsed', 'modelCallsLimit', 'recoveryCount'].every(key =>
      typeof row[key] === 'number' && Number.isSafeInteger(row[key]) && (row[key] as number) >= 0)
    && (row.lastRecoveryAt === undefined || typeof row.lastRecoveryAt === 'number' && Number.isSafeInteger(row.lastRecoveryAt) && row.lastRecoveryAt >= 0)
    && (row.progressText === undefined || typeof row.progressText === 'string' && row.progressText.length <= 500)
    && (row.error === undefined || typeof row.error === 'string' && row.error.length <= 2000)
    && (row.plan === undefined || isWorkspacePlan(row.plan))
    && (row.context === undefined || isWorkspaceContext(row.context))
    && (row.budgetExhausted === undefined || typeof row.budgetExhausted === 'boolean')
    && (row.canExtendBudget === undefined || typeof row.canExtendBudget === 'boolean')
    && (row.filesystemChanges === undefined || typeof row.filesystemChanges === 'boolean')
    && (row.imageReview === undefined || isImageReview(row.imageReview))
    && (row.imageSeriesReview === undefined || isImageSeriesReview(row.imageSeriesReview))
    && (row.contentPackage === undefined || isContentPackageSummary(row.contentPackage))
    && (row.contentPackageReview === undefined || isContentPackageReview(row.contentPackageReview))
    && (row.assistantMode === undefined || row.assistantMode === 'act' || row.assistantMode === 'plan')
    && (row.effort === undefined || row.effort === 'low' || row.effort === 'medium' || row.effort === 'high')
    && (row.startedAt === undefined || (typeof row.startedAt === 'number' && Number.isSafeInteger(row.startedAt) && row.startedAt >= 0))
    && (row.finishedAt === undefined || (typeof row.finishedAt === 'number' && Number.isSafeInteger(row.finishedAt) && row.finishedAt >= 0))
    && (row.commentary === undefined || (typeof row.commentary === 'string' && row.commentary.length <= 400))
    && (row.activities === undefined || (Array.isArray(row.activities) && row.activities.length <= 80 && row.activities.every(isWorkspaceActivityItem)))
}

const ACTIVITY_KINDS = new Set(['commentary', 'explore', 'read', 'edit', 'canvas', 'media', 'package', 'plan', 'context', 'review', 'system'])

function isWorkspaceActivityItem(value: unknown): value is WorkspaceTaskActivityItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string' && row.id.length >= 1 && row.id.length <= 200
    && typeof row.kind === 'string' && ACTIVITY_KINDS.has(row.kind)
    && typeof row.label === 'string' && row.label.length >= 1 && row.label.length <= 300
    && (row.detail === undefined || (typeof row.detail === 'string' && row.detail.length <= 500))
    && (row.status === 'running' || row.status === 'done' || row.status === 'error')
    && (row.startedAt === undefined || (typeof row.startedAt === 'number' && Number.isSafeInteger(row.startedAt) && row.startedAt >= 0))
    && (row.finishedAt === undefined || (typeof row.finishedAt === 'number' && Number.isSafeInteger(row.finishedAt) && row.finishedAt >= 0))
}

function packagePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 240
    && !value.includes('\\') && !value.includes('\u0000') && !value.includes(':')
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function isContentPackageSummary(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return packagePath(row.directory) && row.archivePath === row.directory + '.zip'
    && (row.edit === undefined || row.edit === true)
    && (row.selectable === undefined || row.selectable === true && row.edit === true)
    && Number.isSafeInteger(row.files) && Number(row.files) >= (row.selectable ? 0 : row.edit ? 2 : 4) && Number(row.files) <= 20
}

function isContentPackageReview(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as import('../workspace-changes/contentPackage.js').ContentPackageReview
  const targets=row.edit?.targets,batch=targets!==undefined
  const target=(v:unknown):boolean=>{if(!v||typeof v!=='object'||Array.isArray(v))return false;const t=v as Record<string,unknown>;return Number.isSafeInteger(t.materialIndex)&&Number(t.materialIndex)>=0&&Number(t.materialIndex)<6&&['1:1','9:16'].includes(String(t.format))&&[t.imageItemId,t.captionItemId].every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,100}$/u.test(id))}
  if(batch&&(!Array.isArray(targets)||targets.length<2||targets.length>12||!targets.every(target)||new Set(targets.map(t=>t.imageItemId)).size!==targets.length||!['materialIndex','format','imageItemId','captionItemId'].every(k=>targets[0]![k as keyof typeof targets[0]]===row.edit![k as keyof typeof row.edit])))return false
  const expected=Array.isArray(row.items)?[...new Set(row.items.flatMap(item=>Array.isArray(item?.paths)?item.paths:[])),row.directory+'/manifest.json',row.archivePath]:[]
  return typeof row.reviewId === 'string' && /^[A-Za-z0-9_-]{1,160}$/u.test(row.reviewId) && row.revision === 1
    && (row.edit === undefined || row.edit && typeof row.edit.baseTaskId === 'string' && /^[A-Za-z0-9_-]{1,100}$/u.test(row.edit.baseTaskId) && Number.isSafeInteger(row.edit.materialIndex) && row.edit.materialIndex >= 0 && row.edit.materialIndex < 6 && ['1:1','9:16'].includes(row.edit.format) && ['centre','north','south','east','west'].includes(row.edit.position) && [row.edit.imageItemId,row.edit.captionItemId].every(id=>typeof id==='string' && /^[A-Za-z0-9_-]{1,100}$/u.test(id)))
    && packagePath(row.directory) && row.archivePath === row.directory + '.zip'
    && ['contain', 'cover'].includes(row.fit) && typeof row.background === 'string' && /^#[a-f0-9]{6}$/iu.test(row.background)
    && Array.isArray(row.formats) && row.formats.length >= 1 && row.formats.length <= 2
    && new Set(row.formats.map(f => f?.id)).size === row.formats.length
    && row.formats.every(f => f && f.width === 1080 && (f.id === '1:1' && f.height === 1080 || f.id === '9:16' && f.height === 1920))
    && Array.isArray(row.items) && row.items.length >= 1 && row.items.length <= (batch?12:6)
    && (!batch||row.items.length===targets!.length)
    && row.items.every((item,index) => item && typeof item.itemId === 'string' && item.itemId.length <= 100
      && typeof item.name === 'string' && item.name.length <= 1000 && typeof item.caption === 'string' && item.caption.length <= 1200
      && typeof item.sourceSrc === 'string' && /^\/media\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/u.test(item.sourceSrc)
      && Array.isArray(item.paths) && item.paths.length === (batch?2:row.formats.length+1) && item.paths.every(packagePath)
      && (!batch||item.itemId===targets![index]!.imageItemId&&item.variant?.format===targets![index]!.format&&row.formats.some(f=>f.id===item.variant!.format)&&['contain','cover'].includes(item.variant!.fit)&&['centre','north','south','east','west'].includes(item.variant!.position)&&/^#[a-f0-9]{6}$/iu.test(item.variant!.background)))
    && Array.isArray(row.files) && row.files.length === expected.length && row.files.length<=20
    && new Set(row.files).size === row.files.length && row.files.every(packagePath)
    && JSON.stringify(row.files) === JSON.stringify(expected)
}

function isImageSeriesReview(value:unknown):boolean {
  if(!value||typeof value!=='object'||Array.isArray(value))return false
  const row=value as Record<string,unknown>
  return typeof row.reviewId==='string'&&row.reviewId.length<=160&&Number.isSafeInteger(row.revision)&&Number(row.revision)>0&&Number.isSafeInteger(row.estimateMicros)&&Number(row.estimateMicros)>0
    &&Array.isArray(row.items)&&(row.materialRevision===true?row.items.length===1:row.materialRevision===undefined&&row.items.length>=2&&row.items.length<=6)&&row.items.every(item=>isImageReview({...item,reviewId:row.reviewId,revision:row.revision}))
}

function isImageReview(value:unknown):boolean {
  if(!value||typeof value!=='object'||Array.isArray(value))return false
  const row=value as Record<string,unknown>
  return ['reviewId','modelName','path','prompt','sourceSrc'].every(key=>typeof row[key]==='string'&&(row[key] as string).length>0&&(row[key] as string).length<=16_000)
    && Number.isSafeInteger(row.revision)&&Number(row.revision)>=1&&Number.isSafeInteger(row.estimateMicros)&&Number(row.estimateMicros)>0
    && String(row.sourceSrc).startsWith('/media/')&&!String(row.sourceSrc).includes('..')
}

function isWorkspacePlan(value: unknown): value is NonNullable<WorkspaceChatTaskView['plan']> {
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

function isWorkspaceContext(value: unknown): value is NonNullable<WorkspaceChatTaskView['context']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (!Number.isSafeInteger(row.refreshedAt) || Number(row.refreshedAt) < 0 || !Array.isArray(row.sources) || row.sources.length > 128) return false
  if (row.changed !== undefined && typeof row.changed !== 'boolean') return false
  if (row.truncated !== undefined && typeof row.truncated !== 'boolean') return false
  return row.sources.every((source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return false
    const item = source as Record<string, unknown>
    return typeof item.path === 'string' && item.path.length >= 1 && item.path.length <= 240
      && !item.path.includes('\u0000') && !item.path.startsWith('/') && !item.path.includes('\\')
      && !item.path.split('/').some((part) => part === '..' || part === '')
      && typeof item.checksum === 'string' && /^[a-f0-9]{64}$/u.test(item.checksum)
  })
}
