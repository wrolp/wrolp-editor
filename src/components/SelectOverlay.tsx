import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'

/**
 * A themed popup standing in for the native `<select>` list.
 *
 * Windows WebView2 draws an expanded `<select>` with the OS widget, so the row highlight stays
 * light grey even with `color-scheme: dark` — a white flash on a dark panel that no CSS on
 * `option` can reach. This intercepts the press that would open the native popup, prevents it,
 * and draws a themed listbox instead. The `<select>` stays in the DOM with its value, options,
 * optgroups and React `onChange`: choosing a row writes through the native value setter and
 * dispatches `change`, so every existing call site keeps working unchanged.
 *
 * Keyboard (arrows / Enter / Escape) and outside-click closing live here; `select[multiple]`,
 * `select[size>1]`, disabled selects and any select marked `data-native-select` keep the
 * browser's own behaviour.
 */

interface MenuItem {
  value: string
  label: string
  disabled: boolean
  /** `optgroup` label, or null for a top-level option. */
  group: string | null
}

interface OpenMenu {
  select: HTMLSelectElement
  items: MenuItem[]
  rect: DOMRect
}

function readItems(select: HTMLSelectElement): MenuItem[] {
  const out: MenuItem[] = []
  for (const child of Array.from(select.children)) {
    if (child instanceof HTMLOptGroupElement) {
      for (const opt of Array.from(child.children)) {
        if (opt instanceof HTMLOptionElement) {
          out.push({
            value: opt.value,
            label: opt.text,
            disabled: opt.disabled,
            group: child.label
          })
        }
      }
    } else if (child instanceof HTMLOptionElement) {
      out.push({
        value: child.value,
        label: child.text,
        disabled: child.disabled,
        group: null
      })
    }
  }
  return out
}

