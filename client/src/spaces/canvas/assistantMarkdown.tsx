import type { ReactNode } from 'react'
import { IconCopy, IconEdit, IconToCanvas } from '../../ui/icons'
import { copyText } from '../../ui/ids'
import { safeHref } from '../../ui/safeUrl'
import { requestGenerationComposerFill } from './generationComposerBus'
import type { CanvasStore } from './konva/canvasStore'
import type { SelectionRef } from './konva/selection'
import { splitEntityChipSegments, type StudioEntityTarget } from './assistantEntityChips'
import { FolderSourceImageButton } from './FolderSourceImageButton'
import type { Translate } from '../../i18n/context.js'

type InlineDelimiter = '*' | '**' | '_' | '__' | '***' | '___'

function isInlineWord(value: string | undefined): boolean {
  return Boolean(value && /[\p{L}\p{N}]/u.test(value))
}

/**
 * Delimiters are deliberately bounded instead of toggled globally.  A
 * filename such as `prompts_source.md` therefore remains text, and a lone
 * marker is emitted literally instead of swallowing the rest of the reply.
 */
function canOpenDelimiter(text: string, index: number, delimiter: InlineDelimiter): boolean {
  const next = text[index + delimiter.length]
  if (!next || /\s/u.test(next)) return false
  // Underscores inside words are identifiers, not emphasis delimiters.
  return delimiter[0] !== '_' || !isInlineWord(text[index - 1]) || !isInlineWord(next)
}

function canCloseDelimiter(text: string, index: number, delimiter: InlineDelimiter): boolean {
  const previous = text[index - 1]
  const next = text[index + delimiter.length]
  if (!previous || /\s/u.test(previous)) return false
  return delimiter[0] !== '_' || !isInlineWord(previous) || !isInlineWord(next)
}

function delimiterRunEnd(text: string, index: number): number {
  const character = text[index]
  let end = index
  while (end < text.length && text[end] === character) end++
  return end
}

function isEscaped(text: string, index: number): boolean {
  let slashCount = 0
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor--) slashCount++
  return slashCount % 2 === 1
}

function findClosingDelimiter(text: string, start: number, delimiter: InlineDelimiter): number {
  let cursor = start
  while (cursor < text.length) {
    const found = text.indexOf(delimiter, cursor)
    if (found < 0) return -1

    // Do not let delimiter-looking text inside an inline code span close the
    // surrounding emphasis. The scanner will render that span as opaque once
    // the outer pair has been found.
    const codeStart = text.indexOf('`', cursor)
    if (codeStart >= 0 && codeStart < found) {
      const codeEnd = text.indexOf('`', codeStart + 1)
      if (codeEnd >= 0) {
        cursor = codeEnd + 1
        continue
      }
    }

    if (isEscaped(text, found)) {
      cursor = found + delimiter.length
      continue
    }

    const runEnd = delimiterRunEnd(text, found)
    const runLength = runEnd - found

    // A single `*`/`_` must not close against the first half of a bold run.
    // A run of three still leaves the final character for an outer italic
    // span (`*italic **bold***`).
    if (delimiter.length === 1 && runLength === 2) {
      cursor = runEnd
      continue
    }

    const candidate = runEnd - delimiter.length
    if (candidate >= start && canCloseDelimiter(text, candidate, delimiter) && candidate > start) return candidate
    cursor = runEnd
  }
  return -1
}

function safeLinkHref(value: string): string | null {
  return safeHref(value, { allowMailto: true })
}

function parseLinkAt(text: string, start: number): { label: string; href: string; end: number } | null {
  const separator = text.indexOf('](', start + 1)
  if (separator <= start + 1) return null
  const label = text.slice(start + 1, separator)
  let depth = 0
  for (let index = separator + 2; index < text.length; index++) {
    const character = text[index]
    if (character === '(') {
      depth++
    } else if (character === ')') {
      if (depth > 0) {
        depth--
      } else {
        const href = safeLinkHref(text.slice(separator + 2, index))
        return href ? { label, href, end: index + 1 } : null
      }
    }
  }
  return null
}

export interface EntityRenderContext {
  projectId?: string
  entities: readonly StudioEntityTarget[]
  onHoverBoard(itemId: string): void
  onRevealBoard(itemId: string): void
  onPickFile(path: string): void
}

