/**
 * Splitting a markdown document into the blocks the WYSIWYG pane renders one at a time.
 *
 * The editor is a hybrid rather than a rich-text kernel: the document stays a plain string in
 * Monaco, and this parser says where one renderable block starts and ends so the pane can draw
 * the settled ones and hand the block under the caret back as text. Offsets are character
 * offsets into the original source, so a block can be replaced by splicing the string — which is
 * what keeps undo, drafts and saving on the path they already take.
 *
 * Line endings are handled without normalising the source: a block's `end` is the offset just
 * past its last character, with the trailing CR of a CRLF line included, and the newline that
 * separates it from the next block excluded.
 */

export type BlockKind =
  | 'frontmatter'
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'quote'
  | 'fence'
  | 'table'
  | 'math'
  | 'html'
  | 'hr'

export interface MarkdownBlock {
  /** Position in the document, stable for as long as the blocks before it do not change. */
  id: string
  kind: BlockKind
  /** Offset of the block's first character. */
  start: number
  /** Offset just past its last character; the separating newline is not part of it. */
  end: number
  raw: string
  /** Headings: the `#` run. */
  level?: number
  /** Headings and list items: the marker as written, spaces included. */
  marker?: string
  /** Fenced code: the opening fence, kept so the block can be put back together. */
  fence?: string
  /** Fenced code: the info string after the opening fence. */
  lang?: string
}

interface Line {
  start: number
  end: number
  text: string
}

const BLANK = /^\s*$/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const HEADING = /^(#{1,6})(\s+)(.*)$/
const HR = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const QUOTE = /^ {0,3}>/
const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(\s+)(.*)$/
const TABLE_DELIM = /^ {0,3}\|? *:?-{1,}:? *(?:\| *:?-{1,}:? *)+\|? *$/
const MATH_OPEN = /^ {0,3}\$\$/
const HTML_OPEN = /^ {0,3}<[A-Za-z!/]/

/** Every line of the source with the offsets it occupies, CR stripped from the text. */
function splitLines(source: string): Line[] {
  const lines: Line[] = []
  let at = 0
  while (at <= source.length) {
    const cut = source.indexOf('\n', at)
    let end = cut === -1 ? source.length : cut
    // The CR of a CRLF pair is a line terminator, not content: leaving it in would put a
    // stray carriage return in the box that replaces the block, and typing would drop it.
    if (end > at && source[end - 1] === '\r') end--
    const text = source.slice(at, end)
    lines.push({ start: at, end, text })
    if (cut === -1) break
    at = cut + 1
  }
  return lines
}

/** Whether this line begins something other than a paragraph, so prose has to stop before it. */
function interruptsParagraph(text: string): boolean {
  return (
    FENCE_OPEN.test(text) ||
    HEADING.test(text) ||
    HR.test(text) ||
    QUOTE.test(text) ||
    LIST_ITEM.test(text) ||
    MATH_OPEN.test(text) ||
    HTML_OPEN.test(text)
  )
}

/** The first index at or after `from` whose line satisfies `test`, or lines.length. */
function findLine(
  lines: Line[],
  from: number,
  test: (text: string) => boolean
): number {
  for (let i = from; i < lines.length; i++) if (test(lines[i].text)) return i
  return lines.length
}

/**
 * Parse `source` into blocks, in order. An empty document yields one empty paragraph, so the
 * pane always has something to click into; blank runs between blocks belong to neither.
 */
export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = splitLines(source)
  const blocks: MarkdownBlock[] = []
  const push = (
    kind: BlockKind,
    first: number,
    last: number,
    extra: Partial<MarkdownBlock> = {}
  ) => {
    const start = lines[first].start
    const end = lines[last].end
    blocks.push({
      id: `b${blocks.length}`,
      kind,
      start,
      end,
      raw: source.slice(start, end),
      ...extra
    })
  }

  let i = 0
  while (i < lines.length) {
    const text = lines[i].text
    if (BLANK.test(text)) {
      i++
      continue
    }

    // A document header: `---` on the very first line, closed by `---` or `...`.
    if (i === 0 && /^---\s*$/.test(text)) {
      const close = findLine(lines, 1, (line) => /^(?:---|\.\.\.)\s*$/.test(line))
      if (close < lines.length) {
        push('frontmatter', 0, close)
        i = close + 1
        continue
      }
    }

    const fence = FENCE_OPEN.exec(text)
    if (fence) {
      const char = fence[1][0]
      const close = findLine(
        lines,
        i + 1,
        (line) => new RegExp(`^ {0,3}\\${char}{${fence[1].length},}\\s*$`).test(line)
      )
      const last = close < lines.length ? close : lines.length - 1
      push('fence', i, last, { fence: fence[1], lang: fence[2].trim() })
      i = last + 1
      continue
    }

    const heading = HEADING.exec(text)
    if (heading) {
      push('heading', i, i, {
        level: heading[1].length,
        marker: `${heading[1]} `
      })
      i++
      continue
    }

    if (HR.test(text)) {
      push('hr', i, i)
      i++
      continue
    }

    if (QUOTE.test(text)) {
      const last =
        findLine(
          lines,
          i + 1,
          (line) => BLANK.test(line) || !QUOTE.test(line)
        ) - 1
      push('quote', i, last)
      i = last + 1
      continue
    }

    const item = LIST_ITEM.exec(text)
    if (item) {
      // An item runs until the list is interrupted by a blank line or by something that is
      // not another item and not indented under this one.
      let last = i
      let at = i + 1
      while (at < lines.length) {
        const next = lines[at].text
        if (BLANK.test(next)) break
        if (LIST_ITEM.test(next) || /^\s{2,}\S/.test(next)) {
          last = at
          at++
          continue
        }
        break
      }
      push('list', i, last, { marker: `${item[2]} ` })
      i = last + 1
      continue
    }

    if (
      text.includes('|') &&
      i + 1 < lines.length &&
      TABLE_DELIM.test(lines[i + 1].text)
    ) {
      let last = i + 1
      while (last + 1 < lines.length && lines[last + 1].text.includes('|'))
        last++
      push('table', i, last)
      i = last + 1
      continue
    }

    if (MATH_OPEN.test(text)) {
      const closesItself = /^ {0,3}\$\$.*\$\$\s*$/.test(text) && text.trim().length > 4
      const close = closesItself
        ? i
        : findLine(lines, i + 1, (line) => /\$\$\s*$/.test(line))
      const last = close < lines.length ? close : lines.length - 1
      push('math', i, last)
      i = last + 1
      continue
    }

    if (HTML_OPEN.test(text)) {
      const last = findLine(lines, i + 1, (line) => BLANK.test(line)) - 1
      push('html', i, last)
      i = last + 1
      continue
    }

    // Prose: the paragraph ends where a blank line or another block begins, which is what lets
    // `## title` sit directly under a paragraph the way CommonMark reads it.
    let last = i
    let at = i + 1
    while (at < lines.length) {
      const next = lines[at].text
      if (BLANK.test(next) || interruptsParagraph(next)) break
      last = at
      at++
    }
    push('paragraph', i, last)
    i = last + 1
  }

  if (blocks.length === 0) {
    blocks.push({
      id: 'b0',
      kind: 'paragraph',
      start: 0,
      end: 0,
      raw: ''
    })
  }
  return blocks
}

