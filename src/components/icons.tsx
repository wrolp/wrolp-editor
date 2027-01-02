import type { ReactNode } from 'react'

interface IconProps {
  size?: number
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const
})

export function IconSidebar({
  size = 18,
  side = 'left'
}: IconProps & { side?: 'left' | 'right' }) {
  const divider = side === 'right' ? 15 : 9
  return (
    <svg {...base(size)}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1={divider} y1="3" x2={divider} y2="21" />
    </svg>
  )
}

export function IconChevron({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  )
}

export function IconOpenFolder({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)} strokeLinecap="butt">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
    </svg>
  )
}

/** Handing a file to another program: the window it leaves by, arrow and all. */
export function IconExternal({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M13 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" />
      <polyline points="14 4 20 4 20 10" />
      <line x1="20" y1="4" x2="12" y2="12" />
    </svg>
  )
}

/**
 * Pointing at where a file lives: its folder, with the arrow that walks to it. Not the plain
 * folder of "open a folder" — this action never changes which folder the tree shows, it only
 * asks Windows to open the one that already holds the file.
 */
export function IconReveal({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M3 13V6.5A1.5 1.5 0 0 1 4.5 5h4L10 6.75h4.5A1.5 1.5 0 0 1 16 8.25V13A1.5 1.5 0 0 1 14.5 14.5h-10A1.5 1.5 0 0 1 3 13z" />
      <line x1="14" y1="18.5" x2="21" y2="18.5" />
      <polyline points="18 15.5 21 18.5 18 21.5" />
    </svg>
  )
}

