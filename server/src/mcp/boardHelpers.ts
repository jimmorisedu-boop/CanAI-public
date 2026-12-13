import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import sharp, { type Metadata } from 'sharp'
import { MAX_MEDIA_UPLOAD_BYTES } from '../../../packages/mediaUploadLimits.js'
import { boardHolder, listAttachedBoardIds, listBoardHolders } from '../boardPresence.js'
import { freeSpotFor } from '../canvasDelivery.js'
import { isCanvasSnapshot, isValidMediaSrc } from '../canvasSnapshot.js'
import { config, envFile, serverRootDir } from '../config.js'
import { assertSafeMediaFile, probeAudio, probeVideoTimeline } from '../mediaOps.js'
import { extForMime } from '../mediaTypes.js'
import { listSubscribedBoardIds } from '../projectEvents.js'
import { isSafeProjectId, listProjects } from '../projects.js'
import { loadSessionDraft } from '../sessionDraft.js'
import { dataUrlToBuffer, mediaFilePathAsync, saveBuffer, saveFromUrl, saveStream } from '../storage.js'
import { McpToolError } from './types.js'

const LOCAL_MEDIA_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  weba: 'audio/webm',
  flac: 'audio/flac',
}

const SUPPORTED_RASTER_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif'])
const MAX_MCP_BASE64_BYTES = Math.floor(2.8 * 1024 * 1024)
const BLOCKED_DOT_DIRECTORIES = new Set([
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
  '.azure',
  '.gcloud',
  '.kube',
  '.docker',
  '.git',
  '.hg',
  '.svn',
  '.bzr',
  '.npm',
  '.yarn',
  '.pnpm-store',
  '.cargo',
  '.gem',
  '.m2',
  '.gradle',
  '.pip',
  '.env',
  '.secret',
  '.secrets',
  '.credentials',
  '.password-store',
  '.1password',
  '.bitwarden',
  '.vault',
  '.keychain',
  '.pki',
  '.config',
  '.local',
  '.mozilla',
  '.chrome',
  '.chromium',
  '.firefox',
  '.safari',
  '.edge',
  '.terraform',
  '.heroku',
  '.gh',
  '.netrc',
  '.vscode-server',
])

function isSupportedRasterMeta(
  meta: Metadata | null,
): meta is Metadata & { width: number; height: number } {
  if (!meta || !meta.format || !meta.width || !meta.height) return false
  if (SUPPORTED_RASTER_FORMATS.has(meta.format)) return true
  return meta.format === 'heif' && meta.compression === 'av1'
}
const RESTRICTED_BASENAMES = new Set([
  'settings.json',
  'jobs.json',
  'runtime-control.json',
  'project.json',
  'projects.json',
  'macro-runs.json',
  'media-imports.json',
  'agent-tasks.json',
  'agent-library.json',
  'onboarding.json',
  'remote-access.json',
])

function canonicalKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

async function canonicalPath(target: string): Promise<string> {
  const resolved = path.resolve(target)
  try {
    return await fs.realpath(resolved)
  } catch {
    return resolved
  }
}

