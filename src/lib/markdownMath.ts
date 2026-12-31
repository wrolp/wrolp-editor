import katex, { type KatexOptions } from 'katex'
import {
  Marked,
  type MarkedExtension,
  type Token,
  type TokenizerAndRendererExtension,
  type Tokens,
  type TokensList
} from 'marked'

/**
 * LaTeX rendering for every markdown surface in the app.
 *
 * The same extension is registered on one `Marked` instance rather than on the global singleton:
 * the preview, the print/PDF export, the AI answers and the sticky board all parse through it, and
 * a private instance keeps the registration from leaking into any other consumer of `marked`.
 *
 * Output is HTML only (`output: "html"`). KaTeX's default is HTML plus MathML, and the MathML half
 * is a subtree of `<math>`/`<semantics>` tags that the document sanitiser does not allow — it would
 * be unwrapped, leaving every formula's text doubled. `output: "html"` emits spans alone, which the
 * allow-list already carries.
 *
 * `trust: false` is the security half: commands such as `\href` and `\htmlClass` stay inert unless
 * a document is explicitly trusted, so the generated markup cannot introduce a link or a class of
 * its own. `throwOnError: false` turns an unsupported command into KaTeX's own red error span
 * rather than an exception that would take the whole document down with it.
 */
const KATEX: KatexOptions = {
  throwOnError: false,
  trust: false,
  strict: 'ignore',
  output: 'html'
}

/** A formula token, in either the inline or the block spelling. */
interface MathToken extends Tokens.Generic {
  type: 'mathBlock' | 'mathInline'
  raw: string
  text: string
  display: boolean
}

/**
 * Whether formulas are parsed at all.
 *
 * On by default, matching `settings.mathRenderingDefault`. `withMathRendering` swaps this for
 * the duration of one synchronous parse — `marked` offers no per-call channel for extensions —
 * and restores it afterwards.
 */
let mathRendering = true

/**
 * Run one parse with the given formula setting.
 *
 * Parsing is synchronous, so the flag cannot leak into another parse; nested calls restore the
 * outer value. A caller that omits the wrapper gets the default, which is formulas on.
 */