export function IconSettings({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

/**
 * Explorer tree toggle. Points right while a folder is collapsed and is turned a
 * quarter turn clockwise (see `.tree-row.folder:not(.collapsed) .chev`) once expanded.
 */
export function IconTreeChevron({ size = 12 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2.4}>
      <polyline points="9 5 16 12 9 19" />
    </svg>
  )
}

/** A comparison tab: two documents, side by side. */
export function IconCompare({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="3" y="4" width="8" height="16" rx="1.6" />
      <rect x="13" y="4" width="8" height="16" rx="1.6" />
    </svg>
  )
}

/** A commit: a dot on a history line. */
export function IconCommit({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="12" y1="3" x2="12" y2="8" />
      <circle cx="12" cy="12" r="3" />
      <line x1="12" y1="16" x2="12" y2="21" />
    </svg>
  )
}

/**
 * A file's versions: the points one save left behind on a rail, newest at the top. Deliberately
 * not a clock — that shape already means "recently opened" in the sidebar next to it.
 */
export function IconVersions({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="6" y1="5" x2="6" y2="20" />
      <circle cx="6" cy="6" r="1.9" />
      <circle cx="6" cy="13" r="1.9" />
      <line x1="10" y1="6" x2="19" y2="6" />
      <line x1="10" y1="13" x2="17" y2="13" />
      <line x1="10" y1="19.5" x2="19" y2="19.5" />
    </svg>
  )
}

/**
 * Recording on: the dot a recorder shows while it is running. Creating one version is the rail
 * of `IconVersions`; this is the switch that keeps recording every save, so the two rows in the
 * tab menu no longer draw the same glyph for different promises.
 */
export function IconRecord({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none" />
    </svg>
  )
}

/**
 * Show only the changes: two runs collapsing towards the middle line, which is what the control
 * does to a diff — the untouched stretches between the changed ones fold away.
 */
export function IconFold({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="4" y1="12" x2="20" y2="12" />
      <polyline points="8 8 12 4 16 8" />
      <polyline points="8 16 12 20 16 16" />
    </svg>
  )
}

/**
 * A line that continues on the next one instead of running off the edge: the top line turns back
 * at the right and comes down, arrow and all, onto the line below.
 */
export function IconWordWrap({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M3 6h14a3 3 0 0 1 0 6H6" />
      <polyline points="9 9 6 12 9 15" />
      <line x1="3" y1="18" x2="13" y2="18" />
    </svg>
  )
}

/** Git's view of a path, for the local-only state that lives outside the repository's history. */
export function IconEye({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.6" />
    </svg>
  )
}

/** Hidden from git's view: the same eye, struck through. */
export function IconEyeOff({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.6" />
      <line x1="4" y1="20" x2="20" y2="4" />
    </svg>
  )
}

/**
 * Assume unchanged: the flake that freezes a file's state. The eye is already taken by ignore,
 * and the two are different promises — one keeps an untracked path out of git, the other tells
 * git to stop checking a tracked one.
 */
export function IconFreeze({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="12" y1="3" x2="12" y2="21" />
      <line x1="4.2" y1="7.5" x2="19.8" y2="16.5" />
      <line x1="4.2" y1="16.5" x2="19.8" y2="7.5" />
      <path d="M9.4 4.2L12 6.3l2.6-2.1" />
      <path d="M9.4 19.8L12 17.7l2.6 2.1" />
    </svg>
  )
}

/** Stop assuming unchanged: the flake thawed back into a sun, so git watches the file again. */
export function IconThaw({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="12" cy="12" r="3.4" />
      <line x1="12" y1="3" x2="12" y2="5.2" />
      <line x1="12" y1="18.8" x2="12" y2="21" />
      <line x1="3" y1="12" x2="5.2" y2="12" />
      <line x1="18.8" y1="12" x2="21" y2="12" />
      <line x1="5.6" y1="5.6" x2="7.2" y2="7.2" />
      <line x1="16.8" y1="16.8" x2="18.4" y2="18.4" />
      <line x1="5.6" y1="18.4" x2="7.2" y2="16.8" />
      <line x1="16.8" y1="7.2" x2="18.4" y2="5.6" />
    </svg>
  )
}

/** Local-only state: the machine the repository sits on, rather than the remote it talks to. */
export function IconLocal({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="3" y="4.5" width="18" height="12" rx="2" />
      <line x1="9" y1="20.5" x2="15" y2="20.5" />
      <line x1="12" y1="16.5" x2="12" y2="20.5" />
    </svg>
  )
}

/** Swap the two sides of a comparison: one line each way, arrowheads at opposite ends. */
export function IconSwap({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="4" y1="8" x2="18" y2="8" />
      <polyline points="15 5 18 8 15 11" />
      <line x1="20" y1="16" x2="6" y2="16" />
      <polyline points="9 13 6 16 9 19" />
    </svg>
  )
}

/**
 * Put a version back: an arrow turning back towards where the text came from. Not `IconReload` —
 * that one means "read this file again from the disk", which is a different direction of travel
 * and already sits in the tab's menu.
 */
export function IconRevert({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <polyline points="8 6 3 11 8 16" />
      <path d="M3 11h11a5 5 0 0 1 0 10h-4" />
    </svg>
  )
}

/** Window controls, drawn at 16px inside a 46×40 button: anything smaller reads as a
    smudge next to the 13px labels elsewhere in the bar. The stroke is deliberately heavy
    — at this size a hairline reads as a rendering glitch rather than a shape. */
export function IconMinimize({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2.4}>
      <line x1="4" y1="19" x2="20" y2="19" />
    </svg>
  )
}

export function IconMaximize({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2.4}>
      <rect x="5" y="5" width="14" height="14" rx="1.5" />
    </svg>
  )
}

/** Restore: the maximized box behind, the restored one in front of it. */
export function IconRestore({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2.4}>
      <path d="M5 15V5h10" />
      <rect x="9" y="9" width="10" height="10" rx="1.5" />
    </svg>
  )
}

export function IconClose({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2.4}>
      <line x1="6" y1="6" x2="18" y2="18" />
      <line x1="18" y1="6" x2="6" y2="18" />
    </svg>
  )
}

/** Play: the filled triangle the video controls use for resuming. */
export function IconPlay({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={0}>
      <path d="M7 4.5v15l12-7.5L7 4.5z" fill="currentColor" />
    </svg>
  )
}

/** Pause: two solid bars, the shape that means the playback is holding its place. */
export function IconPause({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={0}>
      <rect x="6" y="4.5" width="4" height="15" rx="1" fill="currentColor" />
      <rect x="14" y="4.5" width="4" height="15" rx="1" fill="currentColor" />
    </svg>
  )
}

/** Volume: the speaker with its waves, for the sound that is playing. */
export function IconVolume({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 9.5h3l4.5-3.5v12L7 14.5H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z" />
      <path d="M15 9.2a4 4 0 0 1 0 5.6" />
      <path d="M17.8 6.5a8.2 8.2 0 0 1 0 11" />
    </svg>
  )
}

