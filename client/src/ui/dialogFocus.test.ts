import assert from 'node:assert/strict'
import test from 'node:test'
import { activateDialog, getVisibleFocusable, handleDialogEscape } from './dialogFocus.js'

interface FakeNode {
  id?: string
  hidden: boolean
  type?: string
  closestSelector?: string
  display?: string
  visibility?: string
  parentElement: FakeNode | null
  focused: number
  matches(selector: string): boolean
  closest(selector: string): FakeNode | null
  focus(): void
}

function makeNode(opts: Partial<FakeNode> = {}): FakeNode {
  const node: FakeNode = {
    hidden: false,
    parentElement: null,
    focused: 0,
    matches(selector: string) {
      return selector === 'input[type="hidden"]' && node.type === 'hidden'
    },
    closest(selector: string) {
      if (!node.closestSelector) return null
      return selector.includes(node.closestSelector) ? node : null
    },
    focus() { node.focused += 1 },
    ...opts,
  }
  return node
}

test('getVisibleFocusable skips hidden, aria-hidden, inert, input[type=hidden], and display:none nodes', () => {
  const hiddenInput = makeNode({ id: 'h-input', type: 'hidden' })
  const hiddenAttr = makeNode({ id: 'h-attr', hidden: true })
  const ariaHidden = makeNode({ id: 'aria-hidden', closestSelector: '[aria-hidden="true"]' })
  const inertNode = makeNode({ id: 'inert', closestSelector: '[inert]' })
  const hiddenWrapper = makeNode({ display: 'none', parentElement: null })
  const insideDisplayNone = makeNode({ id: 'in-none', parentElement: hiddenWrapper })
  const visibilityHidden = makeNode({ id: 'vis-hidden', visibility: 'hidden' })
  const visible = makeNode({ id: 'visible' })
  const fallback = makeNode({ id: 'fallback' })

  const all = [hiddenInput, hiddenAttr, ariaHidden, inertNode, insideDisplayNone, visibilityHidden, visible, fallback]
  const dialog = makeNode({
    id: 'dialog',
  }) as unknown as HTMLElement & { querySelectorAll: () => FakeNode[]; focus: () => void }
  ;(dialog as unknown as { querySelectorAll: () => FakeNode[] }).querySelectorAll = () => all

  const origWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    getComputedStyle(n: FakeNode) {
      return { display: n.display ?? 'block', visibility: n.visibility ?? 'visible' }
    },
  }

  try {
    const result = getVisibleFocusable(dialog)
    assert.deepEqual(result.map((el) => (el as unknown as FakeNode).id), ['visible', 'fallback'])

    const prev = makeNode({ id: 'prev' })
    const restore = activateDialog(dialog, prev as unknown as HTMLElement)
    assert.equal(visible.focused, 1)
    assert.equal(hiddenInput.focused, 0)
    restore()
    assert.equal(prev.focused, 1)
  } finally {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

test('handleDialogEscape closes the topmost modal even when focus moved to document.body', () => {
  const origDocument = (globalThis as { document?: unknown }).document
  const modal1 = makeNode({ id: 'm1' })
  const modal2 = makeNode({ id: 'm2' })
  ;(globalThis as { document?: unknown }).document = {
    querySelectorAll: () => [modal1, modal2],
  }
  try {
    let closed1 = 0
    let closed2 = 0
    const ev = () => ({
      key: 'Escape',
      defaultPrevented: false,
      isComposing: false,
      preventDefault() {},
      stopPropagation() {},
    })
    assert.equal(handleDialogEscape(modal1 as unknown as HTMLElement, ev(), () => { closed1 += 1 }), false)
    assert.equal(closed1, 0)
    assert.equal(handleDialogEscape(modal2 as unknown as HTMLElement, ev(), () => { closed2 += 1 }), true)
    assert.equal(closed2, 1)
  } finally {
    ;(globalThis as { document?: unknown }).document = origDocument
  }
})
