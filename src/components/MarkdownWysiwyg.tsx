import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent
} from 'react'
import DOMPurify from 'dompurify'
import { convertFileSrc } from '@tauri-apps/api/core'
import { markdown, withMathRendering } from '../lib/markdownMath'
import { SANITIZE } from '../lib/markdownHtml'
import {
  LOCAL_ASSET_SELECTOR,
  NOT_A_LOCAL_PATH,
  decodeRef,
  dirOf,
  joinToLocal,
  resolveLocalAsset,
  splitFragment
} from '../lib/markdownAsset'
import {
  composeRaw,
  editableText,
  listMarkerOf,
  parseMarkdownBlocks,
  type MarkdownBlock
} from '../lib/markdownBlocks'
import { api, errorMessage, openUrl } from '../lib/tauri'
import { t } from '../lib/i18n'

interface Props {
  /** The document as it stands in the model, not the debounced copy the preview reads. */
  text: string
  path: string
  readOnly: boolean
  mathRendering: boolean
  width: string
  /** Replaces a character range of the document; the model is still the only source of truth. */
  onReplaceRange: (start: number, end: number, text: string) => void
  /** Opens one undo group, called when a block is taken into the box. */
  onBeginEdit: () => void
  onOpenPath: (path: string) => void
  onError: (message: string) => void
  onUndo: () => void
  onRedo: () => void
}

/** The block being edited, with the range it owns and the text the box is showing. */
interface EditState {
  block: MarkdownBlock
  draft: string
  start: number
  end: number
}

/** Heading sizes, so the box that replaces a heading is the size of the heading. */
const HEADING_EM = [1.9, 1.45, 1.2, 1, 1, 1]

/** Folders whose assets the backend has already been told about, for the life of the window. */
const grantedDirs = new Set<string>()

const EXTERNAL_SCHEME = /^(?:https?|mailto|tel):/i

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Point every local picture at an asset URL the backend serves, so a document that embeds
 * `images/a.png` shows the picture rather than a broken frame. The rules are the preview's:
 * only files beside the document, and only media extensions.
 */
function rewriteAssets(html: string, markdownPath: string): string {
  if (!markdownPath) return html
  const base = dirOf(markdownPath)
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  for (const el of Array.from(doc.body.querySelectorAll(LOCAL_ASSET_SELECTOR))) {
    for (const name of ['src', 'poster']) {
      const raw = el.getAttribute(name)
      const abs = resolveLocalAsset(raw, base)
      if (!abs) continue
      el.setAttribute(name, convertFileSrc(abs))
      if (el.tagName === 'IMG' && name === 'src' && /\.svg$/i.test(abs))
        el.setAttribute('data-svg', '')
    }
  }
  return doc.body.innerHTML
}

/** The folders a document's embedded pictures and recordings live in. */
function assetDirsOf(source: string, markdownPath: string): string[] {
  const base = dirOf(markdownPath)
  const dirs = new Set<string>()
  const take = (ref: string | undefined) => {
    if (!ref) return
    const abs = resolveLocalAsset(ref, base)
    if (abs) dirs.add(dirOf(abs))
  }
  for (const hit of source.matchAll(
    /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g
  ))
    take(hit[1])
  for (const hit of source.matchAll(/(?:src|poster)\s*=\s*["']([^"']+)["']/gi))
    take(hit[1])
  return [...dirs]
}

/** The HTML one settled block draws with. */
function blockHtml(
  raw: string,
  kind: MarkdownBlock['kind'],
  path: string,
  mathRendering: boolean
): string {
  if (kind === 'frontmatter')
    return `<pre class="md-wysiwyg-matter"><code>${escapeHtml(raw)}</code></pre>`
  if (!raw.trim()) return ''
  const html = withMathRendering(mathRendering, () =>
    markdown.parse(raw, { async: false, gfm: true, breaks: true })
  ) as string
  return rewriteAssets(DOMPurify.sanitize(html, SANITIZE), path)
}

/**
 * One settled block. Memoized on the raw text alone — while one block is being edited the other
 * hundreds keep the HTML they already parsed, which is what makes typing in a long document feel
 * like typing in a text editor rather than a re-render of the whole file.
 */