/** Muted: the same speaker with the sound crossed out. */
export function IconMute({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 9.5h3l4.5-3.5v12L7 14.5H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z" />
      <line x1="15.5" y1="9.5" x2="20.5" y2="14.5" />
      <line x1="20.5" y1="9.5" x2="15.5" y2="14.5" />
    </svg>
  )
}

/** Fullscreen: four corners opening outwards towards the edges of the screen. */
export function IconFullscreen({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <path d="M4 9V4h5" />
      <path d="M15 4h5v5" />
      <path d="M20 15v5h-5" />
      <path d="M9 20H4v-5" />
    </svg>
  )
}

/** Exit fullscreen: the same corners folding back in. */
export function IconExitFullscreen({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <path d="M9 4v5H4" />
      <path d="M20 9h-5V4" />
      <path d="M15 20v-5h5" />
      <path d="M4 15h5v5" />
    </svg>
  )
}

/** Previous video: a bar and a triangle pointing back, the mark players use for stepping back. */
export function IconPrev({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={0}>
      <rect x="5" y="5.5" width="2.4" height="13" rx="1.1" fill="currentColor" />
      <path d="M19 5.5v13l-9.6-6.5L19 5.5z" fill="currentColor" />
    </svg>
  )
}

/** Next video: the same mark facing the other way. */
export function IconNext({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={0}>
      <rect x="16.6" y="5.5" width="2.4" height="13" rx="1.1" fill="currentColor" />
      <path d="M5 5.5v13l9.6-6.5L5 5.5z" fill="currentColor" />
    </svg>
  )
}

/** Loop: two arrows chasing each other round, the mark that means "again from the start". */
export function IconLoop({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <path d="M4 12a8 8 0 0 1 13.7-5.7L20 8.5" />
      <path d="M20 4v4.5h-4.5" />
      <path d="M20 12a8 8 0 0 1-13.7 5.7L4 15.5" />
      <path d="M4 20v-4.5h4.5" />
    </svg>
  )
}

/**
 * A phone with a play mark: play this video on an Android device over USB or the local network.
 *
 * The phone sits in the same optical box as its neighbours in the control bar (3.4..20.6,
 * not the full 2.5..21.5 a taller handset would take) and stays wide enough — 12.8 of 24 —
 * that it does not read as a slim bar beside the equally sturdy icons around it. The play
 * mark is filled like the player's own transport glyphs: a stroked triangle inside a 7px-wide
 * outline closed up into a hollow smudge at this size.
 */
