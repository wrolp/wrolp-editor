/**
 * YAML front matter for the Markdown preview.
 *
 * A document may open with a `---` fenced header of `key: value` lines. Two kinds exist in
 * this app, and they are rendered differently:
 *
 * - A note header — only `pinned`/`tags`/`due` keys, what quick notes carry — stays hidden,
 *   which is what the preview has always done with it.
 * - A document header — anything else (`title`, `type`, `status`, `related`, …) — is drawn
 *   as a two-column table above the prose, so the metadata is visible again. A header that
 *   carries a `tags:` line but also `title:` used to be swallowed whole by the note-header
 *   rule; the table is what it becomes now.
 *
 * The parser is a deliberate subset: `key: value`, quoted scalars and `[a, b]` lists. A
 * front matter line it cannot read is skipped rather than mis-rendered, and nothing here
 * ever treats the header as prose — `marked` would turn the two `---` lines into `<hr>`s
 * and the rest into stray paragraphs.
 */

/** A front matter header reduced to ordered key/value entries. */
export interface FrontmatterEntry {
  key: string
  /** The scalar text, quotes stripped. */
  value: string
  /** Set when the value read as `[a, b, …]`; null for scalars. */
  list: string[] | null
}

export interface SplitFrontmatter {
  /** The document with its header removed — this is what the markdown pass parses. */
  body: string
  /** Entries worth showing, or null when there is no header or it is a note header. */
  entries: FrontmatterEntry[] | null
}

const HEADER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const LINE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/
const NOTE_KEYS = new Set(['pinned', 'tags', 'due'])

/** Reads one `key: value` line; anything it cannot read becomes null rather than guessing. */
function parseLine(line: string): FrontmatterEntry | null {
  const match = LINE.exec(line.trim())
  if (!match) return null
  const key = match[1]
  let raw = match[2].trim()
  let list: string[] | null = null
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim()
    list = inner
      ? inner.split(',').map((item) => unquote(item.trim()))
      : []
  }
  return { key, value: unquote(raw), list }
}

/** Strips one layer of matching quotes; a quoted empty string stays empty. */
function unquote(text: string): string {
  if (text.length >= 2) {
    const head = text[0]
    if ((head === '"' || head === "'") && text.endsWith(head)) return text.slice(1, -1)
  }
  return text
}

/**
 * Splits the document into its header entries and the rest.
 *
 * A missing header leaves the text alone. A note header is removed and reported as null —
 * the caller renders nothing for it — while a document header comes back as entries.
 */
export function splitFrontmatter(text: string): SplitFrontmatter {
  const header = HEADER.exec(text)
  if (!header) return { body: text, entries: null }
  const entries: FrontmatterEntry[] = []
  for (const line of header[1].split(/\r?\n/)) {
    const entry = parseLine(line)
    if (entry) entries.push(entry)
  }
  const noteHeader = entries.length > 0 && entries.every((entry) => NOTE_KEYS.has(entry.key))
  return { body: text.slice(header[0].length), entries: noteHeader ? null : entries }
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Attribute values also need quotes escaped, or a `"` in a path ends the href early. */
function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;')
}

/**
 * Draws the header as a two-column table whose left column is the key in bold and whose right
 * column is the value; list values become bullet lists.
 *
 * `related` paths are real links with their path as the href, so a click rides the same
 * delegated handler the prose links use and opens the referenced document.
 */
export function frontmatterTableHtml(entries: FrontmatterEntry[]): string {
  const html = ['<table class="md-frontmatter"><tbody>']
  for (const entry of entries) {
    const value = entry.list
      ? `<ul>${entry.list
          .map((item) =>
            entry.key === 'related'
              ? `<li><a class="fm-ref" href="${escapeAttr(item)}">${escapeText(item)}</a></li>`
              : `<li>${escapeText(item)}</li>`
          )
          .join('')}</ul>`
      : escapeText(entry.value)
    html.push(
      `<tr><td class="fm-key"><strong>${escapeText(entry.key)}</strong></td>` +
        `<td>${value}</td></tr>`
    )
  }
  html.push('</tbody></table>')
  return html.join('')
}
