import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref
} from 'react'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
// The legacy build, not the default one: pdf.js now calls `Map.prototype.getOrInsertComputed`,
// which the webview on an older Windows may not have. The legacy build carries that polyfill
// for both the API and the worker, and costs only a few dozen kilobytes over the default build.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { t, translateError } from '../lib/i18n'
import { api } from '../lib/tauri'
import { stepFrom, zoomText } from '../lib/zoom'
import { useMenuPlacement } from '../hooks/useMenuPlacement'
import OutlineRail from './OutlineRail'
import {
  IconBookmark,
  IconCollapse,
  IconCollapseAll,
  IconExpandAll,
  IconOutline,
  IconSliders
} from './icons'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

interface Props {
  path: string
  /** A `#rrggbb` colour for the page itself, or `night` to invert it; white leaves it untouched. */
  paper: string
  onSavePaper: (value: string) => void
  /** Which edge the bookmark column takes when it is open. */
  outlineSide: 'left' | 'right'
  /**
   * Whether the bookmark column starts open, from `settings.pdfOutlineOpen`. Only the initial
   * state: a column the reader put away stays put for as long as this document is on screen.
   */
  outlineOpenByDefault: boolean
  /** Where the reader stands, so the status bar can show it and seek with the same number. */
  onPageChange?: (page: number, total: number) => void
  /** How wide the bookmark column starts, from `settings.pdfOutlineWidth`. */
  outlineWidth: number
  /** The final width when the drag ends, written back to the settings. */
  onSaveOutlineWidth: (width: number) => void
  /** The status bar's page box finds its way back here through this handle. */
  ref?: Ref<PdfViewerHandle>
}

/** What the status bar can ask of the reader: go to a page it was given. */
export interface PdfViewerHandle {
  goToPage: (page: number) => void
}

/** Zoom levels the buttons walk, as a percentage of the page's own size. `null` means "fit". */
const STEPS = [50, 75, 100, 150, 200, 300]
/** The range a typed percentage is held to, so a mistyped zero cannot make a page unusable. */
const ZOOM_MIN = 25
const ZOOM_MAX = 400
/** Pixels per second the automatic scroll moves, the range the slider offers, and one nudge. */
const SPEED_MIN = 10
const SPEED_MAX = 240
const SPEED_STEP = 1
const SPEED_DEFAULT = 40
/** How long the tools stay after the pointer leaves them, before they slide away. */
const TOOLS_CLOSE_DELAY = 2500
/** The range the bookmark column's width is held to, and what a double click puts it back to. */
const OUTLINE_MIN = 140
const OUTLINE_MAX = 560
const OUTLINE_DEFAULT = 220

/** Night is a mode rather than a colour: the page is inverted, not tinted. */
const NIGHT_PAPER = 'night'

/**
 * Papers worth one click: the white a document is written for, the two tints eyes rest on, and
 * the inverted sheet for a dark room. Anything else is asked of the browser's own picker, which
 * is why the last control is a colour input rather than a longer list of names that would have
 * to be described instead of shown.
 *
 * `swatch` is what the button paints, which is not the value for night: half light and half
 * dark says "the page turns over", where a plain dark square would only say "black".
 */
const PAPERS = [
  { value: '#ffffff', label: 'pdf.paperWhite', swatch: '#ffffff' },
  { value: '#f4ecd8', label: 'pdf.paperSepia', swatch: '#f4ecd8' },
  { value: '#c7edcc', label: 'pdf.paperGreen', swatch: '#c7edcc' },
  {
    value: NIGHT_PAPER,
    label: 'pdf.paperNight',
    swatch: 'linear-gradient(135deg, #191919 50%, #e6e6e6 50%)'
  }
]

/**
 * The row that picks the colour of the sheet.
 *
 * Every control is a swatch of what it would paint, so the choice is made on the colour rather
 * than on a word for it, and the row is the same one the picture backdrop uses — a colour is a
 * colour, whichever surface it ends up on.
 */
function PaperPicker({
  value,
  onChange
}: {
  value: string
  onChange: (value: string) => void
}) {
  const preset = PAPERS.some((item) => item.value === value)
  /**
   * The sheet to come back to when night is switched off.
   *
   * Night is a mode, not a colour, so the control that turns it on turns it off again: a reader
   * who clicks the half-dark chip a second time is asking for their paper back, not for another
   * click on the mode they are already in.
   */
  const daylight = useRef('#ffffff')
  useEffect(() => {
    if (value !== NIGHT_PAPER) daylight.current = value
  }, [value])

  return (
    <div className="pdf-papers" role="group" aria-label={t('pdf.paper')}>
      {PAPERS.map((item) => {
        const active = value === item.value
        const leavingNight = active && item.value === NIGHT_PAPER
        return (
          <button
            key={item.value}
            type="button"
            className={`pdf-paper${active ? ' active' : ''}`}
            style={{ background: item.swatch }}
            title={t(leavingNight ? 'pdf.paperNightOff' : item.label)}
            aria-label={t(item.label)}
            aria-pressed={active}
            onClick={() =>
              onChange(leavingNight ? daylight.current : item.value)
            }
          />
        )
      })}
      <label
        className={`pdf-paper is-custom${preset ? '' : ' active'}`}
        style={preset ? undefined : { background: value }}
        title={t('pdf.paperCustom')}
      >
        {/* The invisible input still receives the click, which is what opens the system dialog;
            the label wears the colour, so the swatch is the control's only face. */}
        <input
          type="color"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-label={t('pdf.paperCustom')}
        />
      </label>
    </div>
  )
}

/** One entry of a PDF's outline: a title, what it points at, and what sits under it. */
interface Bookmark {
  title: string
  /** A named destination, or the explicit array pdf.js resolved it to; null when it has none. */
  dest: unknown
  items: Bookmark[]
}

/** The tree `getOutline` answers with, before it is cut down to what a list of links needs. */
type RawOutline = readonly {
  title?: string
  dest?: unknown
  items?: RawOutline
}[]

/**
 * The outline, keeping only entries a list can show.
 *
 * A title with no text is a separator or a placeholder in the file, and a row with nothing to
 * click would read as a broken bookmark; dropping it keeps the tree's shape and its indices
 * consistent with what is on screen.
 */
function toBookmarks(nodes: RawOutline): Bookmark[] {
  const out: Bookmark[] = []
  for (const node of nodes) {
    const title = (node.title ?? '').trim()
    if (!title) continue
    out.push({
      title,
      dest: node.dest ?? null,
      items: node.items ? toBookmarks(node.items) : []
    })
  }
  return out
}

/** One bookmark taken out of the tree, in the order the rail draws it, with its depth. */
interface FlatBookmark {
  title: string
  dest: unknown
  depth: number
}

/** The bookmark tree read out flat, depth-first, so the folded rail can list one bar each. */
function flattenBookmarks(
  items: Bookmark[],
  depth = 0,
  out: FlatBookmark[] = []
): FlatBookmark[] {
  for (const item of items) {
    out.push({ title: item.title, dest: item.dest, depth })
    flattenBookmarks(item.items, depth + 1, out)
  }
  return out
}

/**
 * Every branch path that still has entries under it, so "collapse all" can put them away at once.
 * Mirrors the `path/${index}` keys `BookmarkList` builds, so the same `folded` set covers both.
 */
function allBranchKeys(items: Bookmark[], path = ''): string[] {
  const keys: string[] = []
  items.forEach((item, index) => {
    const key = `${path}/${index}`
    if (item.items.length > 0) {
      keys.push(key)
      keys.push(...allBranchKeys(item.items, key))
    }
  })
  return keys
}

/**
 * The outline as nested lists.
 *
 * Recursive rather than flattened: a PDF's bookmarks are a tree, and a flat column of titles
 * would lose the shape that makes a long one navigable. Every branch that has entries under it
 * can be folded, so a reader can keep an overview of a long document instead of scrolling past
 * every subsection.
 *
 * The arrow is a control of its own rather than part of the title's button: clicking it folds
 * the branch, while clicking the title still takes the reader to the page it names — one row,
 * two intents, neither of them guessing at the other.
 */
