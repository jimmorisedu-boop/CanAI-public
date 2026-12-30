import type { Request, Response, Router } from 'express'
import type { CatalogModel } from './catalog.js'
import type { CatalogDefaults } from './catalogLibrary.js'
import { config } from './config.js'
import { createDiagnosticRouter } from './diagnosticRoutes.js'
import type { CanvasJobTarget } from './canvasDelivery.js'
import { selectGenerationRoute, type GenerationRoute } from './generationGate.js'
import { SHORT_ID_RE } from './generationParams.js'
import { jobs, type Job, type JobKind } from './jobs.js'
import type { JobWaitDeps } from './jobWait.js'
import { validateModelRefs } from './modelRefLimits.js'
import type { IncomingRef } from './refs.js'
import type { RegisteredMcpTool } from './mcp/types.js'

const jobWaitDeps: JobWaitDeps = {
  local: (id) => jobs.get(id),
  allLocal: () => jobs.all(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

export function mountEditionRoutes(apiRouter: Router): void {
  apiRouter.use('/diagnostics', createDiagnosticRouter())
}

export async function editionStatusFields(): Promise<Record<string, unknown>> {
  return {}
}

export function isAllowedEditBoardSource(value: unknown): boolean {
  return value === undefined || value === 'local'
}

export function editBoardSourceOption(_boardSource: unknown): Record<string, never> {
  return {}
}

export function parseEditionCanvasTarget(value: unknown): CanvasJobTarget | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.kind !== 'canvas') return undefined
  const nested = raw.projectRef && typeof raw.projectRef === 'object' && !Array.isArray(raw.projectRef)
    ? raw.projectRef as Record<string, unknown>
    : null
  const projectId = nested?.id ?? raw.projectId
  if (typeof projectId !== 'string' || !SHORT_ID_RE.test(projectId)) return undefined
  if (nested?.source !== undefined && nested.source !== 'local') return undefined
  if (typeof raw.placeholderId !== 'string' || !SHORT_ID_RE.test(raw.placeholderId)) return undefined
  return { kind: 'canvas', projectId, placeholderId: raw.placeholderId, source: 'local' }
}

export function isCloudCanvasTarget(_target: CanvasJobTarget | undefined): boolean {
  return false
}

export function rejectRemoteCloudGeneration(_res: Response, _cloudModel: boolean): boolean {
  return false
}

export async function validateEditionGenerationRefs(input: {
  cloudModel: boolean
  resolvedModel: string | undefined
  kind: JobKind
  refs: IncomingRef[]
}): Promise<string | null> {
  return validateModelRefs(input.resolvedModel, input.kind, input.refs)
}

export async function selectEditionGenerationRoute(_target: CanvasJobTarget | undefined): Promise<GenerationRoute> {
  return selectGenerationRoute({
    projectSource: 'local',
    localConfigured: Boolean(config.falKey),
    mockMode: config.mockMode,
  })
}

export function isEditionRouteUnavailable(code: string): boolean {
  return code === 'local-provider-required'
}

export async function prepareEditionCloudQuote(_input: {
  reqBody: Record<string, unknown>
  res: Response
  generationRoute: GenerationRoute
  target: CanvasJobTarget | undefined
  kind: JobKind
  prompt: string
  refs: IncomingRef[]
  resolvedModel: string | undefined
  params: Record<string, unknown>
}): Promise<{ handled: true } | { handled: false; idempotencyKey?: string; applyToJob?: (job: Job) => void }> {
  return { handled: false }
}

export async function handleEditionGetJob(_req: Request, _res: Response): Promise<boolean> {
  return false
}

export function jobWaitDepsForRequest(_res: Response): JobWaitDeps {
  return jobWaitDeps
}

export async function handleEditionCancelJob(_req: Request, _res: Response): Promise<boolean> {
  return false
}

export async function syncEditionModelVisibility(): Promise<void> {
  return Promise.resolve()
}

export function editionCatalogDefaults(
  defaults: CatalogDefaults,
  _models: readonly CatalogModel[],
): CatalogDefaults {
  return defaults
}

export function editionMcpTools(): RegisteredMcpTool[] {
  return []
}

export function editionMcpInstructions(): string {
  return ''
}

export async function editionMcpExtraStatus(): Promise<Record<string, unknown> | undefined> {
  return undefined
}

export function isEditionMcpCloudTarget(_target: CanvasJobTarget | undefined): boolean {
  return false
}

export function withEditionMcpCloudBoardScope<T>(
  _projectId: string,
  _toolName: string,
  fn: () => Promise<T>,
): Promise<T> {
  return fn()
}
