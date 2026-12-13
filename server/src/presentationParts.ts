import path from 'node:path'
import { listZipEntries, readZipEntry, type ZipEntry } from './zipExtract.js'
import { decodeEntities, decodeFolderText, markupText } from './projectFolderText.js'

export const MAX_PRESENTATION_BYTES = 128 * 1024 * 1024
export const MAX_PRESENTATION_ASSETS = 500
export interface PresentationAsset { entry: ZipEntry; slides: number[] }
export interface PresentationExternalLink { url: string; host: string; label?: string; slide: number }
export interface PresentationSlide {
  number: number
  part: string
  text: string
  notes: string
  assets: string[]
  /** Human-visible shape labels associated with relationship ids on this slide. */
  assetLabels?: Record<string, string[]>
  externalLinks?: PresentationExternalLink[]
  gaps: string[]
}
export interface PresentationParts { slides: PresentationSlide[]; assets: PresentationAsset[] }
interface Relationship { id: string; type: string; target: string; external: boolean }
const attrs = (xml: string) => Object.fromEntries([...xml.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)].map(m => [m[1]!, decodeEntities(m[2] ?? m[3] ?? '')]))
const local = (name: string) => name.split('/').at(-1) ?? name
const relFile = (part: string) => `${path.posix.dirname(part)}/_rels/${local(part)}.rels`
const target = (part: string, relative: string): string | undefined => {
  try { relative = decodeURIComponent(relative) } catch { return undefined }
  if (!relative || /[:\\\p{C}]/u.test(relative) || relative.startsWith('/')) return undefined
  const result = path.posix.normalize(path.posix.join(path.posix.dirname(part), relative))
  return result.startsWith('ppt/') && !result.split('/').some(p => p === '..' || !p) ? result : undefined
}

const MAX_LINK_LABEL_CHARS = 120
/** What the link is called on the slide: the linked words, or the title of a linked picture. */
function linkLabels(content: string): Map<string, string> {
  const labels = new Map<string, string>()
  const add = (id: string | undefined, text: string) => {
    const value = text.replace(/\p{C}+/gu, ' ').trim()
    if (id && value) labels.set(id, labels.has(id) ? `${labels.get(id)} ${value}` : value)
  }
  const linkId = (attributes: string) => Object.entries(attrs(attributes)).find(([key]) => key.endsWith(':id'))?.[1]
  for (const run of content.matchAll(/<(?:[\w.-]+:)?r\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?r>/gu)) {
    const link = /<(?:[\w.-]+:)?hlinkClick\b([^>]*)>/u.exec(run[0])
    if (link) add(linkId(link[1]!), [...run[0].matchAll(/<(?:[\w.-]+:)?t\b[^>]*>([^<]*)</gu)].map(m => decodeEntities(m[1]!)).join(''))
  }
  for (const shape of content.matchAll(/<(?:[\w.-]+:)?cNvPr\b([^>]*)>\s*<(?:[\w.-]+:)?hlinkClick\b([^>]*)>/gu)) {
    const a = attrs(shape[1]!)
    add(linkId(shape[2]!), a.title || a.descr || '')
  }
  return labels
}
/** The material a brief points to may live outside the folder, and the assistant has to be
 * able to say so. Only the host is shown: the rest of a share link is what grants access. */
function externalLinkGap(url: string, label: string | undefined): string | undefined {
  let host: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    host = parsed.hostname
  } catch { return undefined }
  const name = label ? `"${label.slice(0, MAX_LINK_LABEL_CHARS)}" ` : ''
  return `External link ${name}to ${host} was not opened; that material is not in the project folder unless a file here matches it`
}

/** Read only referenced slide/notes/media parts. Never executes Office, follows
 * URLs, expands XML entities/DTD, or writes archive-controlled paths to disk. */
