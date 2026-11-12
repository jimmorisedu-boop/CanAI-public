import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { presentationParts } from './presentationParts.js'
import { presentationAnimation } from './presentationAnimation.js'
import { readZipEntry } from './zipExtract.js'
import { snapshotFolderMedia } from './privateFolderMedia.js'
import { mimeForExt } from './mediaTypes.js'
import type { FolderFile } from '../../packages/project-context/folder.js'
import { MAX_MEDIA_FILE_BYTES, type FolderMedia } from '../../packages/project-context/media.js'

export interface PreparedPresentation { text: string; media: FolderMedia[]; files: FolderFile[] }
function isBitmap(data: Buffer): boolean {
  return data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
    || /^GIF8[79]a$/u.test(data.subarray(0, 6).toString('ascii')) || data.subarray(0, 4).equals(Buffer.from('49492a00', 'hex'))
    || data.subarray(0, 4).equals(Buffer.from('4d4d002a', 'hex')) || (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP')
}
/** The payload uses the existing private folder-media protocol for local and
 * network boards. Embedded assets are not public assets or generation refs. */
export async function prepareFolderPresentation(bytes: Buffer, sourcePath: string, cacheRoot: string,
  animate = presentationAnimation, signal?: AbortSignal): Promise<PreparedPresentation> {
  const parts = presentationParts(bytes), files: FolderFile[] = [], media: FolderMedia[] = []
  const names = new Map<string, string>(), gaps = new Map<string, string>()
  const prefix = sourcePath.length <= 330 ? sourcePath : `Presentation_${createHash('sha256').update(sourcePath).digest('hex').slice(0, 24)}`
  for (const asset of parts.assets) {
    signal?.throwIfAborted()
    const base = asset.entry.name.split('/').at(-1)!
    // Archive paths are never used as disk paths. Long slide lists are bounded
    // in the display name; the full mapping remains in the document text.
    const displayBase = base.length <= 60 ? base : `media-${createHash('sha256').update(base).digest('hex').slice(0, 24)}`
    const name = `${prefix}/slides-${asset.slides.slice(0, 20).join('-')}/${displayBase}`
    if (name.length > 500 || /[\\:\p{C}]/u.test(name) || base.startsWith('.')) throw new Error('Invalid presentation media name')
    names.set(asset.entry.name, name)
    let state: FolderFile['state'] = 'media-ready', kind: FolderMedia['kind'] = 'image', mime = '', data: Buffer | undefined
    const ext = base.split('.').at(-1)!.toLowerCase()
    try {
      if (asset.entry.uncompressedSize < 1 || asset.entry.uncompressedSize > MAX_MEDIA_FILE_BYTES) state = 'too-large'
      else if (/^(png|jpe?g|webp|gif|tiff?)$/u.test(ext)) {
        const original = readZipEntry(bytes, asset.entry, MAX_MEDIA_FILE_BYTES)
        if (!isBitmap(original)) throw new Error('Embedded file is not a supported bitmap')
        const metadata = await sharp(original, { limitInputPixels: 40_000_000 }).metadata()
        if (!metadata.width || !metadata.height || metadata.width * metadata.height > 40_000_000 || !['png', 'jpeg', 'webp', 'gif', 'tiff'].includes(metadata.format ?? '')) throw new Error('Unsupported embedded image')
        if ((metadata.pages ?? 1) > 1) {
          if (metadata.format === 'gif') {
            try { data = await animate(original, cacheRoot, signal); kind = 'video'; mime = 'video/mp4' }
            catch (error) {
              if (signal?.aborted) throw error
              data = await sharp(original, { page: 0, limitInputPixels: 40_000_000 }).png().toBuffer(); mime = 'image/png'
              gaps.set(asset.entry.name, 'Only the first frame was read; animation conversion was unavailable')
              files.push({ path: `${prefix}/animation-not-read-${createHash('sha256').update(asset.entry.name).digest('hex').slice(0, 16)}`, kind: 'video', state: 'unreadable', bytes: 0 })
            }
          } else { state = 'unsupported'; gaps.set(asset.entry.name, 'Multipage image was not flattened or silently reduced to its first page') }
        } else if (metadata.format === 'png' || metadata.format === 'jpeg' || metadata.format === 'webp') { data = original; mime = `image/${metadata.format}` }
        else { data = await sharp(original, { limitInputPixels: 40_000_000 }).png().toBuffer(); mime = 'image/png' }
      } else if (/^(mp4|mov|webm|mp3|wav|m4a|aac|ogg|flac)$/u.test(ext)) {
        data = readZipEntry(bytes, asset.entry, MAX_MEDIA_FILE_BYTES); kind = /^(mp4|mov|webm)$/u.test(ext) ? 'video' : 'audio'; mime = mimeForExt(ext)
      } else state = 'unsupported'
    } catch (error) { if (signal?.aborted) throw error; state = 'unreadable' }
    if (data) {
      const ref = await snapshotFolderMedia(data, mime)
      media.push({ path: name, kind, ref, bytes: data.length, checksum: createHash('sha256').update(data).digest('hex') })
    }
    if (state !== 'media-ready') gaps.set(asset.entry.name, `Embedded media was ${state}`)
    files.push({ path: name, kind, state, bytes: data?.length ?? asset.entry.uncompressedSize })
  }
  // Template graphics on every slide took half of a real brief's text: listed once,
  // they stop pushing the slide text out of the excerpts and the paid document range.
  const repeated = new Set(parts.assets.filter(asset => asset.slides.length >= Math.max(3, parts.slides.length / 2) && !gaps.has(asset.entry.name)).map(asset => asset.entry.name))
  const text = [
    `Presentation: ${sourcePath}\nSlides in presentation order: ${parts.slides.length}.`,
    'The following text and speaker notes were extracted locally. Referenced embedded media is supplied separately for native analysis. These assets are not flattened slide screenshots: slide composition, cropping, vector graphics and slide-transition effects have not been rendered. GIF video, when present, represents one complete animation cycle. External links and embedded executable objects were not opened.',
    ...(repeated.size ? [`Embedded assets repeated on most slides (template graphics, listed once):\n${[...repeated].map(name => names.get(name)).join('\n')}`] : []),
    ...parts.slides.map(slide => [`Slide ${slide.number} (${slide.part})`, slide.text, slide.notes ? `Speaker notes:\n${slide.notes}` : '',
      ...slide.assets.filter(name => !repeated.has(name)).map(name => `Embedded asset: ${names.get(name)}${gaps.has(name) ? ` — COVERAGE GAP: ${gaps.get(name)}` : ''}`),
      ...slide.gaps.map(gap => `COVERAGE GAP: ${gap}`)].filter(Boolean).join('\n')),
  ].join('\n\n')
  signal?.throwIfAborted()
  return { text, media, files }
}