export function IconPhonePlay({ size = 15 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="5.6" y="3.4" width="12.8" height="17.2" rx="2.9" />
      <path d="M9.9 8.6l6.3 3.4-6.3 3.4z" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** Detach: a pane leaving for a window of its own. */
export function IconDetach({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M14 4h6v6" />
      <line x1="20" y1="4" x2="12" y2="12" />
      <path d="M18 13.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5.5" />
    </svg>
  )
}

export function IconGoUp({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <line x1="12" y1="20" x2="12" y2="5" />
      <polyline points="6 11 12 5 18 11" />
    </svg>
  )
}

/** Save: a floppy, the shape that has meant "write this to disk" for longer than any other. */
export function IconSave({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
      <path d="M7 3v4a1 1 0 0 0 1 1h7" />
    </svg>
  )
}

/** The printer: what "export as PDF" hands the document to. */
export function IconPrint({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M7 9V4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v5" />
      <path d="M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2" />
      <rect x="7" y="14" width="10" height="7" rx="1" />
    </svg>
  )
}

/**
 * A copy leaving for somewhere else: the arrow lifting out of the tray. That is the direction
 * both export rows read — a file written out, or an entry taken out of an archive.
 */
export function IconExport({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
      <line x1="12" y1="15" x2="12" y2="3" />
      <polyline points="7 8 12 3 17 8" />
    </svg>
  )
}

/** Sort: shrinking lines with a down arrow, the shape every file list uses for its order. */
export function IconSort({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <line x1="3" y1="7" x2="13" y2="7" />
      <line x1="3" y1="12" x2="10" y2="12" />
      <line x1="3" y1="17" x2="7" y2="17" />
      <line x1="17" y1="6" x2="17" y2="18" />
      <polyline points="14 15 17 18 20 15" />
    </svg>
  )
}

/** Counts: a hash, the sign for a number, for the Explorer's file and folder counts switch. */
export function IconCounts({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <line x1="10" y1="3" x2="8" y2="21" />
      <line x1="16" y1="3" x2="14" y2="21" />
      <line x1="4" y1="9" x2="20" y2="9" />
      <line x1="3" y1="15" x2="19" y2="15" />
    </svg>
  )
}

export function IconFolder({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4L10 6.75h9.5A1.5 1.5 0 0 1 21 8.25V17.5A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11z" />
    </svg>
  )
}

export function IconFile({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
      <path d="M14 3v5h5" />
    </svg>
  )
}

/** Editor only: lines of text, no preview pane. */
export function IconModeText({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M4 6h16M4 11h16M4 16h10" />
    </svg>
  )
}

/** Editor and preview side by side. */
export function IconModeSplit({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="12" y1="4" x2="12" y2="20" />
    </svg>
  )
}

/** Preview only: a rendered page. */
export function IconModePreview({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M8 8h8M8 12h8M8 16h5" />
    </svg>
  )
}

/** Edit in place: a rendered page with a caret in it. */
export function IconModeWysiwyg({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M8 8h8M8 12h5" />
      <path d="M8 17h3" />
      <line x1="14" y1="16" x2="14" y2="20" />
    </svg>
  )
}

/** Bytes: a grid of cells, the shape a hex dump is recognised by. */
export function IconHex({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M6.5 9h1.5M10.5 9h1.5M14.5 9h1.5M6.5 12.5h1.5M10.5 12.5h1.5M14.5 12.5h1.5M6.5 16h1.5M10.5 16h1.5M14.5 16h1.5" />
    </svg>
  )
}

/** A table: what a CSV is read as. */
export function IconTable({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18M9 10v10M15 10v10" />
    </svg>
  )
}

/** A picture: a frame with a sun and a horizon, the shape a gallery is recognised by. */
export function IconImage({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.4" />
      <path d="M21 15.5 15.5 10 5 20" />
    </svg>
  )
}

/** A new file: the document, with a plus where its contents would go. */
export function IconFilePlus({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
      <path d="M14 3v5h5" />
      <path d="M12 11v6M9 14h6" />
    </svg>
  )
}

/** A new encrypted file: the document of a new file, with the padlock that says what is in it. */
export function IconFileLock({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
      <path d="M14 3v5h5" />
      <path d="M10.6 15v-1.2a1.4 1.4 0 0 1 2.8 0V15" />
      <rect x="9.1" y="15" width="5.8" height="4.2" rx="1" />
    </svg>
  )
}

/** A rule written into `.gitignore`: the file it goes in, struck through like the entry it hides. */
export function IconGitignore({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
      <path d="M14 3v5h5" />
      <line x1="8" y1="18" x2="16" y2="10" />
    </svg>
  )
}

/** A new folder: the folder, with the plus that says it does not exist yet. */
export function IconFolderPlus({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4L10 6.75h9.5A1.5 1.5 0 0 1 21 8.25V17.5A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11z" />
      <path d="M12 10v6M9 13h6" />
    </svg>
  )
}

/** Copy: the sheet behind is what is taken, the one in front is what is made. */
export function IconCopy({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M15 5.5A1.5 1.5 0 0 0 13.5 4h-9A1.5 1.5 0 0 0 3 5.5v9A1.5 1.5 0 0 0 4.5 16" />
    </svg>
  )
}

/**
 * Copying the four text variants starts from the same two sheets; the mark inside the front
 * one says which text lands on the clipboard, so the rows read apart at a glance.
 */
function copySheets(children: ReactNode, size: number) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M15 5.5A1.5 1.5 0 0 0 13.5 4h-9A1.5 1.5 0 0 0 3 5.5v9A1.5 1.5 0 0 0 4.5 16" />
      {children}
    </svg>
  )
}

/** Copy name: the written line on the front sheet. */
export function IconCopyName({ size = 14 }: IconProps) {
  return copySheets(
    <path d="M12 15h6" />,
    size
  )
}

/** Copy path: the slash of a path written on the front sheet. */
export function IconCopyPath({ size = 14 }: IconProps) {
  return copySheets(
    <path d="M17.4 12.2l-4.8 5.6" />,
    size
  )
}

