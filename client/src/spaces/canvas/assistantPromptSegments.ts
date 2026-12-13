/**
 * A prompt block found in assistant markdown.
 *
 * `start`/`end` are UTF-16 offsets into the original markdown.  They cover
 * the marked source block (the label/fence is included), while `prompt` is the
 * clean text that can be put into the generation composer.
 */
export interface AssistantPromptSegment {
  start: number
  end: number
  prompt: string
  title?: string
}

/** Shorter name for consumers that do not need the assistant-specific name. */
export type PromptSegment = AssistantPromptSegment

interface SourceLine {
  start: number
  /** End of the visible line, excluding CR/LF. */
  contentEnd: number
  /** Offset immediately after the line ending (or `contentEnd` at EOF). */
  next: number
  value: string
}

interface LabelPrefix {
  label: string
  /** Text after the explicit label and its colon. */
  remainder: string
  /** Offset of `remainder` in the source line. */
  remainderOffset: number
  title?: string
}

interface Heading {
  label: string
  title?: string
}

interface FenceOpening {
  language: string
}

interface Candidate {
  segment: AssistantPromptSegment
  priority: number
  lines: [number, number]
}

const OPENING_QUOTES: Record<string, string> = {
  '«': '»',
  '“': '”',
  '„': '”',
  '"': '"',
  "'": "'",
}

const PROMPT_LABEL = /^(?:prompt|промпт)$/i
const NUMBERED_PROMPT_LABEL = /^(?:prompt|промпт)\s*(?:#|№|no\.?|number)?\s*\d+$/i
const ENGLISH_MODALITY = '(?:image|picture|photo|video|text|visual|illustration|animation)'
const RUSSIAN_MODALITY = '(?:изображени(?:е|я)|картин(?:а|ки)|фото|видео|текст(?:а|овый)?|иллюстраци(?:я|и)|анимаци(?:я|и))'
const NUMBER_SUFFIX = '(?:\\s*(?:#|№|no\\.?|number)?\\s*\\d+)?'

/**
 * Read source lines without normalising their line endings.  Keeping the
 * original offsets is important because callers use spans to locate the
 * corresponding assistant message text.
 */
function scanLines(text: string): SourceLine[] {
  const lines: SourceLine[] = []
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const lineEnd = newline < 0 ? text.length : newline
    const hasCr = lineEnd > start && text.charCodeAt(lineEnd - 1) === 13
    const contentEnd = hasCr ? lineEnd - 1 : lineEnd
    lines.push({
      start,
      contentEnd,
      next: newline < 0 ? lineEnd : newline + 1,
      value: text.slice(start, contentEnd),
    })
    if (newline < 0) break
    start = newline + 1
  }
  // An empty input has no useful lines.  A trailing newline does not need an
  // extra empty line either; all spans still point into the original string.
  return lines
}

function titleForLabel(label: string): string | undefined {
  const clean = label.replace(/\s+/g, ' ').trim()
  return clean && !PROMPT_LABEL.test(clean) ? clean : undefined
}

function cleanLabel(label: string): string {
  let clean = label.trim()
  if ((clean.startsWith('**') && clean.endsWith('**')) || (clean.startsWith('__') && clean.endsWith('__'))) {
    clean = clean.slice(2, -2).trim()
  }
  clean = clean.replace(/[：:]\s*$/, '').trim()
  return clean.replace(/\s+/g, ' ')
}

/**
 * Prompt labels are deliberately a small allow-list.  A line merely
 * mentioning “prompt” (for example, a log sentence or a file report) must not
 * become a generation action by accident.
 */
function isPromptLabel(label: string): boolean {
  const clean = cleanLabel(label).toLocaleLowerCase()
  if (!clean) return false
  if (PROMPT_LABEL.test(clean) || NUMBERED_PROMPT_LABEL.test(clean)) return true
  if (new RegExp(`^prompt\\s+for\\s+(?:an?\\s+)?${ENGLISH_MODALITY}${NUMBER_SUFFIX}$`, 'i').test(clean)) return true
  if (new RegExp(`^prompt\\s+to\\s+(?:an?\\s+)?${ENGLISH_MODALITY}${NUMBER_SUFFIX}$`, 'i').test(clean)) return true
  if (new RegExp(`^${ENGLISH_MODALITY}\\s+prompt${NUMBER_SUFFIX}$`, 'i').test(clean)) return true
  if (new RegExp(`^промпт\\s+для\\s+(?:${RUSSIAN_MODALITY})${NUMBER_SUFFIX}$`, 'i').test(clean)) return true
  if (new RegExp(`^(?:${RUSSIAN_MODALITY})\\s+промпт${NUMBER_SUFFIX}$`, 'i').test(clean)) return true
  return false
}

