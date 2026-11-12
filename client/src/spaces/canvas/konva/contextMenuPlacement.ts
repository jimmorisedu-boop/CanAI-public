export interface ContextMenuRect {
  left: number
  top: number
  width: number
  height: number
}

export interface ContextMenuPlacementInput {
  /** The visible containing block, in viewport coordinates. */
  owner: ContextMenuRect
  /** The menu's measured rectangle, in viewport coordinates. */
  menu: ContextMenuRect
  /** Optional visible viewport; the host is intersected with this rectangle. */
  visible?: ContextMenuRect
  /** CSS-to-viewport scale of the containing block (for transformed hosts). */
  scaleX?: number
  scaleY?: number
  inset?: number
  /** The menu's unmodified CSS minimum, kept stable after a width clamp. */
  minMenuWidth?: number
}

export interface ContextMenuPlacement {
  /** Position in the containing block's CSS coordinate space. */
  left: number
  top: number
  /** Maximum menu dimensions in that same coordinate space. */
  maxWidth: number
  maxHeight: number
  /** Overrides the normal 220px minimum only when the menu cannot fit. */
  minWidth: number | null
}

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function positive(value: number, fallback = 1): number {
  const safe = finite(value, fallback)
  return safe > 0 ? safe : fallback
}

function clamp(value: number, min: number, max: number): number {
  const lower = Math.min(min, max)
  const upper = Math.max(min, max)
  return Math.min(upper, Math.max(lower, value))
}

/**
 * Keep a context menu inside its actual canvas host. The caller supplies
 * rendered rectangles so this remains correct for a host with an offset or a
 * CSS transform; returned coordinates are local to the host's containing
 * block, which is where an absolutely-positioned menu expects them.
 */
export function placeContextMenu({
  owner,
  menu,
  visible: rawVisible,
  scaleX: rawScaleX = 1,
  scaleY: rawScaleY = 1,
  inset: rawInset = 8,
  minMenuWidth: rawMinMenuWidth,
}: ContextMenuPlacementInput): ContextMenuPlacement {
  const scaleX = positive(rawScaleX)
  const scaleY = positive(rawScaleY)
  const ownerLeft = finite(owner.left, 0)
  const ownerTop = finite(owner.top, 0)
  const ownerVisualWidth = Math.max(0, finite(owner.width, 0))
  const ownerVisualHeight = Math.max(0, finite(owner.height, 0))
  const ownerWidth = ownerVisualWidth / scaleX
  const ownerHeight = ownerVisualHeight / scaleY
  const menuWidth = Math.max(0, finite(menu.width, 0) / scaleX)
  const menuHeight = Math.max(0, finite(menu.height, 0) / scaleY)
  const requestedInset = Math.max(0, finite(rawInset, 8))
  const visibleLeft = finite(rawVisible?.left ?? ownerLeft, ownerLeft)
  const visibleTop = finite(rawVisible?.top ?? ownerTop, ownerTop)
  const visibleWidth = Math.max(0, finite(rawVisible?.width ?? ownerVisualWidth, ownerVisualWidth))
  const visibleHeight = Math.max(0, finite(rawVisible?.height ?? ownerVisualHeight, ownerVisualHeight))
  const visibleRight = visibleLeft + visibleWidth
  const visibleBottom = visibleTop + visibleHeight
  const viewportLeft = Math.max(ownerLeft, visibleLeft)
  const viewportTop = Math.max(ownerTop, visibleTop)
  const viewportRight = Math.min(ownerLeft + ownerVisualWidth, visibleRight)
  const viewportBottom = Math.min(ownerTop + ownerVisualHeight, visibleBottom)
  const visibleWidthLocal = Math.max(0, (viewportRight - viewportLeft) / scaleX)
  const visibleHeightLocal = Math.max(0, (viewportBottom - viewportTop) / scaleY)
  const insetX = Math.min(requestedInset, ownerWidth / 2, visibleWidthLocal / 2 || ownerWidth / 2)
  const insetY = Math.min(requestedInset, ownerHeight / 2, visibleHeightLocal / 2 || ownerHeight / 2)
  const minLeft = Math.max(insetX, (viewportLeft - ownerLeft) / scaleX + insetX)
  const minTop = Math.max(insetY, (viewportTop - ownerTop) / scaleY + insetY)
  const maxRight = Math.min(ownerWidth - insetX, (viewportRight - ownerLeft) / scaleX - insetX)
  const maxBottom = Math.min(ownerHeight - insetY, (viewportBottom - ownerTop) / scaleY - insetY)
  const maxWidth = Math.max(0, maxRight - minLeft)
  const maxHeight = Math.max(0, maxBottom - minTop)
  const boundedWidth = Math.min(menuWidth, maxWidth)
  const boundedHeight = Math.min(menuHeight, maxHeight)
  const menuLeft = (finite(menu.left, ownerLeft) - ownerLeft) / scaleX
  const menuTop = (finite(menu.top, ownerTop) - ownerTop) / scaleY
  const maxLeft = Math.max(minLeft, maxRight - boundedWidth)
  const maxTop = Math.max(minTop, maxBottom - boundedHeight)
  const minMenuWidth = Math.max(menuWidth, Math.max(0, finite(rawMinMenuWidth ?? 0, 0)))

  return {
    left: clamp(menuLeft, minLeft, maxLeft),
    top: clamp(menuTop, minTop, maxTop),
    maxWidth,
    maxHeight,
    minWidth: minMenuWidth > maxWidth ? maxWidth : null,
  }
}
