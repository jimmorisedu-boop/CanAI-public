/** Only relative moves across surviving saved layers can change a task result's order. */
export function taskLayerChanged(itemId: string, items: readonly { id?: unknown }[], savedOrder?: readonly string[], legacyIndex?: number): boolean {
  const current = items.findIndex(item => item.id === itemId)
  if (current < 0) return false
  if (!savedOrder) return legacyIndex !== undefined && current !== legacyIndex
  const saved = savedOrder.indexOf(itemId)
  if (saved < 0) return true
  const positions = new Map(items.map((item, index) => [String(item.id), index]))
  return savedOrder.some((id, index) => id !== itemId && positions.has(id) && (index < saved) !== (positions.get(id)! < current))
}

/** Reinsert results around surviving anchors without reordering any unrelated item. */
export function restoreTaskLayers(items: Record<string, unknown>[], rows: readonly { itemId: string; after: Record<string, unknown>; index?: number }[], savedOrder?: readonly string[]): Record<string, unknown>[] {
  const ids = new Set(rows.map(row => row.itemId)), next = items.filter(item => !ids.has(String(item.id)))
  const position = (row: typeof rows[number]) => savedOrder?.indexOf(row.itemId) ?? row.index ?? Infinity
  for (const row of [...rows].sort((a, b) => position(a) - position(b))) {
    let target: number | undefined
    if (savedOrder) {
      const at = savedOrder.indexOf(row.itemId)
      for (const id of savedOrder.slice(at + 1)) { const found = next.findIndex(item => item.id === id); if (found >= 0) { target = found; break } }
      if (target === undefined) for (const id of savedOrder.slice(0, at).reverse()) { const found = next.findIndex(item => item.id === id); if (found >= 0) { target = found + 1; break } }
    }
    next.splice(target ?? (savedOrder ? next.length : Math.min(row.index ?? next.length, next.length)), 0, structuredClone(row.after))
  }
  return next
}