export function SelectOverlay() {
  const [open, setOpen] = useState<OpenMenu | null>(null)
  const [active, setActive] = useState(0)
  const menuRef = useRef<HTMLDivElement>(null)
  // Read inside document-level listeners without re-binding them every render.
  const openRef = useRef<OpenMenu | null>(null)
  openRef.current = open
  const activeRef = useRef(0)
  activeRef.current = active
  /**
   * Whether the last `active` change came from the keyboard. Hover also moves `active`, but
   * hover happens while the list is being scrolled — bringing the row into view then would
   * drag the scrollbar back to the highlight, away from the pointer.
   */
  const keyboardNav = useRef(false)

  const close = useCallback(() => setOpen(null), [])

  const openMenu = useCallback((select: HTMLSelectElement) => {
    const items = readItems(select)
    if (items.length === 0) return
    setOpen({ select, items, rect: select.getBoundingClientRect() })
    // A new list starts clean; the flag belongs to the previous one's keyboard walk.
    keyboardNav.current = false
    const selected = items.findIndex(
      (i) => i.value === select.value && !i.disabled
    )
    setActive(selected >= 0 ? selected : items.findIndex((i) => !i.disabled))
    select.focus()
  }, [])

  const choose = useCallback(
    (menu: OpenMenu, item: MenuItem) => {
      if (item.disabled) return
      const { select } = menu
      // React installs a value tracker on the element. Writing `select.value` directly updates
      // that tracker too, so the following `change` would look like a no-op to React. Go through
      // the native prototype setter instead.
      const setter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        'value'
      )?.set
      setter?.call(select, item.value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
      select.focus()
      close()
    },
    [close]
  )

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Element | null
      if (target?.closest?.('.select-menu')) return
      const select = target?.closest?.('select') as HTMLSelectElement | null
      if (
        !select ||
        e.button !== 0 ||
        select.disabled ||
        select.multiple ||
        select.size > 1 ||
        select.hasAttribute('data-native-select')
      ) {
        return
      }
      // Preventing mousedown is what stops WebView2 from opening its own popup.
      e.preventDefault()
      if (openRef.current?.select === select) {
        close()
        return
      }
      openMenu(select)
    }

    // A focused select also opens the OS popup on Enter / Space / Alt+Arrow / F4. Those must go
    // through the custom menu too, otherwise a keyboard user still lands on the light-grey
    // highlight. Plain Arrow keys stay native — they change the value without opening a popup.
    const onKeyDown = (e: KeyboardEvent) => {
      if (openRef.current) return
      const select = (e.target as Element | null)?.closest?.(
        'select'
      ) as HTMLSelectElement | null
      if (
        !select ||
        select.disabled ||
        select.multiple ||
        select.size > 1 ||
        select.hasAttribute('data-native-select')
      ) {
        return
      }
      const opens =
        e.key === 'Enter' ||
        e.key === ' ' ||
        e.key === 'F4' ||
        (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))
      if (!opens) return
      e.preventDefault()
      // This app's dialogs listen for Enter and Escape on `document`; a keystroke that only
      // meant to open the list must not also confirm or dismiss the dialog underneath.
      e.stopPropagation()
      openMenu(select)
    }

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null
      if (target?.closest?.('.select-menu') || target?.closest?.('select'))
        return
      close()
    }

    const onScroll = (e: Event) => {
      // Scrolling the menu itself (long lists, and the initial scroll-into-view of the selected
      // row) must not dismiss it; scrolling the page underneath should, since the anchor would
      // be in the wrong place afterwards.
      const target = e.target as Element | null
      if (target === menuRef.current || menuRef.current?.contains(target))
        return
      close()
    }

    const onResize = () => close()

    document.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [close, openMenu])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      // Consumed here and stopped: a dialog behind the menu must not read the same keystroke
      // as its own confirm or dismiss.
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
        return
      }
      if (e.key === 'Tab') {
        close()
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        keyboardNav.current = true
        const step = e.key === 'ArrowDown' ? 1 : -1
        setActive((cur) => {
          let next = cur
          for (let i = 0; i < open.items.length; i++) {
            next = (next + step + open.items.length) % open.items.length
            if (!open.items[next].disabled) break
          }
          return next
        })
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        e.stopPropagation()
        const item = open.items[activeRef.current]
        if (item) choose(open, item)
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, close, choose])

  // Position after measuring, so a menu near the bottom flips above the select and never runs
  // off the viewport.
  //
  // The cap is cleared before the measurement: the list's own height is what decides the side,
  // and measuring an already-capped list makes the first render choose "above" from a height
  // that the cap is about to shrink — the menu then jumps below on the next render.
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!open || !el) return
    const r = open.rect
    el.style.maxHeight = 'none'
    const natural = el.getBoundingClientRect().height
    const spaceBelow = Math.max(0, window.innerHeight - 8 - (r.bottom + 4))
    const spaceAbove = Math.max(0, r.top - 4 - 8)
    // Below is the default; the list flips only when it does not fit there and has more room
    // above. Either way the height is capped to the room on the chosen side, which is also
    // what turns a long list into a scroller instead of a menu running off the viewport.
    const below = natural <= spaceBelow || spaceBelow >= spaceAbove
    const height = Math.min(natural, below ? spaceBelow : spaceAbove)
    el.style.left = `${r.left}px`
    el.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - 4 - height)}px`
    el.style.minWidth = `${r.width}px`
    el.style.maxHeight = `${height}px`
    // Only on open: `active` also changes on hover, and re-scrolling there would drag a list
    // the user is scrolling back to the highlight.
    const selected = el.querySelector('.select-option.selected')
    selected?.scrollIntoView({ block: 'nearest' })
  }, [open])

  // Arrow keys walk the list, so the row they land on is brought into view. This is the one
  // path that may scroll: a hover moves `active` while the list is already being scrolled.
  useLayoutEffect(() => {
    if (!open || !keyboardNav.current) return
    keyboardNav.current = false
    menuRef.current
      ?.querySelector('.select-option.active')
      ?.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  if (!open) return null

  return createPortal(
    <div
      ref={menuRef}
      className="select-menu"
      role="listbox"
      aria-label={open.select.getAttribute('aria-label') ?? undefined}
      onMouseDown={(e) => e.preventDefault()}
    >
      {open.items.map((item, i) => (
        <Fragment key={`${i}:${item.value}`}>
          {item.group &&
            (i === 0 || open.items[i - 1].group !== item.group) && (
              <div className="select-group" role="presentation">
                {item.group}
              </div>
            )}
          <div
            className={
              'select-option' +
              (item.value === open.select.value ? ' selected' : '') +
              (i === active ? ' active' : '') +
              (item.disabled ? ' disabled' : '')
            }
            role="option"
            aria-selected={item.value === open.select.value}
            onMouseEnter={() => !item.disabled && setActive(i)}
            onClick={(e) => {
              e.stopPropagation()
              choose(open, item)
            }}
          >
            {item.label}
          </div>
        </Fragment>
      ))}
    </div>,
    document.body
  )
}
