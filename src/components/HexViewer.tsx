import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { t } from '../lib/i18n'
import { api, errorMessage } from '../lib/tauri'

/** Bytes on one line: the width every hex editor uses, because it divides a power of two. */
const ROW_BYTES = 16
/** One line's height in pixels. Fixed, so a scroll position maps to a line without measuring. */
const ROW_HEIGHT = 20
/** The unit of reading. One request covers about four thousand lines of scrolling. */
const CHUNK_BYTES = 64 * 1024
/**
 * Browsers refuse to lay out an element taller than about 33 million pixels, so a huge file's
 * lines cannot each get their own pixel of scrollbar. Past this the scrollbar maps the file
 * proportionally instead, while the lines on screen keep their real height.
 */
const MAX_SCROLL_HEIGHT = 24_000_000
/** Lines fetched beyond the visible edge, so a small scroll does not show an empty row. */
const OVERSCAN = 12

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

interface Props {
  path: string
  name: string
  /** A range that could not be read, reported once instead of per line. */
  onNotice: (message: string) => void
  /** Back to the pane that explains why the file could not be read as text. */
  onDetails?: () => void
  /** Hand the file to the OS's default application. */
  onOpenSystem: () => void
  /** Locate the file in Explorer. */
  onReveal: () => void
}

/**
 * A file's bytes, read-only.
 *
 * Nothing is loaded whole: the file is read in fixed-size ranges as the reader scrolls, and
 * only the lines on screen are ever rendered. That is what lets a multi-gigabyte image or
 * executable be opened without copying it through IPC first, and why the tab never has a text
 * buffer to save — the bytes here are for looking at, not for editing.
 */