function BookmarkList({
  items,
  path,
  folded,
  onGo,
  onFold
}: {
  items: Bookmark[]
  /** This list's place in the tree, so one branch is remembered apart from the next. */
  path: string
  /** The branches whose entries are put away, by path. */
  folded: ReadonlySet<string>
  onGo: (dest: unknown) => void
  onFold: (path: string) => void
}) {
  return (
    <ul className="pdf-outline-list">
      {items.map((item, index) => {
        const key = `${path}/${index}`
        const open = !folded.has(key)
        const hasItems = item.items.length > 0
        const twistLabel = t(
          open ? 'pdf.outlineCollapse' : 'pdf.outlineExpand',
          {
            title: item.title
          }
        )
        return (
          <li key={key}>
            <div className="pdf-outline-row">
              {hasItems ? (
                <button
                  type="button"
                  className="pdf-outline-twist"
                  title={twistLabel}
                  aria-label={twistLabel}
                  aria-expanded={open}
                  onClick={() => onFold(key)}
                >
                  {open ? '−' : '+'}
                </button>
              ) : null}
              <button
                type="button"
                className="pdf-outline-link"
                title={item.title}
                onClick={() => onGo(item.dest)}
              >
                <IconBookmark size={13} />
                <span className="pdf-outline-title">{item.title}</span>
              </button>
            </div>
            {hasItems && open && (
              <BookmarkList
                items={item.items}
                path={key}
                folded={folded}
                onGo={onGo}
                onFold={onFold}
              />
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** An affine matrix as pdf.js passes one around: `[a, b, c, d, e, f]`. */
type Matrix = [number, number, number, number, number, number]

/** `m2` applied first, then `m1` — the order pdf.js's own `Util.transform(m1, m2)` uses. */
function compose(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ]
}

/** Past this many pictures a page is treated as a sheet of pictures, and is left whole. */
const MAX_HOLES = 300

/**
 * Where the pictures on a page sit, as fractions of the page.
 *
 * pdf.js draws a picture into the unit square under whatever matrix is in force, so walking the
 * operator list and keeping that matrix is enough to know the outline: nothing is rendered a
 * second time and no pixels are read. Image masks are left out on purpose — those are stencils
 * drawn as shapes, and a shape that stays dark on a dark page would simply disappear.
 */
function imageRects(
  ops: { fnArray: number[]; argsArray: unknown[] },
  viewport: pdfjs.PageViewport,
  /** The operations the renderer is skipping; a picture among them is not on the page. */
  skip: ReadonlySet<number> | null = null
) {
  const rects: { x: number; y: number; w: number; h: number }[] = []
  let ctm: Matrix = [1, 0, 0, 1, 0, 0]
  const stack: Matrix[] = []
  for (let i = 0; i < ops.fnArray.length; i += 1) {
    const fn = ops.fnArray[i]
    if (fn === pdfjs.OPS.save) {
      stack.push(ctm)
    } else if (fn === pdfjs.OPS.restore) {
      ctm = stack.pop() ?? ctm
    } else if (fn === pdfjs.OPS.transform) {
      ctm = compose(ctm, ops.argsArray[i] as Matrix)
    } else if (fn === pdfjs.OPS.paintFormXObjectBegin) {
      // A form draws its content inline, behind a matrix of its own: the same save-and-transform
      // the canvas renderer performs, so pictures nested in forms are not missed.
      stack.push(ctm)
      const form = (ops.argsArray[i] as [Matrix | null, unknown])[0]
      if (form) ctm = compose(ctm, form)
    } else if (fn === pdfjs.OPS.paintFormXObjectEnd) {
      ctm = stack.pop() ?? ctm
    } else if (
      fn === pdfjs.OPS.paintImageXObject ||
      fn === pdfjs.OPS.paintInlineImageXObject
    ) {
      // A picture that is not drawn leaves no hole: with a watermark skipped, cutting its box
      // out of the inversion would show the sheet's own white exactly where the picture was.
      if (skip?.has(i)) continue
      const m = compose(viewport.transform as Matrix, ctm)
      // The four corners of the unit square under the matrix, then the box around them.
      const xs = [m[4], m[0] + m[4], m[0] + m[2] + m[4], m[2] + m[4]]
      const ys = [m[5], m[1] + m[5], m[1] + m[3] + m[5], m[3] + m[5]]
      const x = Math.min(...xs) / viewport.width
      const y = Math.min(...ys) / viewport.height
      const w = (Math.max(...xs) - Math.min(...xs)) / viewport.width
      const h = (Math.max(...ys) - Math.min(...ys)) / viewport.height
      if (w > 0 && h > 0) rects.push({ x, y, w, h })
      if (rects.length > MAX_HOLES) return []
    }
  }
  return rects
}

/**
 * A mask that is opaque everywhere but the pictures, so the inversion layer can be cut out over
 * them and they keep the colours they were written with.
 *
 * `evenodd` is what makes the inner rectangles holes, and alpha is what both the modern and the
 * prefixed mask properties read from an image — no `mask-mode` support needed.
 */
function holesMask(
  rects: { x: number; y: number; w: number; h: number }[]
): string {
  if (!rects.length) return ''
  const holes = rects
    .map((r) => {
      const x = r.x.toFixed(4)
      const y = r.y.toFixed(4)
      const right = (r.x + r.w).toFixed(4)
      const bottom = (r.y + r.h).toFixed(4)
      return `M${x} ${y}H${right}V${bottom}H${x}Z`
    })
    .join('')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" preserveAspectRatio="none">` +
    `<path fill="#fff" fill-rule="evenodd" d="M0 0H1V1H0Z${holes}"/></svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

/**
 * The operators to drop when the reader asks to hide a page's background and watermark.
 *
 * A page is one canvas, so none of this can be "switched off" — the drawing steps that put
 * those shapes down are skipped instead, through the renderer's `operationsFilter`. Two shapes
 * are taken out, each by a form that rarely describes real content: a picture drawn before any
 * text that covers the whole sheet (a background image), and a form or picture that still spans
 * a large slice of the page after the last word (a watermark). A page with no text is left
 * alone — a scan is one big picture, and "background" must not erase it.
 *
 * The list is walked once with the same transform tracking the night mode uses, so no pixels
 * are read and nothing is drawn twice.
 */
function removableOps(
  ops: { fnArray: number[]; argsArray: unknown[] },
  viewport: pdfjs.PageViewport
): Set<number> {
  const skip = new Set<number>()
  const fn = ops.fnArray
  const args = ops.argsArray
  // The last word, so "after it" can mean "on top of the text", which is where a watermark sits.
  let lastText = -1
  for (let i = 0; i < fn.length; i += 1) {
    if (fn[i] === pdfjs.OPS.showText || fn[i] === pdfjs.OPS.showSpacedText)
      lastText = i
  }
  const pageArea = viewport.width * viewport.height
  const rectArea = (m: Matrix, box: number[]): number => {
    const [x0, y0, x1, y1] = box
    const xs = [
      m[0] * x0 + m[2] * y0 + m[4],
      m[0] * x0 + m[2] * y1 + m[4],
      m[0] * x1 + m[2] * y0 + m[4],
      m[0] * x1 + m[2] * y1 + m[4]
    ]
    const ys = [
      m[1] * x0 + m[3] * y0 + m[5],
      m[1] * x0 + m[3] * y1 + m[5],
      m[1] * x1 + m[3] * y0 + m[5],
      m[1] * x1 + m[3] * y1 + m[5]
    ]
    return (
      (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys))
    )
  }
  let ctm: Matrix = [1, 0, 0, 1, 0, 0]
  const stack: Matrix[] = []
  const formDrop: boolean[] = []
  let dropDepth = 0
  let anyText = false
  for (let i = 0; i < fn.length; i += 1) {
    const op = fn[i]
    // Everything between a dropped form's begin and end goes with it, whatever the form holds.
    if (dropDepth > 0) skip.add(i)
    if (op === pdfjs.OPS.save) {
      stack.push(ctm)
    } else if (op === pdfjs.OPS.restore) {
      ctm = stack.pop() ?? ctm
    } else if (op === pdfjs.OPS.transform) {
      ctm = compose(ctm, args[i] as Matrix)
    } else if (op === pdfjs.OPS.showText || op === pdfjs.OPS.showSpacedText) {
      anyText = true
    } else if (op === pdfjs.OPS.paintFormXObjectBegin) {
      // A form draws inline behind a matrix of its own, the same save-and-transform the canvas
      // renderer performs; its box is tracked so the whole form can be skipped as one.
      stack.push(ctm)
      const [form, box] = args[i] as [Matrix | null, number[] | null]
      if (form) ctm = compose(ctm, form)
      const area = box
        ? rectArea(compose(viewport.transform as Matrix, ctm), box)
        : 0
      const drop =
        dropDepth > 0 ||
        (area >= 0.9 * pageArea && !anyText) ||
        (i > lastText && area >= 0.2 * pageArea)
      if (drop) {
        skip.add(i)
        dropDepth += 1
      }
      formDrop.push(drop)
    } else if (op === pdfjs.OPS.paintFormXObjectEnd) {
      if (formDrop.pop()) {
        skip.add(i)
        dropDepth -= 1
      }
      ctm = stack.pop() ?? ctm
    } else if (
      op === pdfjs.OPS.paintImageXObject ||
      op === pdfjs.OPS.paintInlineImageXObject
    ) {
      const area = rectArea(
        compose(viewport.transform as Matrix, ctm),
        [0, 0, 1, 1]
      )
      if (
        dropDepth > 0 ||
        (area >= 0.9 * pageArea && !anyText) ||
        (i > lastText && area >= 0.2 * pageArea)
      ) {
        skip.add(i)
      }
    }
  }
  return skip
}

/** One run of the page's text, and the width it has on the page, in CSS pixels. */
interface TextRun {
  span: HTMLSpanElement
  width: number
  angle: number
}

/**
 * The page's text as invisible spans, from pdf.js's own text items.
 *
 * Nothing drawn into a canvas can be selected, so the words are put back as DOM: each item
 * carries the matrix of its run, which the page's viewport turns into a box in CSS pixels. The
 * spans are transparent — they exist to be dragged across, not to be read.
 */
function textRuns(
  items: readonly unknown[],
  viewport: pdfjs.PageViewport
): TextRun[] {
  const runs: TextRun[] = []
  for (const raw of items) {
    const item = raw as { str?: unknown; transform?: unknown; width?: unknown }
    if (typeof item.str !== 'string' || !item.str) continue
    if (!Array.isArray(item.transform) || typeof item.width !== 'number')
      continue
    const tx = pdfjs.Util.transform(
      viewport.transform,
      item.transform as number[]
    )
    const height = Math.hypot(tx[2], tx[3])
    if (!height) continue
    const span = document.createElement('span')
    span.textContent = item.str
    span.style.left = `${tx[4]}px`
    // The matrix's y is the text's baseline; the box starts one line-height above it.
    span.style.top = `${tx[5] - height}px`
    span.style.fontSize = `${height}px`
    runs.push({
      span,
      width: item.width * viewport.scale,
      angle: Math.atan2(tx[1], tx[0])
    })
  }
  return runs
}

/**
 * Stretch each run onto the width it has in the document.
 *
 * Called once the spans are in the layer: a span's own width is only known after layout, and
 * the stretch is what puts the run inside the box a selection will paint. Without it the
 * browser's fallback font decides where a word ends, and dragging across a line picks up the
 * word after it.
 */
function stretchRuns(runs: TextRun[]): void {
  for (const run of runs) {
    const natural = run.span.offsetWidth
    if (natural <= 0 || run.width <= 0) continue
    const scale = run.width / natural
    run.span.style.transform = run.angle
      ? `rotate(${run.angle}rad) scaleX(${scale})`
      : `scaleX(${scale})`
  }
}

/**
 * One page, drawn into a canvas.
 *
 * Pages are drawn and measured lazily: the observer marks a page visible once it is near the
 * viewport, and only then does the canvas ask the document for its content and its exact
 * height. A frame whose page has not had its turn is sized from `estimate` instead, so the
 * list keeps its shape without parsing pages nobody is looking at. `drawn` keeps a page drawn
 * after it leaves the viewport again — redrawing on every scroll back would make long
 * documents flicker for no gain.
 */
function PdfPage({
  doc,
  index,
  zoom,
  width,
  estimate,
  night,
  removeBg,
  onError
}: {
  doc: pdfjs.PDFDocumentProxy
  index: number
  zoom: number | null
  width: number
  /** The height to hold until this page has been measured, from the first page's shape. */
  estimate: number
  /** Inverted page; the pictures on it are measured so they can be left alone. */
  night: boolean
  /** Background and watermark are skipped rather than drawn. */
  removeBg: boolean
  onError: (message: string) => void
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  /** The page's words, laid over the canvas so they can be selected and copied. */
  const textRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(index < 2)
  const [height, setHeight] = useState(0)
  /** The frame's height: the page's own once known, the shared estimate until then. */
  const frameHeight = height > 0 ? height : estimate
  /** Whether the canvas holds this page, as opposed to a frame waiting for it. */
  const [drawn, setDrawn] = useState(false)
  /** The pictures on this page, as a mask for the inversion layer; empty until measured. */
  const [holes, setHoles] = useState('')

  useEffect(() => {
    // The estimate has to be in place before anything is observed: until the first page is
    // measured every frame is zero-height and stacked at the top edge, so the observer would
    // call the whole document visible at once and draw every page on open.
    if (visible || estimate <= 0) return
    const node = wrapRef.current
    if (!node) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      // A screen ahead: the next page is usually already drawn by the time it is reached.
      { rootMargin: '600px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [visible, estimate])

  useEffect(() => {
    if (!visible || width <= 0) return
    let live = true
    let task: pdfjs.RenderTask | null = null
    void (async () => {
      try {
        const page = await doc.getPage(index + 1)
        if (!live) return
        const base = page.getViewport({ scale: 1 })
        // Fit is measured on the page's own width, so a page whose scan is a different size
        // still fills the pane the same way. The scale folds the device ratio in rather than
        // passing a separate transform, which keeps every display on the one code path the
        // plain browser already exercised.
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        const unit = zoom === null ? width / base.width : zoom / 100
        const viewport = page.getViewport({ scale: unit * dpr })
        const canvas = canvasRef.current
        const context = canvas?.getContext('2d')
        if (!canvas || !context) return
        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`
        setHeight(Math.floor(viewport.height / dpr))
        // The operations to skip when the reader asked for a clean page, read from the same
        // operator list the renderer is about to consume so the indices line up.
        const skip = removeBg
          ? removableOps(await page.getOperatorList(), base)
          : null
        task = page.render({
          canvas,
          canvasContext: context,
          viewport,
          operationsFilter: skip ? (i: number) => !skip.has(i) : undefined
        })
        await task.promise
        // Drawn for real, so the frame's height is now the page's own rather than an estimate:
        // the measuring effect below must stop following the pane's width from here on.
        if (live) setDrawn(true)
      } catch (e) {
        // A render this component cancelled itself is not a page that failed: the effect is
        // re-running with a new size, and reporting it would put "rendering cancelled" on a
        // page that is about to be drawn.
        if (!live) return
        // A page that cannot be drawn leaves its frame empty, but the reason is worth saying:
        // a swallowed failure here is exactly the kind that would read as a blank pane.
        onError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      live = false
      task?.cancel()
    }
  }, [doc, index, zoom, width, visible, removeBg])

  /**
   * The selectable text, built at the same scale the page was drawn at.
   *
   * It follows the canvas: rebuilt when the page becomes visible and whenever the size changes,
   * because every position in it is measured in the viewport's pixels. A page whose text cannot
   * be read is left with its canvas — the words are still on screen, only not selectable.
   */
  useEffect(() => {
    if (!visible || width <= 0) return
    let live = true
    void (async () => {
      try {
        const page = await doc.getPage(index + 1)
        const base = page.getViewport({ scale: 1 })
        // CSS pixels, the same unit the canvas is sized in — the device ratio is folded into
        // the canvas only, and a second copy of it here would double every position.
        const unit = zoom === null ? width / base.width : zoom / 100
        const viewport = page.getViewport({ scale: unit })
        const content = await page.getTextContent()
        const layer = textRef.current
        if (!live || !layer) return
        const runs = textRuns(content.items, viewport)
        // A fragment rather than the spread: a dense page can hold more runs than the argument
        // list will take.
        const frag = document.createDocumentFragment()
        for (const run of runs) frag.appendChild(run.span)
        layer.replaceChildren(frag)
        stretchRuns(runs)
      } catch {
        // Nothing to select on this page; the canvas already says what it says.
      }
    })()
    return () => {
      live = false
    }
  }, [doc, index, zoom, width, visible])

  // A page that has not been drawn yet still holds its place, and once it is near the viewport
  // its exact height replaces the shared estimate: the list's scrollbar, and a jump from a
  // bookmark, both need the frame to be where the page will be. Pages far from the viewport
  // are left to the estimate — asking the document for every page up front is what made a long
  // file wait before the first one could be read.
  useEffect(() => {
    if (drawn || !visible || width <= 0) return
    let live = true
    void doc
      .getPage(index + 1)
      .then((page) => {
        if (!live) return
        const base = page.getViewport({ scale: 1 })
        const unit = zoom === null ? width / base.width : zoom / 100
        setHeight(Math.floor(base.height * unit))
      })
      .catch(() => {
        // A page that cannot be measured keeps the estimate; it reports the reason when it
        // draws.
      })
    return () => {
      live = false
    }
  }, [doc, index, zoom, width, drawn, visible])

  // A measurement belongs to the size it was taken at. Zooming or resizing the pane throws the
  // old numbers away so a frame that is not near enough to be measured again falls back to the
  // estimate instead of keeping a height from the previous size.
  useEffect(() => {
    setHeight(0)
  }, [zoom, width])

  // Night cuts the pictures out of the inversion layer so a photograph on the page stays the
  // photograph it was. A watermark is not one of those: it belongs to the sheet, so it is
  // inverted with the page whether or not the reader asked to hide it. Left out of the holes,
  // its white body would sit on the dark page as a glowing band.
  //
  // Measured only while the mode is on and the page is near the viewport: listing a page's
  // operations is work, and a page nobody is looking at does not need it.
  useEffect(() => {
    if (!night || !visible) return
    let live = true
    void (async () => {
      const page = await doc.getPage(index + 1)
      const ops = await page.getOperatorList()
      const base = page.getViewport({ scale: 1 })
      if (live)
        setHoles(holesMask(imageRects(ops, base, removableOps(ops, base))))
    })().catch(() => {
      // A page whose operations cannot be listed keeps the plain inversion; that page reports
      // the real reason when it draws.
    })
    return () => {
      live = false
    }
  }, [doc, index, night, visible])

  return (
    <div
      className="pdf-page"
      ref={wrapRef}
      style={
        {
          ...(frameHeight > 0 ? { height: frameHeight } : {}),
          ...(holes ? { '--pdf-holes': holes } : {})
        } as CSSProperties
      }
      data-page={index + 1}
    >
      <canvas ref={canvasRef} className="pdf-canvas" />
      <div className="pdf-text" ref={textRef} />
    </div>
  )
}

/** Where the reader left the document: the page under the top edge, and how far down that page. */
interface ReadingPosition {
  page: number
  ratio: number
}

/** How long the saved page is waited for before the document is simply left at the top. */
const RESUME_ATTEMPTS = 60
const RESUME_RETRY_MS = 50
/** How long a landing is watched for a page frame that corrects itself, and how often. */
const RESUME_WATCH_MS = 1500
const RESUME_WATCH_STEP_MS = 250
/** A document being scrolled writes its place at most this often, and once this long after it stops. */
const SAVE_MIN_MS = 2000
const SAVE_SETTLE_MS = 700
/** Coarse enough that two reads of one place match, fine enough to land within a pixel of it. */
const RATIO_PRECISION = 1000

/** How far one page sits below the top of the scroll content, whatever the positioning ancestors do. */
function contentTop(host: HTMLElement, el: HTMLElement): number {
  return (
    el.getBoundingClientRect().top -
    host.getBoundingClientRect().top +
    host.scrollTop
  )
}

/** Where one page sits in the scroll content, and how tall it is. */
interface PageGeometry {
  page: number
  top: number
  height: number
}

/**
 * Every page's geometry for one document and size.
 *
 * `top` is measured against the scroll content rather than the viewport, so it does not change
 * as the reader scrolls: one measurement per page serves every scroll event until the layout it
 * was taken at changes. `scrollHeight` is part of the key because a page frame is measured after
 * it is first drawn, and a measurement that grows the list moves every page below it.
 */
interface PageGeometryCache {
  pageCount: number
  width: number
  zoom: number | null
  scrollHeight: number
  pages: PageGeometry[]
}

function measurePages(
  host: HTMLElement,
  pageCount: number,
  width: number,
  zoom: number | null,
  cached: PageGeometryCache | null
): PageGeometryCache {
  const scrollHeight = host.scrollHeight
  if (
    cached &&
    cached.pageCount === pageCount &&
    cached.width === width &&
    cached.zoom === zoom &&
    cached.scrollHeight === scrollHeight
  ) {
    return cached
  }
  const hostTop = host.getBoundingClientRect().top
  const scrollTop = host.scrollTop
  const pages = Array.from(host.querySelectorAll<HTMLElement>('.pdf-page')).map(
    (el) => ({
      page: Number(el.dataset.page) || 1,
      top: el.getBoundingClientRect().top - hostTop + scrollTop,
      height: el.offsetHeight
    })
  )
  return { pageCount, width, zoom, scrollHeight, pages }
}

/**
 * The place the pane is showing, as a page and a fraction of it.
 *
 * The fraction is measured within the page rather than across the document because a document's
 * pages differ in height, and because a page is the unit the reader thinks in: a window resize or
 * a zoom change moves the pixels, but leaves "halfway down page twelve" where it was.
 *
 * The pages are in document order, so the last one that starts at or above the top edge is the
 * page being read. Finding it in the measured list is a binary search rather than a walk from the
 * first page: page four hundred must not cost four hundred measurements on every scroll event.
 */
function positionOf(
  geometry: PageGeometryCache,
  scrollTop: number
): ReadingPosition {
  const pages = geometry.pages
  let low = 0
  let high = pages.length - 1
  let hit: PageGeometry | null = null
  while (low <= high) {
    const mid = (low + high) >> 1
    if (pages[mid].top <= scrollTop + 1) {
      hit = pages[mid]
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  if (!hit) return { page: 1, ratio: 0 }
  const ratio =
    hit.height > 0
      ? Math.round(((scrollTop - hit.top) / hit.height) * RATIO_PRECISION) /
        RATIO_PRECISION
      : 0
  return { page: hit.page, ratio: Math.min(1, Math.max(0, ratio)) }
}

/**
 * The bytes pdf.js asks for, read from the file on disk.
 *
 * Handing the reader the whole document as one buffer made opening a scanned book wait for
 * every megabyte before the first page could be drawn. A page needs its cross-reference table
 * and its own objects, and pdf.js already knows how to ask for exactly those ranges; answering
 * them is the difference between "the document" and "the first page of it".
 */
class FileRangeTransport extends pdfjs.PDFDataRangeTransport {
  /** Set by `abort`, which pdf.js calls when the document is closed. */
  private closed = false

  constructor(
    private readonly path: string,
    length: number,
    /** A range that could not be read: there is no way to reject one through this API. */
    private readonly onFailure: (message: string) => void
  ) {
    super(length, null)
  }

  requestDataRange(begin: number, end: number) {
    void api
      .readFileRange(this.path, begin, end)
      .then((buffer) => {
        if (!this.closed) this.onDataRange(begin, new Uint8Array(buffer))
      })
      .catch((e) => {
        if (!this.closed)
          this.onFailure(e instanceof Error ? e.message : String(e))
      })
  }

  abort() {
    this.closed = true
  }
}

/**
 * A PDF document, read rather than edited.
 *
 * The file is read a range at a time, in the order pdf.js asks for it: the cross-reference
 * table, the page about to be drawn, and the objects on it. A large document therefore costs
 * what its first page needs rather than every byte it holds.
 *
 * The automatic scroll is the reason this exists as its own view: a document read aloud, or a
 * sheet of music, has to move at a pace the reader sets, and a browser's built-in viewer has no
 * way to do that.
 */
export default function PdfViewer({
  path,
  paper,
  onSavePaper,
  outlineSide,
  outlineOpenByDefault,
  onPageChange,
  outlineWidth: outlineWidthProp,
  onSaveOutlineWidth,
  ref
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [error, setError] = useState<string | null>(null)
  /** null fits the pane; a number is a percentage of the page's own size. */
  const [zoom, setZoom] = useState<number | null>(null)
  /** What fitting comes to for the first page, so the size box shows a number rather than a 0. */
  const [fitPercent, setFitPercent] = useState(0)
  /**
   * The first page's size at 100%, which every page that has not been measured is sized from.
   * Measuring all of them up front is what makes a long document wait, and most documents have
   * one page shape, so this is the estimate a frame holds until its own turn comes.
   */
  const [pageBox, setPageBox] = useState<{
    width: number
    height: number
  } | null>(null)
  /** The text in the size box while it is being typed; committed on Enter or on leaving it. */
  const [zoomDraft, setZoomDraft] = useState('')
  const [width, setWidth] = useState(0)
  const [autoScroll, setAutoScroll] = useState(false)
  const [speed, setSpeed] = useState(SPEED_DEFAULT)
  /** Background and watermark dropped from every page, on the reader's own say-so. */
  const [removeBg, setRemoveBg] = useState(false)
  /** The tools take no room unless they are in use; the tab in the corner brings them back. */
  const [toolsOpen, setToolsOpen] = useState(false)
  /** The document's outline, empty when it has none — the tab then has nothing to offer. */
  const [outline, setOutline] = useState<Bookmark[]>([])
  /** The bookmark column takes no width until the tab asks for it, unless the setting says so. */
  const [outlineOpen, setOutlineOpen] = useState(outlineOpenByDefault)
  /** The column's width. Dragged live into the DOM; state only changes at the end of a drag. */
  const [outlineWidth, setOutlineWidth] = useState(outlineWidthProp)
  useEffect(() => setOutlineWidth(outlineWidthProp), [outlineWidthProp])
  /** The column itself, so a drag can move it without re-rendering every page on the way. */
  const outlineRef = useRef<HTMLElement | null>(null)
  const [outlineDragging, setOutlineDragging] = useState(false)
  const outlineDrag = useRef<{
    startX: number
    startWidth: number
    width: number
  } | null>(null)
  /** The branches put away by the reader, by path; empty means the whole tree is open. */
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set())
  const [atEnd, setAtEnd] = useState(false)
  /**
   * The reader's own right-click menu: where it sits, and the words that were selected when
   * it opened. The selection is copied into the state rather than read when Copy is clicked,
   * because pressing a menu row clears the selection it was about to act on.
   */
  const [menu, setMenu] = useState<{
    x: number
    y: number
    selection: string
  } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuAt = useMenuPlacement(menu, menuRef)
  /** The list of pages, so Select all can take every word of them in one range. */
  const pagesRef = useRef<HTMLDivElement>(null)
  /** The first page whose render failed, shown instead of letting the pane sit blank. */
  const [pageError, setPageError] = useState<string | null>(null)
  /** The reader is on their own place: either landed on the stored one, or there is none to reach. */
  const resumed = useRef(false)
  /** Set once the landing has been asked for, so a resize cannot drag the reader back to it. */
  const resumeTried = useRef(false)
  /** The retry waiting for the stored page's frame to have a height to place. */
  const resumeTimer = useRef<number | null>(null)
  /** The place last written: a document nobody moved has no reason to rewrite its own entry. */
  const lastWrite = useRef<ReadingPosition | null>(null)
  /** Where the pane stood at the most recent scroll, kept for the write that closes the tab. */
  const currentPlace = useRef<ReadingPosition | null>(null)
  const lastSavedAt = useRef(0)
  /** The write waiting for the reader to stop moving the page. */
  const saveTimer = useRef<number | null>(null)
  /** The page geometry measured for this document and size, reused until the layout changes. */
  const geometry = useRef<PageGeometryCache | null>(null)
  /** The frame a scroll event is waiting for, so a burst of events costs one read. */
  const scrollFrame = useRef<number | null>(null)

  /** What the pane is showing, whether the reader pinned it or the pane chose it. */
  const shownZoom = zoom ?? fitPercent

  /** The page under the top edge, reported to the status bar. */
  const [currentPage, setCurrentPage] = useState(1)
  /** The last page reported, so a scroll within one page does not re-render the status bar. */
  const pageNow = useRef(1)

  const showPage = useCallback((page: number) => {
    if (page === pageNow.current) return
    pageNow.current = page
    setCurrentPage(page)
  }, [])

  /**
   * Tell the status bar where the reader stands.
   *
   * The bar is outside this pane, so the number has to be sent up; it is sent only when it
   * changes, because a scroll moves the pane many times within one page.
   */
  useEffect(() => {
    if (pageCount > 0) onPageChange?.(currentPage, pageCount)
  }, [currentPage, pageCount, onPageChange])

  const stepBy = (direction: 1 | -1) => {
    // Stepping from "fit" starts where the pane already is, so a small first nudge from a
    // document fitted at 134% lands on 150 rather than jumping across it.
    setZoom((current) => stepFrom(STEPS, current ?? fitPercent, direction))
  }

  /**
   * Reads the size box: an empty one means fit, a percentage outside the range is brought back
   * into it, and anything that is not a number is a slip that only restores the box.
   */
  const applyZoomDraft = (text: string) => {
    const typed = text.trim()
    if (typed === '') {
      setZoom(null)
      setZoomDraft(zoomText(null, fitPercent))
      return
    }
    const parsed = Number.parseInt(typed, 10)
    if (Number.isNaN(parsed)) {
      setZoomDraft(zoomText(zoom, fitPercent))
      return
    }
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, parsed))
    // Typing the percentage that fitting already gives is fitting: the box keeps following the
    // pane instead of pinning a size that would stop keeping up with a resize.
    setZoom(next === fitPercent ? null : next)
    setZoomDraft(String(next))
  }

  // The pane's width is what "fit" is measured against, so it is watched rather than assumed.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const measure = () => setWidth(host.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let live = true
    // The loading task, not the document, owns the worker: pdf.js only cleans up after a
    // document through the task that produced it.
    let task: pdfjs.PDFDocumentLoadingTask | null = null
    setDoc(null)
    setPageCount(0)
    // Another document's pages are not this one's: the measured list starts over with it.
    geometry.current = null
    setError(null)
    setPageError(null)
    setAtEnd(false)
    setZoom(null)
    // A new document starts at its first page; the stored place is applied when it lands.
    setCurrentPage(1)
    pageNow.current = 1
    void (async () => {
      try {
        // The transport needs the document's length before pdf.js can ask for its first
        // range, and a file that is gone has no range to answer.
        const stat = await api.statFile(path)
        // The tab may have closed while the stat was in flight; a task started now would have
        // nobody to destroy it.
        if (!live) return
        if (!stat) throw new Error('file_access:missing')
        // Ranges come through the IPC binary channel rather than the asset protocol: pdf.js
        // fetches with `Range` and CORS, and the asset handler answers neither the way a
        // document served over http would — the images get away with `<img>`, which is
        // exempt from both.
        const range = new FileRangeTransport(path, stat.bytes, (message) => {
          if (live) setPageError((current) => current ?? message)
        })
        task = pdfjs.getDocument({
          range,
          // A Chinese document often names a CMap (`UniGB-UCS2-H`) and a system font such as
          // SimSun instead of embedding one. Without the CMap pdf.js cannot translate the font
          // at all: the page still draws its rules, but every word on it is left blank. The
          // standard fonts and the wasm decoders are the same story for other documents.
          cMapUrl: `${import.meta.env.BASE_URL}pdfjs-assets/cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${import.meta.env.BASE_URL}pdfjs-assets/standard_fonts/`,
          wasmUrl: `${import.meta.env.BASE_URL}pdfjs-assets/wasm/`,
          // Only the ranges a page needs: with auto-fetch on, pdf.js walks the rest of the
          // document in the background after the first chunk, which is the read this avoids.
          disableAutoFetch: true,
          // The bytes are answers to range requests rather than a stream, so the reader must
          // not sit waiting for a stream that has no end to reach.
          disableStream: true
        })
        const loaded = await task.promise
        if (!live) return
        setDoc(loaded)
        setPageCount(loaded.numPages)
      } catch (e) {
        if (live)
          setError(translateError(e instanceof Error ? e.message : String(e)))
      }
    })()
    return () => {
      live = false
      void task?.destroy()
    }
  }, [path])

  /**
   * Land on the page the reader left this document on.
   *
   * Frames are sized from the first page's measurement, which is asynchronous; until it lands the
   * stored page has no height to place. The retry waits for that single measurement, and a page
   * that never arrives leaves the document at the top rather than holding the reader hostage to
   * a scroll that cannot be made.
   *
   * `resumeTried` is why a window resize does not send the reader back: the pane's width is what
   * fitting measures against, so a resize during the wait would otherwise re-run this and re-land.
   */
  useEffect(() => {
    if (!doc || pageCount === 0 || resumeTried.current) return
    resumeTried.current = true
    let live = true
    const land = (position: ReadingPosition, attempt: number) => {
      if (!live) return
      const host = hostRef.current
      const el = host?.querySelector<HTMLElement>(
        `[data-page="${Math.min(position.page, pageCount)}"]`
      )
      if (!host || !el || el.offsetHeight <= 0) {
        if (attempt < RESUME_ATTEMPTS) {
          resumeTimer.current = window.setTimeout(
            () => land(position, attempt + 1),
            RESUME_RETRY_MS
          )
        } else {
          resumed.current = true
        }
        return
      }
      const aim = () =>
        Math.round(contentTop(host, el) + position.ratio * el.offsetHeight)
      lastWrite.current = position
      resumed.current = true
      host.scrollTop = aim()
      // The landing is the reader's place too, and on a document reopened mid-way it is the
      // first number the status bar should show.
      showPage(Math.min(position.page, pageCount))
      // A frame's height is measured against the pane's width, and a pane that has just been
      // mounted does not always hold the width it ends up with, so the frames can correct
      // themselves a moment after the landing aimed at them. Watching puts the reader back on the
      // page they left — and stops the instant their own hand moves the page.
      let last = host.scrollTop
      const deadline = Date.now() + RESUME_WATCH_MS
      const watch = () => {
        resumeTimer.current = null
        if (!live || host.scrollTop !== last) return
        const target = aim()
        if (target !== last) {
          host.scrollTop = target
          last = host.scrollTop
        }
        if (Date.now() < deadline) {
          resumeTimer.current = window.setTimeout(watch, RESUME_WATCH_STEP_MS)
        }
      }
      resumeTimer.current = window.setTimeout(watch, RESUME_WATCH_STEP_MS)
    }
    void api
      .getPdfPosition(path)
      .then((stored) => {
        if (!live) return
        if (stored) land({ page: stored.page, ratio: stored.ratio }, 0)
        // Nothing stored is not a failure to restore: the document is one the reader has not
        // reached before, and the top is where a first read begins.
        else resumed.current = true
      })
      .catch(() => {
        if (live) resumed.current = true
      })
    return () => {
      live = false
      if (resumeTimer.current !== null) {
        window.clearTimeout(resumeTimer.current)
        resumeTimer.current = null
      }
    }
  }, [doc, pageCount, path, showPage])

  /** Write where the pane stood at the moment this was last called. */
  const writePosition = useCallback(
    (position: ReadingPosition) => {
      const previous = lastWrite.current
      if (
        previous &&
        previous.page === position.page &&
        previous.ratio === position.ratio
      )
        return
      lastWrite.current = position
      lastSavedAt.current = Date.now()
      void api
        .savePdfPosition(path, position.page, position.ratio)
        .catch(() => undefined)
    },
    [path]
  )

  /**
   * Follow the reader's place as they move.
   *
   * The automatic scroll moves the pane every frame, so a write per frame would be a rewrite of
   * the store sixty times a second: one per `SAVE_MIN_MS` while the page is running, and one more
   * after it stops, which is also the one that catches a reader who stops and closes the tab.
   */
  const rememberPosition = useCallback(() => {
    const host = hostRef.current
    if (!host || !resumed.current) {
      // Moved before the document landed on its stored page — a slip of the wheel while the pages
      // are still being measured, not a place worth writing. The store keeps what the reader did
      // leave, and the landing is about to put them back on it.
      return
    }
    const measured = measurePages(
      host,
      pageCount,
      width,
      zoom,
      geometry.current
    )
    geometry.current = measured
    const position = positionOf(measured, host.scrollTop)
    currentPlace.current = position
    showPage(position.page)
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current)
    saveTimer.current = null
    if (Date.now() - lastSavedAt.current >= SAVE_MIN_MS) {
      writePosition(position)
      return
    }
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null
      writePosition(position)
    }, SAVE_SETTLE_MS)
  }, [writePosition, showPage, pageCount, width, zoom])

  /**
   * Take the latest scroll position once a frame rather than once per event: an automatic
   * scroll fires many events between two paints, and all of them end at the same place.
   */
  const followScroll = useCallback(() => {
    if (scrollFrame.current !== null) return
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null
      rememberPosition()
    })
  }, [rememberPosition])

  useEffect(
    () => () => {
      if (scrollFrame.current !== null) {
        cancelAnimationFrame(scrollFrame.current)
        scrollFrame.current = null
      }
    },
    []
  )

  // The place before the pane goes away is the one that counts: switching tabs remounts the reader,
  // and a quit can land between the last scroll and the timer that would have written it. The
  // position is the one read at the last scroll rather than measured now, because by this point
  // the pane it was read from is already off the page.
  useEffect(
    () => () => {
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current)
        saveTimer.current = null
      }
      const place = currentPlace.current
      if (place) writePosition(place)
    },
    [writePosition]
  )

  // The outline is read once per document: a document without one answers null, which is not a
  // failure but the reason the tab never appears.
  useEffect(() => {
    // A new document starts with every branch open: the paths that folded the last one name
    // entries that no longer exist here, and a column that opens with parts of it missing would
    // look like the file had fewer bookmarks than it does.
    setFolded(new Set())
    if (!doc) {
      setOutline([])
      return
    }
    let live = true
    void doc
      .getOutline()
      .then((tree) => {
        if (live)
          setOutline(tree ? toBookmarks(tree as unknown as RawOutline) : [])
      })
      .catch(() => {
        if (live) setOutline([])
      })
    return () => {
      live = false
    }
  }, [doc])

  /**
   * The zero-based page a bookmark's destination lands on, or null when it names none the
   * reader can reach.
   *
   * `dest` is either a name to look up or the explicit array pdf.js uses, and both end at a page
   * index; the rail uses this to know which bookmark the reader is in, and the jump uses it to
   * find the page's element. A destination that cannot be resolved is a broken link, not a
   * broken reader.
   */
  const pageOfBookmark = useCallback(
    async (dest: unknown): Promise<number | null> => {
      if (!doc || dest === null) return null
      try {
        const target =
          typeof dest === 'string' ? await doc.getDestination(dest) : dest
        if (!Array.isArray(target) || target.length === 0) return null
        const first = target[0] as { num?: number } | number
        return typeof first === 'number'
          ? first - 1
          : await doc.getPageIndex(
              first as Parameters<typeof doc.getPageIndex>[0]
            )
      } catch {
        return null
      }
    },
    [doc]
  )

  /** Follow a bookmark to the page it names. */
  const goToBookmark = useCallback(
    async (dest: unknown) => {
      const index = await pageOfBookmark(dest)
      if (index === null) return
      // The element for that page carries its number, so the jump is a scroll rather than a
      // second render.
      hostRef.current
        ?.querySelector<HTMLElement>(`[data-page="${index + 1}"]`)
        ?.scrollIntoView({ block: 'start' })
    },
    [pageOfBookmark]
  )

  /**
   * The bookmarks read out flat, in the order the folded rail draws them.
   */
  const flatOutline = useMemo(() => flattenBookmarks(outline), [outline])
  /**
   * The page each bookmark lands on, in that same order; null for one whose destination cannot
   * be resolved. Looked up once per document, so the rail knows where the reader is without
   * resolving a destination on every scroll.
   */
  const [bookmarkPages, setBookmarkPages] = useState<(number | null)[]>([])
  useEffect(() => {
    if (!doc || flatOutline.length === 0) {
      setBookmarkPages([])
      return
    }
    let live = true
    void Promise.all(
      flatOutline.map((item) => pageOfBookmark(item.dest))
    ).then((pages) => {
      if (live) setBookmarkPages(pages)
    })
    return () => {
      live = false
    }
  }, [doc, flatOutline, pageOfBookmark])
  /** The bookmark the reader is in: the last one whose page the view has reached. */
  const activeBookmark = useMemo(() => {
    let active: number | null = null
    bookmarkPages.forEach((page, index) => {
      if (page !== null && page + 1 <= currentPage) active = index
    })
    return active
  }, [bookmarkPages, currentPage])

  /**
   * Take the pane to a page the status bar names.
   *
   * The pages are frames with heights of their own, so the jump is a scroll to the frame rather
   * than a second render; the number is held inside the document, so a typed page past the end
   * lands on the last one instead of nowhere.
   */
  const goToPage = useCallback(
    (page: number) => {
      const host = hostRef.current
      if (!host || pageCount === 0) return
      const target = Math.min(pageCount, Math.max(1, Math.round(page)))
      host
        .querySelector<HTMLElement>(`[data-page="${target}"]`)
        ?.scrollIntoView({ block: 'start' })
      // The bar's number follows the page the jump aimed at rather than waiting for the scroll
      // event to report it.
      showPage(target)
    },
    [pageCount, showPage]
  )

  useImperativeHandle(ref, () => ({ goToPage }), [goToPage])

  /** Puts one branch of the outline away, or brings it back, without touching its siblings. */
  const toggleFold = useCallback((key: string) => {
    setFolded((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  /**
   * The size box needs a number to show while the document is fitted, and stepping from fit
   * needs one to step away from. The first page is the reference: it is the one on screen when
   * a document is opened, and pdf.js has already measured it by the time a pane is this wide.
   */
  useEffect(() => {
    if (!doc || width <= 0) {
      setFitPercent(0)
      setPageBox(null)
      return
    }
    let live = true
    void doc
      .getPage(1)
      .then((page) => {
        if (!live) return
        const base = page.getViewport({ scale: 1 })
        setPageBox({ width: base.width, height: base.height })
        setFitPercent(Math.round((width / base.width) * 100))
      })
      .catch(() => {
        // An unmeasurable first page leaves the box as it is; that page reports the reason
        // itself when it tries to draw.
      })
    return () => {
      live = false
    }
  }, [doc, width])

  // The box follows the size whenever it is set from elsewhere — the buttons, the fit button,
  // a resize while fitting — so it always names what is on screen rather than a stale draft.
  useEffect(() => {
    setZoomDraft(zoomText(zoom, fitPercent))
  }, [zoom, fitPercent])

  /**
   * The scroll loop. Each frame moves the container by `speed` pixels per second of elapsed
   * time, so a slow machine does not slow the document down, and stops at the bottom instead
   * of leaving the reader staring at a page that no longer moves.
   */
  useEffect(() => {
    if (!autoScroll) return
    const host = hostRef.current
    if (!host) return
    let frame = 0
    let last = performance.now()
    const tick = (now: number) => {
      const elapsed = Math.min(0.1, (now - last) / 1000)
      last = now
      const max = host.scrollHeight - host.clientHeight
      if (host.scrollTop >= max - 1) {
        setAutoScroll(false)
        setAtEnd(true)
        return
      }
      host.scrollTop = Math.min(max, host.scrollTop + speed * elapsed)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [autoScroll, speed])

  // A wheel or a double click means the reader has taken over; the automatic scroll steps aside
  // rather than fighting the hand that is already moving the page.
  const pauseForHand = useCallback(() => {
    setAutoScroll((on) => (on ? false : on))
  }, [])

  /**
   * The tools leave a few seconds after the pointer does, rather than the instant it does: a
   * hand that has gone to the page is often on its way straight back, and a row that vanishes
   * under it reads as a slip.
   */
  const closeTimer = useRef<number | null>(null)
  const stayOpen = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])
  const closeSoon = useCallback(() => {
    stayOpen()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setToolsOpen(false)
    }, TOOLS_CLOSE_DELAY)
  }, [stayOpen])
  const closeNow = useCallback(() => {
    stayOpen()
    setToolsOpen(false)
  }, [stayOpen])
  useEffect(() => () => stayOpen(), [stayOpen])

  /**
   * The bookmark column's divider. A left column grows by dragging its right edge rightward, a
   * right one by dragging its left edge leftward, so the edge facing the pages is the one moved.
   * The width is written to the column during the move — a drag reports many positions a
   * second, and re-rendering every page of the document for each is not worth a divider move —
   * and only committed to state and the settings when the pointer is lifted.
   */
  const startOutlineResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    outlineDrag.current = {
      startX: event.clientX,
      startWidth: outlineWidth,
      width: outlineWidth
    }
    setOutlineDragging(true)
    document.body.classList.add('resizing')
    // Capture keeps the gesture on the 5px handle; it can throw for an inactive pointer id, so
    // the listeners below live on window and work either way.
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* best effort */
    }
  }

  useEffect(() => {
    if (!outlineDragging) return
    const sign = outlineSide === 'left' ? 1 : -1
    const move = (event: PointerEvent) => {
      const state = outlineDrag.current
      if (!state || !outlineRef.current) return
      state.width = Math.round(
        Math.min(
          OUTLINE_MAX,
          Math.max(
            OUTLINE_MIN,
            state.startWidth + (event.clientX - state.startX) * sign
          )
        )
      )
      outlineRef.current.style.flexBasis = `${state.width}px`
    }
    const finish = () => {
      const state = outlineDrag.current
      if (state) {
        setOutlineWidth(state.width)
        onSaveOutlineWidth(state.width)
      }
      outlineDrag.current = null
      document.body.classList.remove('resizing')
      setOutlineDragging(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [outlineDragging, outlineSide, onSaveOutlineWidth])

  // Night inverts the page rather than tinting it, and the inversion is a stylesheet layer with
  // the pictures cut out of it, so the sheet colour becomes the stylesheet's business alone.
  const night = paper === NIGHT_PAPER

  // A frame whose page has not been measured yet is sized from the first page: the list still
  // needs a height for its scrollbar and its jumps, and measuring every page up front is the
  // read this change removes.
  const estimate = pageBox
    ? Math.floor(
        pageBox.height * (zoom === null ? width / pageBox.width : zoom / 100)
      )
    : 0

  /**
   * Right-clicking the page offers what a read-only surface can do: copy the words that are
   * selected, take all of them, or start the automatic scroll. Nothing that would edit the
   * document is offered, because nothing here can.
   */
  const openMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    // The app draws every menu it shows, so the browser's own must not come up beside this one.
    event.preventDefault()
    const selection = window.getSelection()
    const picked =
      selection &&
      !selection.isCollapsed &&
      pagesRef.current?.contains(selection.anchorNode)
        ? selection.toString().trim()
        : ''
    setMenu({ x: event.clientX, y: event.clientY, selection: picked })
  }

  const runMenu = (action: 'copy' | 'selectAll' | 'autoScroll') => {
    const current = menu
    setMenu(null)
    if (action === 'autoScroll') {
      setAutoScroll((on) => !on)
      return
    }
    if (action === 'selectAll') {
      const pages = pagesRef.current
      if (!pages) return
      // Every drawn page's text layer in one range: the canvases between them contribute
      // nothing, so what is copied is the words and their line breaks.
      const range = document.createRange()
      range.selectNodeContents(pages)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return
    }
    if (current?.selection) void writeText(current.selection).catch(() => {})
  }

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('wheel', close, { passive: true })
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('wheel', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  return (
    <div
      className="pdf-view"
      data-paper={night ? 'night' : undefined}
      style={{ '--pdf-paper': night ? '#ffffff' : paper } as CSSProperties}
    >
      {/* The only thing on the page when the tools are away: a tab in the corner that brings
          them back, rather than a spot along the top edge that has to be found by accident. */}
      <button
        type="button"
        className="pdf-tools-toggle"
        title={toolsOpen ? t('tools.hide') : t('tools.show')}
        aria-label={toolsOpen ? t('tools.hide') : t('tools.show')}
        aria-expanded={toolsOpen}
        onPointerEnter={stayOpen}
        onClick={() => setToolsOpen((open) => !open)}
      >
        {toolsOpen ? <IconCollapse edge="top" /> : <IconSliders />}
      </button>
      {/* The bookmarks' own tab, on the side its column opens from. It only exists when the
          document has an outline to show. */}
      {outline.length > 0 && (
        <button
          type="button"
          className={`pdf-outline-tab ${outlineSide}`}
          title={t(outlineOpen ? 'pdf.outlineHide' : 'pdf.outlineShow')}
          aria-label={t(outlineOpen ? 'pdf.outlineHide' : 'pdf.outlineShow')}
          aria-expanded={outlineOpen}
          onClick={() => setOutlineOpen((open) => !open)}
        >
          {outlineOpen ? <IconCollapse edge={outlineSide} /> : <IconOutline />}
        </button>
      )}
      <div
        className={`pdf-tools tab-${outlineSide}${toolsOpen ? ' open' : ''}`}
        onPointerEnter={stayOpen}
        onPointerLeave={(event) => {
          // A slider dragged past the row is still the row being used, so a button held down
          // keeps it open until the pointer is lifted; otherwise the row waits a moment before
          // it leaves, in case the hand is coming straight back.
          if (event.buttons === 0) closeSoon()
        }}
      >
        <button
          className="pdf-tool"
          title={t('img.zoomOut')}
          onClick={() => stepBy(-1)}
          disabled={shownZoom <= STEPS[0]}
        >
          −
        </button>
        {/* A plain number rather than a slider: a reader who knows the size they want should be
            able to type it, and while the document is fitted the box reports what fit comes to. */}
        <span className="zoom-box">
          <input
            className="zoom-input"
            type="text"
            inputMode="numeric"
            title={t('pdf.pageSize')}
            aria-label={t('pdf.pageSize')}
            placeholder={t('img.fit')}
            value={zoomDraft}
            onChange={(event) => setZoomDraft(event.target.value)}
            onBlur={(event) => applyZoomDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <span className="zoom-unit">%</span>
        </span>
        <button
          className="pdf-tool"
          title={t('img.zoomIn')}
          onClick={() => stepBy(1)}
          disabled={shownZoom >= STEPS[STEPS.length - 1]}
        >
          +
        </button>
        <button
          className={`pdf-tool zoom-fit${zoom === null ? ' on' : ''}`}
          title={t('img.fit')}
          aria-pressed={zoom === null}
          onClick={() => setZoom(null)}
        >
          {t('img.fit')}
        </button>
        <PaperPicker value={paper} onChange={onSavePaper} />
        <button
          className={`pdf-tool pdf-nobg${removeBg ? ' on' : ''}`}
          title={t('pdf.removeBg')}
          aria-label={t('pdf.removeBg')}
          aria-pressed={removeBg}
          disabled={!doc}
          onClick={() => setRemoveBg((on) => !on)}
        >
          {t('pdf.removeBg')}
        </button>
        <span className="pdf-pages" title={t('pdf.pages', { n: pageCount })}>
          {t('pdf.pages', { n: pageCount })}
        </span>
        <span className="pdf-spacer" />
        <button
          className={`pdf-tool pdf-auto${autoScroll ? ' on' : ''}`}
          title={t('pdf.autoScroll')}
          aria-pressed={autoScroll}
          disabled={!doc}
          onClick={() => {
            setAtEnd(false)
            setAutoScroll((on) => !on)
          }}
        >
          {autoScroll ? '❚❚' : '▶'}
        </button>
        {/* A slider for the coarse move, and buttons for a nudge of one: the pace of a document
            read aloud is worth setting exactly, and a slider alone cannot be walked one number
            at a time. */}
        <span className="pdf-speed">
          <span>{t('pdf.speed')}</span>
          <button
            className="pdf-tool"
            title={t('pdf.slower')}
            onClick={() =>
              setSpeed((value) => Math.max(SPEED_MIN, value - SPEED_STEP))
            }
            disabled={speed <= SPEED_MIN}
          >
            −
          </button>
          <input
            type="range"
            min={SPEED_MIN}
            max={SPEED_MAX}
            step={SPEED_STEP}
            value={speed}
            aria-label={t('pdf.speed')}
            onChange={(event) => setSpeed(Number(event.target.value))}
          />
          <button
            className="pdf-tool"
            title={t('pdf.faster')}
            onClick={() =>
              setSpeed((value) => Math.min(SPEED_MAX, value + SPEED_STEP))
            }
            disabled={speed >= SPEED_MAX}
          >
            +
          </button>
          <span className="pdf-speed-value">{speed}</span>
        </span>
        {atEnd && <span className="pdf-end">{t('pdf.end')}</span>}
      </div>
      <div
        className="pdf-scroll"
        ref={hostRef}
        onScroll={followScroll}
        onWheel={pauseForHand}
        // A single click only clears the tools; the automatic scroll keeps going. Stopping is a
        // deliberate double click, so a reader who taps the page to read does not lose their place.
        onDoubleClick={pauseForHand}
        onPointerDown={closeNow}
        onContextMenu={openMenu}
      >
        {(error || pageError) && (
          <div className="pdf-error">
            {t('pdf.error', { detail: error ?? pageError ?? '' })}
          </div>
        )}
        {!error && !doc && (
          <div className="pdf-loading">{t('app.loading')}</div>
        )}
        {doc && width > 0 && (
          <div className="pdf-pages-list" ref={pagesRef}>
            {Array.from({ length: pageCount }, (_, index) => (
              <PdfPage
                key={index}
                doc={doc}
                index={index}
                zoom={zoom}
                width={width}
                estimate={estimate}
                night={night}
                removeBg={removeBg}
                onError={(message) =>
                  setPageError((current) => current ?? message)
                }
              />
            ))}
          </div>
        )}
      </div>
      {/* The reader's right-click menu. Rendered beside the pane rather than inside it: the
          scroll container's own pointer handlers would otherwise take the press that is meant
          for a row. */}
      {menu && (
        <div
          className="ctx-menu"
          ref={menuRef}
          style={{ display: 'block', left: menuAt.left, top: menuAt.top }}
          // The window listener that closes the menu on a press outside would fire before the
          // row's own click and unmount it, so the press inside stops here.
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {menu.selection && (
            <div className="ctx-item" onClick={() => runMenu('copy')}>
              {t('editor.copy')}
            </div>
          )}
          <div className="ctx-item" onClick={() => runMenu('selectAll')}>
            {t('editor.selectAll')}
          </div>
          <div className="ws-sep" />
          <div className="ctx-item" onClick={() => runMenu('autoScroll')}>
            {t('pdf.autoScroll')}
            <span className="ctx-check">{autoScroll ? '✓' : ''}</span>
          </div>
        </div>
      )}
      {outlineOpen && outline.length > 0 && (
        <nav
          className={`pdf-outline ${outlineSide}`}
          ref={outlineRef}
          aria-label={t('pdf.outline')}
          // Order rather than two render sites: the pages keep their DOM slot, so opening or
          // closing the column never re-mounts the document.
          style={{
            order: outlineSide === 'left' ? -1 : 0,
            flexBasis: outlineWidth
          }}
        >
          {/* The divider on the edge facing the pages; drag it to change the column, or double
              click it to put the width back. */}
          <div
            className={`pdf-outline-resizer ${outlineSide}${outlineDragging ? ' active' : ''}`}
            title={t('pdf.outlineResizeHint')}
            onPointerDown={startOutlineResize}
            onDoubleClick={() => {
              setOutlineWidth(OUTLINE_DEFAULT)
              onSaveOutlineWidth(OUTLINE_DEFAULT)
            }}
          />
          <div className="pdf-outline-head">
            <span>{t('pdf.outline')}</span>
            {/* One button does both jobs: shown as collapse when everything is open, expand when
                anything is put away. The whole tree shares a single folded set, so the swap is a
                one-line decision rather than tracking a third "all / some / none" state. */}
            <button
              type="button"
              className="pdf-outline-all"
              title={
                folded.size === 0
                  ? t('pdf.outlineCollapseAll')
                  : t('pdf.outlineExpandAll')
              }
              aria-label={
                folded.size === 0
                  ? t('pdf.outlineCollapseAll')
                  : t('pdf.outlineExpandAll')
              }
              onClick={() =>
                setFolded(
                  folded.size === 0
                    ? new Set(allBranchKeys(outline))
                    : new Set()
                )
              }
            >
              {folded.size === 0 ? (
                <IconCollapseAll size={13} />
              ) : (
                <IconExpandAll size={13} />
              )}
            </button>
          </div>
          <BookmarkList
            items={outline}
            path=""
            folded={folded}
            onGo={goToBookmark}
            onFold={toggleFold}
          />
        </nav>
      )}
      {/* Folded, the bookmarks stay within reach as a rail of bars: the title is the hover
          bubble, the click is the same jump the column's rows make. */}
      {!outlineOpen && flatOutline.length > 0 && (
        <OutlineRail
          label={t('pdf.outline')}
          side={outlineSide}
          items={flatOutline.map((item, index) => ({
            key: index,
            label: item.title,
            indent: item.depth,
            onGo: () => void goToBookmark(item.dest)
          }))}
          activeKey={activeBookmark}
        />
      )}
    </div>
  )
}
