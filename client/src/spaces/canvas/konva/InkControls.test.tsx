import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { TabletInkPalette } from '../../../tablet/TabletInkPalette'
import { TabletTopbar, type TopbarActions, type TopbarState } from '../../../tablet/TabletTopbar'
import { contextActionsFor } from '../../../tablet/contextActionModel'
import { actionsForItem } from '../../../tablet/inspectorModel'
import { CanvasStore } from './canvasStore'
import { CanvasDrawBar, InkSelectionToolbar, VoiceRecordingHud } from './InkControls'
import { finalizeInkItem } from './inkEngine'
import type { CanvasItem } from './types'

function sampleInkItem(id = 'ink_1'): CanvasItem {
  const built = finalizeInkItem(
    [
      { x: 10, y: 10, pressure: 0.6 },
      { x: 110, y: 60, pressure: 0.7 },
    ],
    { tool: 'pen', color: '#2b6fe0', size: 4.5, opacity: 1 },
  )
  assert.ok(built)
  return { id, ...built }
}

test('CanvasDrawBar renders collapsed pill, auto-hidden eye, and expanded draw controls', () => {
  const collapsedNoInk = renderToStaticMarkup(
    <CanvasDrawBar
      mode="select"
      color="auto"
      sizeIndex={1}
      inkVisible={true}
      hasInk={false}
      onMode={() => {}}
      onColor={() => {}}
      onSizeIndex={() => {}}
      onToggleVisible={() => {}}
    />,
  )
  assert.match(collapsedNoInk, /aria-label="Draw notes"/)
  assert.doesNotMatch(collapsedNoInk, /Hide notes/)

  const collapsedWithInk = renderToStaticMarkup(
    <CanvasDrawBar
      mode="select"
      color="auto"
      sizeIndex={1}
      inkVisible={true}
      hasInk={true}
      onMode={() => {}}
      onColor={() => {}}
      onSizeIndex={() => {}}
      onToggleVisible={() => {}}
    />,
  )
  assert.match(collapsedWithInk, /aria-label="Hide notes"/)

  const expandedPen = renderToStaticMarkup(
    <CanvasDrawBar
      mode="pen"
      color="#e0554e"
      sizeIndex={2}
      inkVisible={true}
      hasInk={true}
      onMode={() => {}}
      onColor={() => {}}
      onSizeIndex={() => {}}
      onToggleVisible={() => {}}
    />,
  )
  for (const label of ['Select tool', 'Pen tool', 'Highlighter tool', 'Eraser tool', 'Stroke color', 'Stroke size']) {
    assert.ok(expandedPen.includes(`aria-label="${label}"`), `missing ${label}`)
  }
})

test('InkSelectionToolbar renders color swatches, thickness buttons, layer controls, and delete', () => {
  const store = new CanvasStore()
  const built = sampleInkItem()
  const { id: _ignored, ...draft } = built
  const id = store.addInkItem(draft)
  const item = store.getItem(id)!
  store.setSelection([id])

  const html = renderToStaticMarkup(<InkSelectionToolbar items={[item]} store={store} />)
  assert.match(html, /role="toolbar" aria-label="Drawing"/)
  for (const label of ['Stroke color', 'Stroke size', 'Bring to front', 'Send to back', 'Delete']) {
    assert.ok(html.includes(`aria-label="${label}"`), `missing ${label}`)
  }
})

test('TabletInkPalette and TabletTopbar preserve controls and surface Apple Pencil + Draw toggles', () => {
  const paletteHtml = renderToStaticMarkup(
    <TabletInkPalette
      tool="pen"
      color="auto"
      sizeIndex={1}
      fingerDraw={false}
      onTool={() => {}}
      onColor={() => {}}
      onSizeIndex={() => {}}
      onToggleFingerDraw={() => {}}
      onDone={() => {}}
    />,
  )
  for (const label of ['Pen tool', 'Highlighter tool', 'Eraser tool', 'Stroke color', 'Stroke size']) {
    assert.ok(paletteHtml.includes(`aria-label="${label}"`), `missing ${label}`)
  }
  assert.match(paletteHtml, /Pencil only/)
  assert.match(paletteHtml, /Done/)

  const state: TopbarState = {
    boardName: 'Board',
    saveNote: 'Saved',
    selectionCount: 0,
    activeTasks: 0,
    multiSelect: false,
    drawing: true,
    inkVisible: true,
    hasInk: true,
    canUndo: false,
    canRedo: false,
    canEdit: true,
  }
  const noop = () => {}
  const actions: TopbarActions = {
    onExit: noop,
    onRename: noop,
    onUndo: noop,
    onRedo: noop,
    onAdd: noop,
    onToggleSelect: noop,
    onToggleDraw: noop,
    onToggleInkVisible: noop,
    onTasks: noop,
    onExport: noop,
    onTheme: noop,
    onHelp: noop,
    onSettings: noop,
    onFitAll: noop,
    onZoomActual: noop,
  }
  const topbarHtml = renderToStaticMarkup(<TabletTopbar state={{ ...state, drawing: false }} actions={actions} />)
  for (const label of ['Add', 'Select', 'Draw notes', 'Hide notes', 'Tasks', 'Export']) {
    assert.ok(topbarHtml.includes(label), `missing ${label}`)
  }
  const activeTopbarHtml = renderToStaticMarkup(<TabletTopbar state={state} actions={actions} />)
  assert.match(activeTopbarHtml, /tablet-topbar-draw on/)
})

test('Tablet action models exclude Archive, Pin, Download, and Sketch for ink items', () => {
  const ink = sampleInkItem()
  assert.deepEqual(actionsForItem(ink), ['duplicate', 'front', 'back', 'delete'])
  const ctx = contextActionsFor([ink])
  assert.deepEqual(ctx.primary, ['duplicate', 'delete'])
  assert.deepEqual(ctx.overflow, ['front', 'back'])
})

test('CanvasDrawBar voice button exposes hold-S tooltip and VoiceRecordingHud shows hold & attachment meta', () => {
  const barHtml = renderToStaticMarkup(
    <CanvasDrawBar
      mode="select"
      color="auto"
      sizeIndex={1}
      inkVisible={true}
      hasInk={false}
      onMode={() => {}}
      onColor={() => {}}
      onSizeIndex={() => {}}
      onToggleVisible={() => {}}
      onToggleVoice={() => {}}
    />,
  )
  assert.match(barHtml, /data-tooltip="Voice note \(hold S\)"/u)

  const hudHtml = renderToStaticMarkup(
    <VoiceRecordingHud
      state="recording"
      elapsedSec={3}
      levels={[0.1, 0.4, 0.2]}
      devices={[]}
      activeDeviceId=""
      activeDeviceLabel="Mic"
      noSignalWarning={false}
      holdMode={true}
      attachedLabel="Hero frame"
      onStop={() => {}}
      onCancel={() => {}}
      onSwitchDevice={() => {}}
    />,
  )
  assert.match(hudHtml, /Attached to: Hero frame/u)
  assert.match(hudHtml, /Release S to save/u)
})