export function withMathRendering<T>(enabled: boolean, parse: () => T): T {
  const previous = mathRendering
  mathRendering = enabled
  try {
    return parse()
  } finally {
    mathRendering = previous
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * One formula as HTML, wrapped in the marker the sanitiser uses to recognise generated math.
 *
 * `data-katex` is what keeps KaTeX's class names from being prefixed by the document-class policy:
 * every one of them (`katex`, `mord`, `vlist`, …) is a contract with `katex.min.css`, and a
 * `doc-` prefix would leave the formula as unstyled boxes and misaligned glyphs. The exemption is
 * CSS-only and the marker is inert, so a document that sets it on its own markup could keep its
 * own class names unscoped — the same reach its inline `style` already has. It cannot run script,
 * and it takes a file the user chose to open.
 */
/**
 * Drop `\label{...}` before parsing.
 *
 * A label is a cross-reference marker and produces no output, but KaTeX has no counters and
 * aborts the whole formula with "Undefined control sequence: \label". LaTeX pasted from a paper
 * carries them routinely, so removing them is what lets the formula render.
 */
function withoutLabels(tex: string): string {
  return tex.replace(/\\label\s*\{[^{}]*\}/g, '')
}

function mathHtml(tex: string, display: boolean): string {
  let html: string
  try {
    html = katex.renderToString(withoutLabels(tex), {
      ...KATEX,
      displayMode: display
    })
  } catch (error) {
    // Guard for an error that is not a Katex ParseError; keep the formula readable.
    const message = error instanceof Error ? error.message : String(error)
    return `<span data-katex title="${escapeHtml(message)}">${escapeHtml(tex)}</span>`
  }
  return display
    ? `<div data-katex>${html}</div>`
    : `<span data-katex>${html}</span>`
}

/**
 * The same formula as bare MathML, for the Word exporter.
 *
 * KaTeX wraps MathML in a `<span class="katex">` and adds an `<annotation>` carrying the TeX
 * source. The OMML converter understands neither and logs a warning for each; more importantly,
 * it expects the `<math>` element at the root. Both are removed here: the TeX source travels in
 * the document anyway, and the annotation's content is always escaped by KaTeX, so the removal
 * cannot cut into the formula. Null means KaTeX produced an error span instead of math, and the
 * caller should fall back to text.
 */
export function mathML(tex: string, display: boolean): string | null {
  let html: string
  try {
    html = katex.renderToString(withoutLabels(tex), {
      ...KATEX,
      output: 'mathml',
      displayMode: display
    })
  } catch {
    return null
  }
  const start = html.indexOf('<math')
  const end = html.lastIndexOf('</math>')
  if (start < 0 || end < start) return null
  return html
    .slice(start, end + '</math>'.length)
    .replace(/<annotation\b[\s\S]*?<\/annotation>/g, '')
}

/**
 * `$…$`, with the boundaries that keep prices out.
 *
 * The opening `$` may not be followed by whitespace, and the closing `$` may not be preceded by
 * whitespace or followed by a digit — the pandoc rules. Without them "costs $5 and $10" parses
 * everything between the two dollar signs as math. The first unescaped `$` is decisive: if it is
 * not a valid closing delimiter the whole token is refused, because treating a later `$` as the
 * closing one is how "$5 and $10" would otherwise swallow a sentence.
 */
function tokenizeDollar(src: string): MathToken | null {
  if (!src.startsWith('$') || src.startsWith('$$')) return null
  const first = src.charAt(1)
  if (!first || /\s/.test(first)) return null
  for (let i = 1; i < src.length; i++) {
    const ch = src.charAt(i)
    if (ch === '\n') return null
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch !== '$') continue
    const before = src.charAt(i - 1)
    const after = src.charAt(i + 1)
    // A `$` touching another `$` is one half of a display pair that the block tokeniser owns;
    // rendering the inner span alone would leave a stray `$…$` around a formula.
    if (after === '$') return null
    if (!before || /\s/.test(before) || /[0-9]/.test(after)) return null
    const text = src.slice(1, i)
    return {
      type: 'mathInline',
      raw: src.slice(0, i + 1),
      text,
      display: false
    }
  }
  return null
}

/** `\(…\)`, the LaTeX spelling of inline math. */
function tokenizeParen(src: string): MathToken | null {
  if (!src.startsWith('\\(')) return null
  const end = src.indexOf('\\)', 2)
  if (end < 0) return null
  const text = src.slice(2, end)
  if (!text.trim() || text.includes('\n')) return null
  return {
    type: 'mathInline',
    raw: src.slice(0, end + 2),
    text,
    display: false
  }
}

/**
 * `$$…$$` and `\[…\]`, one line or several.
 *
 * Both spellings are matched with two patterns — a single-line form and a form whose opening and
 * closing delimiters sit on their own lines. The block tokeniser runs before the built-in ones, so
 * a `$$` line is a formula rather than a paragraph, and a ```` ```math ```` fence is a formula
 * rather than a code block. The leading-indent limit keeps four-space-indented code untouched.
 */
function tokenizeBlock(src: string): MathToken | null {
  const fence =
    /^ {0,3}(`{3,}|~{3,})[ \t]*math[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\1[ \t]*(?:\r?\n|$)/.exec(
      src
    )
  if (fence) {
    return {
      type: 'mathBlock',
      raw: fence[0],
      text: fence[2],
      display: true
    }
  }
  const dollarSame =
    /^ {0,3}\$\$[ \t]*([^\n]+?)[ \t]*\$\$[ \t]*(?:\r?\n|$)/.exec(src)
  if (dollarSame) {
    return {
      type: 'mathBlock',
      raw: dollarSame[0],
      text: dollarSame[1],
      display: true
    }
  }
  const dollarBlock =
    /^ {0,3}\$\$[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\$\$[ \t]*(?:\r?\n|$)/.exec(src)
  if (dollarBlock) {
    return {
      type: 'mathBlock',
      raw: dollarBlock[0],
      text: dollarBlock[1],
      display: true
    }
  }
  const bracketSame = /^ {0,3}\\\[([^\n]+?)\\\][ \t]*(?:\r?\n|$)/.exec(src)
  if (bracketSame) {
    return {
      type: 'mathBlock',
      raw: bracketSame[0],
      text: bracketSame[1],
      display: true
    }
  }
  const bracketBlock =
    /^ {0,3}\\\[[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\\\][ \t]*(?:\r?\n|$)/.exec(src)
  if (bracketBlock) {
    return {
      type: 'mathBlock',
      raw: bracketBlock[0],
      text: bracketBlock[1],
      display: true
    }
  }
  return null
}

const mathInline: TokenizerAndRendererExtension = {
  name: 'mathInline',
  level: 'inline',
  /**
   * Required for an inline extension to be seen mid-sentence: the built-in text tokeniser does
   * not treat `$` as special, so without this it consumes the rest of the line before the
   * tokeniser is ever consulted. Returning the next unescaped `$` (or `\(`) truncates that text
   * run so the delimiter reaches us. A delimiter inside a code span is harmless — the code span
   * is consumed first, because a backtick is one of the text tokeniser's own stop characters.
   */
  start(src) {
    if (!mathRendering) return
    let from = 0
    for (;;) {
      const dollar = src.indexOf('$', from)
      const paren = src.indexOf('\\(', from)
      if (paren >= 0 && (dollar < 0 || paren < dollar)) return paren
      if (dollar < 0) return
      if (src.charAt(dollar - 1) !== '\\') return dollar
      from = dollar + 1
    }
  },
  tokenizer(src) {
    if (!mathRendering) return
    return tokenizeDollar(src) ?? tokenizeParen(src) ?? undefined
  },
  renderer(token) {
    const math = token as MathToken
    return mathHtml(math.text, math.display)
  }
}

const mathBlock: TokenizerAndRendererExtension = {
  name: 'mathBlock',
  level: 'block',
  /**
   * The block tokeniser is consulted before the paragraph one, so without this a `$$` line inside
   * a paragraph would be swallowed by the paragraph and never reach the tokeniser.
   */
  start(src) {
    if (!mathRendering) return
    const found =
      /(?:^|\n) {0,3}(?:\$\$|\\\[|(?:`{3,}|~{3,})[ \t]*math(?![A-Za-z]))/.exec(
        src
      )
    if (!found) return
    return found.index + (found[0].startsWith('\n') ? 1 : 0)
  },
  tokenizer(src) {
    if (!mathRendering) return
    return tokenizeBlock(src) ?? undefined
  },
  renderer(token) {
    const math = token as MathToken
    return mathHtml(math.text, true)
  }
}

