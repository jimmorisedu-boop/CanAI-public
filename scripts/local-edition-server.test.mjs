import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import {
  isLocalServerSourcePath,
  transformLocalServerSource,
} from './local-edition-server.mjs'

function localMcpSource(name) {
  const override = `local-edition/overrides/server/src/mcp/${name}`
  const exported = `server/src/mcp/${name}`
  return fs.existsSync(override) ? override : exported
}

test('local release keeps chat recovery and queue tests without removed Cloud fields', () => {
  const transform = name => transformLocalServerSource(name, fs.readFileSync(name, 'utf8'))
  const runner = transform('server/src/runner.ts')
  assert.doesNotMatch(runner, /child\.cloudJobId/)
  assert.match(runner, /child\.falRequestId/)
  const delivery = transform('server/src/promptChatDelivery.ts')
  assert.doesNotMatch(delivery, /job\.cloudJobId/)
  assert.match(delivery, /Applied saved result/)
  const routes = transform('server/src/routes.ts')
  assert.doesNotMatch(routes, /\bcloudBinding\b/)
  const queue = transform('server/src/generationQueue.test.ts')
  assert.doesNotMatch(queue, /accountCloudRun|CloudAccount|cloudJobId/)
  assert.match(queue, /shutdown leaves pending work unstarted/)
  const host = transform('server/src/agents/host-create.ts')
  assert.match(host, /prepareLlmTask\(\s*taskId,\s*input\.projectRef\.source as 'local'/)
  assert.match(host, /prepareGenerationTask\?\.\(\s*taskId,\s*input\.projectRef\.source as 'local'/)
})

test('exported local replay still deduplicates paid requests within their board', async () => {
  const source = transformLocalServerSource('server/src/idempotency.ts', fs.readFileSync('server/src/idempotency.ts', 'utf8'))
  assert.doesNotMatch(source, /accountCloudQuote/)
  const ts = createRequire(new URL('../server/package.json', import.meta.url))('typescript')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText
  const { findIdempotentReplay } = await import(`data:text/javascript,${encodeURIComponent(compiled)}`)
  const job = { idempotencyKey: 'paid-once', generationRoute: 'local', target: { kind: 'canvas', projectId: 'board-a' } }
  const replay = { idempotencyKey: 'paid-once', generationRoute: 'local', projectId: 'board-a' }
  assert.equal(findIdempotentReplay([job], replay), job)
  assert.equal(findIdempotentReplay([job], { ...replay, projectId: 'board-b' }), undefined)
  assert.equal(findIdempotentReplay([job], { ...replay, idempotencyKey: 'new-request' }), undefined)
  const tests = transformLocalServerSource('server/src/idempotency.test.ts', fs.readFileSync('server/src/idempotency.test.ts', 'utf8'))
  assert.doesNotMatch(tests, /accountCloudQuote/)
  assert.match(tests, /находит повтор по тому же ключу/)
  const generationRoutes = transformLocalServerSource('server/src/routesGeneration.ts', fs.readFileSync('server/src/routesGeneration.ts', 'utf8'))
  assert.doesNotMatch(generationRoutes, /prepareEditionCloudQuote|account-cloud|accountCloudQuote/u)
  assert.match(generationRoutes, /withGenerationIdempotencyLock\(idempotencyScope\(\{ key: routeKey/u)
  assert.match(generationRoutes, /idempotencyAppliesTo\(generationRoute\)/u)
  assert.equal(isLocalServerSourcePath('server/src/runnerCloudParams.test.ts'), false)
})

test('local routes and runner keep validation errors without excluded Cloud dependencies', () => {
  const routes = transformLocalServerSource('server/src/routes.ts', fs.readFileSync('server/src/routes.ts', 'utf8'))
  assert.equal(isLocalServerSourcePath('server/src/cloudFailureBody.ts'), false)
  assert.doesNotMatch(routes, /cloudFailureBody/)
  const runner = transformLocalServerSource('server/src/runner.ts', fs.readFileSync('server/src/runner.ts', 'utf8'))
  assert.doesNotMatch(runner, /\bCloudError\b|\bCloudAccountError\b/)
  assert.match(runner, /err instanceof JobRefsRefusedError\s*\? err\.message\s*: falErrorMessage\(err\)/)
  const guard = transformLocalServerSource('server/src/jobRefsGuard.ts', fs.readFileSync('server/src/jobRefsGuard.ts', 'utf8'))
  assert.doesNotMatch(guard, /cloudJobId|account-cloud|legacy-cloud|target\.source/)
  assert.match(guard, /job\.falRequestId \|\| job\.paidResult\?\.url/)
  assert.match(guard, /validateModelRefs\(job\.model, job\.kind, \[\.\.\.refs\]\)/)
})

test('local server boundary drops Cloud transport files but keeps local host/presence', () => {
  for (const path of [
    'server/src/cloudAccount.ts',
    'server/src/cloudBoardGateway.ts',
    'server/src/agents/cloud-api.ts',
    'server/src/boardCopyManifest.ts',
    'server/src/accountCloudRun.ts',
  ]) assert.equal(isLocalServerSourcePath(path), false, path)
  for (const path of [
    'server/src/index.ts',
    'server/src/boardPresence.ts',
    'server/src/canvasDelivery.ts',
    'server/src/continuityRoutes.ts',
    'server/src/agents/routes.ts',
    'server/src/diagnosticRoutes.ts',
  ]) assert.equal(isLocalServerSourcePath(path), true, path)
  assert.equal(isLocalServerSourcePath('../server/src/index.ts'), false)
  assert.equal(isLocalServerSourcePath('C:/repo/server/src/index.ts'), false)
})

test('local project materials retain their routes and tests without authenticated Cloud dependencies', () => {
  const override = 'local-edition/overrides/server/src/projectWorkspaceRoutes.ts'
  const overlay = fs.readFileSync(fs.existsSync(override) ? override : 'server/src/projectWorkspaceRoutes.ts', 'utf8')
  assert.match(overlay, /workspace\/materials/u)
  assert.match(overlay, /workspace\/events/u)
  assert.doesNotMatch(overlay, /cloudAccount|workspaceRequest|workspaceStream/u)
  const tests = fs.readFileSync('server/src/projectWorkspace.test.ts', 'utf8')
  assert.doesNotMatch(tests, /from ['"]\.\/cloud/u)
  const pkg = JSON.parse(transformLocalServerSource('server/package.json', fs.readFileSync('server/package.json', 'utf8')))
  assert.match(pkg.scripts['test:workspace'], /src\/projectWorkspace\.test\.ts/u)
  assert.doesNotMatch(pkg.scripts['test:workspace'], /cloudProjectWorkspace/u)
})

test('local server transform preserves presence, agent startup, and local routes', () => {
  const index = transformLocalServerSource('server/src/index.ts', fs.readFileSync('server/src/index.ts', 'utf8'))
  assert.match(index, /startPresenceWarmup\(\)/u)
  assert.match(index, /startAgentRuntime\(\)/u)
  assert.match(index, /agentHost\.close\(\)/u)
  assert.doesNotMatch(index, /attachCloudBoardGateway|cloudAccountRuntime|startCloudWarmup/u)

  const delivery = transformLocalServerSource('server/src/canvasDelivery.ts', fs.readFileSync('server/src/canvasDelivery.ts', 'utf8'))
  assert.match(delivery, /presenceWarmingUp\(\)/u)
  assert.match(delivery, /boardBusy\(target\.projectId\)/u)
  assert.doesNotMatch(delivery, /source\?: 'local' \| 'cloud'/u)

  const routes = transformLocalServerSource('server/src/routes.ts', fs.readFileSync('server/src/routes.ts', 'utf8'))
  assert.match(routes, /createAgentRouter\(agentHost/u)
  assert.match(routes, /mountEditionRoutes\(apiRouter\)/u)
  assert.doesNotMatch(routes, /apiRouter\.use\(['"]\/cloud(?:-|['"])/u)
  assert.doesNotMatch(routes, /createCloud(?:Account|Agent|Assets|Mirror|Personal)/u)

  assert.equal(isLocalServerSourcePath('server/src/cloudRoutesExtension.ts'), false)
  assert.equal(isLocalServerSourcePath('server/src/cloudIndexLifecycle.ts'), false)
  assert.equal(isLocalServerSourcePath('server/src/routesEditionAdapter.ts'), true)
  assert.equal(isLocalServerSourcePath('server/src/indexEditionAdapter.ts'), true)

  const readLocalOverride = (rel) => {
    const override = `local-edition/overrides/${rel}`
    return fs.readFileSync(fs.existsSync(override) ? override : rel, 'utf8')
  }
  const routesAdapter = readLocalOverride('server/src/routesEditionAdapter.ts')
  assert.match(routesAdapter, /createDiagnosticRouter\(\)/u)
  assert.doesNotMatch(routesAdapter, /\/cloud|createCloud|REMOTE_CLOUD_FORBIDDEN|remoteTabletJobWaitDeps|\bisCloudJob\b|cloudJobFailure/u)

  const indexAdapter = readLocalOverride('server/src/indexEditionAdapter.ts')
  assert.doesNotMatch(indexAdapter, /INTERNAL_PAIRING_HEADER|cloudTabletPairing|attachCloudBoardGateway|cloudAccountRuntime|startCloudWarmup/u)

  const generationRoutes = fs.readFileSync('server/src/routesGeneration.ts', 'utf8')
  assert.doesNotMatch(generationRoutes, /\bcloudBinding\b|cloudFailureBody|accountCloudQuote|\/api\/cloud/u)
})

test('diagnostics and API smoke retain local behavior while Cloud endpoints are 404', () => {
  const diagnostics = transformLocalServerSource('server/src/diagnosticRoutes.ts', fs.readFileSync('server/src/diagnosticRoutes.ts', 'utf8'))
  assert.match(diagnostics, /req\.body\?\.mode !== 'bundle'/u)
  assert.match(diagnostics, /buildDiagnosticReport\(input\)/u)
  assert.doesNotMatch(diagnostics, /CloudAccount|sendDiagnosticReport|teamConnected/u)

  const smoke = transformLocalServerSource('server/src/apiSmoke.test.ts', fs.readFileSync('server/src/apiSmoke.test.ts', 'utf8'))
  assert.match(smoke, /fetch\(`\$\{base\}\/api\/cloud-account`\)/u)
  assert.match(smoke, /cloudAccount\.status, 404/u)
  assert.match(smoke, /legacyCloudConnect\.status, 404/u)
  assert.match(smoke, /\/api\/edit-sessions/u)
  assert.match(smoke, /firstPairIds\[0\], firstPairIds\[1\]/u)
  assert.match(smoke, /cloudRefused\.status, 400/u)
  assert.doesNotMatch(smoke, /cloudFirst|cloudReplay/u)
})

test('legacy shared jobs are ignored or terminally rejected before local execution', () => {
  const jobs = transformLocalServerSource('server/src/jobs.ts', fs.readFileSync('server/src/jobs.ts', 'utf8'))
  assert.match(jobs, /function isLegacyCloudJob/u)
  assert.match(jobs, /document\.jobs\.filter\(\(value\) => !isLegacyCloudJob\(value\)\)/u)
  assert.match(jobs, /value\.source === undefined \|\| value\.source === 'local'/u)

  const runner = transformLocalServerSource('server/src/runner.ts', fs.readFileSync('server/src/runner.ts', 'utf8'))
  assert.match(runner, /legacyTargetSource === 'cloud'/u)
  assert.match(runner, /legacyRoute === 'account-cloud'/u)
  assert.match(runner, /cannot resume a shared Cloud generation/u)
  assert.doesNotMatch(runner, /runViaAccountCloud|cloudClient|cloudAccountRuntime/u)
})

test('local job views redact provider recovery internals and frozen private chat sources for every job', async () => {
  const wait = transformLocalServerSource('server/src/jobWait.ts', fs.readFileSync('server/src/jobWait.ts', 'utf8'))
  assert.match(wait, /delete publicJob\.falEndpoint/u)
  assert.match(wait, /delete publicJob\.falRequestId/u)
  assert.match(wait, /delete publicJob\.paidResult/u)
  const ts = createRequire(new URL('../server/package.json', import.meta.url))('typescript')
  const compiled = ts.transpileModule(wait, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  const { publicLocalJob } = await import(`data:text/javascript,${encodeURIComponent(compiled)}`)
  const view = publicLocalJob({
    id: 'job01',
    kind: 'text',
    prompt: 'User request',
    refs: [],
    mediaReviewJobs: ['mr-1'],
    mediaReviewParent: 'parent-1',
    mediaReviewPhase: 'scan',
    workspaceMediaScope: 'folder',
    workspaceProjectId: 'p1',
    workspaceTaskId: 'wt-1',
    target: { kind: 'prompt-chat', preparation: { prompt: 'PRIVATE_CONTEXT', refs: ['PRIVATE_REFERENCE'] } },
  })
  assert.equal('target' in view, false)
  assert.equal('mediaReviewJobs' in view, false)
  assert.equal('mediaReviewParent' in view, false)
  assert.equal('mediaReviewPhase' in view, false)
  assert.equal('workspaceMediaScope' in view, false)
  assert.equal('workspaceProjectId' in view, false)
  assert.equal('workspaceTaskId' in view, false)
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE_CONTEXT|PRIVATE_REFERENCE|preparation/u)

  const compactView = publicLocalJob({
    id: 'job-compact',
    kind: 'text',
    prompt: 'Summarize',
    refs: [],
    params: { system_prompt: 'SECRET' },
    target: { kind: 'prompt-chat-compaction', projectId: 'board-a', conversationId: 'c1' },
  })
  assert.equal('target' in compactView, false)
  assert.equal('params' in compactView, false)

  const canvasTarget = { kind: 'canvas', projectId: 'board-a', placeholderId: 'result-slot' }
  const canvas = publicLocalJob({ id: 'job02', kind: 'text', prompt: 'Ready output', refs: [], target: canvasTarget })
  assert.deepEqual(canvas.target, canvasTarget, 'normal canvas results keep their delivery target')
})

test('local server package scripts remove excluded Cloud tests but keep local smoke/presence tests', () => {
  const source = JSON.stringify({ scripts: {
    pretest: 'tsx --test src/diagnosticReport.test.ts src/boardPresence.test.ts src/cloudRoute.test.ts',
    test: 'tsx --test src/apiSmoke.test.ts src/agents/host.test.ts src/cloudAccount.test.ts',
  } })
  const output = JSON.parse(transformLocalServerSource('server/package.json', source))
  assert.match(output.scripts.pretest, /diagnosticReport\.test\.ts/u)
  assert.match(output.scripts.pretest, /boardPresence\.test\.ts/u)
  assert.doesNotMatch(output.scripts.pretest, /cloudRoute/u)
  assert.match(output.scripts.test, /apiSmoke\.test\.ts/u)
  assert.match(output.scripts.test, /agents\/host\.test/u)
  assert.doesNotMatch(output.scripts.test, /cloudAccount/u)
})

test('local transformations are idempotent for already-local source', () => {
  for (const path of [
    'server/src/agents/host-create.ts',
    'server/src/idempotency.ts',
    'server/src/idempotency.test.ts',
    'server/src/generationQueue.test.ts',
    'server/src/promptChatStorage.test.ts',
    'server/src/promptChatDelivery.ts',
    'server/src/runner.ts',
    'server/src/index.ts',
    'server/src/routes.ts',
    'server/src/jobs.ts',
    'server/src/diagnosticRoutes.ts',
    'server/src/apiSmoke.test.ts',
    'server/src/canvasActionRoutes.ts',
    'server/src/canvasActionRoutes.test.ts',
    'server/src/remoteAccess.test.ts',
  ]) {
    const source = fs.readFileSync(path, 'utf8')
    const once = transformLocalServerSource(path, source)
    const twice = transformLocalServerSource(path, once)
    assert.equal(twice, once, path)
  }
})

test('local server transforms keep tabletDailyLimit while stripping cloud pairing and cloud tablet boundaries', () => {
  const indexOut = transformLocalServerSource('server/src/index.ts', fs.readFileSync('server/src/index.ts', 'utf8'))
  assert.doesNotMatch(indexOut, /INTERNAL_PAIRING_HEADER|cloudTabletPairing/u)

  const routesOut = transformLocalServerSource('server/src/routes.ts', fs.readFileSync('server/src/routes.ts', 'utf8'))
  assert.doesNotMatch(routesOut, /REMOTE_CLOUD_FORBIDDEN|remoteTabletJobWaitDeps|\bisCloudJob\b|cloudJobFailureStatus|\bfunction cloudJobFailure\b/u)

  const storageTestOut = transformLocalServerSource('server/src/promptChatStorage.test.ts', fs.readFileSync('server/src/promptChatStorage.test.ts', 'utf8'))
  assert.doesNotMatch(storageTestOut, /cloudPromptChatView\.js/u)

  const actionsOut = transformLocalServerSource('server/src/canvasActionRoutes.ts', fs.readFileSync('server/src/canvasActionRoutes.ts', 'utf8'))
  assert.match(actionsOut, /tabletDailyLimit/u)
  assert.doesNotMatch(actionsOut, /REMOTE_CLOUD_FORBIDDEN|source === 'cloud'/u)

  const actionsTestOut = transformLocalServerSource('server/src/canvasActionRoutes.test.ts', fs.readFileSync('server/src/canvasActionRoutes.test.ts', 'utf8'))
  assert.match(actionsTestOut, /TABLET_DAILY_LIMIT/u)
  assert.doesNotMatch(actionsTestOut, /REMOTE_CLOUD_FORBIDDEN|isCloudConfigured/u)

  const remoteTestOut = transformLocalServerSource('server/src/remoteAccess.test.ts', fs.readFileSync('server/src/remoteAccess.test.ts', 'utf8'))
  assert.match(remoteTestOut, /svgUpload\.status, 400/u)
  assert.doesNotMatch(remoteTestOut, /cloudGen/u)
})

test('local MCP overrides keep voice notes and local tools without Cloud bridge imports', () => {
  const files = [
    'boardHelpers.ts', 'server.ts', 'toolsBatch.ts', 'toolsBoard.ts', 'toolsCanvas.ts',
    'toolsGenerate.ts', 'toolsSequence.ts', 'types.ts', 'toolsNotes.ts', 'noteHelpers.ts', 'notesTools.test.ts',
  ]
  for (const name of files) {
    const source = fs.readFileSync(localMcpSource(name), 'utf8')
    assert.doesNotMatch(source, /cloudBoardBridge|\/api\/cloud|\/v3\/(?:boards|auth)|board\.isCloud|displayBoardId/u, name)
  }
  const server = fs.readFileSync(localMcpSource('server.ts'), 'utf8')
  assert.match(server, /noteTools/u)
  const notes = fs.readFileSync(localMcpSource('toolsNotes.ts'), 'utf8')
  assert.match(notes, /canvas_get_notes/u)
  assert.match(notes, /canvas_transcribe_audio/u)
  assert.equal(isLocalServerSourcePath('server/src/mcp/cloudBoardBridge.ts'), false)
  assert.equal(isLocalServerSourcePath('server/src/mcp/toolsNotes.ts'), true)
  assert.equal(isLocalServerSourcePath('server/src/mcp/notesTools.test.ts'), true)
})
