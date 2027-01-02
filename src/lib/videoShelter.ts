/**
 * The registry of webview layers that have to sit above the video picture.
 *
 * mpv renders into a native child window, and Windows composites a child window above the
 * whole webview surface no matter what CSS z-index says — a menu drawn into that surface
 * simply disappears behind the picture. The player's own popups (the speed menu, the A/V
 * strip) already handle this by shrinking the surface rectangle away from them; every other
 * layer in the app reaches this module instead, and while one is open VideoPreview hides
 * the surface outright and brings it back once the layer closes.
 *
 * Layers are found by class name rather than by wiring every component: all of this app's
 * menus share `.ctx-menu` or `.folder-menu`, dialogs share `.modal-overlay`, and the strip
 * panels are `.tab-dropdown`, `.grp-panel` and `.select-menu`. A `MutationObserver` watches
 * for those nodes appearing or leaving, so a menu opened anywhere is picked up without
 * having to report itself here first. `HoverTip` stays out on purpose: a bubble follows the
 * pointer around, so counting it would black the picture out on nearly every hover, while
 * the sliver a bubble loses to the picture is barely a loss.
 */

/** The layers that hide the picture while they are open. */
const SHELTER_SELECTOR = [
  '.ctx-menu',
  '.folder-menu',
  '.ctx-flyout',
  '.select-menu',
  '.tab-dropdown',
  '.grp-panel',
  '.modal-overlay'
].join(', ')

let seenByObserver = false
let heldByCallers = 0
let active = false
const listeners = new Set<(active: boolean) => void>()

function recompute() {
  const next = seenByObserver || heldByCallers > 0
  if (next === active) return
  active = next
  for (const listener of listeners) listener(active)
}

function rescan() {
  seenByObserver = document.querySelector(SHELTER_SELECTOR) !== null
  recompute()
}

// Listening to childList only: layers come and go by mounting and unmounting, while the
// mutations playback itself causes (control-bar fades, progress writes) never touch the
// tree, so the rescan does not run on every animation frame.
new MutationObserver(rescan).observe(document.documentElement, {
  childList: true,
  subtree: true
})

/** Whether a layer that needs the picture out of the way is open right now. */
export function shelterActive(): boolean {
  return active
}

/**
 * Subscribe to the shelter state. The listener runs once with the current state, so a
 * player mounting under an already-open layer hides at once; the returned function
 * unsubscribes.
 */
export function subscribeShelter(
  listener: (active: boolean) => void
): () => void {
  listeners.add(listener)
  listener(active)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Hold the picture aside for a layer the observer cannot see — one that stays mounted and
 * toggles visibility by class, such as the toast. Every hold returns its own release, and
 * the picture comes back once the last one is gone.
 */
export function shelterHold(): () => void {
  heldByCallers += 1
  recompute()
  return () => {
    heldByCallers -= 1
    recompute()
  }
}