/**
 * What the textarea holds for a block while it is being edited.
 *
 * Headings, quotes, headers and fenced code hide their punctuation: the marker is a property of
 * the block, not something its author types, and showing `## ` or `> ` in the box would make the
 * pane look like the split view it is meant to replace. Lists keep theirs, because a list item's
 * marker is per-item data rather than a constant of the block.
 */
export function editableText(block: MarkdownBlock): string {
  switch (block.kind) {
    case 'heading':
      return block.raw.replace(/^#{1,6}\s+/, '')
    case 'quote':
      return block.raw
        .split('\n')
        .map((line) => line.replace(/^ {0,3}>\s?/, ''))
        .join('\n')
    case 'frontmatter': {
      const lines = block.raw.split('\n')
      return lines.slice(1, Math.max(1, lines.length - 1)).join('\n')
    }
    case 'fence': {
      const lines = block.raw.split('\n')
      const closed = isClosedFence(lines)
      return lines.slice(1, closed ? lines.length - 1 : lines.length).join('\n')
    }
    default:
      return block.raw
  }
}

/** Whether a fence block's last line closes it, so it is not mistaken for code. */
function isClosedFence(lines: string[]): boolean {
  return (
    lines.length > 1 &&
    /^ {0,3}(?:`{3,}|~{3,})\s*$/.test(lines[lines.length - 1])
  )
}

/**
 * Put an edited block back together: the inverse of `editableText`, plus the marker the box hid.
 * The result is the block's new raw markdown, ready to replace its range in the document.
 */
export function composeRaw(block: MarkdownBlock, text: string): string {
  switch (block.kind) {
    case 'heading':
      return `${'#'.repeat(block.level ?? 1)} ${text}`
    case 'quote':
      return text
        .split('\n')
        .map((line) => (line.trim() ? `> ${line}` : '>'))
        .join('\n')
    case 'frontmatter':
      return `---\n${text}\n---`
    case 'fence': {
      const lines = block.raw.split('\n')
      const closed = isClosedFence(lines)
      const open = lines[0]
      const close = closed ? lines[lines.length - 1] : (block.fence ?? '```')
      return [open, text, close].join('\n')
    }
    default:
      return text
  }
}

/** The marker a list item continued from this block should be written with. */
export function listMarkerOf(block: MarkdownBlock): string {
  const item = LIST_ITEM.exec(block.raw)
  return item ? `${item[2]} ` : '- '
}

/** Whether Enter can split this block into two of its own kind. */
export function enterSplits(block: MarkdownBlock): boolean {
  return (
    block.kind === 'paragraph' ||
    block.kind === 'heading' ||
    block.kind === 'list'
  )
}