const BlockView = memo(function BlockView(props: {
  raw: string
  kind: MarkdownBlock['kind']
  path: string
  mathRendering: boolean
  /** Changes when an asset folder is granted, so pictures pick up their URLs. */
  rev: number
  index: number
}) {
  const { raw, kind, path, mathRendering, rev } = props
  const html = useMemo(
    () => blockHtml(raw, kind, path, mathRendering),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [raw, kind, path, mathRendering, rev]
  )
  return (
    <div
      className={`md-wysiwyg-block md-wysiwyg-${kind}`}
      data-index={props.index}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})

/** GitHub's anchor spelling, so `[x](#install)` reaches the heading it names. */
function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
}

/**
 * The markdown pane that edits in place.
 *
 * The document is never parsed into a second editable model: it stays a string in Monaco, and
 * this pane renders it block by block. A block that is not under the pointer is drawn the way
 * the preview draws it; clicking one swaps that block for a text box holding its text, and each
 * keystroke is written straight back into the model through `onReplaceRange`. Saving, drafts,
 * the dirty mark and undo therefore keep working on the buffer they already know, and the file
 * on disk never sees a second, competing representation.
 */
export default function MarkdownWysiwyg(props: Props) {
  const { text, path, readOnly, mathRendering, width } = props
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text])
  const [edit, setEdit] = useState<EditState | null>(null)
  const editRef = useRef<EditState | null>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  /** Bumped once the backend has been told about a folder, so pictures get their URLs. */
  const [grantRev, setGrantRev] = useState(0)

  const apply = useCallback((next: EditState | null) => {
    editRef.current = next
    setEdit(next)
  }, [])

  // The asset protocol refuses a folder it was not told about, and an <img> that 404s is never
  // retried on its own — so the grants are issued ahead of the rewrite, and the bump below makes
  // the blocks parse again with URLs that resolve.
  useEffect(() => {
    if (!path) return
    const missing = assetDirsOf(text, path).filter((dir) => !grantedDirs.has(dir))
    if (missing.length === 0) return
    let live = true
    void Promise.all(
      missing.map(async (dir) => {
        try {
          await api.allowAssetDir(dir)
          grantedDirs.add(dir)
        } catch {
          /* A folder the backend refuses simply stays unreadable. */
        }
      })
    ).then(() => {
      if (live) setGrantRev((rev) => rev + 1)
    })
    return () => {
      live = false
    }
  }, [text, path])

  // A new file gives up on the block being edited: its offsets belong to the document that was
  // on screen.
  useEffect(() => {
    apply(null)
  }, [path, apply])

  const activate = useCallback(
    (block: MarkdownBlock) => {
      if (readOnly || !block) return
      props.onBeginEdit()
      apply({
        block,
        draft: editableText(block),
        start: block.start,
        end: block.end
      })
    },
    [apply, readOnly, props.onBeginEdit]
  )

  /** Write the box's text back into the model, and move the range this block owns with it. */
  const commit = useCallback(
    (value: string) => {
      const current = editRef.current
      if (!current) return
      const raw = composeRaw(current.block, value)
      props.onReplaceRange(current.start, current.end, raw)
      apply({ ...current, draft: value, end: current.start + raw.length })
    },
    [apply, props.onReplaceRange]
  )

  // The box grows with its text, so a paragraph that wraps does not scroll inside a slot the
  // height of one line.
  useEffect(() => {
    const area = areaRef.current
    if (!area || !edit) return
    area.style.height = 'auto'
    area.style.height = `${area.scrollHeight}px`
  }, [edit])

  // A freshly opened block takes the caret at its end, which is where the author is typing.
  const openedAt = edit?.start
  useEffect(() => {
    const area = areaRef.current
    if (area === null || openedAt === undefined) return
    area.focus()
    area.setSelectionRange(area.value.length, area.value.length)
  }, [openedAt])

  const onLink = useCallback(
    (href: string) => {
      if (href.startsWith('#')) {
        const body = bodyRef.current
        const want = headingSlug(decodeRef(href.slice(1)))
        if (!body || !want) return
        for (const heading of Array.from(
          body.querySelectorAll('h1, h2, h3, h4, h5, h6')
        )) {
          if (headingSlug(heading.textContent ?? '') === want) {
            heading.scrollIntoView({ block: 'start' })
            return
          }
        }
        return
      }
      if (EXTERNAL_SCHEME.test(href)) {
        openUrl(href).catch((err) => props.onError(errorMessage(err)))
        return
      }
      const base = dirOf(path)
      const file = splitFragment(href)[0].split(/[?#]/)[0]
      if (!file || (base && NOT_A_LOCAL_PATH.test(href))) return
      const decoded = decodeRef(file)
      if (NOT_A_LOCAL_PATH.test(decoded)) return
      const target = joinToLocal(decoded, base)
      if (target) props.onOpenPath(target)
    },
    [path, props.onError, props.onOpenPath]
  )

  const onClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement
      const link = target.closest('a[href]')
      if (link) {
        e.preventDefault()
        const href = link.getAttribute('href')
        if (href) onLink(href)
        return
      }
      const host = target.closest('.md-wysiwyg-block') as HTMLElement | null
      if (!host) {
        // An empty document draws one empty paragraph, and the placeholder above it belongs to
        // the body — a click there is still a click into the document.
        if (target === bodyRef.current && blocks.length === 1) activate(blocks[0])
        return
      }
      activate(blocks[Number(host.dataset.index)])
    },
    [activate, blocks, onLink]
  )

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const current = editRef.current
    if (!current) return
    const area = e.currentTarget
    if (e.key === 'Escape') {
      e.preventDefault()
      apply(null)
      return
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const key = e.key.toLowerCase()
      if (key === 'z' && !e.shiftKey) {
        // The model's undo stack is the document's history; the box's draft belongs to the
        // block and cannot follow it, so the block closes first and reopens from the result.
        e.preventDefault()
        apply(null)
        props.onUndo()
        return
      }
      if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault()
        apply(null)
        props.onRedo()
        return
      }
    }
    if (e.key !== 'Enter' || e.shiftKey || e.altKey) return
    const from = area.selectionStart
    const to = area.selectionEnd
    let insert: string | null = null
    if (current.block.kind === 'paragraph' || current.block.kind === 'heading')
      insert = '\n\n'
    else if (current.block.kind === 'list') insert = `\n${listMarkerOf(current.block)}`
    if (insert === null) return
    e.preventDefault()
    commit(current.draft.slice(0, from) + insert + current.draft.slice(to))
    const caret = from + insert.length
    requestAnimationFrame(() => {
      areaRef.current?.setSelectionRange(caret, caret)
    })
  }

  // While a block is open its own range belongs to the box: everything before it and everything
  // after it keeps rendering, and any block inside those offsets is skipped rather than drawn
  // twice.
  const indexed = useMemo(
    () => blocks.map((block, index) => ({ block, index })),
    [blocks]
  )
  const before = edit
    ? indexed.filter(
        ({ block }) => block.id !== edit.block.id && block.end <= edit.start
      )
    : indexed
  const after = edit
    ? indexed.filter(
        ({ block }) => block.id !== edit.block.id && block.start >= edit.end
      )
    : []

  const draw = (list: typeof indexed) =>
    list.map(({ block, index }) => (
      <BlockView
        key={block.id}
        index={index}
        raw={block.raw}
        kind={block.kind}
        path={path}
        mathRendering={mathRendering}
        rev={grantRev}
      />
    ))

  const empty = !edit && blocks.length === 1 && !blocks[0].raw.trim()
  const level = edit?.block.level ?? 1

  return (
    <div className="md-preview md-wysiwyg" data-md-width={width}>
      <div
        className="md-body"
        ref={bodyRef}
        onClick={onClick}
        data-placeholder={empty ? t('preview.wysiwygEmpty') : undefined}
      >
        {draw(before)}
        {edit && (
          <textarea
            ref={areaRef}
            className={`md-wysiwyg-input md-wysiwyg-${edit.block.kind}`}
            style={
              edit.block.kind === 'heading'
                ? { fontSize: `${HEADING_EM[level - 1] ?? 1}em` }
                : undefined
            }
            value={edit.draft}
            spellCheck={false}
            rows={1}
            onChange={(e) => commit(e.target.value)}
            onBlur={() => apply(null)}
            onKeyDown={onKeyDown}
          />
        )}
        {draw(after)}
      </div>
    </div>
  )
}
