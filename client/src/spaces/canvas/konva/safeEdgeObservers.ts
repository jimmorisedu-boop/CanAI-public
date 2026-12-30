export type SafeEdgeResizeObserver = Pick<ResizeObserver, 'observe' | 'unobserve'>

/** Keep resize subscriptions aligned with the current set of canvas occlusions. */
export function syncSafeEdgeResizeObservers(
  observer: SafeEdgeResizeObserver,
  observed: Set<Element>,
  nextElements: readonly Element[],
): Set<Element> {
  const next = new Set(nextElements)
  for (const element of observed) {
    if (!next.has(element)) observer.unobserve(element)
  }
  for (const element of next) {
    if (!observed.has(element)) observer.observe(element)
  }
  return next
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1
}

function containsSafeEdge(node: Node): boolean {
  if (!isElementNode(node)) return false
  return node.matches('[data-canvas-safe-edge]')
    || node.querySelector('[data-canvas-safe-edge]') !== null
}

/** Ignore unrelated subtree mutations so item movement does not trigger layout reads. */
export function safeEdgeMutationRelevant(
  records: readonly MutationRecord[],
  observed: ReadonlySet<Element>,
): boolean {
  return records.some((record) => {
    if (record.type === 'attributes') {
      if (record.attributeName === 'data-canvas-safe-edge') return true
      return isElementNode(record.target)
        && (observed.has(record.target) || containsSafeEdge(record.target))
    }
    if (record.type !== 'childList') return false
    return [...record.addedNodes, ...record.removedNodes].some(containsSafeEdge)
  })
}
