import { useEffect, useRef, type CSSProperties } from 'react'

/** One heading on the folded outline rail. */
export interface OutlineRailItem {
  /** Stable identity, compared with `activeKey` to pick the highlighted bar. */
  key: string | number
  /** The heading's own text: the hover bubble, and the button's name for a screen reader. */
  label: string
  /** How far down the document's hierarchy the heading sits; deeper bars are shorter. */
  indent: number
  onGo: () => void
}

/**
 * An outline while its column is folded: one short bar per heading rather than the full list.
 *
 * The bar's length steps down with the heading's depth, so the shape of the document stays
 * readable without spending the pane's width on titles. A bar shows its heading's name as a
 * hover bubble (`data-tip`, drawn by `GlobalTip` like every other hint) and takes the reader to
 * it when clicked — the same jump the open column offers.
 *
 * Shared by the markdown preview, the PDF bookmarks and the Word contents column, so the three
 * readers fold their outlines the same way.
 */
export default function OutlineRail({
  label,
  side,
  items,
  activeKey
}: {
  /** Names the rail for a screen reader, in the reader's own words ("Contents", "Outline"). */
  label: string
  /** The edge the folded column opened from: bars sit flush against it. */
  side: 'left' | 'right'
  items: OutlineRailItem[]
  /** Key of the section being read, or null while nothing is picked out. */
  activeKey: string | number | null
}) {
  const ref = useRef<HTMLElement>(null)

  /**
   * Keep the highlighted bar inside the rail's own viewport. A long document makes a rail taller
   * than the pane, and without this the highlight exists but scrolls out of sight.
   *
   * Only nudged when the bar is actually outside — scrolling on every change would fight a
   * reader who is browsing the rail by hand.
   */
  useEffect(() => {
    const nav = ref.current
    if (!nav) return
    const row = nav.querySelector<HTMLElement>('button.active')
    if (!row) return
    const box = nav.getBoundingClientRect()
    const item = row.getBoundingClientRect()
    const margin = 6
    if (item.top < box.top + margin)
      nav.scrollTop -= box.top + margin - item.top
    else if (item.bottom > box.bottom - margin)
      nav.scrollTop += item.bottom - (box.bottom - margin)
  }, [activeKey])

  return (
    <nav className={`outline-rail ${side}`} aria-label={label} ref={ref}>
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          className={item.key === activeKey ? 'active' : undefined}
          aria-current={item.key === activeKey ? 'location' : undefined}
          aria-label={item.label}
          data-tip={item.label}
          style={{ '--toc-indent': item.indent } as CSSProperties}
          onClick={item.onGo}
        >
          <span className="outline-rail-bar" />
        </button>
      ))}
    </nav>
  )
}