function isWithinPath(parentCanonical: string, childCanonical: string): boolean {
  const base = canonicalKey(parentCanonical)
  const target = canonicalKey(childCanonical)
  if (base === target) return true
  const rel = path.relative(base, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

async function assertSafeLocalSourcePath(rawPath: string): Promise<string> {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new McpToolError('Local file path is empty or invalid')
  }
  if (/^(?:\\\\|\/\/)/u.test(trimmed) || /^(?:\\\\|\/\/)[.?][\\/]/u.test(trimmed)) {
    throw new McpToolError('Network (UNC) and Windows device paths cannot be imported via filePath')
  }
  if (!path.isAbsolute(trimmed) || /^[A-Za-z]:(?![\\/])/u.test(trimmed)) {
    throw new McpToolError('filePath must be an absolute path')
  }
  const resolved = path.resolve(trimmed)
  const parsed = path.parse(resolved)
  let current = parsed.root
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!
    const isLeaf = i === segments.length - 1
    if (segment.startsWith('.')) {
      if (isLeaf) {
        throw new McpToolError('Hidden files cannot be imported via filePath')
      }
      const lower = segment.toLowerCase()
      if (BLOCKED_DOT_DIRECTORIES.has(lower) || lower.startsWith('.env')) {
        throw new McpToolError('Hidden files and sensitive dot-directories cannot be imported via filePath')
      }
    }
    current = path.join(current, segment)
    const stat = await fs.lstat(current).catch(() => null)
    if (!stat) throw new McpToolError(`Local file not found: ${rawPath}`)
    if (stat.isSymbolicLink()) {
      throw new McpToolError('Symbolic links cannot be imported via filePath')
    }
  }
  const leafStat = await fs.lstat(resolved).catch(() => null)
  if (!leafStat || !leafStat.isFile()) {
    throw new McpToolError(`Local file not found or not a regular file: ${rawPath}`)
  }
  const baseLower = path.basename(resolved).toLowerCase()
  if (
    baseLower.startsWith('.env')
    || /\.(?:pem|key|p12|pfx|ppk|kdbx)$/u.test(baseLower)
    || /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.|$)/u.test(baseLower)
    || RESTRICTED_BASENAMES.has(baseLower)
  ) {
    throw new McpToolError('Restricted configuration or credential file cannot be imported')
  }
  const realTarget = await canonicalPath(resolved)
  const restrictedRoots = [
    await canonicalPath(path.dirname(config.mediaDir)),
    await canonicalPath(envFile),
    await canonicalPath(path.join(serverRootDir, '.env')),
  ]
  for (const root of restrictedRoots) {
    if (isWithinPath(root, realTarget)) {
      throw new McpToolError('Files inside CanAI internal data or env files cannot be imported via filePath; use mediaSrc for /media/... files')
    }
  }
  return resolved
}

export interface CanvasBounds {
  x: number
  y: number
  w: number
  h: number
}