const mathExtension: MarkedExtension = {
  extensions: [mathBlock, mathInline]
}

/**
 * Emphasis that sits against CJK text and punctuation.
 *
 * Chinese, Japanese and Korean are written without spaces between words, so a phrase such as
 * `与**\`iot-platform\` 的实际落地范围**：` puts each delimiter run between a letter on one side
 * and punctuation on the other. CommonMark's flanking rules assume space-separated words: an
 * opening run followed by punctuation only opens after whitespace or punctuation, and a closing
 * run preceded by punctuation only closes before whitespace, punctuation or the end. `marked`
 * applies both rules literally, so those pairs came out as plain asterisks. The tokeniser below
 * takes over the runs the standard rules reject and pairs them itself; everything else falls
 * through to the built-in rules unchanged.
 */
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const PUNCT_CHAR = /[\p{P}\p{S}]/u

/** The character immediately before the current inline position, from the tokens already read. */
function previousChar(tokens: Token[] | TokensList): string | undefined {
  const last = tokens[tokens.length - 1]
  return last?.raw ? last.raw[last.raw.length - 1] : undefined
}

/** Step over one backtick run, skipping a code span it opens; a lone run is literal text. */
function pastBackticks(src: string, start: number): number {
  let opening = 0
  while (src[start + opening] === '`') opening++
  let from = start + opening
  while (from < src.length) {
    const at = src.indexOf('`', from)
    if (at < 0) return start + opening
    let closing = 0
    while (src[at + closing] === '`') closing++
    if (closing === opening) return at + closing
    from = at + closing
  }
  return start + opening
}