/**
 * Parse a line that starts with an explicit markdown label, such as
 * `Промпт: …` or `**Prompt 1:** …`.
 */
function parseLabelPrefix(value: string): LabelPrefix | null {
  let position = 0
  while (position < value.length && (value[position] === ' ' || value[position] === '\t')) position++
  // Four-space indentation is a markdown code block, not a prompt label.
  if (position > 3 || value.slice(0, position).includes('\t')) return null

  if (value[position] === '>') {
    position++
    if (value[position] === ' ') position++
    while (position < value.length && value[position] === ' ') position++
  } else if (value[position] === '-' || value[position] === '+' || value[position] === '*') {
    if (value[position + 1] === ' ' || value[position + 1] === '\t') {
      position += 1
      while (position < value.length && (value[position] === ' ' || value[position] === '\t')) position++
    }
  }

  const rest = value.slice(position)
  if (!rest) return null

  // CommonMark emphasis wraps the colon in `**Prompt 1:**` in assistant
  // answers.  Parse that form without treating arbitrary bold prose as a
  // label.
  for (const marker of ['**', '__']) {
    if (!rest.startsWith(marker)) continue
    const close = rest.indexOf(marker, marker.length)
    if (close < 0) return null
    const inner = rest.slice(marker.length, close)
    const after = rest.slice(close + marker.length)
    const innerLabel = inner.replace(/[：:]\s*$/, '').trim()
    const afterColon = /^[：:]([\s\S]*)$/.exec(after)
    if (isPromptLabel(innerLabel) && (/[：:]\s*$/.test(inner) || afterColon)) {
      const remainder = afterColon ? afterColon[1] : after
      const remainderOffset = position + close + marker.length + (afterColon ? 1 : 0)
      return {
        label: cleanLabel(innerLabel),
        remainder,
        remainderOffset,
        title: titleForLabel(innerLabel),
      }
    }
    return null
  }

  const colon = (() => {
    const ascii = rest.indexOf(':')
    const full = rest.indexOf('：')
    if (ascii < 0) return full
    if (full < 0) return ascii
    return Math.min(ascii, full)
  })()
  if (colon < 0) return null
  const label = rest.slice(0, colon)
  if (!isPromptLabel(label)) return null
  return {
    label: cleanLabel(label),
    remainder: rest.slice(colon + 1),
    remainderOffset: position + colon + 1,
    title: titleForLabel(label),
  }
}

function parseHeading(value: string): Heading | null {
  const match = /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(value)
  if (!match) return null
  let label = match[1].trim()
  if ((label.startsWith('**') && label.endsWith('**')) || (label.startsWith('__') && label.endsWith('__'))) {
    label = label.slice(2, -2).trim()
  }
  if (!isPromptLabel(label)) return null
  return { label: cleanLabel(label), title: titleForLabel(label) }
}

function parseFenceOpening(value: string): FenceOpening | null {
  const match = /^ {0,3}```([^`]*)\s*$/.exec(value)
  if (!match) return null
  return { language: match[1].trim().toLocaleLowerCase() }
}