/** Copy relative path: the leading `./` of a path written on the front sheet. */
export function IconCopyRelative({ size = 14 }: IconProps) {
  return copySheets(
    <>
      <circle cx="11.7" cy="17.5" r="1" fill="currentColor" stroke="none" />
      <path d="M17.6 12.2l-4.2 5" />
    </>,
    size
  )
}

/** Copy parent folder path: the arrow going up, out of the front sheet. */
export function IconCopyParent({ size = 14 }: IconProps) {
  return copySheets(
    <>
      <path d="M15 18.2v-6" />
      <polyline points="12.3 14.9 15 12.2 17.7 14.9" />
    </>,
    size
  )
}

/** Cut: the scissors that take the entry out of where it was. */
export function IconCut({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="6" cy="18" r="2.5" />
      <path d="M8.1 7.7L20 18M8.1 16.3L20 6" />
    </svg>
  )
}

/** Paste: the clipboard the copy is waiting on. */
export function IconPaste({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="4" y="4" width="16" height="17" rx="2" />
      <path d="M9 4V3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1" />
      <path d="M8 10h8M8 14h5" />
    </svg>
  )
}

/** Rename: a pencil, because the name is what is being written over. */
export function IconPencil({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 20h4L19 9l-4-4L4 16v4z" />
      <path d="M14.5 5.5l4 4" />
    </svg>
  )
}

/**
 * Renaming a whole list: the lines of names, with the pencil that rewrites all of them. The
 * single-entry rename keeps the plain pencil; this one says the pattern reaches every row.
 */
export function IconBatchRename({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.6}>
      <line x1="3" y1="6" x2="9" y2="6" />
      <line x1="3" y1="11" x2="7" y2="11" />
      <line x1="3" y1="16" x2="9" y2="16" />
      <path d="M12.5 19.5l.7-2.9 5.6-5.6a1.4 1.4 0 0 1 2 2l-5.6 5.6-2.7.9z" />
    </svg>
  )
}

export function IconTrash({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 7h16" />
      <path d="M9 7V4h6v3" />
      <path d="M6.5 7l1 13a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1l1-13" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  )
}