export interface CanvasSnapshotShape {
  version: 1
  items: Array<Record<string, unknown>>
  camera: { x: number; y: number; scale: number }
  assets: Array<Record<string, unknown>>
  archive: Array<Record<string, unknown>>
  pending: Array<Record<string, unknown>>
  handledGenerationLaunchIds?: string[]
  [key: string]: unknown
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function normalizeSnapshot(raw: unknown): CanvasSnapshotShape {
  const obj = isRecord(raw) ? raw : {}
  const rawCam = isRecord(obj.camera) ? obj.camera : {}
  const scale = finiteNumber(rawCam.scale)
  return {
    ...obj,
    version: 1,
    items: Array.isArray(obj.items) ? obj.items.map((entry) => ({ ...(entry as Record<string, unknown>) })) : [],
    camera: {
      x: finiteNumber(rawCam.x) ?? 0,
      y: finiteNumber(rawCam.y) ?? 0,
      scale: scale && scale > 0 && scale <= 100 ? scale : 1,
    },
    assets: Array.isArray(obj.assets) ? obj.assets.map((entry) => ({ ...(entry as Record<string, unknown>) })) : [],
    archive: Array.isArray(obj.archive) ? obj.archive.map((entry) => ({ ...(entry as Record<string, unknown>) })) : [],
    pending: Array.isArray(obj.pending) ? obj.pending.map((entry) => ({ ...(entry as Record<string, unknown>) })) : [],
  }
}

export function assertValidSnapshot(snapshot: unknown): void {
  if (!isCanvasSnapshot(snapshot)) {
    throw new McpToolError('Resulting board snapshot failed CanAI integrity validation')
  }
}

export function activeBoardIdSet(): Set<string> {
  const ids = new Set<string>()
  for (const entry of listBoardHolders()) ids.add(entry.projectId)
  for (const id of listAttachedBoardIds()) ids.add(id)
  for (const id of listSubscribedBoardIds()) ids.add(id)
  return ids
}

export async function resolveBoard(requestedId?: unknown): Promise<{
  projectId: string
  name: string
  revision: number
  isOpen: boolean
  holderDevice: string | null
}> {
  const projects = await listProjects()
  const holders = listBoardHolders()
  const holderById = new Map(holders.map((entry) => [entry.projectId, entry.holder]))
  const activeIds = activeBoardIdSet()

  if (typeof requestedId === 'string' && requestedId.trim()) {
    const id = requestedId.trim()
    if (!isSafeProjectId(id)) {
      throw new McpToolError(`Invalid boardId "${id}"`)
    }
    const found = projects.find((project) => project.id === id)
    if (!found) {
      throw new McpToolError(`Board "${id}" not found`)
    }
    const holder = boardHolder(found.id) ?? holderById.get(found.id) ?? null
    return {
      projectId: found.id,
      name: found.name,
      revision: found.revision,
      isOpen: Boolean(holder) || activeIds.has(found.id),
      holderDevice: holder?.device ?? null,
    }
  }

  const heldBoards = projects.filter((project) => holderById.has(project.id))
  if (heldBoards.length === 1) {
    const target = heldBoards[0]!
    const holder = holderById.get(target.id) ?? null
    return {
      projectId: target.id,
      name: target.name,
      revision: target.revision,
      isOpen: true,
      holderDevice: holder?.device ?? null,
    }
  }

  const activeBoards = projects.filter((project) => activeIds.has(project.id))
  if (heldBoards.length === 0 && activeBoards.length === 1) {
    const target = activeBoards[0]!
    return {
      projectId: target.id,
      name: target.name,
      revision: target.revision,
      isOpen: true,
      holderDevice: null,
    }
  }

  if (activeBoards.length === 0 && projects.length === 1) {
    const target = projects[0]!
    return {
      projectId: target.id,
      name: target.name,
      revision: target.revision,
      isOpen: false,
      holderDevice: null,
    }
  }

  if (projects.length === 0) {
    throw new McpToolError('No boards exist yet. Call canvas_create_board first.')
  }

  const summary = projects
    .slice(0, 12)
    .map((p) => `${p.id} ("${p.name}"${activeIds.has(p.id) ? ', open' : ''})`)
    .join('; ')
  throw new McpToolError(
    activeBoards.length > 1
      ? `Multiple boards are currently open; pass boardId explicitly: ${summary}`
      : `Multiple boards exist and none is uniquely active; pass boardId explicitly: ${summary}`,
  )
}

export interface ObstacleBox extends CanvasBounds {
  id?: string
}

export interface FreeOffsetResult {
  dx: number
  dy: number
  shifted: boolean
  overlappedIds: string[]
}

export interface PlacementAdjustment {
  requested: { x: number; y: number }
  placed: { x: number; y: number }
  reason: 'avoided_overlap'
  overlappedIds: string[]
}

export interface PlacementResult {
  x: number
  y: number
  adjusted?: PlacementAdjustment
}

export function itemAabb(item: Record<string, unknown> | CanvasBounds): CanvasBounds {
  const obj = item as Record<string, unknown>
  const x = Number(obj.x) || 0
  const y = Number(obj.y) || 0
  const w = Math.max(1, Number(obj.w) || 1)
  const h = Math.max(1, Number(obj.h) || 1)
  const rotation = Number(obj.rotation) || 0
  if (rotation === 0) return { x, y, w, h }
  const angle = (rotation * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const pts = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ].map(([dx, dy]) => ({ x: x + dx * cos - dy * sin, y: y + dx * sin + dy * cos }))
  const minX = Math.min(...pts.map((p) => p.x))
  const minY = Math.min(...pts.map((p) => p.y))
  const maxX = Math.max(...pts.map((p) => p.x))
  const maxY = Math.max(...pts.map((p) => p.y))
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export function toObstacleBox(item: Record<string, unknown>): ObstacleBox {
  const bounds = itemAabb(item)
  return typeof item.id === 'string' && item.id ? { ...bounds, id: item.id } : bounds
}

export function boxesOverlap(a: CanvasBounds, b: CanvasBounds, padding = 0): boolean {
  return !(
    a.x + a.w + padding <= b.x
    || b.x + b.w + padding <= a.x
    || a.y + a.h + padding <= b.y
    || b.y + b.h + padding <= a.y
  )
}

function collectOverlaps(
  rects: readonly CanvasBounds[],
  obstacles: readonly ObstacleBox[],
  dx: number,
  dy: number,
  padding: number,
): { hasOverlap: boolean; overlappedIds: string[] } {
  let hasOverlap = false
  const overlappedIds: string[] = []
  const seen = new Set<string>()
  for (const r of rects) {
    const shifted = dx === 0 && dy === 0 ? r : { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }
    for (const obs of obstacles) {
      if (!boxesOverlap(shifted, obs, padding)) continue
      hasOverlap = true
      if (obs.id && !seen.has(obs.id)) {
        seen.add(obs.id)
        overlappedIds.push(obs.id)
      }
    }
  }
  return { hasOverlap, overlappedIds }
}

export function computeBounds(items: ReadonlyArray<Record<string, unknown> | CanvasBounds>): CanvasBounds | null {
  if (items.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const item of items) {
    const b = itemAabb(item)
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.w)
    maxY = Math.max(maxY, b.y + b.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export function computeFreeRegions(bounds: CanvasBounds | null, gap = 60): {
  rightOfBoard: { x: number; y: number }
  belowBoard: { x: number; y: number }
} {
  if (!bounds) {
    return {
      rightOfBoard: { x: 0, y: 0 },
      belowBoard: { x: 0, y: 0 },
    }
  }
  return {
    rightOfBoard: { x: Math.ceil(bounds.x + bounds.w + gap), y: Math.round(bounds.y) },
    belowBoard: { x: Math.round(bounds.x), y: Math.ceil(bounds.y + bounds.h + gap) },
  }
}

export function findNearestFreeOffset(
  groupRects: readonly CanvasBounds[],
  obstacles: readonly ObstacleBox[],
  options: { gap?: number; checkIndividual?: boolean } = {},
): FreeOffsetResult {
  if (groupRects.length === 0 || obstacles.length === 0) {
    return { dx: 0, dy: 0, shifted: false, overlappedIds: [] }
  }
  const groupBox = computeBounds(groupRects)!
  const testRects = options.checkIndividual ? groupRects : [groupBox]
  const initial = collectOverlaps(testRects, obstacles, 0, 0, 0)
  if (!initial.hasOverlap) {
    return { dx: 0, dy: 0, shifted: false, overlappedIds: [] }
  }

  const gap = Math.max(0, options.gap ?? 40)
  const isFree = (dx: number, dy: number, pad: number) =>
    !collectOverlaps(testRects, obstacles, dx, dy, pad).hasOverlap
  const maxSteps = Math.min(5000, testRects.length * obstacles.length + 4)

  const candidates: Array<{ dx: number; dy: number }> = []

  // Slide Right (dy = 0)
  {
    let dx = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let maxReq = -Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x + dx, y: r.y, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            maxReq = Math.max(maxReq, obs.x + obs.w + gap - r.x)
          }
        }
      }
      if (!Number.isFinite(maxReq)) break
      const nextDx = Math.ceil(maxReq)
      if (nextDx <= dx) break
      dx = nextDx
    }
    if (dx > 0) candidates.push({ dx, dy: 0 })
  }

