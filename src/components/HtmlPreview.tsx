import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import {
  buildPreviewSource,
  EMPTY_PREVIEW_STORE,
  scrollbarCss,
  type PreviewStore,
  type PreviewTheme
} from '../lib/htmlPreview'
import { t } from '../lib/i18n'
import { IconMoon, IconSun } from './icons'

interface Props {
  /** The buffer. The document is rendered from this, not read off disk, so unsaved edits show. */
  text: string
  /** The document's own path: what its relative URLs resolve against. */
  path: string
  /** Fraction 0..1 of the editor's scroll position, so the two panes can track. */
  scrollRatio: number
  /** Let the page scroll past its end, so the last line can sit above the bottom edge. */
  beyondEnd: boolean
  /** Which palette the pane's scrollbar is painted with, the same one the app's own bars use. */
  theme: PreviewTheme
  /** Compact density: the bar is a shade narrower, as it is in every other pane. */
  compact: boolean
  /** Whether the page is turned dark, the per-file switch from the pane's corner. */
  dark: boolean
  /** Called when the corner button is pressed: the page turns dark or back to its own colours. */
  onToggleDark: () => void
  /** Called when the page scrolls, to drive the editor instead. */
  onScrollRatio: (ratio: number) => void
}

/**
 * Every frame the document posts carries this, and the parent only trusts a message that
 * carries it back. A sandboxed frame has an opaque origin, which means `event.origin` is
 * `null` and so cannot authenticate anything — there is nothing to check it against. The
 * token stands in for that: it is minted per mount, handed to the frame in its source, and
 * never appears anywhere the page could read it out of its own DOM.
 */
type FrameMessage =
  | { t: 'wrolp:ready'; token?: string }
  | { t: 'wrolp:ratio'; ratio: number; token: string }
  | {
      t: 'wrolp:store'
      token: string
      path: string
      local: unknown
      session: unknown
      cookie: unknown
    }

/**
 * A stored value set as it arrives from the frame: string keys, string values, nothing else.
 * The message is data the preview page wrote, so its shape cannot be assumed.
 */
function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!value || typeof value !== 'object') return out
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

/** Parent to frame. Distinct names from the frame's own so neither can be confused. */
type HostMessage =
  | { t: 'wrolp:scroll'; ratio: number }
  | { t: 'wrolp:tail'; px: number }
  | { t: 'wrolp:scrollbar'; css: string }
  | { t: 'wrolp:dark'; on: boolean }

/**
 * The file's own URL, in the one form that makes relative URLs resolve.
 *
 * `convertFileSrc` cannot be used directly. It percent-encodes a whole Windows path into a
 * *single* URL segment (`C%3A%5Crepro%5Cpage.html`), and the backend decodes the entire path
 * at once (`asset.rs`: `percent_decode(path[1..])`) — so a browser sees one segment, works
 * out that the directory is `/`, and resolves `css/style.css` to `asset://localhost/css/style.css`,
 * with the folder dropped. It also encodes a second time if handed an already-encoded path,
 * which is how the separators come out as `%2F` and the directory is lost a second time.
 *
 * So its scheme and host are borrowed and the path is appended here, segmented and encoded
 * one part at a time: the directory becomes `/C:/repro/` and a relative URL lands where it
 * should, decoding back to the `C:/repro/css/style.css` the backend wants. Each segment is
 * encoded separately because a directory holding `#`, `?` or a space would otherwise be cut
 * short or rejected by the URL parser.
 */
function documentUrl(path: string): string {
  const encoded = path
    .replace(/\\/g, '/')
    .split('/')
    .map(encodeURIComponent)
    .join('/')
  // Derived from the real helper rather than hardcoded, so the scheme stays right on every
  // platform and if Tauri ever changes it.
  const probe = convertFileSrc('p')
  return probe.slice(0, probe.lastIndexOf('/') + 1) + encoded
}

/**
 * What preview pages stored, by path. Module scope rather than component state: closing the
 * preview or switching tabs unmounts the iframe, and a browser's storage is not meant to be
 * forgotten that way. Kept in memory — the app session is the unit, not a reload of the page.
 * Writing to it must not re-render and rebuild the very document that just reported.
 */
const previewStores = new Map<string, PreviewStore>()

