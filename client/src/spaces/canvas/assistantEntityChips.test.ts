import assert from 'node:assert/strict'
import test from 'node:test'
import { folderFileEntities, splitEntityChipSegments, type StudioEntityTarget } from './assistantEntityChips.js'

test('splitEntityChipSegments turns board ids, @aliases, and folder files into interactive chips without breaking URLs', () => {
  const entities: StudioEntityTarget[] = [
    { kind: 'board', id: 'item_hero1', label: 'Hero shot', aliases: ['Hero'] },
    { kind: 'file', path: 'refs/brand-guide.pdf', label: 'brand-guide.pdf' },
  ]
  const text = 'Use @Hero and item_hero1 from refs/brand-guide.pdf; ignore https://example.com/refs/brand-guide.pdf.'
  const parts = splitEntityChipSegments(text, entities)

  const chips = parts.filter((part) => part.kind === 'entity')
  assert.equal(chips.length, 3)
  assert.equal(chips[0]?.matchText, '@Hero')
  assert.equal(chips[0]?.entity.kind, 'board')
  assert.equal(chips[1]?.matchText, 'item_hero1')
  assert.equal(chips[1]?.entity.kind, 'board')
  assert.equal(chips[2]?.matchText, 'refs/brand-guide.pdf')
  assert.equal(chips[2]?.entity.kind, 'file')
  assert.equal(parts.at(-1)?.kind, 'text')
  assert.ok((parts.at(-1) as { text: string }).text.includes('https://example.com/refs/brand-guide.pdf'))
})

test('slide citations preview only the image identified by the saved path and checksum', () => {
  const first = 'Deck A.pptx/slides-2/image12.png'
  const second = 'Deck B.pptx/slides-7/image12.png'
  const receipt = { scope: 'folder' as const, title: first, checksum: 'a'.repeat(64), materialId: 'ref', revision: 1, start: 0, end: 0 }
  const files = folderFileEntities([receipt, receipt, { ...receipt, title: second, checksum: 'b'.repeat(64) }])
  const chips = splitEntityChipSegments(`image12.png — ${first} / ${second}`, files).filter(part => part.kind === 'entity')
  assert.deepEqual(chips.map(chip => chip.entity), files)
  assert.deepEqual(chips.map(chip => chip.matchText), [first, second])
  const short = splitEntityChipSegments('slides-2/image12.png', files)
  assert.equal(short[0]?.kind === 'entity' && short[0].entity, files[0])
  assert.equal(files[0]?.kind === 'file' && files[0].imageChecksum, receipt.checksum)
  const unique = folderFileEntities([receipt])
  assert.equal(splitEntityChipSegments('image12.png', unique)[0]?.kind, 'entity')
  assert.equal(splitEntityChipSegments('Unknown/image12.png', unique)[0]?.kind, 'text')
  for (const bad of [folderFileEntities([receipt, { ...receipt, checksum: 'b'.repeat(64) }]),
    folderFileEntities([{ ...receipt, title: '../image12.png' }]), folderFileEntities([{ ...receipt, checksum: 'missing' }])]) {
    assert.equal(bad[0]?.kind === 'file' && bad[0].imageChecksum, undefined)
  }
})
