import sharp, { type OverlayOptions } from 'sharp'
import { isValidMediaSrc } from '../canvasSnapshot.js'
import { mediaFilePathAsync } from '../storage.js'
import { computeBounds, itemAabb, type CanvasBounds, type CanvasSnapshotShape } from './boardHelpers.js'

const MAX_RENDERED_IMAGES = 48

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function wrapText(text: string, maxCols: number, maxLines: number): string[] {
  const lines: string[] = []
  let truncated = false
  const paragraphs = text.replace(/\r\n?/gu, '\n').split('\n')
  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    if (lines.length >= maxLines) {
      truncated = true
      break
    }
    let remaining = paragraphs[pIdx]!.trim()
    if (!remaining) {
      lines.push('')
      continue
    }
    while (remaining.length > 0) {
      if (lines.length >= maxLines) {
        truncated = true
        break
      }
      if (remaining.length <= maxCols) {
        lines.push(remaining)
        remaining = ''
        break
      }
      let cut = remaining.lastIndexOf(' ', maxCols)
      if (cut < Math.floor(maxCols * 0.4)) cut = maxCols
      lines.push(remaining.slice(0, cut).trimEnd())
      remaining = remaining.slice(cut).trimStart()
    }
    if (remaining.length > 0) {
      truncated = true
      break
    }
  }
  if (truncated && lines.length > 0) {
    const lastIdx = lines.length - 1
    lines[lastIdx] = `${lines[lastIdx]!.slice(0, Math.max(0, maxCols - 1))}…`
  }
  return lines
}

