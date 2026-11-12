import { useLayoutEffect, useRef } from 'react'

type Rect = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>

export function canvasOverlayLayout(root: Rect, dock: Rect | null) {
  const shown = dock && dock.bottom > dock.top && dock.right > dock.left
  const dockTop = shown ? Math.max(0, dock.top - root.top) : root.bottom - root.top
  return { dockTop }
}

/** Обучение учитывает реальный размер и положение панели ввода. */
export function useCanvasOverlayLayout() {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return
    let frame = 0
    const resize = new ResizeObserver(() => schedule())
    let observedDock: Element | null = null
    const update = () => {
      frame = 0
      const dock = root.querySelector<HTMLElement>('.prompt-dock')
      if (dock !== observedDock) {
        if (observedDock) resize.unobserve(observedDock)
        observedDock = dock
        if (dock) resize.observe(dock)
      }
      const layout = canvasOverlayLayout(root.getBoundingClientRect(), dock?.getBoundingClientRect() ?? null)
      for (const [name, value] of [['--canvas-dock-top', layout.dockTop]] as const) {
        const next = `${value}px`
        if (root.style.getPropertyValue(name) !== next) root.style.setProperty(name, next)
      }
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(update) }
    const mutations = new MutationObserver(schedule)
    resize.observe(root)
    mutations.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
    window.addEventListener('resize', schedule)
    update()
    return () => { resize.disconnect(); mutations.disconnect(); window.removeEventListener('resize', schedule); cancelAnimationFrame(frame) }
  }, [])
  return ref
}