function isFenceClosing(value: string): boolean {
  return /^ {0,3}```[ \t]*$/.test(value)
}

function previousNonEmpty(lines: readonly SourceLine[], index: number): number {
  for (let i = index - 1; i >= 0; i--) {
    if (lines[i].value.trim()) return i
  }
  return -1
}

function isExplicitPromptMarker(lines: readonly SourceLine[], index: number): LabelPrefix | Heading | null {
  const heading = parseHeading(lines[index].value)
  if (heading) return heading
  const label = parseLabelPrefix(lines[index].value)
  return label && !label.remainder.trim() ? label : null
}

function promptFenceLanguage(language: string, explicitLabel: boolean): boolean {
  if (language === 'prompt') return true
  // Generic prose fences need a prompt label: a README is not a prompt.
  if (['', 'text', 'plaintext', 'plain-text', 'markdown', 'md'].includes(language)) return explicitLabel
  return false
}

function stripFenceSeparator(raw: string): string {
  // The final newline belongs to the closing fence's line separator.  Remove
  // exactly that one syntax newline; all other blank lines remain part of the
  // prompt.
  if (raw.endsWith('\r\n')) return raw.slice(0, -2)
  if (raw.endsWith('\n')) return raw.slice(0, -1)
  return raw
}

function findFenceCandidates(text: string, lines: readonly SourceLine[]): { candidates: Candidate[]; consumed: boolean[] } {
  const candidates: Candidate[] = []
  const consumed = Array.from({ length: lines.length }, () => false)
  let index = 0
  while (index < lines.length) {
    const opening = parseFenceOpening(lines[index].value)
    if (!opening) {
      index++
      continue
    }

    let closing = -1
    for (let j = index + 1; j < lines.length; j++) {
      if (isFenceClosing(lines[j].value)) {
        closing = j
        break
      }
    }
    // An unmatched fence owns the rest of the markdown.  Do not mine labels
    // from what is likely code or a half-written prompt below it.
    if (closing < 0) {
      for (let j = index; j < lines.length; j++) consumed[j] = true
      break
    }

    const markerIndex = previousNonEmpty(lines, index)
    const marker = markerIndex >= 0 ? isExplicitPromptMarker(lines, markerIndex) : null
    const explicitLabel = Boolean(marker)
    const accepted = promptFenceLanguage(opening.language, explicitLabel)
    for (let j = index; j <= closing; j++) consumed[j] = true
    if (accepted) {
      const raw = text.slice(lines[index].next, lines[closing].start)
      const prompt = stripFenceSeparator(raw)
      if (prompt.trim()) {
        const spanStart = marker ? lines[markerIndex].start : lines[index].start
        candidates.push({
          segment: {
            start: spanStart,
            end: lines[closing].contentEnd,
            prompt,
            ...(marker && 'title' in marker && marker.title ? { title: marker.title } : {}),
          },
          priority: 3,
          lines: [spanStart === lines[index].start ? index : markerIndex, closing + 1],
        })
      }
    }
    index = closing + 1
  }
  return { candidates, consumed }
}

function firstNonEmptyLine(lines: readonly SourceLine[], start: number, end: number): number {
  for (let i = start; i < end; i++) if (lines[i].value.trim()) return i
  return -1
}

function lastNonEmptyLine(lines: readonly SourceLine[], start: number, end: number): number {
  for (let i = end - 1; i >= start; i--) if (lines[i].value.trim()) return i
  return -1
}

function findHeadingCandidates(text: string, lines: readonly SourceLine[], consumed: readonly boolean[]): Candidate[] {
  const candidates: Candidate[] = []
  for (let index = 0; index < lines.length; index++) {
    if (consumed[index]) continue
    const heading = parseHeading(lines[index].value)
    if (!heading) continue

    let stop = index + 1
    while (stop < lines.length) {
      if (consumed[stop] || /^ {0,3}#{1,6}[ \t]+/.test(lines[stop].value)) break
      const marker = parseLabelPrefix(lines[stop].value)
      if (marker && marker.remainder.trim()) break
      stop++
    }
    const bodyStart = firstNonEmptyLine(lines, index + 1, stop)
    const bodyEnd = lastNonEmptyLine(lines, index + 1, stop)
    if (bodyStart < 0 || bodyEnd < bodyStart) continue
    // If a marked fence is the whole body, let the fence candidate carry the
    // prompt rather than returning overlapping source spans.
    if (consumed[bodyStart]) continue
    const prompt = text.slice(lines[bodyStart].start, lines[bodyEnd].contentEnd)
    if (!prompt.trim()) continue
    candidates.push({
      segment: {
        start: lines[index].start,
        end: lines[bodyEnd].contentEnd,
        prompt,
        ...(heading.title ? { title: heading.title } : {}),
      },
      priority: 2,
      lines: [index, bodyEnd + 1],
    })
  }
  return candidates
}

function findQuoteEnd(text: string, absoluteStart: number, close: string, limit: number): number {
  let cursor = absoluteStart
  while (cursor < limit) {
    const end = text.indexOf(close, cursor)
    if (end < 0 || end >= limit) return -1
    // An apostrophe inside an English contraction (`don't`) is not the end of
    // a single-quoted prompt.  Other quote styles are safe to close at the
    // first matching delimiter.
    if (close === "'" && /[A-Za-zА-Яа-яЁё0-9]/.test(text[end - 1] ?? '') && /[A-Za-zА-Яа-яЁё0-9]/.test(text[end + 1] ?? '')) {
      cursor = end + 1
      continue
    }
    return end
  }
  return -1
}

function likelyLogOrReport(text: string): boolean {
  const value = text.trim()
  return /^(?:\[(?:info|warn|warning|error|debug|trace)\]|(?:info|warn|warning|error|debug|trace)\s*[:\-]|(?:job|task|request|generation|process)\s+(?:\S+\s+)?(?:started|queued|running|failed|completed|finished|cancelled)|(?:generated|queued|completed|failed|finished)\s+(?:at|on|for|job|request)\b|(?:file|path)\s*[:=])/i.test(value)
}

/**
 * Some older assistant answers append a clearly marked translation after the
 * English prompt (`*(Перевод: …)*`).  It is explanatory prose, not generation
 * input; remove only that explicit suffix and leave all other parentheticals
 * untouched.
 */