function renderEntityTextRun(value: string, keyPrefix: string, entityCtx?: EntityRenderContext): ReactNode[] {
  if (!value) return []
  if (!entityCtx || entityCtx.entities.length === 0) return [value]
  return splitEntityChipSegments(value, entityCtx.entities).map((seg, idx) => {
    if (seg.kind === 'text') return seg.text
    if (seg.entity.kind === 'board') {
      const entity = seg.entity
      return (
        <button
          key={`${keyPrefix}-b-${idx}`}
          type="button"
          className="codex-entity-chip is-board"
          title={entity.label}
          onMouseEnter={() => entityCtx.onHoverBoard(entity.id)}
          onClick={() => entityCtx.onRevealBoard(entity.id)}
        >
          {seg.matchText}
        </button>
      )
    }
    const file = seg.entity
    if (entityCtx.projectId && file.imageChecksum) return <FolderSourceImageButton
      key={`${keyPrefix}-f-${idx}-${file.path}-${file.imageChecksum}`} projectId={entityCtx.projectId} path={file.path}
      checksum={file.imageChecksum} label={seg.matchText} className="codex-entity-chip is-file" onMention={() => entityCtx.onPickFile(file.path)} />
    return (
      <button
        key={`${keyPrefix}-f-${idx}`}
        type="button"
        className="codex-entity-chip is-file"
        title={file.path}
        onClick={() => entityCtx.onPickFile(file.path)}
      >
        {seg.matchText}
      </button>
    )
  })
}

function parseInlineNodes(text: string, allowLinks: boolean, depth = 0, entityCtx?: EntityRenderContext): ReactNode[] {
  if (depth > 32) return renderEntityTextRun(text, `d-${depth}`, entityCtx)
  const result: ReactNode[] = []
  let buffer = ''

  const flushText = () => {
    if (!buffer) return
    result.push(...renderEntityTextRun(buffer, `t-${depth}-${result.length}`, entityCtx))
    buffer = ''
  }

  const pushEmphasis = (delimiter: InlineDelimiter, inner: string) => {
    const key = `inline-${result.length}`
    const content = parseInlineNodes(inner, allowLinks, depth + 1, entityCtx)
    if (delimiter.length === 1) result.push(<em key={key}>{content}</em>)
    else if (delimiter.length === 2) result.push(<strong key={key}>{content}</strong>)
    else result.push(<strong key={key}><em>{content}</em></strong>)
  }

  let index = 0
  while (index < text.length) {
    const character = text[index]

    // Markdown backslash escapes remain literal characters and cannot open a
    // formatting span on the following character.
    if (character === '\\' && index + 1 < text.length && '\\*_`[]'.includes(text[index + 1]!)) {
      buffer += text[index + 1]
      index += 2
      continue
    }

    // Inline code is opaque: identifiers and emphasis-looking text inside it
    // are displayed exactly as authored, except exact board/file mentions
    // which become interactive studio chips.
    if (character === '`') {
      const end = text.indexOf('`', index + 1)
      if (end >= 0) {
        flushText()
        const codeText = text.slice(index + 1, end)
        const exactChips = entityCtx && entityCtx.entities.length > 0 ? splitEntityChipSegments(codeText, entityCtx.entities) : null
        if (exactChips && exactChips.length === 1 && exactChips[0]?.kind === 'entity') {
          result.push(...renderEntityTextRun(codeText, `inline-${result.length}`, entityCtx))
        } else {
          result.push(<code key={`inline-${result.length}`} className="chat-inline-code">{codeText}</code>)
        }
        index = end + 1
        continue
      }
      buffer += character
      index++
      continue
    }

    if (allowLinks && character === '[') {
      const link = parseLinkAt(text, index)
      if (link) {
        flushText()
        result.push(
          <a key={`inline-${result.length}`} href={link.href} target="_blank" rel="noopener noreferrer" className="chat-link">
            {parseInlineNodes(link.label, false, depth + 1)}
          </a>,
        )
        index = link.end
        continue
      }
    }

    let delimiter: InlineDelimiter | null = null
    if (text.startsWith('***', index)) delimiter = '***'
    else if (text.startsWith('___', index)) delimiter = '___'
    else if (text.startsWith('**', index)) delimiter = '**'
    else if (text.startsWith('__', index)) delimiter = '__'
    else if (character === '*') delimiter = '*'
    else if (character === '_') delimiter = '_'

    if (delimiter) {
      if (canOpenDelimiter(text, index, delimiter)) {
        const close = findClosingDelimiter(text, index + delimiter.length, delimiter)
        if (close >= 0) {
          flushText()
          pushEmphasis(delimiter, text.slice(index + delimiter.length, close))
          index = close + delimiter.length
          continue
        }
      }
      // No bounded pair (or an identifier-bound underscore run): keep every
      // marker exactly as authored and consume the complete run so its suffix
      // cannot accidentally become a new opener.
      buffer += delimiter
      index += delimiter.length
      continue
    }

    buffer += character
    index++
  }

  flushText()
  return result
}

function parseInlineMarkdown(text: string, entityCtx?: EntityRenderContext): ReactNode[] {
  return parseInlineNodes(text, true, 0, entityCtx)
}