  // Slide Down (dx = 0)
  {
    let dy = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let maxReq = -Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x, y: r.y + dy, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            maxReq = Math.max(maxReq, obs.y + obs.h + gap - r.y)
          }
        }
      }
      if (!Number.isFinite(maxReq)) break
      const nextDy = Math.ceil(maxReq)
      if (nextDy <= dy) break
      dy = nextDy
    }
    if (dy > 0) candidates.push({ dx: 0, dy })
  }

  // Slide Left (dy = 0)
  {
    let dx = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let minReq = Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x + dx, y: r.y, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            minReq = Math.min(minReq, obs.x - r.w - gap - r.x)
          }
        }
      }
      if (!Number.isFinite(minReq)) break
      const nextDx = Math.floor(minReq)
      if (nextDx >= dx) break
      dx = nextDx
    }
    if (dx < 0) candidates.push({ dx, dy: 0 })
  }

  // Slide Up (dx = 0)
  {
    let dy = 0
    for (let step = 0; step < maxSteps; step += 1) {
      let minReq = Infinity
      for (const r of testRects) {
        const sr: CanvasBounds = { x: r.x, y: r.y + dy, w: r.w, h: r.h }
        for (const obs of obstacles) {
          if (boxesOverlap(sr, obs, gap)) {
            minReq = Math.min(minReq, obs.y - r.h - gap - r.y)
          }
        }
      }
      if (!Number.isFinite(minReq)) break
      const nextDy = Math.floor(minReq)
      if (nextDy >= dy) break
      dy = nextDy
    }
    if (dy < 0) candidates.push({ dx: 0, dy })
  }

  // Global boundary fallbacks around all obstacles
  const allObs = computeBounds(obstacles)!
  candidates.push(
    { dx: Math.ceil(allObs.x + allObs.w + gap - groupBox.x), dy: 0 },
    { dx: Math.ceil(allObs.x + allObs.w + gap - groupBox.x), dy: Math.round(allObs.y - groupBox.y) },
    { dx: 0, dy: Math.ceil(allObs.y + allObs.h + gap - groupBox.y) },
    { dx: Math.round(allObs.x - groupBox.x), dy: Math.ceil(allObs.y + allObs.h + gap - groupBox.y) },
  )

  const validWithGap = candidates.filter((c) => isFree(c.dx, c.dy, gap))
  const pool = validWithGap.length > 0 ? validWithGap : candidates.filter((c) => isFree(c.dx, c.dy, 0))
  let best = pool[0] ?? { dx: Math.ceil(allObs.x + allObs.w + gap - groupBox.x), dy: 0 }
  let bestScore = Infinity
  for (const c of pool) {
    const dist = Math.hypot(c.dx, c.dy)
    const negPenalty = c.dx < 0 || c.dy < 0 ? 1.35 : 1.0
    const diagPenalty = c.dx !== 0 && c.dy !== 0 ? 1.05 : 1.0
    const score = dist * negPenalty * diagPenalty
    if (score < bestScore) {
      bestScore = score
      best = c
    }
  }
  return {
    dx: best.dx,
    dy: best.dy,
    shifted: true,
    overlappedIds: initial.overlappedIds,
  }
}