export async function loadImageAsMcpBlock(
  src: string,
  maxDimension = 1024,
): Promise<{ type: 'image'; data: string; mimeType: string } | null> {
  if (!isValidMediaSrc(src)) return null
  try {
    const filePath = await mediaFilePathAsync(src)
    const clamped = Math.max(128, Math.min(2048, Math.round(maxDimension)))
    const buffer = await sharp(filePath)
      .rotate()
      .resize(clamped, clamped, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer()
    return {
      type: 'image',
      data: buffer.toString('base64'),
      mimeType: 'image/webp',
    }
  } catch {
    return null
  }
}

export interface CanvasPreviewRenderResult {
  pngBase64: string
  width: number
  height: number
  worldBounds: CanvasBounds
  renderedItems: number
  renderedPending: number
  truncatedImages: number
}

export async function renderCanvasPreview(
  snapshot: CanvasSnapshotShape,
  options: {
    itemIds?: string[]
    region?: CanvasBounds
    maxSize?: number
    showIds?: boolean
  } = {},
): Promise<CanvasPreviewRenderResult> {
  const maxSize = Math.max(256, Math.min(2048, Math.round(options.maxSize ?? 1280)))
  const showIds = options.showIds !== false
  const idFilter = options.itemIds?.length ? new Set(options.itemIds) : null

  const items = snapshot.items.filter((item) => !idFilter || idFilter.has(String(item.id)))
  const pending = idFilter ? [] : snapshot.pending

  let worldBounds = options.region ?? computeBounds([...items, ...pending])
  if (!worldBounds || worldBounds.w <= 0 || worldBounds.h <= 0) {
    const emptySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360">
      <rect width="640" height="360" fill="#eef1f3"/>
      <rect x="24" y="24" width="592" height="312" rx="14" fill="#ffffff" stroke="#d5dbe0" stroke-dasharray="8 6"/>
      <text x="320" y="185" text-anchor="middle" font-family="Arial,sans-serif" font-size="18" fill="#52606d">Empty CanAI Canvas</text>
    </svg>`
    const png = await sharp(Buffer.from(emptySvg)).png().toBuffer()
    return {
      pngBase64: png.toString('base64'),
      width: 640,
      height: 360,
      worldBounds: { x: 0, y: 0, w: 640, h: 360 },
      renderedItems: 0,
      renderedPending: 0,
      truncatedImages: 0,
    }
  }

  const paddingWorld = options.region ? 0 : Math.max(40, Math.max(worldBounds.w, worldBounds.h) * 0.06)
  worldBounds = {
    x: worldBounds.x - paddingWorld,
    y: worldBounds.y - paddingWorld,
    w: worldBounds.w + paddingWorld * 2,
    h: worldBounds.h + paddingWorld * 2,
  }

  const scale = Math.min(maxSize / worldBounds.w, maxSize / worldBounds.h)
  const width = Math.max(200, Math.round(worldBounds.w * scale))
  const height = Math.max(150, Math.round(worldBounds.h * scale))
  const toPx = (wx: number, wy: number) => ({
    px: Math.round((wx - worldBounds!.x) * scale),
    py: Math.round((wy - worldBounds!.y) * scale),
  })

  const visibleItems = items.filter((item) => {
    const b = itemAabb(item)
    return !(
      b.x + b.w < worldBounds!.x
      || b.x > worldBounds!.x + worldBounds!.w
      || b.y + b.h < worldBounds!.y
      || b.y > worldBounds!.y + worldBounds!.h
    )
  })

  const composites: OverlayOptions[] = []
  const pendingSvgShapes: string[] = []
  const badgeSvgShapes: string[] = []
  let renderedImages = 0
  let truncatedImages = 0

  const flushSvgShapes = () => {
    if (pendingSvgShapes.length === 0) return
    const layerSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${pendingSvgShapes.join('')}</svg>`
    composites.push({ input: Buffer.from(layerSvg), left: 0, top: 0 })
    pendingSvgShapes.length = 0
  }

  for (const item of visibleItems) {
    const id = String(item.id)
    const kind = String(item.kind)
    const b = itemAabb(item)
    const { px, py } = toPx(b.x, b.y)
    const pw = Math.max(4, Math.round(b.w * scale))
    const ph = Math.max(4, Math.round(b.h * scale))
    const mark = typeof item.mark === 'number' ? item.mark : null

    if (kind === 'image') {
      let imageFailed = false
      let imageTruncated = false
      if (typeof item.src !== 'string') {
        imageFailed = true
      } else if (renderedImages >= MAX_RENDERED_IMAGES) {
        truncatedImages += 1
        imageTruncated = true
      } else {
        const itemX = Number(item.x) || 0
        const itemY = Number(item.y) || 0
        const itemW = Math.max(1, Number(item.w) || 1)
        const itemH = Math.max(1, Number(item.h) || 1)
        const rot = Number(item.rotation) || 0
        try {
          const diskPath = await mediaFilePathAsync(item.src)
          if (rot === 0) {
            const ipx = Math.round((itemX - worldBounds!.x) * scale)
            const ipy = Math.round((itemY - worldBounds!.y) * scale)
            const ipw = Math.max(2, Math.round(itemW * scale))
            const iph = Math.max(2, Math.round(itemH * scale))
            const cx0 = Math.max(0, ipx)
            const cy0 = Math.max(0, ipy)
            const cx1 = Math.min(width, ipx + ipw)
            const cy1 = Math.min(height, ipy + iph)
            if (cx1 > cx0 && cy1 > cy0) {
              const targetW = cx1 - cx0
              const targetH = cy1 - cy0
              const clipped = cx0 > ipx || cy0 > ipy || cx1 < ipx + ipw || cy1 < ipy + iph
              let imgBuf: Buffer
              if (!clipped && ipw <= width * 2 && iph <= height * 2) {
                imgBuf = await sharp(diskPath)
                  .rotate()
                  .resize(targetW, targetH, { fit: 'fill' })
                  .png()
                  .toBuffer()
              } else {
                const meta = await sharp(diskPath).metadata()
                const rotatedExif = typeof meta.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8
                const sw = meta.autoOrient?.width ?? (rotatedExif ? meta.height : meta.width) ?? 0
                const sh = meta.autoOrient?.height ?? (rotatedExif ? meta.width : meta.height) ?? 0
                if (!sw || !sh) throw new Error('Image dimensions unavailable')
                const fx0 = (cx0 - ipx) / ipw
                const fy0 = (cy0 - ipy) / iph
                const fx1 = (cx1 - ipx) / ipw
                const fy1 = (cy1 - ipy) / iph
                const left = Math.max(0, Math.min(sw - 1, Math.floor(fx0 * sw)))
                const top = Math.max(0, Math.min(sh - 1, Math.floor(fy0 * sh)))
                const cw = Math.max(1, Math.min(sw - left, Math.ceil((fx1 - fx0) * sw)))
                const ch = Math.max(1, Math.min(sh - top, Math.ceil((fy1 - fy0) * sh)))
                imgBuf = await sharp(diskPath)
                  .rotate()
                  .extract({ left, top, width: cw, height: ch })
                  .resize(targetW, targetH, { fit: 'fill' })
                  .png()
                  .toBuffer()
              }
              flushSvgShapes()
              composites.push({ input: imgBuf, left: cx0, top: cy0 })
              renderedImages += 1
            }
          } else {
            const ipw = Math.max(2, Math.round(itemW * scale))
            const iph = Math.max(2, Math.round(itemH * scale))
            const maxRotEdge = Math.min(4096, Math.max(width, height) * 2)
            const clampScale = Math.min(1, maxRotEdge / Math.max(ipw, iph))
            const rpw = Math.max(2, Math.round(ipw * clampScale))
            const rph = Math.max(2, Math.round(iph * clampScale))
            const { data, info } = await sharp(diskPath)
              .rotate()
              .resize(rpw, rph, { fit: 'fill' })
              .rotate(rot, { background: { r: 238, g: 241, b: 243, alpha: 0 } })
              .png()
              .toBuffer({ resolveWithObject: true })
            const bpw = Math.max(2, Math.round(b.w * scale))
            const bph = Math.max(2, Math.round(b.h * scale))
            const cx0 = Math.max(0, px)
            const cy0 = Math.max(0, py)
            const cx1 = Math.min(width, px + bpw)
            const cy1 = Math.min(height, py + bph)
            if (cx1 > cx0 && cy1 > cy0) {
              const targetW = cx1 - cx0
              const targetH = cy1 - cy0
              const fx0 = (cx0 - px) / bpw
              const fy0 = (cy0 - py) / bph
              const fx1 = (cx1 - px) / bpw
              const fy1 = (cy1 - py) / bph
              const exLeft = Math.max(0, Math.min(info.width - 1, Math.floor(fx0 * info.width)))
              const exTop = Math.max(0, Math.min(info.height - 1, Math.floor(fy0 * info.height)))
              const exW = Math.max(1, Math.min(info.width - exLeft, Math.ceil((fx1 - fx0) * info.width)))
              const exH = Math.max(1, Math.min(info.height - exTop, Math.ceil((fy1 - fy0) * info.height)))
              const imgBuf = (exLeft === 0 && exTop === 0 && exW === info.width && exH === info.height && info.width === targetW && info.height === targetH)
                ? data
                : await sharp(data).extract({ left: exLeft, top: exTop, width: exW, height: exH }).resize(targetW, targetH, { fit: 'fill' }).png().toBuffer()
              flushSvgShapes()
              composites.push({ input: imgBuf, left: cx0, top: cy0 })
              renderedImages += 1
            }
          }
        } catch {
          imageFailed = true
        }
      }

      if (imageFailed) {
        pendingSvgShapes.push(
          `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="6" fill="#fde8e8" stroke="#c13f2b" stroke-width="1.5" stroke-dasharray="6 4"/>`
          + (pw >= 64 && ph >= 28
            ? `<text x="${px + Math.round(pw / 2)}" y="${py + Math.round(ph / 2) + 4}" text-anchor="middle" font-family="Arial,sans-serif" font-size="11" fill="#c13f2b">Missing image</text>`
            : ''),
        )
      } else if (imageTruncated) {
        pendingSvgShapes.push(
          `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="#e2e8f0" stroke="#94a3b8" stroke-width="1"/>`,
        )
      } else {
        pendingSvgShapes.push(`<rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="none" stroke="#c3cbd3" stroke-width="1"/>`)
      }
    } else if (kind === 'text') {
      const fontPx = Math.max(10, Math.min(20, Math.round((Number(item.fontSize) || 15) * Math.max(0.55, Math.min(1.2, scale)))))
      const maxCols = Math.max(10, Math.floor((pw - 16) / (fontPx * 0.56)))
      const maxLines = Math.max(1, Math.floor((ph - 16) / (fontPx * 1.35)))
      const lines = wrapText(String(item.text ?? ''), maxCols, maxLines)
      const tspans = lines
        .map((line, idx) => `<tspan x="${px + 8}" dy="${idx === 0 ? fontPx + 6 : Math.round(fontPx * 1.35)}">${escapeXml(line)}</tspan>`)
        .join('')
      pendingSvgShapes.push(
        `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="8" fill="#ffffff" stroke="#c3cbd3" stroke-width="1.5"/>`
        + `<text x="${px + 8}" y="${py + 6}" font-family="Arial,sans-serif" font-size="${fontPx}" fill="#1c2730">${tspans}</text>`,
      )
    } else if (kind === 'video') {
      const label = escapeXml(String(item.name || 'Video').slice(0, 32))
      pendingSvgShapes.push(
        `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="6" fill="#1c2730" stroke="#475569" stroke-width="1.5"/>`
        + `<text x="${px + Math.round(pw / 2)}" y="${py + Math.round(ph / 2)}" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" fill="#ffffff">VIDEO: ${label}</text>`,
      )
    } else if (kind === 'audio') {
      const label = escapeXml(String(item.name || 'Audio').slice(0, 32))
      pendingSvgShapes.push(
        `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="8" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.5"/>`
        + `<text x="${px + 12}" y="${py + Math.round(ph / 2) + 4}" font-family="Arial,sans-serif" font-size="12" fill="#1c2730">AUDIO: ${label}</text>`,
      )
    } else if (kind === 'link') {
      const link = (item.link ?? {}) as Record<string, unknown>
      const title = escapeXml(String(link.title || link.url || 'Link').slice(0, 42))
      pendingSvgShapes.push(
        `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="8" fill="#ffffff" stroke="#64748b" stroke-width="1.5"/>`
        + `<text x="${px + 10}" y="${py + 24}" font-family="Arial,sans-serif" font-size="12" fill="#1c2730">${title}</text>`,
      )
    } else if (kind === 'ink' && item.ink && typeof item.ink === 'object') {
      const ink = item.ink as { color?: unknown; size?: unknown; opacity?: unknown; points?: unknown }
      const pts = Array.isArray(ink.points) ? ink.points : []
      if (pts.length >= 3) {
        const coords: string[] = []
        for (let i = 0; i + 2 < pts.length; i += 3) {
          const sx = px + Number(pts[i]) * pw
          const sy = py + Number(pts[i + 1]) * ph
          coords.push(`${i === 0 ? 'M' : 'L'}${sx.toFixed(1)},${sy.toFixed(1)}`)
        }
        const strokeColor = ink.color === 'auto' ? '#1c1d22' : String(ink.color || '#1c1d22')
        const strokeWidth = Math.max(1, Number(ink.size || 3) * scale)
        const opacity = Math.max(0.1, Math.min(1, Number(ink.opacity ?? 1)))
        pendingSvgShapes.push(
          `<path d="${coords.join(' ')}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${strokeWidth.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="${opacity}"/>`,
        )
      }
    }

    if (showIds && pw >= 44 && ph >= 22) {
      const badgeText = mark !== null ? `#${mark} ${id.slice(0, 12)}` : id.slice(0, 14)
      const badgeW = Math.min(pw - 4, badgeText.length * 6.8 + 10)
      badgeSvgShapes.push(
        `<rect x="${px + 2}" y="${py + 2}" width="${Math.round(badgeW)}" height="16" rx="4" fill="rgba(28,39,48,0.82)"/>`
        + `<text x="${px + 7}" y="${py + 13}" font-family="monospace" font-size="10" fill="#ffffff">${escapeXml(badgeText)}</text>`,
      )
    }
  }

  flushSvgShapes()

  for (const p of pending) {
    const b = itemAabb(p)
    const { px, py } = toPx(b.x, b.y)
    const pw = Math.max(8, Math.round(b.w * scale))
    const ph = Math.max(8, Math.round(b.h * scale))
    const label = escapeXml(`${String(p.label || p.kind || 'Generating')} (${String(p.status || 'loading')})`)
    badgeSvgShapes.push(
      `<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="8" fill="rgba(193,63,43,0.08)" stroke="#c13f2b" stroke-width="2" stroke-dasharray="6 4"/>`
      + `<text x="${px + Math.round(pw / 2)}" y="${py + Math.round(ph / 2)}" text-anchor="middle" font-family="Arial,sans-serif" font-size="12" fill="#c13f2b">${label}</text>`,
    )
  }

  if (badgeSvgShapes.length > 0) {
    const badgeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${badgeSvgShapes.join('')}</svg>`
    composites.push({ input: Buffer.from(badgeSvg), left: 0, top: 0 })
  }

  const png = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 238, g: 241, b: 243, alpha: 1 },
    },
  })
    .composite(composites)
    .png({ compressionLevel: 7 })
    .toBuffer()

  return {
    pngBase64: png.toString('base64'),
    width,
    height,
    worldBounds,
    renderedItems: visibleItems.length,
    renderedPending: pending.length,
    truncatedImages,
  }
}
