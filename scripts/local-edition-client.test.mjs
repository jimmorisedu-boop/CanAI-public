import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  isLocalClientSourcePath,
  transformLocalClientSource,
} from './local-edition-client.mjs'

test('local chat export retains file review and task paths next to the Cloud API', () => {
  assert.equal(isLocalClientSourcePath('client/src/cloudApi.ts'), false)
  assert.equal(isLocalClientSourcePath('client/src/apiEditionAdapter.ts'), true)
  const apiSource = readFileSync('client/src/api.ts', 'utf8')
  const workspaceSource = readFileSync('client/src/apiWorkspace.ts', 'utf8')
  const adapterOverride = 'local-edition/overrides/client/src/apiEditionAdapter.ts'
  const adapterSource = readFileSync(existsSync(adapterOverride) ? adapterOverride : 'client/src/apiEditionAdapter.ts', 'utf8')
  assert.match(adapterSource, /function editionWorkspaceTaskPath\(/)
  assert.match(adapterSource, /function editionWorkspaceChangePath\(/)
  assert.match(workspaceSource, /workspacePackageCycle:/)
  assert.match(workspaceSource, /controlWorkspacePackageCycle:/)
  assert.doesNotMatch(apiSource, /\bcloudPromptBase\b|export const cloudPromptChatApi|workspaceCloudBoardHead/)
  assert.doesNotMatch(adapterSource, /\bcloudPromptBase\b|export const cloudPromptChatApi|workspaceCloudBoardHead/)
  assert.equal(transformLocalClientSource('client/src/api.ts', apiSource), apiSource)
})

test('local client boundary excludes Cloud, collaboration, and shared-board implementations', () => {
  for (const path of [
    'client/src/spaces/canvas/collaboration/controller.ts',
    'client/src/spaces/canvas/cloudProjectSync.ts',
    'client/src/spaces/canvas/agents/cloudAgentClient.ts',
    'client/src/projects/CloudBoardMembers.tsx',
    'client/src/settings/CloudRouteRow.tsx',
    'client/src/tablet/cloudRuntime.ts',
    'client/src/ui/CloudCommentsButton.tsx',
    'client/src/ui/AppTopbarIndicators.tsx',
    'client/public/help/cloud-boundary-1.svg',
    'client/src/cloudConnection.ts',
    'client/src/spaces/canvas/dockCatalogTestKit.ts',
    'client/src/spaces/canvas/personalDraftStatus.test.tsx',
    'client/src/spaces/canvas/quietReconnect.test.ts',
  ]) assert.equal(isLocalClientSourcePath(path), false, path)
})

test('local client boundary keeps local canvas, generation, editor, workflow, and LAN tablet sources', () => {
  for (const path of [
    'client/src/App.tsx',
    'client/src/api.ts',
    'client/src/spaces/canvas/CanvasSpace.tsx',
    'client/src/spaces/nodes/NodesSpace.tsx',
    'client/src/projects/ProjectsScreen.tsx',
    'client/src/tablet/TabletApp.tsx',
    'client/src/tablet/lanRuntime.ts',
    'client/src/tablet/remoteSession.ts',
    'client/src/help/content/guide.json',
    'client/public/help/tablet-lan-1.svg',
    'client/src/ui/useSharedZoom.ts',
    'client/src/ui/useSharedZoom.test.ts',
  ]) assert.equal(isLocalClientSourcePath(path), true, path)
  assert.equal(isLocalClientSourcePath('server/src/cloudBoardGateway.ts'), true)
  assert.equal(isLocalClientSourcePath('../client/src/App.tsx'), false)
  assert.equal(isLocalClientSourcePath('C:/repo/client/src/App.tsx'), false)
})

test('irrelevant files are returned byte-for-byte', () => {
  const source = 'export const unchanged = true\n'
  assert.equal(transformLocalClientSource('server/src/index.ts', source), source)
  assert.equal(transformLocalClientSource('client/src/canvasStore.ts', source), source)
})

test('help transform drops the Cloud boundary topic while retaining local LAN and navigation topics', () => {
  const guide = {
    categories: [
      { id: 'basics', title: 'Basics' },
      { id: 'cloud', title: 'Cloud' },
    ],
    topics: [
      { id: 'local', category: 'basics', title: 'Local board', related: ['cloud'] },
      { id: 'tablet-lan', category: 'basics', title: 'LAN tablet', body: 'Open the local address. On a network board, use participants.' },
      { id: 'cloud-boundary', category: 'cloud', title: 'Cloud connections', body: 'Use the team server.' },
    ],
  }
  const output = JSON.parse(transformLocalClientSource(
    'client/src/help/content/guide.json',
    `${JSON.stringify(guide)}\n`,
  ))
  assert.deepEqual(output.categories, [{ id: 'basics', title: 'Basics' }])
  assert.equal(output.topics.some((topic) => topic.id === 'tablet-lan'), true)
  assert.equal(output.topics.some((topic) => topic.id === 'cloud-boundary'), false)
  assert.deepEqual(output.topics.find((topic) => topic.id === 'local'), { id: 'local', category: 'basics', title: 'Local board', related: [] })
})

test('client package transform removes Cloud-only build/test entry points but keeps local build', () => {
  const source = JSON.stringify({ scripts: {
    build: 'tsc --noEmit && vite build && npm run build:tablet:cloud',
    'build:tablet:cloud': 'vite build --mode cloud',
    check: 'tsc --noEmit',
  } })
  const output = JSON.parse(transformLocalClientSource('client/package.json', source))
  assert.equal(output.scripts.build, 'tsc --noEmit && vite build')
  assert.equal(output.scripts['build:tablet:cloud'], undefined)
  assert.equal(output.scripts.check, 'tsc --noEmit')
})

test('CanvasStore adapter separates remote asset sizing while keeping local mutation APIs', () => {
  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/konva/cloudCanvasStoreHelper.ts'), false)
  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/konva/canvasStoreEditionAdapter.ts'), true)
  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/konva/canvasStore.ts'), true)
  const storeSource = readFileSync('client/src/spaces/canvas/konva/canvasStore.ts', 'utf8')
  const jobsSource = readFileSync('client/src/spaces/canvas/konva/canvasStorePendingJobs.ts', 'utf8')
  assert.equal(transformLocalClientSource('client/src/spaces/canvas/konva/canvasStore.ts', storeSource), storeSource)
  assert.match(storeSource, /\bpinAsset\(/)
  assert.doesNotMatch(storeSource, /\/api\/cloud-assets\/|cloudImageSize|\.\.\/collaboration\/types/u)
  assert.doesNotMatch(jobsSource, /\/api\/cloud-assets\/|cloudImageSize/u)
  const adapterOverride = 'local-edition/overrides/client/src/spaces/canvas/konva/canvasStoreEditionAdapter.ts'
  const adapterSource = readFileSync(
    existsSync(adapterOverride) ? adapterOverride : 'client/src/spaces/canvas/konva/canvasStoreEditionAdapter.ts',
    'utf8',
  )
  assert.match(adapterSource, /export type BoardCollaborationPort\b/u)
  assert.match(adapterSource, /return null\b/u)
  assert.doesNotMatch(adapterSource, /\/api\/cloud-assets\/|cloudCanvasStoreHelper/u)
})

test('Konva and prompt-chat transforms leave local transports and no collaboration UI', () => {
  const konva = transformLocalClientSource(
    'client/src/spaces/canvas/konva/KonvaCanvas.tsx',
    [
      "import { prewarmList, prewarmSignature, sendPrewarm } from './cloudPreviewPrewarm'",
      "import { CollaborationOverlay } from './CollaborationOverlay'",
      'const entries = prewarmList(items, view, 1)',
      '<CollaborationOverlay store={store} camera={cam} />',
    ].join('\n'),
  )
  assert.match(konva, /const prewarmList =/)
  assert.doesNotMatch(konva, /cloudPreviewPrewarm|CollaborationOverlay/)

  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/promptChatEditionAdapter.ts'), true)
  const chatStore = readFileSync('client/src/spaces/canvas/promptChatStore.ts', 'utf8')
  const chat = transformLocalClientSource('client/src/spaces/canvas/promptChatStore.ts', chatStore)
  assert.equal(chat, chatStore)
  assert.match(chat, /createEditionPromptChatTransport\(api\)/)
  assert.doesNotMatch(chat, /cloudPromptChatApi|cloudTransportOverride|PromptChatHttpTransport/)
  const chatAdapterOverride = 'local-edition/overrides/client/src/spaces/canvas/promptChatEditionAdapter.ts'
  const chatAdapter = readFileSync(
    existsSync(chatAdapterOverride) ? chatAdapterOverride : 'client/src/spaces/canvas/promptChatEditionAdapter.ts',
    'utf8',
  )
  assert.match(chatAdapter, /createPromptChatTransport\(localApi, localApi\)/)
  assert.doesNotMatch(chatAdapter, /cloudPromptChatApi|cloudTransportOverride/)
})

test('tablet prompt transform removes dead remote conversation refresh callbacks', () => {
  const source = [
    'const assistantSelection = useThing({',
    '  onChanged: () => {',
    '    if (true) return',
    '    const activeId = store.getSnapshot(projectId).activeId',
    '    if (activeId) void store.refresh(projectId, activeId)',
    '  },',
    '})',
    '<Widget onChanged={() => {',
    '  if (true) return',
    '  const activeId = store.getSnapshot(projectId).activeId',
    '  if (activeId) void store.refresh(projectId, activeId)',
    '}} />',
  ].join('\n')
  const output = transformLocalClientSource('client/src/tablet/TabletPrompt.tsx', source)
  assert.doesNotMatch(output, /if \(true\) return|store\.refresh/)
})

test('API reveal transform accepts only local media paths', () => {
  const overridePath = 'local-edition/overrides/client/src/apiEditionAdapter.ts'
  const output = readFileSync(existsSync(overridePath) ? overridePath : 'client/src/apiEditionAdapter.ts', 'utf8')
  assert.equal(output.includes("if (!src.startsWith('/media/'))"), true)
  assert.equal(output.includes("post<{ ok: boolean }>('/api/media/reveal', { src })"), true)
  assert.equal(output.includes('localCopyForCloudReveal'), false)
})

test('local navigation Help SVG overlays show Board controls without collaboration UI', () => {
  for (const file of ['navigation-shortcuts-1.svg', 'navigation-shortcuts-2.svg']) {
    const overlay = resolve('local-edition/overrides/client/public/help', file)
    const source = readFileSync(existsSync(overlay) ? overlay : resolve('client/public/help', file), 'utf8')
    assert.match(source, /viewBox="0 0 640 360"/, file)
    assert.match(source, /Shift \+ 1/, file)
    assert.match(source, /Board|Canvas|map/, file)
    assert.doesNotMatch(source, /participants?|teammate|follow|on board/i, file)
  }
})

test('local assistant sends original references without the excluded Cloud frame helper', () => {
  const name = 'client/src/spaces/canvas/assistantAsk.ts'
  const output = transformLocalClientSource(name, readFileSync(name, 'utf8'))
  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/assistantCloudRefs.ts'), false)
  assert.doesNotMatch(output, /assistantCloudRefs|assistantRefsFor|assistantRefsNeedFrames|FRAME_NOTICE|dismissToast|\bnotify\(/)
  assert.match(output, /const prepared = asked/)
  assert.match(output, /outgoing\.refs\.map\(attachmentFromSelection\)/)
  assert.equal(transformLocalClientSource(name, output), output)
})

test('both macro launchers pass selection inputs to the shared price estimator', () => {
  for (const name of [
    'client/src/spaces/canvas/PromptMacros.tsx',
    'local-edition/overrides/client/src/spaces/canvas/PromptMacros.tsx',
  ].filter(existsSync)) {
    const source = readFileSync(name, 'utf8')
    assert.match(source, /estimateMacroCost\(\s*graph,\s*models,\s*runCount,\s*(?:\/\/[^\n]*\n\s*)?macroCostContext\(refs\),/u, name)
  }
})

test('batch planning tests use the exported local catalogue fixture', () => {
  const name = 'client/src/spaces/canvas/actionDockBatchPlanning.test.ts'
  const output = transformLocalClientSource(name, readFileSync(name, 'utf8'))
  assert.doesNotMatch(output, /from ['"]\.\/dockCatalogTestKit['"]/)
  assert.match(output, /from ['"]\.\/localDockCatalogTestKit['"]/)
  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/dockCatalogTestKit.ts'), false)
  assert.equal(existsSync('local-edition/overrides/client/src/spaces/canvas/localDockCatalogTestKit.ts') || existsSync('client/src/spaces/canvas/localDockCatalogTestKit.ts'), true)
})

test('local price-summary tests stay independent of Cloud quote fixtures', () => {
  const source = readFileSync('client/src/spaces/canvas/generationReviewRows.test.ts', 'utf8')
  assert.match(source, /promptSummary/)
  assert.doesNotMatch(source, /cloudCatalogModel|approvePreparedGenerationQuotes/)
  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/cloudGenerationReviewRows.test.ts'), false)
})

test('local archive override removes Cloud assets while retaining local media and text records', () => {
  const archivePath = 'client/src/spaces/canvas/konva/archive.ts'
  const overridePath = `local-edition/overrides/${archivePath}`
  if (existsSync(overridePath)) {
    // The authoring tree contains both editions; an exported tree contains
    // only the local implementation at its final destination.
    const full = readFileSync(archivePath, 'utf8')
    assert.match(full, /\/api\/cloud-assets\/assets\//)
    assert.match(full, /\/v3\/assets\//)
  }
  const local = readFileSync(existsSync(overridePath) ? overridePath : archivePath, 'utf8')
  // The committed local override must have no route that can reach Cloud.
  assert.doesNotMatch(local, /\/api\/cloud-assets\/|\/v3\/assets\//)
  assert.match(local, /entry\.src\.startsWith\('\/media\/'\)/)
  assert.match(local, /entry\.kind === 'text'/)
  assert.match(local, /isSafeCanvasLinkData\(entry\.link\)/)
})

test('exported timeline modules and tests contain no network or Cloud references', () => {
  assert.equal(isLocalClientSourcePath('client/src/spaces/canvas/timeline/cloudClipTools.test.ts'), false)
  for (const name of [
    'client/src/spaces/canvas/timeline/timelineApply.test.ts',
    'client/src/spaces/canvas/timeline/timelineLeaveGuard.test.ts',
    'client/src/spaces/canvas/timeline/useTimelineSession.ts',
    'client/src/spaces/canvas/timeline/captureFrame.ts',
    'client/src/spaces/canvas/timeline/TimelineOverlay.tsx',
    'client/src/spaces/canvas/timeline/TimelineTrack.tsx',
    'client/src/spaces/canvas/timeline/TimelinePreview.tsx',
    'client/src/spaces/canvas/timeline/TimelineTransport.tsx',
    'client/src/spaces/canvas/timeline/TimelineMontage.tsx',
    'client/src/spaces/canvas/timeline/TimelineZoomScrollbar.tsx',
    'client/src/spaces/canvas/timeline/useClipAudioPeaks.ts',
    'client/src/spaces/canvas/timeline/useTimelineTimeZoom.ts',
  ]) {
    assert.equal(isLocalClientSourcePath(name), true, name)
    const exported = transformLocalClientSource(name, readFileSync(name, 'utf8'))
    assert.doesNotMatch(exported, /cloud-assets|cloud tablet|network:|сетевой доске|сервер команды|team/iu, name)
  }
})

test('exported sequence-export and canvas sequence modules contain no network or Cloud references', () => {
  for (const name of [
    'packages/sequence-export/model.ts',
    'packages/sequence-export/premiereXml.ts',
    'packages/sequence-export/edl.ts',
    'packages/sequence-export/index.ts',
    'packages/sequence-export/sequenceExport.test.ts',
    'client/src/spaces/canvas/sequence/sequenceModel.ts',
    'client/src/spaces/canvas/sequence/SequenceAssemblyModal.tsx',
    'client/src/spaces/canvas/sequence/sequenceModel.test.ts',
    'client/src/spaces/canvas/sequence/SequenceAssemblyModal.test.tsx',
  ]) {
    const exported = transformLocalClientSource(name, readFileSync(name, 'utf8'))
    assert.doesNotMatch(exported, /cloud-assets|cloud tablet|network:|сетевой доске|сервер команды|team/iu, name)
  }
})

test('local client transforms strip Cloud endpoints from api, image comparison, konva media, and scenario refs idempotently', () => {
  const apiSrc = readFileSync('client/src/api.ts', 'utf8')
  const apiOut = transformLocalClientSource('client/src/api.ts', apiSrc)
  const generationSrc = readFileSync('client/src/apiGeneration.ts', 'utf8')
  const adapterOverride = 'local-edition/overrides/client/src/apiEditionAdapter.ts'
  const adapterSrc = readFileSync(existsSync(adapterOverride) ? adapterOverride : 'client/src/apiEditionAdapter.ts', 'utf8')
  assert.doesNotMatch(apiOut, /confirmCloudExport|\/api\/cloud-account/u)
  assert.doesNotMatch(generationSrc, /confirmCloudExport|\/api\/cloud-account/u)
  assert.doesNotMatch(adapterSrc, /confirmCloudExport|\/api\/cloud-account/u)
  assert.match(generationSrc, /resolveScenarioReferenceRefs:/u)
  assert.equal(apiOut, apiSrc)

  for (const name of [
    'client/src/spaces/canvas/AssistantImageComparison.tsx',
    'client/src/spaces/canvas/konva/media.ts',
    'client/src/spaces/canvas/konva/media.test.ts',
    'client/src/spaces/canvas/scenarioGenerationRefs.ts',
    'client/src/spaces/canvas/scenarioGenerationRefs.test.ts',
    'client/src/tablet/tabletScenarioGeneration.test.ts',
    'client/src/spaces/canvas/assistantWorkspace.test.ts',
    'client/src/spaces/canvas/konva/zipExport.ts',
    'client/src/tablet/TabletBoard.tsx',
  ]) {
    const out = transformLocalClientSource(name, readFileSync(name, 'utf8'))
    assert.doesNotMatch(out, /\/api\/cloud|\/v3\/|api\\\/cloud/u, name)
    if (name === 'client/src/spaces/canvas/scenarioGenerationRefs.ts') {
      assert.match(out, /test: \(_value: string\) => false/u)
    }
    if (name === 'client/src/spaces/canvas/scenarioGenerationRefs.test.ts') {
      assert.doesNotMatch(out, /NativeSession localSrc for cloud generation/u)
    }
    if (name === 'client/src/tablet/tabletScenarioGeneration.test.ts') {
      assert.match(out, /localDockCatalogTestKit/u)
      assert.doesNotMatch(out, /\/dockCatalogTestKit['"]/u)
    }
    if (name === 'client/src/spaces/canvas/assistantWorkspace.test.ts') {
      assert.doesNotMatch(out, /workspaceAgentAvailable\('cloud', true, folder\), true\)/u)
    }
    if (name === 'client/src/spaces/canvas/konva/zipExport.ts') {
      assert.doesNotMatch(out, /confirmCloudExport/u)
    }
    if (name === 'client/src/tablet/TabletBoard.tsx') {
      assert.match(out, /const cloudExport = undefined/u)
      assert.doesNotMatch(out, /getObjectRevision|reserveCloudExportNumbers|confirmCloudExport/u)
    }
    assert.equal(transformLocalClientSource(name, out), out, name)
  }
})

test('local import transform removes Cloud upload and pending-card branches', () => {
  const name = 'client/src/spaces/canvas/konva/importMedia.ts'
  const output = transformLocalClientSource(name, readFileSync(name, 'utf8'))
  assert.doesNotMatch(output, /cloudAssetTransport|uploadCloudAsset|projectRef\?\.source === 'cloud'/u)
  assert.match(output, /: await api\.uploadFile\(file, uploadSignal, reportProgress\)/u)
  assert.equal(transformLocalClientSource(name, output), output)
})

test('split PromptBar and AssistantShelf modules remain local-edition safe without mixed transforms', () => {
  for (const name of [
    'client/src/spaces/canvas/PromptBar.tsx',
    'client/src/spaces/canvas/promptBarSubmit.ts',
    'client/src/spaces/canvas/assistantCanvasDispatch.ts',
    'client/src/spaces/canvas/AssistantShelf.tsx',
    'client/src/spaces/canvas/assistantMarkdown.tsx',
    'client/src/spaces/canvas/AssistantMessageItem.tsx',
  ]) {
    assert.equal(isLocalClientSourcePath(name), true, name)
    const source = readFileSync(name, 'utf8')
    assert.equal(transformLocalClientSource(name, source), source, name)
    assert.doesNotMatch(source, /\/api\/cloud|\/v3\/|cloudPromptChatApi/u, name)
  }
})