export default function HexViewer({
  path,
  name,
  onNotice,
  onDetails,
  onOpenSystem,
  onReveal
}: Props) {
  const [size, setSize] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(480)
  const [goto, setGoto] = useState('')
  const [, setVersion] = useState(0)
  const scrollRef = useRef<HTMLDivElement>(null)
  /** Loaded ranges, keyed by chunk index. Cleared whenever the path changes. */
  const chunks = useRef(new Map<number, Uint8Array>())
  /** Chunks asked for but not answered yet, so a scroll does not ask twice. */
  const inflight = useRef(new Set<number>())
  /** A late answer from a previous file must not land in the new file's map. */
  const generation = useRef(0)

  const reload = useCallback(() => {
    generation.current += 1
    const current = generation.current
    setSize(null)
    setError(null)
    setReadError(null)
    setScrollTop(0)
    setGoto('')
    chunks.current.clear()
    inflight.current.clear()
    api.statFile(path).then(
      (stat) => {
        if (current !== generation.current) return
        // `null` is the file being gone, not a failure to look.
        if (!stat) setError(t('err.file_missing'))
        else setSize(stat.bytes)
      },
      (e) => {
        if (current === generation.current) setError(errorMessage(e))
      }
    )
  }, [path])

  useEffect(reload, [reload])
  // An answer that was already on its way out must not write into a component that is gone.
  useEffect(
    () => () => {
      generation.current += 1
    },
    []
  )

  // The window can be resized while a dump is on screen, and the number of lines to fetch
  // follows its height.
  useEffect(() => {
    const viewport = scrollRef.current
    if (!viewport) return
    const measure = () => setViewportHeight(viewport.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [size])

  const rowCount = size === null ? 0 : Math.ceil(size / ROW_BYTES)
  // Lines are addressed exactly until the scrollbar runs out of pixels, then proportionally.
  const proportional = rowCount * ROW_HEIGHT > MAX_SCROLL_HEIGHT
  const contentHeight = Math.min(rowCount * ROW_HEIGHT, MAX_SCROLL_HEIGHT)
  const firstVisible =
    rowCount === 0
      ? 0
      : Math.min(
          rowCount - 1,
          proportional
            ? Math.floor((scrollTop / MAX_SCROLL_HEIGHT) * rowCount)
            : Math.floor(scrollTop / ROW_HEIGHT)
        )
  const startRow = Math.max(0, firstVisible - OVERSCAN)
  const endRow = Math.min(
    rowCount,
    firstVisible + Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN
  )
  // With an exact scrollbar the lines sit at their own scroll offset; with a proportional one
  // they start at the top of the viewport and keep their height, which is what keeps a huge
  // file readable instead of squeezing thousands of lines into one pixel each.
  const rowsTop = proportional ? scrollTop : startRow * ROW_HEIGHT

  useEffect(() => {
    if (size === null || endRow <= startRow) return
    const current = generation.current
    const first = Math.floor((startRow * ROW_BYTES) / CHUNK_BYTES)
    const last = Math.floor((endRow * ROW_BYTES - 1) / CHUNK_BYTES)
    for (let index = first; index <= last; index += 1) {
      if (chunks.current.has(index) || inflight.current.has(index)) continue
      inflight.current.add(index)
      const begin = index * CHUNK_BYTES
      const end = Math.min(begin + CHUNK_BYTES, size)
      api
        .readFileRange(path, begin, end)
        .then((buffer) => {
          if (current !== generation.current) return
          chunks.current.set(index, new Uint8Array(buffer))
          setReadError(null)
          setVersion((value) => value + 1)
        })
        .catch((e) => {
          if (current === generation.current) setReadError(errorMessage(e))
        })
        .finally(() => {
          if (current === generation.current) inflight.current.delete(index)
        })
    }
  }, [path, size, startRow, endRow])

  const byteAt = (offset: number): number | undefined => {
    const index = Math.floor(offset / CHUNK_BYTES)
    const chunk = chunks.current.get(index)
    if (!chunk) return undefined
    return chunk[offset - index * CHUNK_BYTES]
  }

  const jump = (event: FormEvent) => {
    event.preventDefault()
    const viewport = scrollRef.current
    if (!viewport || size === null || rowCount === 0) return
    const text = goto.trim().replace(/^0x/i, '').replace(/\s+/g, '')
    if (!/^[0-9a-f]+$/i.test(text)) {
      onNotice(t('hex.badOffset'))
      return
    }
    // A value past the end is clamped rather than refused: the reader's intent is the last
    // bytes, which is still a useful place to land.
    const offset = Math.min(size - 1, Number.parseInt(text, 16))
    const row = Math.floor(offset / ROW_BYTES)
    viewport.scrollTop = proportional
      ? (row / rowCount) * MAX_SCROLL_HEIGHT
      : row * ROW_HEIGHT
    setScrollTop(viewport.scrollTop)
    setGoto('')
  }

  const offsetWidth = Math.max(
    8,
    size === null ? 8 : (size - 1).toString(16).length
  )
  const rows = []
  for (let row = startRow; row < endRow; row += 1) {
    const base = row * ROW_BYTES
    const count = Math.min(ROW_BYTES, (size ?? 0) - base)
    const hex: string[] = []
    let ascii = ''
    for (let index = 0; index < ROW_BYTES; index += 1) {
      if (index >= count) {
        hex.push('  ')
        ascii += ' '
        continue
      }
      const byte = byteAt(base + index)
      if (byte === undefined) {
        hex.push('--')
        ascii += ' '
        continue
      }
      hex.push(byte.toString(16).padStart(2, '0').toUpperCase())
      ascii += byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.'
    }
    rows.push(
      <div className="hex-row" key={row}>
        <span className="hex-offset">
          {base.toString(16).padStart(offsetWidth, '0').toUpperCase()}
        </span>
        <span className="hex-bytes">
          {hex.slice(0, 8).join(' ')}
          {'  '}
          {hex.slice(8).join(' ')}
        </span>
        <span className="hex-ascii">{ascii}</span>
      </div>
    )
  }

  return (
    <div className="hex-pane">
      <div className="hex-bar">
        <span className="hex-name" title={path}>
          {name}
        </span>
        <span className="hex-size">
          {size === null ? '' : formatBytes(size)}
        </span>
        {size !== null && size > 0 && (
          <form className="hex-goto" onSubmit={jump}>
            <input
              value={goto}
              onChange={(e) => setGoto(e.target.value)}
              placeholder={t('hex.gotoPlaceholder')}
              aria-label={t('hex.goto')}
              spellCheck={false}
            />
            <button className="btn small" type="submit">
              {t('hex.jump')}
            </button>
          </form>
        )}
        <span className="hex-bar-spacer" />
        {onDetails && (
          <button className="btn small" onClick={onDetails}>
            {t('hex.details')}
          </button>
        )}
        <button className="btn small" onClick={onOpenSystem}>
          {t('unopenable.open')}
        </button>
        <button className="btn small" onClick={onReveal}>
          {t('unopenable.reveal')}
        </button>
      </div>
      {error ? (
        <div className="hex-state">{error}</div>
      ) : size === null ? (
        <div className="hex-state">{t('hex.reading')}</div>
      ) : size === 0 ? (
        <div className="hex-state">{t('hex.empty')}</div>
      ) : (
        <div
          className="hex-viewport"
          ref={scrollRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          <div className="hex-spacer" style={{ height: contentHeight }} />
          <div
            className="hex-rows"
            style={{ transform: `translateY(${rowsTop}px)` }}
          >
            {rows}
          </div>
        </div>
      )}
      {readError && (
        <div className="hex-read-error">
          {t('hex.readError', { detail: readError })}
        </div>
      )}
    </div>
  )
}
