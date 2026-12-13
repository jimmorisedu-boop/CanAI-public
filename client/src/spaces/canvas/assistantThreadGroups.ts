import type { PromptChatSummary } from './promptChatTypes'

export type ThreadRecencyBucket = 'today' | 'yesterday' | 'week' | 'older'

export interface ThreadGroup {
  bucket: ThreadRecencyBucket
  items: PromptChatSummary[]
}

function startOfLocalDay(ts: number): number {
  const date = new Date(ts)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

export function recencyBucketFor(updatedAt: number, now = Date.now()): ThreadRecencyBucket {
  const todayStart = startOfLocalDay(now)
  const itemDayStart = startOfLocalDay(updatedAt)
  const dayMs = 24 * 60 * 60 * 1_000
  if (itemDayStart >= todayStart) return 'today'
  if (itemDayStart >= todayStart - dayMs) return 'yesterday'
  if (itemDayStart >= todayStart - 6 * dayMs) return 'week'
  return 'older'
}

export function filterAndGroupThreads(
  conversations: readonly PromptChatSummary[],
  query: string,
  now = Date.now(),
): ThreadGroup[] {
  const normalized = query.trim().toLowerCase()
  const filtered = normalized
    ? conversations.filter((item) => (
        item.title.toLowerCase().includes(normalized)
        || item.preview.toLowerCase().includes(normalized)
      ))
    : [...conversations]

  filtered.sort((a, b) => b.updatedAt - a.updatedAt)

  const buckets: Record<ThreadRecencyBucket, PromptChatSummary[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  }
  for (const item of filtered) {
    buckets[recencyBucketFor(item.updatedAt, now)].push(item)
  }
  const order: ThreadRecencyBucket[] = ['today', 'yesterday', 'week', 'older']
  return order
    .filter((bucket) => buckets[bucket].length > 0)
    .map((bucket) => ({ bucket, items: buckets[bucket] }))
}

export function formatRelativeThreadTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24 && startOfLocalDay(ts) === startOfLocalDay(now)) return `${hours}h`
  const days = Math.floor((startOfLocalDay(now) - startOfLocalDay(ts)) / (24 * 60 * 60 * 1_000))
  if (days <= 1) return '1d'
  if (days < 7) return `${days}d`
  const date = new Date(ts)
  const month = date.toLocaleString('en', { month: 'short' })
  return `${month} ${date.getDate()}`
}