/** Make this folder the one the Explorer shows: the rings a scope draws. */
export function IconTarget({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

/** The sheet of facts about a file: the circled i a menu uses for "what is this". */
export function IconInfo({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="12" cy="12" r="8.5" />
      <line x1="12" y1="11" x2="12" y2="16.5" />
      <circle cx="12" cy="7.9" r="0.95" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** Reload from disk: the same turn the refresh button makes, with a head on it. */
export function IconReload({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <path d="M20 12a8 8 0 1 1-2.6-5.9" />
      <polyline points="20 4 20 9 15 9" />
    </svg>
  )
}

/** Hand a tab to another group: an arrow leaving one place for another. */
export function IconMoveTo({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <path d="M4 12h15" />
      <polyline points="13 6 19 12 13 18" />
    </svg>
  )
}

/** The minimap: a shrunken copy of the document down one side of the editor. */
export function IconMinimap({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="3" y="4" width="11" height="16" rx="1.6" />
      <path d="M17 8h4M17 12h4M17 16h4" />
    </svg>
  )
}

/**
 * Visible whitespace: the three marks an editor draws where the spaces are. The line beneath
 * them is the text they sit between, which is what keeps them from reading as an ellipsis.
 */
export function IconWhitespace({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="6.5" cy="10" r="1.3" />
      <circle cx="12" cy="10" r="1.3" />
      <circle cx="17.5" cy="10" r="1.3" />
      <line x1="4" y1="16.5" x2="20" y2="16.5" />
    </svg>
  )
}

/** Indentation width: a distance marked out between two ends. */
export function IconIndentWidth({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="4" y1="6" x2="4" y2="18" />
      <line x1="20" y1="6" x2="20" y2="18" />
      <line x1="5.5" y1="12" x2="18.5" y2="12" />
    </svg>
  )
}

/** A tab stop: the arrow that runs up against a fixed column. */
export function IconTabStop({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="19" y1="5" x2="19" y2="19" />
      <line x1="4" y1="12" x2="15.5" y2="12" />
      <polyline points="12.5 8.5 16 12 12.5 15.5" />
    </svg>
  )
}

/** Sticky scroll: the enclosing scope held at the top while the text runs on underneath. */
export function IconStickyScroll({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="4" y="3.5" width="16" height="17" rx="2" />
      <line x1="4" y1="9" x2="20" y2="9" />
      <line x1="8" y1="14" x2="16" y2="14" />
      <line x1="8" y1="17.5" x2="14" y2="17.5" />
    </svg>
  )
}

/** Detection: the magnifier that reads the file rather than a setting. */
export function IconDetect({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="10.5" cy="10.5" r="6" />
      <line x1="15" y1="15" x2="20" y2="20" />
    </svg>
  )
}

/** A line ending: the return a paragraph makes at the end of its last line. */
export function IconLineEnding({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M20 5v6a4 4 0 0 1-4 4H6" />
      <polyline points="9 11.5 5.5 15 9 18.5" />
    </svg>
  )
}

/**
 * A file under encryption.
 *
 * `locked` closes the shackle: the same shape says "this document is encrypted" and "this
 * document is encrypted *and* nobody here can read it yet", which is one distinction worth
 * carrying in the one glyph that has room for it in a tab.
 */
export function IconBranch({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <circle cx="6" cy="5" r="2.2" />
      <circle cx="6" cy="19" r="2.2" />
      <circle cx="18" cy="9" r="2.2" />
      <path d="M6 7.2v9.6" />
      <path d="M18 11.2c0 3.4-3.6 4.4-7 4.9" />
    </svg>
  )
}

export function IconMerge({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="12" r="2" />
      <path d="M6 7v10" />
      <path d="M8 5h2a4 4 0 0 1 4 4v1" />
      <path d="M8 19h2a4 4 0 0 0 4-4v-1" />
    </svg>
  )
}

export function IconStage({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  )
}

export function IconUnstage({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2}>
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  )
}

export function IconCheck({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2.2}>
      <polyline points="5 12.5 9.5 17 19 7" />
    </svg>
  )
}

export function IconPlus({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={2}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  )
}

export function IconSearch({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.9}>
      <circle cx="11" cy="11" r="6.3" />
      <line x1="15.7" y1="15.7" x2="20.2" y2="20.2" />
    </svg>
  )
}

/** The pill a sticky window folds down to. */
export function IconCapsule({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <rect x="3.5" y="9" width="17" height="7" rx="3.5" />
      <line x1="9" y1="12.5" x2="15" y2="12.5" />
    </svg>
  )
}

/** A pushpin: the window is pinned above the others, not a bookmark in a list. */
export function IconPushpin({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="8.5" y1="4" x2="15.5" y2="4" />
      <path d="M10 4l-.6 5.4L6.5 12h11l-2.9-2.6L14 4" />
      <line x1="12" y1="12" x2="12" y2="19.5" />
    </svg>
  )
}

/**
 * Fetch: ask the remote for its refs and bring them down into this repository.
 *
 * The cloud is the remote; the arrow under it is the direction of travel. Neither neighbour's
 * shape is borrowed — `IconReload` owns the circular arrow (two of those side by side read as
 * the same button) and `IconPull` already draws a downward arrow onto a line. Kept to two bumps
 * and a flat base so the cloud still reads at 13px, where a wider one turns into a smudge.
 */
export function IconFetch({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      {/* Drawn with cubics rather than arcs so the silhouette stays inside 5..19 × 3.9..10.6
          instead of bulging up to y≈0.6 — an arc through the same endpoints is taller than it
          looks, and the icon then sat high in the row. */}
      <path d="M7.4 10.6C5.8 10.6 4.8 9.3 5.3 7.8C5.8 6.3 7.4 5.7 8.6 6.3C9 4.6 10.5 3.6 12.3 3.9C14.1 4.2 15.4 5.4 15.8 7C17.4 6.6 18.8 7.6 19 9.1C19.1 10.1 18.5 10.6 17.6 10.6Z" />
      {/* The arrow reaches 19.8 of 24, the same floor Pull and Push use: a short stub left the
          icon reading as a cloud with a smudge under it. */}
      <path d="M12 11.4v8.4" />
      <polyline points="9 16.8 12 19.8 15 16.8" />
    </svg>
  )
}

/**
 * A remote: the same cloud the fetch arrow sits under, with a plug instead of an arrow — it names
 * the address, not a direction of travel.
 */
export function IconRemote({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M7.4 10.6C5.8 10.6 4.8 9.3 5.3 7.8C5.8 6.3 7.4 5.7 8.6 6.3C9 4.6 10.5 3.6 12.3 3.9C14.1 4.2 15.4 5.4 15.8 7C17.4 6.6 18.8 7.6 19 9.1C19.1 10.1 18.5 10.6 17.6 10.6Z" />
      <path d="M12 11.6v3.2" />
      <path d="M9.8 16h4.4" />
      <path d="M10.8 19h2.4" />
    </svg>
  )
}

export function IconPull({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <line x1="12" y1="4" x2="12" y2="15" />
      <polyline points="7.5 10.5 12 15 16.5 10.5" />
      <line x1="5" y1="20" x2="19" y2="20" />
    </svg>
  )
}

export function IconPush({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <line x1="12" y1="20" x2="12" y2="9" />
      <polyline points="7.5 13.5 12 9 16.5 13.5" />
      <line x1="5" y1="4" x2="19" y2="4" />
    </svg>
  )
}

export function IconStop({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
    </svg>
  )
}

export function IconLock({
  size = 14,
  locked = true
}: IconProps & { locked?: boolean }) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
      {locked ? (
        <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
      ) : (
        <path d="M8 10.5V7.5a4 4 0 0 1 7.5-1.9" />
      )}
    </svg>
  )
}

