import fs from 'node:fs/promises'
import path from 'node:path'
import type { AgentTaskRecord } from '../agents/types.js'
import type { WorkspaceDraftEngine } from './engine.js'
import { WorkspaceError } from '../projectWorkspace.js'
import { atomicJson, hash, safePath } from '../workspace-exec/io.js'
import { putBlob, readBlob, scanDraft } from './snapshot.js'
import type { DraftManifest } from './types.js'
import type { WorkspaceCheckName } from '../../../packages/workspace-checks/contract.js'

const fail = (message: string) => new WorkspaceError(message, 409, 'WORKSPACE_DRAFT_CONFLICT')
function editable(task: AgentTaskRecord): void {
  if (!task.workspaceDraft || task.state !== 'succeeded' || task.workspaceDraft.application || task.workspaceDraft.status === 'discarded') throw fail('This draft cannot be changed after application starts')
}
export async function resolveOriginalVersion(engine: WorkspaceDraftEngine, task: AgentTaskRecord, filePath: string, requestId: string) {
  editable(task); await engine.assertRoot(task)
  if ((await engine.options.execution.runs.list(task.taskId)).some(row => row.status === 'starting' || row.status === 'running')) throw fail('Wait for the draft command to finish')
  let chosen = task.workspaceDraft!.resolutions?.[requestId]
  if (chosen && chosen.path !== filePath) throw fail('This keep-version request belongs to another path')
  if (chosen?.state === 'done') return engine.review(task)
  const scanned = await scanDraft(task.workspaceDraft!.root)
  if (!chosen && !scanned.changes.some(row => row.path === filePath)) throw fail('The file is not part of this draft')
  if (!chosen) {
    const state = await engine.options.files.inspectVersion(task.projectRef.id, task.workspaceBinding!, filePath)
    const version = state.exists ? await engine.options.files.captureVersion(task.projectRef.id, task.workspaceBinding!, filePath) : null
    chosen = { path: filePath, checksum: version?.checksum ?? null, ...(version ? { blob: await putBlob(engine.owner(task), version.buffer) } : {}), state: 'prepared', at: Date.now() }
    const pin = chosen
    await engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.resolutions ??= {}; entry.workspaceDraft!.resolutions[requestId] = pin }, { type: 'workspace.draft.keep_requested', payload: { requestId, path: filePath, checksum: pin.checksum } })
  }
  const current = await engine.options.files.inspectVersion(task.projectRef.id, task.workspaceBinding!, filePath)
  if (chosen.checksum === null ? current.exists : !current.exists || current.checksum !== chosen.checksum) throw fail('Your original file changed again; review it before keeping a newer version')
  const root = task.workspaceDraft!.root, target = await safePath(root, filePath, true)
  const manifestFile = path.join(engine.owner(task), 'manifest.json'), manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8')) as DraftManifest
  if (chosen.blob) {
    const body = await readBlob(engine.owner(task), chosen.blob)
    await fs.mkdir(path.dirname(target), { recursive: true })
    if (!(await fs.readFile(target).then(bytes => hash(bytes) === chosen!.checksum).catch(() => false))) {
      const temporary = path.join(path.dirname(target), '.canai-keep-' + hash(requestId))
      await fs.writeFile(temporary, body); await fs.rename(temporary, target)
    }
    const base = { path: filePath, checksum: chosen.checksum!, bytes: body.length, blob: chosen.blob }
    manifest.files = [...manifest.files.filter(row => row.path !== filePath), base]
  } else {
    await fs.rm(target, { force: true }); manifest.files = manifest.files.filter(row => row.path !== filePath)
  }
  await atomicJson(manifestFile, manifest)
  const updated = await engine.options.journal.mutate(task.taskId, entry => {
    entry.workspaceDraft!.resolutions![requestId]!.state = 'done'; entry.workspaceDraft!.status = 'ready'
  }, { type: 'workspace.draft.kept_original', payload: { requestId, path: filePath, checksum: chosen.checksum } })
  return engine.review(updated)
}

export async function verifyDraftChecks(engine: WorkspaceDraftEngine, task: AgentTaskRecord, requestId: string) {
  editable(task); await engine.assertRoot(task)
  const required = Array.isArray(task.input.requiredChecks) ? task.input.requiredChecks as WorkspaceCheckName[] : []
  if (!required.length) return engine.review(task)
  const scanned = await scanDraft(task.workspaceDraft!.root), previous = task.workspaceDraft!.verifications?.[requestId]
  if (previous?.state === 'done') return engine.review(task)
  if (previous && previous.fingerprint !== scanned.fingerprint) throw fail('The draft changed during verification; start a fresh verification')
  if (!previous) await engine.options.journal.mutate(task.taskId, entry => {
    entry.workspaceDraft!.verifications ??= {}; entry.workspaceDraft!.verifications[requestId] = { fingerprint: scanned.fingerprint, state: 'requested' }
  }, { type: 'workspace.draft.verification_requested', payload: { requestId, checks: required } })
  const scoped = await engine.scope(task)
  for (const check of required) {
    const operationId = `draft-check-${task.taskId}-${hash(`${requestId}:${check}`).slice(0, 32)}`
    const result = await engine.checks.execute(scoped, 'workspace.run_check', { check }, operationId)
    await engine.options.journal.mutate(task.taskId, () => {}, { type: 'workspace.draft.check_completed', payload: { requestId, check, status: result.status, runId: result.runId } })
    if (result.status !== 'passed') break
  }
  const updated = await engine.options.journal.mutate(task.taskId, entry => { entry.workspaceDraft!.verifications![requestId]!.state = 'done' }, { type: 'workspace.draft.verification_completed', payload: { requestId } })
  return engine.review(updated)
}