export function placeNearOrFree(
  items: ReadonlyArray<Record<string, unknown>>,
  size: { width: number; height: number },
  options: { x?: number; y?: number; nearItemId?: string; gap?: number; allowOverlap?: boolean } = {},
): PlacementResult {
  if ((options.x !== undefined) !== (options.y !== undefined)) {
    throw new McpToolError('Provide both x and y coordinates, or omit both')
  }
  const gap = Math.max(0, options.gap ?? 40)
  const obstacles = items.map(toObstacleBox)
  if (options.x !== undefined && options.y !== undefined) {
    if (options.allowOverlap === true || obstacles.length === 0) {
      return { x: options.x, y: options.y }
    }
    const res = findNearestFreeOffset(
      [{ x: options.x, y: options.y, w: size.width, h: size.height }],
      obstacles,
      { gap },
    )
    if (!res.shifted) {
      return { x: options.x, y: options.y }
    }
    const placed = { x: options.x + res.dx, y: options.y + res.dy }
    return {
      x: placed.x,
      y: placed.y,
      adjusted: {
        requested: { x: options.x, y: options.y },
        placed,
        reason: 'avoided_overlap',
        overlappedIds: res.overlappedIds,
      },
    }
  }
  if (options.nearItemId) {
    const anchor = items.find((item) => item.id === options.nearItemId)
    if (anchor) {
      const box = itemAabb(anchor)
      const cand1: CanvasBounds = { x: Math.round(box.x + box.w + gap), y: Math.round(box.y), w: size.width, h: size.height }
      if (!collectOverlaps([cand1], obstacles, 0, 0, 0).hasOverlap) {
        return { x: cand1.x, y: cand1.y }
      }
      const cand2: CanvasBounds = { x: Math.round(box.x), y: Math.round(box.y + box.h + gap), w: size.width, h: size.height }
      if (!collectOverlaps([cand2], obstacles, 0, 0, 0).hasOverlap) {
        return { x: cand2.x, y: cand2.y }
      }
      const res = findNearestFreeOffset([cand1], obstacles, { gap })
      return { x: cand1.x + res.dx, y: cand1.y + res.dy }
    }
  }
  if (obstacles.length === 0) return { x: 0, y: 0 }
  const spot = freeSpotFor(obstacles, size)
  return { x: Math.round(Number(spot.x) || 0), y: Math.round(Number(spot.y) || 0) }
}

