import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test, { after } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { parseFolderContext } from '../../packages/project-context/folder.js'
import { resolveOriginalAssets } from '../../packages/project-context/originals.js'
import { presentationParts } from './presentationParts.js'

const tempParent = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
await fs.mkdir(tempParent, { recursive: true })
const testData = await fs.mkdtemp(path.join(tempParent, 'presentation-data-'))
process.env.CANAI_DATA_DIR = testData
process.env.CANAI_ENV_FILE = path.join(testData, 'missing.env')
process.env.CANAI_MOCK = '1'
const [{ ProjectFolderReader }, { readPrivateFolderMedia }, { prepareFolderPresentation }] = await Promise.all([
  import('./projectFolderReader.js'), import('./privateFolderMedia.js'), import('./projectFolderPresentation.js'),
])
after(() => fs.rm(testData, { recursive: true, force: true, maxRetries: 5 }))

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y2sAAAAASUVORK5CYII=', 'base64')
function zip(input: Record<string, string | Buffer>, padding = false): Buffer {
  const local: Buffer[] = [], directory: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(input)) {
    const n = Buffer.from(name), data = Buffer.isBuffer(content) ? content : Buffer.from(content)
    const method = padding && name === 'unused.bin' ? 0 : 8, body = method ? deflateRawSync(data) : data
    const header = Buffer.alloc(30), central = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(method, 8); header.writeUInt32LE(body.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(n.length, 26)
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(method, 10); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42)
    local.push(Buffer.concat([header, n, body])); directory.push(Buffer.concat([central, n])); offset += header.length + n.length + body.length
  }
  const end = Buffer.alloc(22), central = Buffer.concat(directory)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(directory.length, 8); end.writeUInt16LE(directory.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, central, end])
}
const rel = (id: string, type: string, target: string, mode = '') => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`
const fixtureParts = () => ({
  'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId r:id="first"/><p:sldId r:id="second"/></p:sldIdLst></p:presentation>',
  'ppt/_rels/presentation.xml.rels': `<Relationships>${rel('first', 'slide', 'slides/slide2.xml')}${rel('second', 'slide', 'slides/slide10.xml')}</Relationships>`,
  'ppt/slides/slide10.xml': '<p:sld><a:t>SECOND SLIDE: make five packshots</a:t><a:blip r:embed="picture"/></p:sld>',
  'ppt/slides/slide2.xml': '<p:sld><a:t>FIRST SLIDE: blue background</a:t><a:blip r:embed="picture"/><a:blip r:link="external"/></p:sld>',
  'ppt/slides/_rels/slide2.xml.rels': `<Relationships>${rel('picture', 'image', '../media/ref.png')}${rel('speaker', 'notesSlide', '../notesSlides/notesSlide9.xml')}${rel('external', 'image', 'https://never-fetch.invalid/secret', 'External')}</Relationships>`,
  'ppt/slides/_rels/slide10.xml.rels': `<Relationships>${rel('picture', 'image', '../media/ref.png')}</Relationships>`,
  'ppt/notesSlides/notesSlide9.xml': '<p:notes><a:t>Speaker requirement: keep the label readable</a:t></p:notes>',
  'ppt/slides/slide1.xml': '<p:sld><a:t>UNUSED_DELETED_SLIDE_SECRET</a:t></p:sld>',
  'ppt/media/ref.png': png,
})

test('PPTX larger than 32 MB retains slide text, speaker notes and private embedded images', async t => {
  const root = await fs.mkdtemp(path.resolve(import.meta.dirname, '../../artifacts/.tmp/pptx-folder-'))
  const reader = new ProjectFolderReader(path.join(root, 'cache'))
  t.after(async () => { reader.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }) })
  const chosen = path.join(root, 'chosen'); await fs.mkdir(chosen)
  const original = zip({ ...fixtureParts(), 'unused.bin': Buffer.alloc(33 * 1024 * 1024) }, true)
  const file = path.join(chosen, 'Brief.pptx'); await fs.writeFile(file, original)
  const context = await reader.read(chosen, 'pptx-board', 'Read the complete project brief')
  assert.equal(context.files.find(f => f.path === 'Brief.pptx')?.state, 'indexed')
  const text = (await readPrivateFolderMedia(context.media!.find(f => f.kind === 'text' && f.path === 'Brief.pptx')!.ref)).data.toString()
  assert.match(text, /FIRST SLIDE: blue background/)
  assert.match(text, /SECOND SLIDE: make five packshots/)
  assert.ok(text.indexOf('FIRST SLIDE') < text.indexOf('SECOND SLIDE'))
  assert.match(text, /Speaker requirement: keep the label readable/)
  assert.doesNotMatch(text, /UNUSED_DELETED_SLIDE_SECRET|https:\/\/never-fetch/)
  const images = context.media!.filter(f => f.kind === 'image')
  assert.equal(images.length, 1, 'one repeated embedded image is analyzed once, with its slide references')
  assert.match(images[0]!.path, /Brief\.pptx\//)
  assert.deepEqual((await readPrivateFolderMedia(images[0]!.ref)).data, png)
  assert.equal(images[0]!.provenance?.type, 'pptx-embedded')
  assert.equal(images[0]!.provenance?.archiveEntry, 'ppt/media/ref.png')
  assert.deepEqual(images[0]!.provenance?.slideNumbers, [1, 2])
  assert.equal(images[0]!.provenance?.presentationChecksum, createHash('sha256').update(original).digest('hex'))
  const resolved = resolveOriginalAssets(context.media, images[0]!.path)
  assert.equal(resolved?.status, 'selected')
  assert.equal(resolved?.selected?.source.archiveEntry, 'ppt/media/ref.png')
  assert.equal(parseFolderContext(context)!.media!.length, 2)
  assert.deepEqual(await fs.readFile(file), original)
  assert.deepEqual(await fs.readdir(chosen), ['Brief.pptx'])
})

test('image-only presentation creates a visual analysis source even without text in its slides', async t => {
  const root = await fs.mkdtemp(path.resolve(import.meta.dirname, '../../artifacts/.tmp/pptx-visual-'))
  const reader = new ProjectFolderReader(path.join(root, 'cache'))
  t.after(async () => { reader.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }) })
  const chosen = path.join(root, 'chosen'); await fs.mkdir(chosen)
  const parts = fixtureParts()
  parts['ppt/slides/slide2.xml'] = '<p:sld><a:blip r:embed="picture"/></p:sld>'
  parts['ppt/slides/slide10.xml'] = '<p:sld><a:blip r:embed="picture"/></p:sld>'
  parts['ppt/notesSlides/notesSlide9.xml'] = '<p:notes/>'
  await fs.writeFile(path.join(chosen, 'Packshots.pptx'), zip(parts))
  const context = await reader.read(chosen, 'visual-board', 'Analyze packshots')
  assert.ok(context.media?.some(f => f.kind === 'image' && f.path.includes('Packshots.pptx/')))
})

test('presentation reading rejects DTD, duplicate parts and escaping media; unused slides stay unread', () => {
  const parts = presentationParts(zip(fixtureParts()))
  assert.equal(parts.slides.length, 2)
  assert.deepEqual(parts.assets[0]!.slides, [1, 2])
  assert.match(parts.slides[0]!.gaps.join(' '), /External linked image/)
  assert.doesNotMatch(JSON.stringify(parts), /UNUSED_DELETED_SLIDE_SECRET/)
  const malicious = fixtureParts()
  malicious['ppt/slides/_rels/slide2.xml.rels'] = `<Relationships>${rel('picture', 'image', '../../../private.png')}</Relationships>`
  const escaped = presentationParts(zip(malicious))
  assert.match(escaped.slides[0]!.gaps.join(' '), /Unsupported or missing image/)
  malicious['ppt/slides/slide2.xml'] = '<!DOCTYPE s [<!ENTITY x SYSTEM "file:///secret">]><p:sld><a:t>&x;</a:t></p:sld>'
  assert.throws(() => presentationParts(zip(malicious)), /DTD/)
  const archive = zip(fixtureParts()), bad = Buffer.from(archive)
  const directory = bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  bad.writeUInt16LE(1, directory + 8)
  assert.throws(() => presentationParts(bad), /Encrypted/)
  const duplicate = Buffer.from(archive)
  let at = directory
  while (duplicate.readUInt32LE(at) === 0x02014b50) {
    const length = duplicate.readUInt16LE(at + 28)
    if (duplicate.toString('utf8', at + 46, at + 46 + length) === 'ppt/slides/slide1.xml') { duplicate.write('ppt/slides/slide2.xml', at + 46); break }
    at += 46 + length + duplicate.readUInt16LE(at + 30) + duplicate.readUInt16LE(at + 32)
  }
  assert.throws(() => presentationParts(duplicate), /catalog/)
  const encoded: Record<string, string | Buffer> = fixtureParts()
  encoded['ppt/slides/slide2.xml'] = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<p:sld><a:t>UTF16 requirement</a:t></p:sld>', 'utf16le')])
  assert.match(presentationParts(zip(encoded)).slides[0]!.text, /UTF16 requirement/)
})

test('external links are named by their slide label and host, without the share address', () => {
  const parts: Record<string, string | Buffer> = fixtureParts()
  parts['ppt/slides/slide2.xml'] = `<p:sld><a:r><a:rPr><a:hlinkClick r:id="words"><a:extLst/></a:hlinkClick></a:rPr><a:t>Pictures separately</a:t></a:r>
    <p:pic><p:cNvPr id="1" name="Shape 1" title="Film_20s.mp4"><a:hlinkClick r:id="film"/></p:cNvPr></p:pic>
    <a:r><a:rPr><a:hlinkClick r:id="mail"/></a:rPr><a:t>Write to us</a:t></a:r>
    <p:cNvPr id="2" name="Shape 2"><a:hlinkClick r:id="bare"/></p:cNvPr><a:hlinkClick r:id="broken"/></p:sld>`
  parts['ppt/slides/_rels/slide2.xml.rels'] = `<Relationships>
    ${rel('words', 'hyperlink', 'https://drive.google.com/drive/folders/SHARE_SECRET?usp=sharing', 'External')}
    ${rel('film', 'hyperlink', 'http://user:password@storage.example.com/file/d/SHARE_SECRET/view', 'External')}
    ${rel('mail', 'hyperlink', 'mailto:person@example.com', 'External')}
    ${rel('bare', 'hyperlink', 'https://disk.example.org/x', 'External')}
    ${rel('broken', 'hyperlink', 'not a url', 'External')}
  </Relationships>`
  const gaps = presentationParts(zip(parts)).slides[0]!.gaps
  assert.equal(gaps.length, 3)
  assert.match(gaps[0]!, /"Pictures separately" to drive\.google\.com was not opened/)
  assert.match(gaps[1]!, /"Film_20s\.mp4" to storage\.example\.com was not opened/)
  assert.match(gaps[2]!, /External link to disk\.example\.org was not opened/)
  assert.doesNotMatch(gaps.join(' '), /SHARE_SECRET|password|person@example|usp=sharing|not a url/)
})

test('template graphics on most slides are listed once, so slide text is not buried under asset lines', async () => {
  const parts: Record<string, string | Buffer> = { 'ppt/media/logo.png': png, 'ppt/media/only.png': png }
  const count = 6
  const ids = Array.from({ length: count }, (_, i) => `s${i + 1}`)
  parts['ppt/presentation.xml'] = `<p:presentation><p:sldIdLst>${ids.map(id => `<p:sldId r:id="${id}"/>`).join('')}</p:sldIdLst></p:presentation>`
  parts['ppt/_rels/presentation.xml.rels'] = `<Relationships>${ids.map((id, i) => rel(id, 'slide', `slides/slide${i + 1}.xml`)).join('')}</Relationships>`
  ids.forEach((_, i) => {
    parts[`ppt/slides/slide${i + 1}.xml`] = `<p:sld><a:t>SLIDE_${i + 1}</a:t><a:blip r:embed="logo"/>${i === 2 ? '<a:blip r:embed="only"/>' : ''}</p:sld>`
    parts[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = `<Relationships>${rel('logo', 'image', '../media/logo.png')}${i === 2 ? rel('only', 'image', '../media/only.png') : ''}</Relationships>`
  })
  const { text, media } = await prepareFolderPresentation(zip(parts), 'Deck.pptx', testData)
  assert.equal(media.length, 2, 'every picture is still analyzed')
  assert.equal(text.split('logo.png').length - 1, 1, 'the repeated graphic is named once')
  assert.match(text, /repeated on most slides[^\n]*\n[^\n]*logo\.png/)
  assert.match(text, /SLIDE_3\n(?:.*\n)?Embedded asset: [^\n]*only\.png/)
  assert.ok(text.indexOf('SLIDE_6') > 0)
})

const animatedGif = Buffer.from('47494638396101000100800000000000ffffff21f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b', 'hex')
test('GIF animation is passed as video; unavailable conversion is explicitly a first-frame coverage gap', async () => {
  const parts: Record<string, string | Buffer> = fixtureParts()
  parts['ppt/slides/_rels/slide2.xml.rels'] = `<Relationships>${rel('picture', 'image', '../media/motion.gif')}</Relationships>`
  parts['ppt/slides/_rels/slide10.xml.rels'] = `<Relationships>${rel('picture', 'image', '../media/motion.gif')}</Relationships>`
  parts['ppt/media/motion.gif'] = animatedGif
  const bytes = zip(parts), payload = Buffer.from('controlled converted-video fixture')
  const full = await prepareFolderPresentation(bytes, 'Animation.pptx', testData, async input => {
    assert.deepEqual(input, animatedGif); return payload
  })
  assert.equal(full.media[0]!.kind, 'video')
  assert.equal((await readPrivateFolderMedia(full.media[0]!.ref)).mime, 'video/mp4')
  const partial = await prepareFolderPresentation(bytes, 'Animation.pptx', testData, async () => { throw new Error('No ffmpeg') })
  assert.equal(partial.media[0]!.kind, 'image')
  assert.match(partial.text, /COVERAGE GAP: Only the first frame/)
  assert.ok(partial.files.some(f => f.state === 'unreadable' && f.path.includes('/animation-not-read-')))
  const abort = new AbortController(); abort.abort()
  await assert.rejects(prepareFolderPresentation(bytes, 'Animation.pptx', testData, undefined, abort.signal), { name: 'AbortError' })
})

test('changing the selected root refreshes presentation paths instead of reusing the previous inventory', async t => {
  const root = await fs.mkdtemp(path.join(tempParent, 'pptx-root-'))
  const reader = new ProjectFolderReader(path.join(root, 'cache'))
  t.after(async () => { reader.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }) })
  const chosen = path.join(root, 'chosen'), nested = path.join(chosen, 'nested')
  await fs.mkdir(nested, { recursive: true })
  await fs.writeFile(path.join(nested, 'Brief.pptx'), zip(fixtureParts()))
  const first = await reader.read(chosen, 'root-board', 'Read presentation')
  assert.ok(first.media!.some(f => f.path.startsWith('nested/Brief.pptx/')))
  const next = await reader.read(nested, 'root-board', 'Read presentation')
  parseFolderContext(next)
  assert.ok(next.media!.some(f => f.path.startsWith('Brief.pptx/')))
  assert.ok(next.media!.every(f => !f.path.startsWith('nested/')))
})

test('presentation and text external links stay sanitized in FolderContext and resolve locally by opaque id', async t => {
  const root = await fs.mkdtemp(path.join(tempParent, 'pptx-links-'))
  const reader = new ProjectFolderReader(path.join(root, 'cache'))
  t.after(async () => { reader.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }) })
  const chosen = path.join(root, 'chosen')
  await fs.mkdir(chosen)

  const parts: Record<string, string | Buffer> = {
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId r:id="s1"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="s1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld><a:r><a:rPr><a:hlinkClick r:id="l1"/></a:rPr><a:t>Pictures folder</a:t></a:r><a:r><a:rPr><a:hlinkClick r:id="l2"/></a:rPr><a:t>Existing</a:t></a:r><a:r><a:rPr><a:hlinkClick r:id="l3"/></a:rPr><a:t>Creds</a:t></a:r></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships>
      <Relationship Id="l1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://drive.google.com/drive/folders/SECRET_FOLDER_TOKEN?usp=sharing" TargetMode="External"/>
      <Relationship Id="l2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://disk.yandex.ru/d/abc?name=Existing.pptx" TargetMode="External"/>
      <Relationship Id="l3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://user:pass@example.com/private.zip" TargetMode="External"/>
    </Relationships>`,
  }
  await fs.writeFile(path.join(chosen, 'Deck.pptx'), zip(parts))
  await fs.writeFile(path.join(chosen, 'Existing.pptx'), zip(parts))
  await fs.writeFile(path.join(chosen, 'notes.md'), 'Ref video: https://drive.google.com/file/d/TEXT_FILE_TOKEN/view')

  const context = await reader.read(chosen, 'links-board', 'Inspect brief links')
  assert.doesNotMatch(JSON.stringify(context.externalLinks), /SECRET_FOLDER_TOKEN|TEXT_FILE_TOKEN|user:pass/)
  assert.doesNotMatch(JSON.stringify(context.chunks.filter(c => c.path.endsWith('.pptx'))), /SECRET_FOLDER_TOKEN|TEXT_FILE_TOKEN|user:pass/)
  assert.ok((context.externalLinks?.length ?? 0) >= 3)
  const existing = context.externalLinks!.find(link => link.label === 'Existing' || link.alreadyInFolder)
  assert.equal(existing?.alreadyInFolder, 'Existing.pptx')
  const parsed = parseFolderContext(context)!
  assert.equal(parsed.externalLinks?.length, context.externalLinks!.length)

  assert.throws(() => parseFolderContext({
    ...parsed,
    externalLinks: [{ ...parsed.externalLinks![0]!, url: 'https://evil.example.com/x' } as never],
  }), /Invalid project external link/)

  const resolved = await reader.resolveExternalLinks(chosen, 'links-board', [parsed.externalLinks![0]!.id])
  assert.match(resolved[0]!.url, /SECRET_FOLDER_TOKEN|TEXT_FILE_TOKEN/)
})
