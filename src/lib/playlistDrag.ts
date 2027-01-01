export interface RowDragOptions {
  index: number
  clientY: number
  getContainer: () => HTMLElement | null
  onGapChange: (gap: number) => void
  onDrop: (toIndex: number) => void
  onCancel?: () => void
}

/** Distance from the list's top/bottom edge where auto-scrolling kicks in. */
const EDGE_PX = 56
/** Scroll speed (px per animation frame) at the very edge of the list. */
const MAX_SCROLL_STEP = 16

/**
 * Drag-to-reorder gesture for playlist rows, tracked on `window` so the pointer may travel
 * outside the list's box. A `requestAnimationFrame` loop keeps auto-scrolling the list while
 * the pointer hovers near or beyond either edge — even when the pointer stops moving — and
 * recomputes the insertion gap from fresh row geometry after each scroll step.
 *
 * Returns a cancel function that tears the gesture down without dropping.
 */
export function beginRowDrag(options: RowDragOptions): () => void {
  const { index, clientY, getContainer, onGapChange, onDrop } = options
  const firstRow = getContainer()?.querySelector<HTMLElement>('.video-row-item') ?? null
  const rowHeight = firstRow?.getBoundingClientRect().height || 28
  const container = () => getContainer()
  // Count comes from the container's rendered rows so it cannot go stale mid-drag.
  const count = Math.max(container()?.querySelectorAll('.video-row-item').length ?? 1, 1)

  let pointerY = clientY
  let gap = index
  let active = true
  let frame = 0

  const computeGap = (clientY: number) => {
    const first = container()?.querySelector<HTMLElement>('.video-row-item')
    if (!first) return
    const next = Math.min(
      Math.max(Math.round((clientY - first.getBoundingClientRect().top) / rowHeight), 0),
      count
    )
    if (next !== gap) {
      gap = next
      onGapChange(gap)
    }
  }

  const tick = () => {
    if (!active) return
    const box = container()
    if (box && box.scrollHeight > box.clientHeight) {
      const rect = box.getBoundingClientRect()
      let speed = 0
      if (pointerY < rect.top + EDGE_PX)
        speed = -Math.max(1, Math.round(((rect.top + EDGE_PX - pointerY) / EDGE_PX) * MAX_SCROLL_STEP))
      else if (pointerY > rect.bottom - EDGE_PX)
        speed = Math.max(1, Math.round(((pointerY - (rect.bottom - EDGE_PX)) / EDGE_PX) * MAX_SCROLL_STEP))
      if (speed !== 0) box.scrollTop += speed
    }
    // Recompute even when the pointer did not move: rows shifted under it if we scrolled.
    computeGap(pointerY)
    frame = window.requestAnimationFrame(tick)
  }

  const cleanup = () => {
    if (!active) return
    active = false
    window.cancelAnimationFrame(frame)
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
  }

  const onMove = (move: PointerEvent) => {
    pointerY = move.clientY
  }
  const onUp = () => {
    computeGap(pointerY)
    cleanup()
    const toIndex = gap <= index ? gap : gap - 1
    if (toIndex !== index) onDrop(toIndex)
  }
  const onCancel = () => {
    cleanup()
    options.onCancel?.()
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onCancel)
  frame = window.requestAnimationFrame(tick)

  return cleanup
}
