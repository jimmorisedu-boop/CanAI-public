import { listZipEntries, readZipEntry } from './zipExtract.js'

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…' }
export function redactFolderCredentials(text: string): string {
  return text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, '[REDACTED PRIVATE KEY]')
    .replace(/((?:["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|authorization)["']?)\s*[:=]\s*)(["'])([^\r\n]*?)\2/giu, '$1"[REDACTED CREDENTIAL]"')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{12,}/giu, 'Bearer [REDACTED CREDENTIAL]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\s*[:=]\s*)(?!["'\[])[^\r\n]+/giu, '$1[REDACTED CREDENTIAL]')
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/gu, '[REDACTED API KEY]')
}
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (raw, name: string) => {
    if (!name.startsWith('#')) return entities[name.toLowerCase()] ?? raw
    const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  })
}
/** Linear, offline text extraction: never loads images, links, styles or scripts. */
export function markupText(input: string): string {
  const output: string[] = []
  let at = 0, ignored = ''
  while (at < input.length) {
    const open = input.indexOf('<', at)
    if (open < 0) { if (!ignored) output.push(input.slice(at)); break }
    if (!ignored) output.push(input.slice(at, open))
    if (input.startsWith('<!--', open)) {
      const end = input.indexOf('-->', open + 4); at = end < 0 ? input.length : end + 3; continue
    }
    const close = input.indexOf('>', open + 1)
    if (close < 0) { if (!ignored) output.push(input.slice(open)); break }
    const tag = /^\s*(\/?)\s*([\w:-]+)/u.exec(input.slice(open + 1, Math.min(close, open + 128)))
    if (tag) {
      const name = tag[2].toLowerCase().split(':').at(-1)!
      if (ignored) { if (tag[1] && name === ignored) ignored = '' }
      else if (!tag[1] && ['script', 'style', 'head', 'noscript'].includes(name)) ignored = name
      else if (['br', 'p', 'div', 'tr', 'li', 'blockquote', 'section', 'h1', 'h2', 'h3', 'row', 't', 'v'].includes(name)) output.push('\n')
      else if (name === 'td' || name === 'tc') output.push('\t')
    }
    at = close + 1
  }
  return decodeEntities(output.join('')).replace(/[\t ]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim()
}
export function decodeFolderText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le')
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2)).swap16().toString('utf16le')
  const utf8 = bytes.toString('utf8').replace(/^\uFEFF/u, '')
  if (utf8.includes('\0')) throw new Error('Binary content is not a text document')
  return (utf8.match(/\uFFFD/gu)?.length ?? 0) > 3 ? new TextDecoder('windows-1251').decode(bytes) : utf8
}
/** Read selected Office XML entries without extracting files or following external relationships. */
export function officeText(bytes: Buffer): string {
  const entries = listZipEntries(bytes).filter(entry => /^(?:word\/(?:document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml|ppt\/(?:slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml|xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml)$/u.test(entry.name))
  if (!entries.length || entries.length > 300) throw new Error('Office document has too many pages or no readable text')
  let total = 0
  const xml = entries.map(entry => {
    const content = readZipEntry(bytes, entry, 2_000_000)
    total += content.length
    if (total > 8_000_000) throw new Error('Office document text exceeds the reading limit')
    return { name: entry.name, text: content.toString('utf8') }
  })
  const shared = xml.find(entry => entry.name === 'xl/sharedStrings.xml')?.text
  const strings = shared ? [...shared.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu)].map(match => markupText(match[1])) : []
  return xml.filter(entry => entry.name !== 'xl/sharedStrings.xml').map(entry => {
    if (!entry.name.startsWith('xl/worksheets/')) return `${entry.name}\n${markupText(entry.text)}`
    const rows = [...entry.text.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gu)].map(row => [...row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gu)].map(cell => {
      const value = /<v\b[^>]*>([\s\S]*?)<\/v>/u.exec(cell[2])?.[1] ?? ''
      return /\bt=["']s["']/u.test(cell[1]) ? strings[Number(value)] ?? value : markupText(cell[2])
    }).join('\t'))
    return `${entry.name}\n${rows.join('\n')}`
  }).join('\n\n')
}
