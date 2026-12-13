export const SAFE_LINK_ID_RE = /^[A-Za-z0-9_-]{1,120}$/u

export interface BoardItemLinkTarget {
  projectId: string
  itemId?: string
}

export function normalizeServerOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.origin
  } catch {
    return null
  }
}

export function isValidLinkId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_LINK_ID_RE.test(value)
}

export function buildBoardItemLink(
  serverUrl: string | null | undefined,
  projectId: string,
  itemId: string,
): string | null {
  const origin = normalizeServerOrigin(serverUrl)
  if (!origin || !isValidLinkId(projectId) || !isValidLinkId(itemId)) return null
  return `${origin}/go/board/${encodeURIComponent(projectId)}?item=${encodeURIComponent(itemId)}`
}

export function readRequestedItemId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl, 'http://localhost')
    const item = parsed.searchParams.get('item')
    return isValidLinkId(item) ? item : null
  } catch {
    return null
  }
}

export function readTabletRequestedBoard(rawUrl: string): BoardItemLinkTarget | null {
  try {
    const parsed = new URL(rawUrl, 'http://localhost')
    const rawProject = parsed.searchParams.get('project')?.trim() ?? ''
    if (!rawProject) return null
    const projectId = rawProject.startsWith('cloud:') ? rawProject.slice('cloud:'.length) : rawProject
    if (!isValidLinkId(projectId)) return null
    const rawItem = parsed.searchParams.get('item')
    if (rawItem !== null) {
      if (!isValidLinkId(rawItem)) return null
      return { projectId, itemId: rawItem }
    }
    return { projectId }
  } catch {
    return null
  }
}

export function parseBoardItemLink(
  rawText: string,
  expectedServerUrl?: string | null,
): BoardItemLinkTarget | null {
  const trimmed = rawText.trim()
  if (!trimmed || trimmed.length > 2048 || /\s/u.test(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null

  const expectedOrigin = expectedServerUrl === undefined
    ? undefined
    : normalizeServerOrigin(expectedServerUrl)

  // Universal team link: https://<server>/go/board/<projectId>?item=<itemId>
  const goMatch = /^\/go\/board\/([^/]+)\/?$/u.exec(parsed.pathname)
  if (goMatch) {
    if (expectedServerUrl !== undefined && (!expectedOrigin || parsed.origin !== expectedOrigin)) {
      return null
    }
    let projectId: string
    try {
      projectId = decodeURIComponent(goMatch[1]!)
    } catch {
      return null
    }
    if (!isValidLinkId(projectId)) return null
    const rawItem = parsed.searchParams.get('item')
    if (rawItem !== null) {
      if (!isValidLinkId(rawItem)) return null
      return { projectId, itemId: rawItem }
    }
    return { projectId }
  }

  // Direct tablet deep link on the same team server: https://<server>/tablet/?project=<id>&item=<itemId>
  if (parsed.pathname === '/tablet' || parsed.pathname === '/tablet/') {
    if (expectedServerUrl !== undefined && (!expectedOrigin || parsed.origin !== expectedOrigin)) {
      return null
    }
    return readTabletRequestedBoard(parsed.toString())
  }

  // Direct local desktop link: http://127.0.0.1:<port>/?project=cloud:<id>&item=<itemId>
  if (
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    && parsed.pathname === '/'
  ) {
    const rawProject = parsed.searchParams.get('project') ?? ''
    if (!rawProject.startsWith('cloud:')) return null
    const projectId = rawProject.slice('cloud:'.length)
    if (!isValidLinkId(projectId)) return null
    const rawItem = parsed.searchParams.get('item')
    if (rawItem !== null) {
      if (!isValidLinkId(rawItem)) return null
      return { projectId, itemId: rawItem }
    }
    return { projectId }
  }

  return null
}