function stripTranslationSuffix(prompt: string): string {
  const suffixEnd = prompt.endsWith(')*') ? prompt.length - 2 : -1
  if (suffixEnd < 0) return prompt
  const start = prompt.lastIndexOf('*(', suffixEnd)
  if (start < 0 || start <= 0 || !/\s/u.test(prompt[start - 1]!)) return prompt
  const inside = prompt.slice(start + 2, suffixEnd).trimStart()
  if (!/^(?:перевод|translation)\s*:/iu.test(inside)) return prompt
  return prompt.slice(0, start).trimEnd()
}

function findInlineCandidates(text: string, lines: readonly SourceLine[], consumed: readonly boolean[]): Candidate[] {
  const candidates: Candidate[] = []
  for (let index = 0; index < lines.length; index++) {
    if (consumed[index] || parseHeading(lines[index].value)) continue
    const label = parseLabelPrefix(lines[index].value)
    if (!label || !label.remainder.trim()) continue

    const remainder = label.remainder
    const leading = remainder.search(/\S/)
    if (leading < 0) continue
    const first = remainder[leading]
    const quoteClose = OPENING_QUOTES[first]
    const absoluteBodyStart = lines[index].start + label.remainderOffset + leading
    if (quoteClose) {
      // A quote is only a prompt when it closes.  Searching until the next
      // heading/fence keeps an unmatched quote from swallowing the rest of a
      // long assistant answer.
      let limit = text.length
      for (let j = index + 1; j < lines.length; j++) {
        if (consumed[j] || parseHeading(lines[j].value)) {
          limit = lines[j].start
          break
        }
        const nextLabel = parseLabelPrefix(lines[j].value)
        if (nextLabel && nextLabel.remainder.trim()) {
          limit = lines[j].start
          break
        }
      }
      const closeOffset = findQuoteEnd(text, absoluteBodyStart + first.length, quoteClose, limit)
      if (closeOffset < 0) continue
      const prompt = text.slice(absoluteBodyStart + first.length, closeOffset)
      if (!prompt.trim() || likelyLogOrReport(prompt)) continue
      candidates.push({
        segment: {
          start: lines[index].start,
          end: closeOffset + quoteClose.length,
          prompt,
          ...(label.title ? { title: label.title } : {}),
        },
        priority: 2,
        lines: [index, index + 1],
      })
      continue
    }

    // If a quote-like opener is present but not at the first non-space
    // character, this is ordinary prose.  Do not guess where its prompt ends.
    if (/[«“„"']/.test(remainder.slice(0, leading + 1))) continue
    let last = index
    while (last + 1 < lines.length && !consumed[last + 1] && lines[last + 1].value.trim()
      && !/^\s*(?:#{1,6}[ \t]+|[-*_]{3,}\s*$|(?:Translation|Перевод)\s*:)/iu.test(lines[last + 1].value)
      && !parseLabelPrefix(lines[last + 1].value)) last++
    const prompt = stripTranslationSuffix(text.slice(absoluteBodyStart, lines[last].contentEnd).trim())
    if (!prompt || likelyLogOrReport(prompt)) continue
    candidates.push({
      segment: {
        start: lines[index].start,
        end: lines[last].contentEnd,
        prompt,
        ...(label.title ? { title: label.title } : {}),
      },
      priority: 2,
      lines: [index, index + 1],
    })
  }
  return candidates
}

function nonOverlappingCandidates(candidates: readonly Candidate[]): AssistantPromptSegment[] {
  // Fences win over headings, and headings win over a same-line label inside
  // their body.  Sorting by priority first handles the only realistic overlap
  // without a quadratic interval-merging pass over long assistant messages.
  const chosen: Candidate[] = []
  const ordered = [...candidates].sort((a, b) => b.priority - a.priority || a.segment.start - b.segment.start)
  for (const candidate of ordered) {
    if (chosen.some((item) => candidate.segment.start < item.segment.end && item.segment.start < candidate.segment.end)) continue
    chosen.push(candidate)
  }
  chosen.sort((a, b) => a.segment.start - b.segment.start)
  return chosen.map((item) => item.segment)
}

/**
 * Extract clearly marked generation prompts from assistant markdown.
 *
 * Supported markers are ` ```prompt `, explicitly labelled
 * prose fences, prompt-labelled quoted lines, bold prompt labels,
 * and `# Prompt …` headings.  The function intentionally returns no result
 * for ambiguous prose, executable code fences, and unmatched delimiters.
 */
export function extractAssistantPromptSegments(markdown: string): AssistantPromptSegment[] {
  if (!markdown) return []
  const lines = scanLines(markdown)
  if (!lines.length) return []
  const fences = findFenceCandidates(markdown, lines)
  const headings = findHeadingCandidates(markdown, lines, fences.consumed)
  const inline = findInlineCandidates(markdown, lines, fences.consumed)
  return nonOverlappingCandidates([...fences.candidates, ...headings, ...inline])
}

/** Alias kept intentionally small for call sites that already speak of prompt segments. */
export const extractPromptSegments = extractAssistantPromptSegments