/**
 * The controls a viewer keeps behind its corner tab: two tracks, each with a knob.
 *
 * Drawn rather than typed as `≡`, which reads as a list and, being a font glyph, sits at a
 * different weight in every pane. What the tab opens is a row of sliders, a zoom box and a paper
 * colour — controls, not contents.
 */
export function IconSliders({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="4" y1="7" x2="6.6" y2="7" />
      <line x1="11.4" y1="7" x2="20" y2="7" />
      <circle cx="9" cy="7" r="2.4" />
      <line x1="4" y1="17" x2="12.6" y2="17" />
      <line x1="17.4" y1="17" x2="20" y2="17" />
      <circle cx="15" cy="17" r="2.4" />
    </svg>
  )
}

/**
 * A document's outline: three entries, the last two indented under the first.
 *
 * The reader's bookmarks and the preview's contents are the same question asked of two kinds of
 * file, so they share one glyph; the indent is what distinguishes a tree of headings from the
 * flat three lines `≡` drew.
 */
export function IconOutline({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="4" y1="6" x2="20" y2="6" />
      <line x1="9" y1="12" x2="20" y2="12" />
      <line x1="9" y1="18" x2="20" y2="18" />
    </svg>
  )
}

/** A flat list: three lines of equal length, the opposite of the indented outline. */
export function IconList({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="4" y1="7" x2="20" y2="7" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <line x1="4" y1="17" x2="20" y2="17" />
    </svg>
  )
}

/** The pennant a PDF viewer puts beside every entry of its outline. */
export function IconBookmark({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M7 4h10v17l-5-4-5 4V4z" />
    </svg>
  )
}

/** Spread every branch open: two downward chevrons, the "expand all" glyph. */
export function IconExpandAll({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <polyline points="6 8 12 13 18 8" />
      <polyline points="6 14 12 19 18 14" />
    </svg>
  )
}

/** Pull every branch in: the same glyph turned over, the "collapse all" glyph. */
export function IconCollapseAll({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.8}>
      <polyline points="6 11 12 6 18 11" />
      <polyline points="6 17 12 12 18 17" />
    </svg>
  )
}

/**
 * The icon a tab shows once its panel is open: the direction the panel folds away to.
 *
 * Up for a row that slides off the top edge, and the same chevron turned a quarter for a column
 * on a side. A bare `×` would say only "close", which is the tooltip's job anyway; the arrow says
 * which edge the panel came from and where it goes back to.
 */
export function IconCollapse({
  size = 14,
  edge = 'top'
}: IconProps & { edge?: 'top' | 'left' | 'right' }) {
  const turn = edge === 'top' ? 0 : edge === 'right' ? 90 : -90
  return (
    <svg {...base(size)} strokeWidth={2}>
      {/* Turned about the icon's own centre, or the chevron would swing out of its box. */}
      <g transform={turn ? `rotate(${turn} 12 12)` : undefined}>
        <polyline points="6 15 12 9 18 15" />
      </g>
    </svg>
  )
}

