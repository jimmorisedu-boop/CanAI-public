import assert from 'node:assert/strict'
import test from 'node:test'
import { parseFolderContext } from '../../packages/project-context/folder.js'
import { asksForPaidMediaReview, resolveOriginalAssets, formatOriginalSelection } from '../../packages/project-context/originals.js'
import type { FolderMedia } from '../../packages/project-context/media.js'

const media = (path: string, slide: number, hints: string, labels: string[] = []): FolderMedia => ({
  path, kind: 'image', ref: `private-folder-media:${'a'.repeat(64)}`, checksum: 'a'.repeat(64),
  bytes: 42, provenance: { type: 'pptx-embedded', presentationPath: 'Актибио/Пэкшоты.pptx', presentationChecksum: 'b'.repeat(64),
    archiveEntry: `ppt/media/${path.split('/').at(-1)}`, slideNumbers: [slide], labels, hints: [hints] },
})

test('original resolver selects a verified SKU and preserves provenance without exposing a random fallback', () => {
  const folder = { version: 1 as const, totalFiles: 3, indexedFiles: 1, truncated: false,
    files: ['DY 260.png', 'SY 130 vanilla.png', 'SY 130 mango.png'].map(path => ({ path: `Актибио/${path}`, kind: 'png', state: 'media-ready' as const, bytes: 42 })),
    chunks: [], media: [
      media('Актибио/DY 260.png', 1, 'DY 260 original packshot', ['Image 12']),
      media('Актибио/SY 130 vanilla.png', 2, 'SY 130 vanilla flavour', ['Image 13']),
      media('Актибио/SY 130 mango.png', 2, 'SY 130 mango flavour', ['Image 14']),
    ] }
  const selected = resolveOriginalAssets(folder, 'подготовь оригинал DY 260')!
  assert.equal(selected.status, 'selected')
  assert.equal(selected.selected?.path, 'Актибио/DY 260.png')
  assert.equal(selected.selected?.source.archiveEntry, 'ppt/media/DY 260.png')
  assert.equal(selected.selected?.source.presentationChecksum, 'b'.repeat(64))
  const ambiguous = resolveOriginalAssets(folder, 'подготовь SY 130')!
  assert.equal(ambiguous.status, 'ambiguous')
  assert.equal(ambiguous.candidates.length, 2)
  assert.match(formatOriginalSelection(ambiguous), /SY 130/iu)
  assert.equal(resolveOriginalAssets(folder, 'подготовь оригинал лимон')?.status, 'ambiguous', 'no SKU is invented; show real choices')
  assert.doesNotThrow(() => parseFolderContext(folder))
})

test('durations and aspect ratios do not falsely match numbered PPTX images and ё normalizes in paid review triggers', () => {
  const numberedPackshot = (path: string, slide: number, hints: string): FolderMedia => ({
    path, kind: 'image', ref: `private-folder-media:${path.padEnd(64, 'a').slice(0, 64)}`, checksum: `${slide}`.repeat(64).slice(0, 64),
    bytes: 42, provenance: { type: 'pptx-embedded', presentationPath: 'Актибио/Пэкшоты.pptx', presentationChecksum: 'b'.repeat(64),
      archiveEntry: `ppt/media/${path.split('/').at(-1)}`, slideNumbers: [slide], hints: [hints], labels: [] },
  })
  const candidates = [
    numberedPackshot('Актибио/Пэкшоты.pptx/slides-2/image16.png', 2, 'Упаковка без сахара'),
    numberedPackshot('Актибио/Пэкшоты.pptx/slides-3/image20.png', 3, 'Упаковка натуральный йогурт DY 260'),
  ]
  const ambiguous = resolveOriginalAssets(candidates, 'Сделай 20-секундный ролик 16:9 с упаковкой')
  assert.equal(ambiguous?.status, 'ambiguous')

  const bySku = resolveOriginalAssets(candidates, 'Возьми упаковку DY 260 для кадра')
  assert.equal(bySku?.status, 'selected')
  assert.equal(bySku?.selected?.path, 'Актибио/Пэкшоты.pptx/slides-3/image20.png')

  assert.equal(asksForPaidMediaReview('Изучи всё в папке'), true)
  assert.equal(asksForPaidMediaReview('Посмотри всё в материалах'), true)
})