export function estimateTextBox(text: string, w = 280, fontSize = 15): { w: number; h: number } {
  const width = Math.max(80, Math.min(2400, w))
  const pad = Math.round(fontSize * 0.8)
  const innerWidth = Math.max(20, width - pad * 2)
  const charWidth = fontSize * 0.6
  const maxCharsPerLine = Math.max(4, Math.floor(innerWidth / charWidth))
  let lines = 0
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      lines += 1
      continue
    }
    const words = trimmed.split(/\s+/u)
    let lineLen = 0
    let linesInParagraph = 0
    for (const word of words) {
      if (word.length > maxCharsPerLine) {
        if (lineLen > 0) {
          linesInParagraph += 1
          lineLen = 0
        }
        linesInParagraph += Math.floor(word.length / maxCharsPerLine)
        lineLen = word.length % maxCharsPerLine
      } else if (lineLen === 0) {
        lineLen = word.length
      } else if (lineLen + 1 + word.length <= maxCharsPerLine) {
        lineLen += 1 + word.length
      } else {
        linesInParagraph += 1
        lineLen = word.length
      }
    }
    if (lineLen > 0) linesInParagraph += 1
    lines += Math.max(1, linesInParagraph)
  }
  const height = Math.max(60, Math.min(4000, Math.ceil(lines * fontSize * 1.45 + pad * 2 + 8)))
  return { w: width, h: height }
}

export type ArrangeMode =
  | 'grid'
  | 'row'
  | 'column'
  | 'align-left'
  | 'align-center-x'
  | 'align-right'
  | 'align-top'
  | 'align-center-y'
  | 'align-bottom'

export function computeArrangement(
  targets: ReadonlyArray<Record<string, unknown>>,
  mode: ArrangeMode,
  options: { columns?: number; gap?: number; anchorX?: number; anchorY?: number } = {},
): Array<{ id: string; x: number; y: number }> {
  if (targets.length === 0) return []
  const boundsList = targets.map(itemAabb)
  const overall = computeBounds(targets)!
  const gap = Math.max(0, Math.min(400, options.gap ?? 32))

  if (mode.startsWith('align-')) {
    const cx = overall.x + overall.w / 2
    const cy = overall.y + overall.h / 2
    return targets.map((item, i) => {
      const b = boundsList[i]!
      const curX = Number(item.x) || 0
      const curY = Number(item.y) || 0
      let targetX = b.x
      let targetY = b.y
      if (mode === 'align-left') targetX = overall.x
      else if (mode === 'align-center-x') targetX = cx - b.w / 2
      else if (mode === 'align-right') targetX = overall.x + overall.w - b.w
      else if (mode === 'align-top') targetY = overall.y
      else if (mode === 'align-center-y') targetY = cy - b.h / 2
      else if (mode === 'align-bottom') targetY = overall.y + overall.h - b.h
      return {
        id: String(item.id),
        x: Math.round(curX + targetX - b.x),
        y: Math.round(curY + targetY - b.y),
      }
    })
  }

  const columns = mode === 'row'
    ? targets.length
    : mode === 'column'
      ? 1
      : Math.min(targets.length, Math.max(1, Math.round(options.columns ?? Math.min(6, Math.max(2, Math.ceil(Math.sqrt(targets.length)))))))
  const rows = Math.ceil(targets.length / columns)
  const colWidths = Array.from({ length: columns }, (_, c) =>
    Math.max(0, ...boundsList.filter((_, i) => i % columns === c).map((b) => b.w)),
  )
  const rowHeights = Array.from({ length: rows }, (_, r) =>
    Math.max(0, ...boundsList.slice(r * columns, (r + 1) * columns).map((b) => b.h)),
  )
  const totalW = colWidths.reduce((acc, v) => acc + v, 0) + gap * Math.max(0, columns - 1)
  const totalH = rowHeights.reduce((acc, v) => acc + v, 0) + gap * Math.max(0, rows - 1)
  const centerX = options.anchorX ?? (overall.x + overall.w / 2)
  const centerY = options.anchorY ?? (overall.y + overall.h / 2)

  const colX: number[] = []
  let cx = options.anchorX !== undefined ? options.anchorX : centerX - totalW / 2
  for (const w of colWidths) {
    colX.push(cx)
    cx += w + gap
  }
  const rowY: number[] = []
  let cy = options.anchorY !== undefined ? options.anchorY : centerY - totalH / 2
  for (const h of rowHeights) {
    rowY.push(cy)
    cy += h + gap
  }

  return targets.map((item, i) => {
    const b = boundsList[i]!
    const curX = Number(item.x) || 0
    const curY = Number(item.y) || 0
    const tx = colX[i % columns]!
    const ty = rowY[Math.floor(i / columns)]!
    return {
      id: String(item.id),
      x: Math.round(curX + tx - b.x),
      y: Math.round(curY + ty - b.y),
    }
  })
}