export function presentationParts(bytes: Buffer): PresentationParts {
  if (bytes.length > MAX_PRESENTATION_BYTES) throw new Error('Presentation exceeds 128 MB')
  const all = listZipEntries(bytes)
  if (all.length > 10_000 || new Set(all.map(e => e.name)).size !== all.length) throw new Error('Invalid or oversized presentation catalog')
  const entries = new Map(all.map(entry => [entry.name, entry]))
  let xmlBytes = 0
  const xml = (part: string): string => {
    const entry = entries.get(part)
    if (!entry) return ''
    const data = readZipEntry(bytes, entry, 2_000_000)
    xmlBytes += data.length
    if (xmlBytes > 8_000_000) throw new Error('Presentation XML exceeds the reading limit')
    const text = decodeFolderText(data)
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(text)) throw new Error('Presentation XML entities and DTD are not supported')
    return text.replace(/<!--[\s\S]*?-->/gu, '')
  }
  const relationships = (part: string): Relationship[] => {
    const result = [...xml(relFile(part)).matchAll(/<(?:[\w.-]+:)?Relationship\b([^>]*)\/?\s*>/gu)].map(m => {
      const a = attrs(m[1]!)
      return { id: a.Id ?? '', type: a.Type?.split('/').at(-1) ?? '', target: a.Target ?? '', external: a.TargetMode?.toLowerCase() === 'external' }
    })
    if (result.some(r => !r.id) || new Set(result.map(r => r.id)).size !== result.length) throw new Error('Invalid presentation relationships')
    return result
  }
  const deck = xml('ppt/presentation.xml'), deckRels = relationships('ppt/presentation.xml')
  let slideParts: string[]
  if (deck) {
    slideParts = [...deck.matchAll(/<(?:[\w.-]+:)?sldId\b([^>]*)\/?\s*>/gu)].map(m => {
      const a = attrs(m[1]!), id = Object.entries(a).find(([key]) => key.endsWith(':id'))?.[1]
      const rel = deckRels.find(r => r.id === id && r.type === 'slide' && !r.external)
      const part = rel && target('ppt/presentation.xml', rel.target)
      if (!part || !/^ppt\/slides\/slide\d+\.xml$/u.test(part) || !entries.has(part)) throw new Error('Presentation slide reference is unavailable')
      return part
    })
  } else slideParts = all.filter(e => /^ppt\/slides\/slide\d+\.xml$/u.test(e.name)).map(e => e.name)
    .sort((a, b) => Number(/slide(\d+)/u.exec(a)?.[1]) - Number(/slide(\d+)/u.exec(b)?.[1]))
  if (!slideParts.length || slideParts.length > 200 || new Set(slideParts).size !== slideParts.length) throw new Error('Presentation has no slides, repeated slides or exceeds 200 slides')
  const assets = new Map<string, PresentationAsset>()
  let mediaBytes = 0
  const slides = slideParts.map((part, index): PresentationSlide => {
    const content = xml(part), rels = relationships(part), number = index + 1
    const found: string[] = [], gaps: string[] = []
    const slideExternalLinks: PresentationExternalLink[] = []
    const assetLabels = new Map<string, string[]>()
    // PowerPoint often names an embedded picture `Image 12`, while the archive
    // entry remains `image12.png`.  Keep that stable shape label as provenance;
    // it is useful for a deterministic choice when several packshots share one
    // slide and does not require opening the image with a paid model.
    for (const shape of content.matchAll(/<(?:[\w.-]+:)?cNvPr\b([^>]*)>[\s\S]*?<(?:[\w.-]+:)?blip\b([^>]*)\/?>(?:[\s\S]*?<\/(?:[\w.-]+:)?pic>)?/gu)) {
      const shapeAttrs = attrs(shape[1]!)
      const blipAttrs = attrs(shape[2]!)
      const id = Object.entries(blipAttrs).find(([key]) => key.endsWith(':embed'))?.[1]
      const label = shapeAttrs.name || shapeAttrs.title || shapeAttrs.descr
      if (id && label) assetLabels.set(id, [...(assetLabels.get(id) ?? []), label.slice(0, 200)])
    }
    const ids = new Set([...content.matchAll(/\b[\w.-]+:(?:embed|link|id)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)].map(m => decodeEntities(m[1] ?? m[2] ?? '')))
    for (const id of ids) if (!rels.some(r => r.id === id)) gaps.push(`Unresolved relationship (${id}) was not read`)
    const linkLabelMap = linkLabels(content)
    for (const rel of rels.filter(r => ids.has(r.id))) {
      if (rel.type === 'hyperlink' && rel.external) {
        const label = linkLabelMap.get(rel.id)
        const gap = externalLinkGap(rel.target, label)
        if (gap) gaps.push(gap)
        try {
          const parsed = new URL(rel.target)
          if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password && parsed.hostname) {
            slideExternalLinks.push({
              url: parsed.toString(),
              host: parsed.hostname.toLowerCase(),
              ...(label ? { label: label.slice(0, MAX_LINK_LABEL_CHARS) } : {}),
              slide: number,
            })
          }
        } catch { /* ignore invalid link targets */ }
        continue
      }
      if (!['image', 'video', 'audio', 'media', 'oleObject', 'chart', 'diagramData'].includes(rel.type)) continue
      const resolved = !rel.external && target(part, rel.target)
      if (!resolved || !/^ppt\/media\/[^/]+$/u.test(resolved) || !entries.has(resolved)) {
        gaps.push(`${rel.external ? 'External linked' : 'Unsupported or missing'} ${rel.type} (${rel.id}) was not read`); continue
      }
      if (!found.includes(resolved)) found.push(resolved)
      const prior = assets.get(resolved)
      if (prior) { if (!prior.slides.includes(number)) prior.slides.push(number); continue }
      const entry = entries.get(resolved)!
      mediaBytes += entry.uncompressedSize
      if (assets.size >= MAX_PRESENTATION_ASSETS || mediaBytes > 256 * 1024 * 1024) throw new Error('Presentation embedded media exceeds the reading limit')
      assets.set(resolved, { entry, slides: [number] })
    }
    const note = rels.find(r => r.type === 'notesSlide')
    const notePart = note && !note.external && target(part, note.target)
    const notesAvailable = notePart && /^ppt\/notesSlides\/notesSlide\d+\.xml$/u.test(notePart) && entries.has(notePart)
    if (note && !notesAvailable) gaps.push('External, unsupported or missing speaker notes were not read')
    const notes = notesAvailable ? markupText(xml(notePart)) : ''
    const shapeLabels = Object.fromEntries([...assetLabels.entries()].map(([id, values]) => [id, [...new Set(values)]]))
    return { number, part, text: markupText(content), notes, assets: found, ...(Object.keys(shapeLabels).length ? { assetLabels: shapeLabels } : {}), ...(slideExternalLinks.length ? { externalLinks: slideExternalLinks } : {}), gaps }
  })
  return { slides, assets: [...assets.values()] }
}
