export interface NodeAddMenuRect {
  left: number
  top: number
  width: number
  height: number
}

export interface NodeAddMenuPlacement {
  left: number
  top: number
  maxWidth: number
  maxHeight: number
}

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  const lower = Math.min(min, max)
  const upper = Math.max(min, max)
  return Math.min(upper, Math.max(lower, value))
}

/**
 * Keep the fixed add-node menu in the visible viewport without assuming its
 * content height. Callers pass the measured menu dimensions so a short
 * viewport can scroll the menu instead of placing it beyond the bottom edge.
 */
export function placeNodeAddMenu(
  viewport: NodeAddMenuRect,
  menu: NodeAddMenuRect,
  rawInset = 8,
): NodeAddMenuPlacement {
  const viewportLeft = finite(viewport.left, 0)
  const viewportTop = finite(viewport.top, 0)
  const viewportWidth = Math.max(0, finite(viewport.width, 0))
  const viewportHeight = Math.max(0, finite(viewport.height, 0))
  const menuWidth = Math.max(0, finite(menu.width, 0))
  const menuHeight = Math.max(0, finite(menu.height, 0))
  const inset = Math.max(0, finite(rawInset, 8))
  const insetX = Math.min(inset, viewportWidth / 2)
  const insetY = Math.min(inset, viewportHeight / 2)
  const left = viewportLeft + insetX
  const top = viewportTop + insetY
  const right = Math.max(left, viewportLeft + viewportWidth - insetX)
  const bottom = Math.max(top, viewportTop + viewportHeight - insetY)
  const maxWidth = Math.max(0, right - left)
  const maxHeight = Math.max(0, bottom - top)
  const boundedWidth = Math.min(menuWidth, maxWidth)
  const boundedHeight = Math.min(menuHeight, maxHeight)

  return {
    left: clamp(finite(menu.left, viewportLeft), left, Math.max(left, right - boundedWidth)),
    top: clamp(finite(menu.top, viewportTop), top, Math.max(top, bottom - boundedHeight)),
    maxWidth,
    maxHeight,
  }
}