export async function unlinkMediaUrls(urls: readonly string[]): Promise<void> {
  for (const url of urls) {
    const diskPath = await mediaFilePathAsync(url).catch(() => null)
    if (diskPath) await fs.unlink(diskPath).catch(() => {})
  }
}

export async function ingestMediaToStorage(source: {
  filePath?: string
  url?: string
  base64?: string
  mimeType?: string
  mediaSrc?: string
}): Promise<{
  src: string
  mime: string
  kind: 'image' | 'video' | 'audio'
  naturalWidth?: number
  naturalHeight?: number
  duration?: number
  createdOnDisk: boolean
}> {
  let saved: { url: string; mime: string }
  let createdOnDisk = false
  let preProbedImage: { width: number; height: number } | undefined

  if (typeof source.mediaSrc === 'string' && source.mediaSrc.trim()) {
    const src = source.mediaSrc.trim()
    if (!isValidMediaSrc(src)) throw new McpToolError('Invalid /media/... path')
    const diskPath = await mediaFilePathAsync(src)
    const stat = await fs.stat(diskPath).catch(() => null)
    if (!stat?.isFile()) throw new McpToolError(`Media file not found: ${src}`)
    const ext = path.extname(diskPath).slice(1).toLowerCase()
    const mime = LOCAL_MEDIA_MIME_BY_EXT[ext]
    if (!mime) throw new McpToolError(`Unsupported media file extension: .${ext || 'unknown'}`)
    saved = { url: src.split('?')[0] ?? src, mime }
  } else if (typeof source.filePath === 'string' && source.filePath.trim()) {
    const resolved = await assertSafeLocalSourcePath(source.filePath)
    const stat = await fs.lstat(resolved)
    if (stat.size <= 0) throw new McpToolError('Local media file is empty')
    if (stat.size > MAX_MEDIA_UPLOAD_BYTES) throw new McpToolError('Local media file exceeds 512 MB limit')
    const ext = path.extname(resolved).slice(1).toLowerCase()
    const mime = LOCAL_MEDIA_MIME_BY_EXT[ext]
    if (!mime) {
      throw new McpToolError(`Unsupported local media file extension: .${ext || 'unknown'}`)
    }
    if (mime.startsWith('image/')) {
      const meta = await sharp(resolved).metadata().catch(() => null)
      if (!isSupportedRasterMeta(meta)) {
        throw new McpToolError('Local file is not a valid supported raster image (PNG, JPEG, WebP, GIF, AVIF)')
      }
      const rotated = typeof meta.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8
      preProbedImage = {
        width: rotated ? meta.height : meta.width,
        height: rotated ? meta.width : meta.height,
      }
    } else {
      await assertSafeMediaFile(resolved).catch((err) => {
        throw new McpToolError(err instanceof Error ? err.message : 'Local media contents do not match container format')
      })
    }
    saved = await saveStream(createReadStream(resolved), mime, `mcp-${randomUUID()}`, MAX_MEDIA_UPLOAD_BYTES)
    createdOnDisk = true
  } else if (typeof source.url === 'string' && source.url.trim()) {
    saved = await saveFromUrl(source.url.trim(), `mcp-${randomUUID()}`)
    createdOnDisk = true
    if (saved.mime.toLowerCase() === 'image/svg+xml' || saved.url.toLowerCase().endsWith('.svg')) {
      const diskFile = await mediaFilePathAsync(saved.url).catch(() => null)
      if (diskFile) await fs.unlink(diskFile).catch(() => {})
      throw new McpToolError('SVG cannot be imported directly; use PNG/WebP/JPEG')
    }
  } else if (typeof source.base64 === 'string' && source.base64.trim()) {
    const raw = source.base64.trim()
    let buffer: Buffer
    let mime: string
    if (raw.startsWith('data:')) {
      if (/^data:image\/svg\+xml/iu.test(raw)) throw new McpToolError('SVG cannot be imported directly; use PNG/WebP/JPEG')
      let decoded: { buffer: Buffer; mime: string }
      try {
        decoded = dataUrlToBuffer(raw)
      } catch {
        throw new McpToolError('Invalid data URL media payload')
      }
      buffer = decoded.buffer
      mime = decoded.mime.toLowerCase()
    } else {
      mime = (source.mimeType ?? '').trim().toLowerCase()
      if (!mime) throw new McpToolError('mimeType is required when passing raw base64 data')
      const cleaned = raw.replace(/\s+/gu, '')
      if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(cleaned)) {
        throw new McpToolError('Invalid base64 media payload')
      }
      buffer = Buffer.from(cleaned, 'base64')
    }
    if (buffer.length === 0) throw new McpToolError('Empty base64 media payload')
    if (buffer.length > MAX_MCP_BASE64_BYTES) {
      throw new McpToolError('Base64 media payload exceeds 2.8 MB limit (use filePath or url for larger files)')
    }
    if (!/^(image|video|audio)\//u.test(mime) || mime === 'image/svg+xml' || extForMime(mime) === 'bin') {
      throw new McpToolError(`Unsupported media MIME type: ${mime}`)
    }
    saved = await saveBuffer(buffer, mime, `mcp-${randomUUID()}`)
    createdOnDisk = true
  } else {
    throw new McpToolError('Provide one of filePath, url, base64, or mediaSrc')
  }

  const kind: 'image' | 'video' | 'audio' = saved.mime.startsWith('video/')
    ? 'video'
    : saved.mime.startsWith('audio/')
      ? 'audio'
      : 'image'

  let naturalWidth: number | undefined = preProbedImage?.width
  let naturalHeight: number | undefined = preProbedImage?.height
  let duration: number | undefined

  if (kind === 'image') {
    const diskFile = await mediaFilePathAsync(saved.url)
    if (createdOnDisk && !preProbedImage) {
      const meta = await sharp(diskFile).metadata().catch(() => null)
      if (!isSupportedRasterMeta(meta)) {
        await fs.unlink(diskFile).catch(() => {})
        throw new McpToolError('Media payload is not a valid supported raster image (PNG, JPEG, WebP, GIF, AVIF)')
      }
      const rotated = typeof meta.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8
      naturalWidth = rotated ? meta.height : meta.width
      naturalHeight = rotated ? meta.width : meta.height
    } else if (!preProbedImage) {
      try {
        const meta = await sharp(diskFile).metadata()
        if (meta.width && meta.height) {
          const rotated = typeof meta.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8
          naturalWidth = rotated ? meta.height : meta.width
          naturalHeight = rotated ? meta.width : meta.height
        }
      } catch {
        // Fallback to default sizing if metadata probe fails on existing /media/... item
      }
    }
  } else if (kind === 'video' || kind === 'audio') {
    if (createdOnDisk && !preProbedImage && typeof source.filePath !== 'string') {
      const diskFile = await mediaFilePathAsync(saved.url)
      try {
        await assertSafeMediaFile(diskFile)
      } catch (err) {
        await fs.unlink(diskFile).catch(() => {})
        throw new McpToolError(err instanceof Error ? err.message : 'Media contents do not match container format')
      }
    }
    if (kind === 'video') {
      try {
        const facts = await probeVideoTimeline(saved.url)
        if (facts.width && facts.height) {
          naturalWidth = facts.width
          naturalHeight = facts.height
        }
        if (facts.duration) duration = facts.duration
      } catch {
        // ffprobe may not be installed; dimensions remain optional
      }
    } else if (kind === 'audio') {
      try {
        const facts = await probeAudio(saved.url)
        if (facts.duration) duration = facts.duration
      } catch {
        // ffprobe may not be installed; duration remains optional
      }
    }
  }

  return { src: saved.url, mime: saved.mime, kind, naturalWidth, naturalHeight, duration, createdOnDisk }
}

export async function readBoardSelection(
  boardId: string,
  snap: CanvasSnapshotShape,
): Promise<{
  selectedIds: string[]
  selectionDevice: string | null
  selectionUpdatedAt: number | null
}> {
  const stored = await loadSessionDraft(boardId)
  if (!stored || !stored.draft.selection?.length) {
    return { selectedIds: [], selectionDevice: null, selectionUpdatedAt: null }
  }
  const rawSelection = stored.draft.selection
  const existingIds = new Set(snap.items.map((item) => String(item.id)))
  const selectedIds: string[] = []
  const seen = new Set<string>()
  for (const id of rawSelection) {
    if (!existingIds.has(id) || seen.has(id)) continue
    seen.add(id)
    selectedIds.push(id)
  }
  return {
    selectedIds,
    selectionDevice: selectedIds.length > 0 ? stored.device : null,
    selectionUpdatedAt: selectedIds.length > 0 ? stored.updatedAt : null,
  }
}
