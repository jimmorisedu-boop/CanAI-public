import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LanguageProvider } from '../../i18n/context'
import { AssistantTurnTimeline } from './AssistantTurnTimeline'
import { AssistantThreadSidebar } from './AssistantThreadSidebar'
import { AssistantSlashMenu } from './AssistantSlashMenu'
import { AssistantContextMeter } from './AssistantContextMeter'
import { AssistantWorkspacePlan } from './AssistantWorkspacePlan'
import { AssistantShelf } from './AssistantShelf'
import {
  StudioArrangeBoardCard,
  StudioCaptureFramesCard,
  StudioCompareBoardCard,
  StudioExternalEditCard,
  StudioImportLinkCard,
  StudioMacroDraftCard,
} from './AssistantActionCards'
import { ASSISTANT_SLASH_COMMANDS } from './assistantSlashCommands'
import { computeContextMeter } from './contextMeterModel'
import { buildTurnTimelineModel } from './assistantTurnTimelineModel'
import { pinStudioAsset } from './studioKitStore'
import { CanvasStore } from './konva/canvasStore'
import { ItemToolbar } from './konva/ItemToolbar'

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<LanguageProvider>{node}</LanguageProvider>)
}

test('Codex UI components render studio controls cleanly without coding or git jargon', () => {
  const runningTimeline = buildTurnTimelineModel({
    now: 5_000,
    task: {
      taskId: 'task-run',
      state: 'running',
      canPause: true,
      canResume: false,
      canCancel: true,
      completedOperations: 1,
      modelCallsUsed: 1,
      modelCallsLimit: 8,
      recoveryCount: 0,
      startedAt: 1_000,
      commentary: 'Inspecting board cards and models',
      draft: { status: 'preparing', mode: 'git-worktree' },
      activities: [
        { id: 'a1', kind: 'canvas', label: 'Reviewed canvas board', status: 'done', startedAt: 1_100, finishedAt: 1_500 },
        { id: 'a2', kind: 'system', label: 'Checked studio models', status: 'running', startedAt: 1_600 },
      ],
    },
  })
  const runningHtml = render(<AssistantTurnTimeline model={runningTimeline} />)
  assert.match(runningHtml, /Inspecting board cards and models/u)
  assert.match(runningHtml, /Private draft/u)
  assert.doesNotMatch(runningHtml, /git-worktree/u)

  const settledTimeline = buildTurnTimelineModel({
    task: {
      taskId: 'task-done',
      state: 'succeeded',
      canPause: false,
      canResume: false,
      canCancel: false,
      completedOperations: 2,
      modelCallsUsed: 2,
      modelCallsLimit: 8,
      recoveryCount: 0,
      startedAt: 10_000,
      finishedAt: 22_000,
      activities: [
        { id: 'a1', kind: 'canvas', label: 'Reviewed canvas board', status: 'done', startedAt: 10_200, finishedAt: 12_000 },
        { id: 'a2', kind: 'read', label: 'Read brief', status: 'done', startedAt: 12_100, finishedAt: 13_000 },
      ],
    },
  })
  const settledHtml = render(<AssistantTurnTimeline model={settledTimeline} />)
  assert.match(settledHtml, /Worked for 12s/u)
  assert.match(settledHtml, /2 steps/u)

  const planHtml = render(
    <AssistantWorkspacePlan
      task={{
        taskId: 'task-plan',
        state: 'succeeded',
        assistantMode: 'plan',
        canPause: false,
        canResume: false,
        canCancel: false,
        completedOperations: 1,
        modelCallsUsed: 1,
        modelCallsLimit: 4,
        recoveryCount: 0,
        plan: {
          updatedAt: 1,
          steps: [{ id: 's1', title: 'Review visual references', status: 'completed' }],
        },
      }}
      onRunPlan={() => {}}
      onRevisePlan={() => {}}
    />,
  )
  assert.match(planHtml, /Run this plan/u)
  assert.match(planHtml, /Revise plan/u)

  const sidebarHtml = render(
    <AssistantThreadSidebar
      conversations={[
        { id: 'c1', title: 'Hero campaign', preview: 'Ready', createdAt: Date.now(), updatedAt: Date.now(), attention: 'idle' },
      ]}
      activeId="c1"
      search=""
      onSearchChange={() => {}}
      onSelect={() => {}}
      onCreate={() => {}}
      folderConnected
      folderName="campaign-assets"
    />,
  )
  assert.match(sidebarHtml, /New thread/u)
  assert.match(sidebarHtml, /Hero campaign/u)
  assert.match(sidebarHtml, /campaign-assets/u)

  const slashHtml = render(
    <AssistantSlashMenu commands={ASSISTANT_SLASH_COMMANDS} activeIndex={0} onSelect={() => {}} />,
  )
  assert.match(slashHtml, /\/plan/u)
  assert.match(slashHtml, /\/expand/u)

  const meterHtml = render(
    <AssistantContextMeter
      reading={computeContextMeter({
        messages: Array.from({ length: 6 }, (_, i) => ({
          id: `m-${i}`, role: 'user' as const, text: 'z'.repeat(12_000), createdAt: i + 1,
        })),
        contextWindowTokens: 20_000,
      })}
      onCompact={() => {}}
    />,
  )
  assert.match(meterHtml, /Compact memory/u)

  const shelfHtml = render(
    <AssistantShelf
      projectId="local:codex-test"
      store={new CanvasStore()}
      models={[]}
      height={400}
      workbenchOpen
      onToggleWorkbench={() => {}}
    />,
  )
  assert.match(shelfHtml, /codex-workbench-shell/u)
  assert.match(shelfHtml, /codex-thread-sidebar/u)
  assert.match(shelfHtml, /<section[^>]+style="height:400px;/u)

  const kitProject = `local:kit-ssr-${Date.now()}`
  pinStudioAsset(kitProject, { itemId: 'item_hero', kind: 'image', label: 'Hero.png', src: '/media/hero.png' })
  const kitSidebarHtml = render(
    <AssistantThreadSidebar
      conversations={[]}
      activeId={null}
      search=""
      onSearchChange={() => {}}
      onSelect={() => {}}
      onCreate={() => {}}
      projectId={kitProject}
    />,
  )
  assert.match(kitSidebarHtml, /Studio Kit/u)
  assert.match(kitSidebarHtml, /@Hero/u)

  const cardsHtml = render(
    <>
      <StudioCompareBoardCard action={{ kind: 'compare-board', title: 'Compare hero', baselineId: 'i1', candidateIds: ['i2'] }} store={new CanvasStore()} />
      <StudioArrangeBoardCard action={{ kind: 'arrange-board', title: 'Arrange round', itemIds: ['i1', 'i2'], columns: 2 }} store={new CanvasStore()} />
      <StudioMacroDraftCard action={{ kind: 'open-macro-draft', title: 'Build pipeline', name: 'Hero Upscale', steps: [{ kind: 'image', prompt: 'Upscale cleanly' }] }} models={[]} />
      <StudioCaptureFramesCard action={{ kind: 'capture-video-frames', title: 'Grab frames', itemId: 'v1', timestamps: [0.5, 2.0] }} store={new CanvasStore()} />
      <StudioImportLinkCard action={{ kind: 'import-media-link', title: 'Import clip', url: 'https://example.com/watch?v=1' }} store={new CanvasStore()} />
      <StudioExternalEditCard action={{ kind: 'open-external-edit', title: 'Retouch', itemId: 'i1' }} store={new CanvasStore()} />
    </>,
  )
  assert.match(cardsHtml, /Compare on canvas/u)
  assert.match(cardsHtml, /Arrange in grid/u)
  assert.match(cardsHtml, /Open workflow in Nodes/u)
  assert.match(cardsHtml, /Extract frames to board/u)
  assert.match(cardsHtml, /Add media link to board/u)
  assert.match(cardsHtml, /Open in external editor/u)

  const itemToolbarHtml = render(
    <ItemToolbar
      item={{ id: 'img-1', kind: 'image', x: 0, y: 0, w: 320, h: 320, src: '/media/hero.png', name: 'Hero' }}
      store={new CanvasStore()}
      onEdit={() => {}}
      onSketch={() => {}}
      onCrop={() => {}}
    />,
  )
  assert.match(itemToolbarHtml, /title="To Archive"/u)
  assert.doesNotMatch(itemToolbarHtml, /aria-label="Ask Assistant"|codex-selection-ask-btn/u)
  assert.doesNotMatch(itemToolbarHtml, /aria-haspopup="dialog"|role="dialog"/u)
})