/**
 * Index of the run that closes this one, or -1 when there is none.
 *
 * Only a run of the same character and the same length can close it, so a single `*` or `***`
 * inside is another emphasis and is skipped whole. A run inside a code span is text, which is
 * what lets the reported phrase — bold text wrapping an inline code chip — close properly. The
 * closing run may not follow whitespace, or `**a **` would pair.
 */
function closingRun(src: string, ch: string, want: number, from: number): number {
  for (let i = from; i < src.length; ) {
    const at = src[i]
    if (at === '\\') {
      i += 2
      continue
    }
    if (at === '`') {
      i = pastBackticks(src, i)
      continue
    }
    if (at !== ch) {
      i++
      continue
    }
    let len = 0
    while (src[i + len] === ch) len++
    if (len === want && i > from && !/\s/.test(src[i - 1])) return i
    i += len
  }
  return -1
}

const cjkEmphasis: TokenizerAndRendererExtension = {
  name: 'cjkEmphasis',
  level: 'inline',
  tokenizer(src, tokens) {
    const ch = src[0]
    if (ch !== '*' && ch !== '~') return
    let run = 0
    while (src[run] === ch) run++
    // GFM also accepts a single `~` as strikethrough, which turns the tildes of a written range
    // — `VM-1~VM-19、T1~T10` — into a struck-through span between them. Strikethrough here
    // needs `~~`; a lone tilde stays plain text.
    if (ch === '~' && run === 1) return { type: 'text', raw: '~', text: '~' }
    // `***` is left to the built-in rules, which split odd counts between em and strong.
    if (run > 2 || (ch === '~' && run !== 2)) return
    const next = src[run]
    if (next === undefined || /\s/.test(next)) return
    const prev = previousChar(tokens)
    // A run after a non-CJK letter is an intraword `*`, which the standard rules reject on
    // purpose; leave it to them. Anything else (CJK text, whitespace, punctuation, block start)
    // can open a pair that the flanking rules wrongly split.
    if (
      prev !== undefined &&
      !CJK_CHAR.test(prev) &&
      !PUNCT_CHAR.test(prev) &&
      !/\s/.test(prev)
    )
      return
    const close = closingRun(src, ch, run, run)
    if (close < 0) return
    const openBlocked = CJK_CHAR.test(prev ?? '') && PUNCT_CHAR.test(next)
    const closeNext = src[close + run]
    const closeBlocked =
      PUNCT_CHAR.test(src[close - 1]) &&
      closeNext !== undefined &&
      !PUNCT_CHAR.test(closeNext) &&
      !/\s/.test(closeNext)
    // Both halves are already paired by the built-in rules: hand it back untouched.
    if (!openBlocked && !closeBlocked) return
    const inner = src.slice(run, close)
    if (!inner.trim()) return
    const type = ch === '~' ? 'del' : run === 2 ? 'strong' : 'em'
    return {
      type,
      raw: src.slice(0, close + run),
      text: inner,
      tokens: this.lexer.inlineTokens(inner)
    }
  }
}

const cjkEmphasisExtension: MarkedExtension = {
  extensions: [cjkEmphasis]
}

/** The parser every markdown surface uses, with LaTeX/KaTeX rendering and CJK emphasis installed. */
export const markdown = new Marked(mathExtension, cjkEmphasisExtension)
