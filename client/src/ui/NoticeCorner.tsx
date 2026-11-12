import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

type Rect = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'height'>

/** Keep the stack above overlapping controls, not above a guessed dock height. */
export function noticeCornerBottom(viewportHeight: number, notice: Rect, obstacles: readonly Rect[]): number {
  let bottom = 18
  for (const obstacle of [...obstacles].sort((a, b) => b.bottom - a.bottom)) {
    const top = viewportHeight - bottom - notice.height
    if (notice.left < obstacle.right && notice.right > obstacle.left
      && top < obstacle.bottom && viewportHeight - bottom > obstacle.top) {
      bottom = viewportHeight - obstacle.top + 16
    }
  }
  return Math.max(18, Math.min(bottom, viewportHeight - notice.height - 64))
}

export function NoticeCorner({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [bottom, setBottom] = useState<number>()
  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    let frame = 0
    let targets: Element[] = []
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update)
    }
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    const attributes = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null
    const update = () => {
      frame = 0
      const next = [...document.querySelectorAll('.canvas-main .prompt-dock, .canvas-main .archive-bar')]
      if (next.length !== targets.length || next.some((target, index) => target !== targets[index])) {
        for (const target of targets) resize?.unobserve(target)
        attributes?.disconnect()
        targets = next
        for (const target of targets) {
          resize?.observe(target)
          attributes?.observe(target, { attributes: true, attributeFilter: ['style', 'class'] })
        }
      }
      const bounds = host.getBoundingClientRect()
      const obstacles = targets.map(target => target.getBoundingClientRect()).filter(rect => rect.height > 0)
      const nextBottom = noticeCornerBottom(window.innerHeight, bounds, obstacles)
      setBottom(previous => previous === nextBottom ? previous : nextBottom)
    }
    // Child-list changes discover a dock after navigation and notice text after
    // delivery. No polling or observing styles across the whole canvas tree.
    const content = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null
    content?.observe(document.body, { childList: true, subtree: true })
    resize?.observe(host)
    window.addEventListener('resize', schedule)
    update()
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      resize?.disconnect()
      attributes?.disconnect()
      content?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [])
  return <div className="notice-corner" ref={ref} style={bottom === undefined ? undefined : { bottom }}>{children}</div>
}