/** Select all: the marquee around the whole sheet, the mark a "take everything" action uses. */
export function IconSelectAll({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect x="4" y="4" width="16" height="16" rx="2" strokeDasharray="3 2.4" />
      <rect
        x="8.5"
        y="8.5"
        width="7"
        height="7"
        rx="1"
        fill="currentColor"
        stroke="none"
      />
    </svg>
  )
}

/** Asking about the selection: a speech bubble with the question mark in it. */
export function IconAsk({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4V16H5.5A1.5 1.5 0 0 1 4 14.5v-9z" />
      <path d="M10.2 9.1a1.9 1.9 0 1 1 2.7 1.8c-.5.2-.9.6-.9 1.1v.3" />
      <circle cx="12" cy="14.1" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** Send to the chat: the paper plane leaving for it. */
export function IconSend({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 11.5 20 4l-6.5 16-2.3-6.5L4 11.5z" />
      <path d="M11.2 13.5 20 4" />
    </svg>
  )
}

/** Optimize: the wand with its spark — an action that changes the text towards better. */
export function IconWand({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="4" y1="20" x2="12.5" y2="11.5" />
      <path d="M12.5 11.5l2 2" />
      <path
        d="M16.8 3.8l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"
        fill="currentColor"
        stroke="none"
      />
    </svg>
  )
}

/** Polish: the four-point sparkle, the "make it shine" mark. */
export function IconSparkle({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M11 3.5l1.7 4.8 4.8 1.7-4.8 1.7L11 16.5l-1.7-4.8-4.8-1.7 4.8-1.7L11 3.5z" />
      <path
        d="M18.3 15.6l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"
        fill="currentColor"
        stroke="none"
      />
    </svg>
  )
}

/** Expand: the line pulled apart towards both ends. */
export function IconTextExpand({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="5" y1="12" x2="19" y2="12" />
      <polyline points="8.5 8 4.5 12 8.5 16" />
      <polyline points="15.5 8 19.5 12 15.5 16" />
    </svg>
  )
}

/** Shorten: the line squeezed towards the middle. */
export function IconTextShorten({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <line x1="9" y1="12" x2="15" y2="12" />
      <polyline points="6 8 10 12 6 16" />
      <polyline points="18 8 14 12 18 16" />
    </svg>
  )
}

/** Comment the selection: the bubble carrying lines of code. */
export function IconComment({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4V16H5.5A1.5 1.5 0 0 1 4 14.5v-9z" />
      <path d="M8 8.5h8M8 12h5" />
    </svg>
  )
}

/** Language mode: a globe, the mark for "which language is this text in". */
export function IconGlobe({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="12" cy="12" r="8.5" />
      <ellipse cx="12" cy="12" rx="3.6" ry="8.5" />
      <line x1="3.5" y1="12" x2="20.5" y2="12" />
    </svg>
  )
}

/** Compare against the saved file: the disk copy dashed, the buffer solid. */
export function IconCompareSaved({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <rect
        x="3"
        y="4"
        width="8"
        height="16"
        rx="1.6"
        strokeDasharray="2.6 2.2"
      />
      <rect x="13" y="4" width="8" height="16" rx="1.6" />
    </svg>
  )
}

/** Turn the page dark: a moon, the mark every reader uses for a night look. */
export function IconMoon({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <path d="M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a6.8 6.8 0 0 0 10.7 10.7Z" />
    </svg>
  )
}

/** Back to the page's own colours: the same sun the picture icon draws, on its own. */
export function IconSun({ size = 14 }: IconProps) {
  return (
    <svg {...base(size)} strokeWidth={1.7}>
      <circle cx="12" cy="12" r="4.2" />
      <line x1="12" y1="2.6" x2="12" y2="5.2" />
      <line x1="12" y1="18.8" x2="12" y2="21.4" />
      <line x1="2.6" y1="12" x2="5.2" y2="12" />
      <line x1="18.8" y1="12" x2="21.4" y2="12" />
      <line x1="5.4" y1="5.4" x2="7.2" y2="7.2" />
      <line x1="16.8" y1="16.8" x2="18.6" y2="18.6" />
      <line x1="5.4" y1="18.6" x2="7.2" y2="16.8" />
      <line x1="16.8" y1="7.2" x2="18.6" y2="5.4" />
    </svg>
  )
}