export function renderMarkdown(
  text: string,
  store: CanvasStore,
  refs: SelectionRef[],
  onError: (message: string) => void,
  translate: Translate,
  onCanvasAction?: () => void,
  allowPrompt = true,
  entityCtx?: EntityRenderContext,
): ReactNode {
  const parts = text.split(/```/g)
  const elements: ReactNode[] = []

  const copyCode = async (content: string) => {
    const ok = await copyText(content)
    if (!ok) onError(translate('Failed to copy'))
  }

  const fillCode = (content: string) => {
    if (!requestGenerationComposerFill({ prompt: content, refs })) {
      onError(translate('Generation input is currently unavailable'))
    }
  }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (i % 2 === 1) {
      const lines = part.split('\n')
      const firstLine = lines[0].trim()
      const hasLang = lines.length > 1 && /^[a-zA-Z0-9+#-]+$/.test(firstLine)
      const lang = hasLang ? firstLine : ''
      const code = hasLang ? lines.slice(1).join('\n') : part
      const trimmedCode = code.trim()
      elements.push(
        <div key={`code-wrapper-${i}`} className="chat-code-block-wrapper">
          <pre className={`chat-code-block ${lang ? `lang-${lang}` : ''}`}>
            <code>{trimmedCode}</code>
          </pre>
          {/* Роль канона — та же тихая кнопка, что у готового промпта: своих
              стилей у `.prompt-chat-action` больше нет (сведены в controls.css),
              и без класса кнопка рисовалась браузерным прямоугольником. */}
          <div className="chat-code-block-actions">
            {allowPrompt && <button type="button" className="ui-btn quiet prompt-chat-action icon-tab" onClick={() => fillCode(trimmedCode)}>
              <IconEdit size={14} /> {translate('Use prompt')}
            </button>}
            <button type="button" className="ui-btn quiet prompt-chat-action icon-tab" onClick={() => void copyCode(trimmedCode)}>
              <IconCopy size={14} /> {translate('Copy')}
            </button>
            <button type="button" className="ui-btn quiet prompt-chat-action icon-tab" onClick={() => { store.placeText(trimmedCode); onCanvasAction?.() }}>
              <IconToCanvas size={14} /> {translate('Add to canvas')}
            </button>
          </div>
        </div>,
      )
    } else {
      const rawBlocks = part.split(/\n\n+/g)
      let subKey = 0
      for (let j = 0; j < rawBlocks.length; j++) {
        const block = rawBlocks[j].trim()
        if (!block) continue

        // Разбиваем смешанные блоки (например, абзац + список через одиночный \n)
        const lines = block.split('\n')
        let paraLines: string[] = []
        let listLines: string[] = []
        let listKind: 'ul' | 'ol' | null = null

        const flushPara = () => {
          if (!paraLines.length) return
          const textBlock = paraLines.join('\n').trim()
          paraLines = []
          if (!textBlock) return
          elements.push(
            <p key={`p-${i}-${j}-${subKey++}`} className="chat-paragraph">
              {parseInlineMarkdown(textBlock, entityCtx)}
            </p>,
          )
        }

        const flushList = () => {
          if (!listLines.length || !listKind) return
          const items = listLines.map((line, idx) => {
            const cleanLine = line.trim().replace(/^(?:[*•-]|\d+[.)])\s+/, '')
            return <li key={idx}>{parseInlineMarkdown(cleanLine, entityCtx)}</li>
          })
          if (listKind === 'ul') {
            elements.push(<ul key={`ul-${i}-${j}-${subKey++}`} className="chat-list">{items}</ul>)
          } else {
            elements.push(<ol key={`ol-${i}-${j}-${subKey++}`} className="chat-list">{items}</ol>)
          }
          listLines = []
          listKind = null
        }

        for (const rawLine of lines) {
          const trimmed = rawLine.trim()
          if (!trimmed) continue
          const headerMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
          if (headerMatch) {
            flushPara()
            flushList()
            const level = headerMatch[1].length
            const titleText = headerMatch[2]
            const HeaderTag = `h${level}` as keyof JSX.IntrinsicElements
            elements.push(
              <HeaderTag key={`h-${i}-${j}-${subKey++}`} className="chat-header">
                {parseInlineMarkdown(titleText, entityCtx)}
              </HeaderTag>,
            )
            continue
          }
          const isUnordered = /^[*•-]\s+/.test(trimmed)
          const isOrdered = /^\d+[.)]\s+/.test(trimmed)
          if (isUnordered || isOrdered) {
            flushPara()
            const nextKind: 'ul' | 'ol' = isUnordered ? 'ul' : 'ol'
            if (listKind && listKind !== nextKind) flushList()
            listKind = nextKind
            listLines.push(trimmed)
            continue
          }
          flushList()
          paraLines.push(rawLine)
        }
        flushPara()
        flushList()
      }
    }
  }

  return <>{elements}</>
}