/**
 * How long after this page reports a position of its own the echo of it is ignored. Long
 * enough to cover the report → React state → message round trip, short enough that a
 * deliberate scroll of the editor is not swallowed.
 */
const ECHO_MS = 300

/**
 * Renders an HTML file the way a browser would, next to its source.
 *
 * An iframe rather than sanitized markup injected into our own document, because the point
 * of previewing HTML is the stylesheet and the layout, and neither survives that: the
 * allow-list that keeps markdown safe strips `<style>` and inline `style` outright. The
 * frame is sandboxed without `allow-same-origin` — the page runs its own JavaScript, but in
 * an opaque origin where it cannot reach this document and cannot navigate us. The other
 * tokens only let a page behave the way it does in a browser: dialogs, popups that stay
 * sandboxed, forms, downloads, pointer lock and presentation. `allow-same-origin` stays out
 * on purpose: with `srcDoc` it would hand the page this window's own origin, and with it the
 * parent document and the Tauri bridge. What an opaque origin costs — storage, cookies,
 * history — is covered by the stand-ins in `lib/htmlPreview.ts`.
 */
export default function HtmlPreview({
  text,
  path,
  scrollRatio,
  beyondEnd,
  theme,
  compact,
  dark,
  onToggleDark,
  onScrollRatio
}: Props) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  /** Minted per mount; see `FrameMessage`. */
  const token = useMemo(
    () => Math.random().toString(36).slice(2) + Date.now().toString(36),
    []
  )
  /** Set once the frame says it is listening, so a ratio from before then is not lost. */
  const [ready, setReady] = useState(false)
  /**
   * Which document the frame is showing. Every new `srcDoc` reloads it, and the bridge in the
   * fresh page reports its position immediately — a zero that used to arrive while the reader
   * was typing and scroll the editor back to the top of the document. A ratio is only trusted
   * once the new page has said it is ready and its single opening report has been discarded.
   */
  const generation = useRef(0)
  const readyRef = useRef(false)
  const readyFor = useRef(-1)
  const skipRatios = useRef(0)
  /**
   * When this page last reported a position of its own.
   *
   * A push that follows a report is the echo of a scroll the page made itself. The report
   * travels through React and comes back as a `wrolp:scroll` message, and by the time that
   * message lands the wheel has usually moved again — writing the older position back drags
   * the page backwards a few pixels on every tick, which reads as the page shaking under the
   * hand. A time window is what covers the round trip; a one-frame flag does not, because the
   * scroll event that a programmatic write produces can be dispatched after that frame.
   */
  const lastReport = useRef(0)

  const source = useMemo(
    () =>
      buildPreviewSource(
        text,
        path,
        documentUrl(path),
        token,
        previewStores.get(path) ?? EMPTY_PREVIEW_STORE,
        // `theme` / `compact` / `dark` are read but deliberately not depended on: a recolour or
        // a turn of the page is pushed into the live frame by message below, and rebuilding the
        // document for it would throw the reader's place away. The next rebuild — the next edit
        // — reads the values current at that time, so the document and the frame never
        // disagree for long.
        scrollbarCss(theme, compact, dark),
        dark
      ),
    [text, path, token]
  )

  /**
   * The scrollbar skin the frame is showing; sent again when the theme, the density or the
   * dark conversion changes, since a turned page takes the dark tones and a track of its own.
   */
  const bar = useMemo(
    () => scrollbarCss(theme, compact, dark),
    [theme, compact, dark]
  )

  /**
   * A new `srcDoc` means a new document, and that document will announce itself and then
   * report the position it starts at. That opening report is not where the reader is, and
   * accepting it dragged the editor to the top of the file a moment after every reload —
   * which, while typing, looked like the view jumping under the caret.
   */
  useEffect(() => {
    generation.current += 1
    readyRef.current = false
    skipRatios.current = 0
    setReady(false)
  }, [source])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      // Only this frame, and only with the token it was given: an opaque origin gives us
      // nothing to check an origin against, and any document that ends up in this frame can
      // post whatever it likes.
      if (e.source !== frameRef.current?.contentWindow) return
      const data = e.data as FrameMessage | null
      if (
        !data ||
        typeof data !== 'object' ||
        (data as FrameMessage & { token?: string }).token !== token
      ) {
        return
      }
      if (data.t === 'wrolp:store') {
        // What the page wrote to its storage stand-ins, or its cookies. Kept under the path the
        // document named, so a message arriving after a tab switch cannot land on the new one.
        if (typeof data.path === 'string') {
          previewStores.set(data.path, {
            local: stringMap(data.local),
            session: stringMap(data.session),
            cookie: typeof data.cookie === 'string' ? data.cookie : ''
          })
        }
        return
      }
      if (data.t === 'wrolp:ready') {
        // The page that is now listening belongs to the document just loaded. Its one
        // opening report is dropped; a ratio after that is a scroll someone made.
        readyRef.current = true
        readyFor.current = generation.current
        skipRatios.current = 1
        setReady(true)
        return
      }
      if (data.t !== 'wrolp:ratio') return
      // A report from a document that has been replaced, or from one that never announced
      // itself, describes a page that is no longer on screen.
      if (!readyRef.current || readyFor.current !== generation.current) return
      if (skipRatios.current > 0) {
        skipRatios.current -= 1
        return
      }
      lastReport.current = performance.now()
      onScrollRatio(data.ratio)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [token, onScrollRatio])

  /** Push the editor's position into the page; the caller decides when that is right. */
  const post = useCallback(
    (message: HostMessage) =>
      frameRef.current?.contentWindow?.postMessage(message, '*'),
    []
  )

  /**
   * Keyed on `ready` as well as the ratio, so the first push happens once the frame is
   * listening. A ref would not do: it changes without re-rendering, and an effect that had
   * already run would never run again, leaving the page wherever it started.
   */
  useEffect(() => {
    if (!ready) return
    // A page that just reported its own position is already there: sending it back is what
    // makes the two panes chase each other. Only a move that came from somewhere else —
    // the editor — is worth pushing.
    if (performance.now() - lastReport.current < ECHO_MS) return
    post({ t: 'wrolp:scroll', ratio: scrollRatio })
  }, [ready, scrollRatio, post])

  /**
   * `scrollBeyondLastLine`'s other half, inside the frame. Monaco's slack is the viewport
   * height minus where its content ends, which cannot be computed for someone else's
   * document from out here — the bridge owns the measurement, and this only asks for a size.
   */
  useEffect(() => {
    if (!ready || !beyondEnd) return
    post({ t: 'wrolp:tail', px: tailHeight })
  }, [ready, beyondEnd, post])

  /**
   * The bar is recoloured in place when the theme, the density or the dark conversion changes:
   * the frame's document is not reloaded for a repaint, and a new `srcDoc` would be one.
   */
  useEffect(() => {
    if (!ready) return
    post({ t: 'wrolp:scrollbar', css: bar })
  }, [ready, bar, post])

  /**
   * Turning the page dark is one class on its root, so the frame takes it as a message: a new
   * `srcDoc` would reload the document — and lose the scroll position, and any state its own
   * script was holding — for what is a repaint.
   */
  useEffect(() => {
    if (!ready) return
    post({ t: 'wrolp:dark', on: dark })
  }, [ready, dark, post])

  return (
    <div className="html-preview">
      {/* One control in the corner, the way the reader, gallery and markdown previews keep
          theirs: the switch between the page's own colours and a page turned dark. */}
      <button
        type="button"
        className="html-dark-toggle"
        title={dark ? t('html.darkOff') : t('html.dark')}
        aria-label={dark ? t('html.darkOff') : t('html.dark')}
        aria-pressed={dark}
        onClick={onToggleDark}
      >
        {dark ? <IconSun size={15} /> : <IconMoon size={15} />}
      </button>
      <iframe
        ref={frameRef}
        sandbox="allow-scripts allow-modals allow-popups allow-forms allow-downloads allow-pointer-lock allow-presentation"
        srcDoc={source}
        title={path}
      />
    </div>
  )
}

/**
 * Slack appended to the page so its last line can sit above the bottom edge instead of
 * being glued to it. Measured rather than derived for the reason the markdown preview
 * documents at length: the space is not a constant, because it depends on what the document
 * ends with. There is no frame access here to measure it from, so this is the compromise —
 * a fixed band, which errs only for pages whose content ends flush with the viewport.
 */
const tailHeight = 80
