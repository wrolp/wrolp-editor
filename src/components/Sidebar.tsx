import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { createPortal } from 'react-dom'
import { formatWhen, t } from '../lib/i18n'
import {
  IconBatchRename,
  IconChevron,
  IconClose,
  IconCompare,
  IconCompareSaved,
  IconCounts,
  IconCopy,
  IconCopyName,
  IconCopyParent,
  IconCopyPath,
  IconCopyRelative,
  IconCut,
  IconExport,
  IconExternal,
  IconEye,
  IconEyeOff,
  IconFile,
  IconFileLock,
  IconFilePlus,
  IconFolder,
  IconFolderPlus,
  IconFreeze,
  IconGitignore,
  IconGoUp,
  IconHex,
  IconImage,
  IconInfo,
  IconLocal,
  IconOpenFolder,
  IconPaste,
  IconPencil,
  IconPlus,
  IconReload,
  IconReveal,
  IconRevert,
  IconSort,
  IconTarget,
  IconThaw,
  IconTrash,
  IconTreeChevron,
  IconVersions
} from './icons'
import FileIcon from './FileIcon'
import DeleteEntryDialog from './DeleteEntryDialog'
import BatchRenameDialog from './BatchRenameDialog'
import FilePropertiesDialog from './FilePropertiesDialog'
import {
  api,
  copyText,
  errorMessage,
  listen,
  parentOf,
  type FolderHistoryEntry,
  type FsEntry,
  type GitLocalPathState,
  type HistoryEntry,
  type VersionEntry,
  type VersionSummary
} from '../lib/tauri'
import { basename, isAudio, isPreviewableImage, isUnder, isUntitled, isVideo } from '../lib/path'
import {
  EXPLORER_SORTS,
  sortEntries,
  type ExplorerSort
} from '../lib/explorerSort'
import type { NameEllipsis } from '../lib/nameEllipsis'
import { textWidth } from '../lib/nameEllipsis'
import NameText from './NameText'
import { pathKey, type GitMark, type SidebarView } from '../lib/types'
import { useMenuPlacement } from '../hooks/useMenuPlacement'

/** A tree node an action is aimed at. `name` keeps the folder's trailing separator. */
interface NodeTarget {
  path: string
  name: string
  isDir: boolean
}

/** A tree node the Explorer context menu is acting on. */
interface MenuTarget extends NodeTarget {
  x: number
  y: number
}

/** What "Copy" or "Cut" last took: the node, and which of the two gestures took it. */
interface ClipTarget extends NodeTarget {
  cut: boolean
}

/**
 * What the name being typed will produce.
 *
 * An encrypted file is a kind of its own rather than a flag on "file": nothing is written
 * until a password has been accepted, so both the row it is named in and the call it ends up
 * making differ from a plain new file's.
 */
export type EntryKind = 'file' | 'dir' | 'encrypted'

/**
 * A new entry being named: the folder it will go into, and what it will be.
 *
 * `null` when nothing is being created. Only one at a time, because there is one input.
 */
interface CreatingTarget {
  dir: string
  kind: EntryKind
}

/** The naming row's placeholder, which is the only place the three kinds read differently. */
function kindPlaceholder(kind: EntryKind) {
  if (kind === 'dir') return t('side.newFolderName')
  if (kind === 'encrypted') return t('side.newEncryptedName')
  return t('side.newFileName')
}

/**
 * A refresh aimed at one folder: `path` is the folder, `token` says how far along the request
 * is. Every folder it covers re-reads, and nothing else does.
 *
 * Only the latest request is kept, so a folder has to remember the highest token it has been
 * given rather than compare for equality: two requests that cover different subtrees must not
 * send a folder that has already answered one of them back to the disk.
 */
interface RefreshRequest {
  path: string
  token: number
}

/**
 * The token `path` has to answer for, or 0 when this request is not about it.
 *
 * A folder covers itself, so refreshing a folder refreshes what is inside it: a file added
 * two levels down is not visible until the folders above it are read again.
 */
function covers(refresh: RefreshRequest | null, path: string): number {
  if (!refresh) return 0
  return isUnder(path, refresh.path) ? refresh.token : 0
}

/** `.folder-menu`'s CSS width. The panel is placed by hand, so the number is needed twice. */
const FOLDER_MENU_WIDTH = 260

/** How far the pointer has to travel before a press on a row becomes a drag. */
const DRAG_THRESHOLD = 4

/**
 * How often the folders on screen are asked for their stamp. A stamp is one metadata call per
 * open folder — far cheaper than re-reading a listing — and 1.2 s is short enough that a file
 * created by another program is already in the tree by the time the user looks back at it.
 */
const DIR_POLL_MS = 1200

/**
 * Tells the panel that a folder is open on screen, so a change another program makes inside it
 * can be noticed and only that folder read again. Returns the call that stops watching.
 */
type WatchDir = (path: string) => () => void

/** How tall `.folder-menu`'s caret is, and so how far below the arrow the panel starts. */
const FOLDER_MENU_CARET = 6

/** The breath between the sort button and the menu it opens. */
const SORT_MENU_GAP = 4

/** The row each order takes in the sort menu, and the text it reads as. */
const SORT_LABELS: Record<ExplorerSort, string> = {
  'name-asc': 'side.sortByNameAsc',
  'name-desc': 'side.sortByNameDesc',
  'date-desc': 'side.sortByDateDesc',
  'date-asc': 'side.sortByDateAsc',
  'type-asc': 'side.sortByTypeAsc',
  'type-desc': 'side.sortByTypeDesc',
  'size-desc': 'side.sortBySizeDesc',
  'size-asc': 'side.sortBySizeAsc'
}

/**
 * How many rows one folder may draw in a single commit.
 *
 * A listing of a few thousand names otherwise turns into a few thousand rows in one go: the
 * commit and layout of that block the window for seconds, which is what reading it as "the
 * app froze" was. One screenful appears immediately and the rest follows a chunk per frame,
 * so the rows above stay clickable while the folder fills in.
 */
const LEVEL_CHUNK = 200

/**
 * The geometry of the counts printed on a folder row, in pixels: the icon, the gap from the
 * icon to its number, and the gap between the file and folder groups. Kept in step with
 * `.tree-counts` in the stylesheet, because the row measures the counts to decide whether they
 * fit before the browser lays them out.
 */
const COUNT_ICON = 12
const COUNT_ICON_GAP = 3
const COUNT_GROUP_GAP = 8

/**
 * One ResizeObserver for the folder rows that decide whether their counts fit.
 *
 * A folder can show thousands of rows, and per-row observers are exactly the cost `NameText`'s
 * shared observer exists to avoid. A row's width only moves when the sidebar is resized.
 */
const rowWidthWatchers = new Map<Element, () => void>()
let rowWidthObserver: ResizeObserver | null = null

function watchRowWidth(el: Element, onChange: () => void): () => void {
  if (!rowWidthObserver) {
    rowWidthObserver = new ResizeObserver((entries) => {
      for (const entry of entries) rowWidthWatchers.get(entry.target)?.()
    })
  }
  rowWidthWatchers.set(el, onChange)
  rowWidthObserver.observe(el)
  return () => {
    rowWidthWatchers.delete(el)
    rowWidthObserver?.unobserve(el)
  }
}

/**
 * The name of a tree row, or the input that stands in for it while that row is renamed.
 *
 * The text being typed lives here rather than in the sidebar: one row edits at a time, and
 * the draft belongs to that edit alone, so nothing has to track which node it came from.
 * An empty or unchanged name is taken as a cancellation, the same way Explorer reads it —
 * which is also the rule a new entry is named by, so the two share this component.
 */
function RowName({
  editing,
  name,
  mode = 'middle',
  placeholder,
  onCommit,
  onCancel
}: {
  editing: boolean
  name: string
  /** How a name wider than the row is shortened. Unused while it is being edited. */
  mode?: NameEllipsis
  /** Shown in place of the name while an empty input waits to be filled in. */
  placeholder?: string
  onCommit: (name: string) => Promise<boolean>
  onCancel: () => void
}) {
  // A folder's listing carries a trailing separator, which is not part of its name.
  const current = name.replace(/\/$/, '')
  const [value, setValue] = useState(current)
  const busy = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  // A row that was already on screen when the edit started has to be seeded from the entry
  // rather than keep whatever the last edit left behind.
  useEffect(() => {
    if (editing) setValue(current)
  }, [editing, current])

  if (!editing) return <NameText name={current} mode={mode} className="tn" />

  const submit = () => {
    if (busy.current) return
    const next = value.trim()
    if (!next || next === current) {
      onCancel()
      return
    }
    // One gesture can both press Enter and take the focus away, and the rename is a
    // filesystem operation that must not be asked for twice.
    busy.current = true
    void onCommit(next).then((ok) => {
      busy.current = false
      // A refused name stays open, with the text picked out so it can be retyped.
      if (!ok) inputRef.current?.select()
    })
  }

  return (
    <input
      ref={inputRef}
      className="tree-rename"
      value={value}
      placeholder={placeholder}
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      // The row opens the file on any click that reaches it, and the sidebar dismisses an
      // edit on any click it does not own, so neither must see these.
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') submit()
        if (e.key === 'Escape') onCancel()
      }}
      onBlur={submit}
    />
  )
}

interface TreeHandlers {
  activePath: string | null
  /** Where a name too wide for its row is cut: both ends (`middle`) or the end (`end`). */
  nameEllipsis: NameEllipsis
  onOpenPath: (path: string) => void
  /** Opens a side-by-side comparison between this file and another one. */
  onCompare: (path: string) => void
  onError: (message: string) => void
  /**
   * A folder starts collapsed once its depth reaches this. 0 collapses every level, which
   * is the default: an Explorer that opens already unfolded hides how deep the folder
   * goes, and a deep tree costs a listing per level before anything is read.
   */
  expandLimit: number
  /** Show how many files and subdirectories each folder row holds, as icon pairs. */
  showFolderCounts: boolean
  /** Opens the Explorer context menu for a node. */
  onContextMenu: (target: NodeTarget, x: number, y: number) => void
  /** `pathKey` of the node whose name is being edited in place, or null. */
  renaming: string | null
  /** Renames a node on disk; resolves false when the name was refused. */
  onRename: (target: NodeTarget, name: string) => Promise<boolean>
  /** Gives up on the edit in progress without touching the disk. */
  onRenameEnd: () => void
  /** `pathKey`s of the rows selected for a batch action. */
  selected: ReadonlySet<string>
  /** Adds a row to the selection or takes it out, without opening anything (Ctrl+click). */
  onToggleSelect: (target: NodeTarget) => void
  /** Selects every sibling between the anchor and this row (Shift+click). */
  onSelectRange: (target: NodeTarget, siblings: NodeTarget[]) => void
  /**
   * A row was pressed. That may be a click or the start of a drag, and only the pointer
   * travelling far enough from where it went down decides which.
   */
  onRowPress: (target: NodeTarget, e: ReactPointerEvent<HTMLDivElement>) => void
  /** The folder a new entry is being named in, and what it will be; null when idle. */
  creating: CreatingTarget | null
  /** Creates a node on disk; resolves false when the name or the disk refused it. */
  onCreate: (dir: string, name: string, kind: EntryKind) => Promise<boolean>
  /** Gives up on the new entry without touching the disk. */
  onCreateEnd: () => void
  /**
   * Per-folder refetch counters. A change to one entry only invalidates the listing of the
   * folder that held it, and re-reading just that one is what leaves the rest of the tree
   * expanded the way the user left it.
   */
  refreshed: Record<string, number>
  /**
   * The refresh aimed at a folder, which reaches everything inside it. The latest one only:
   * a folder remembers the highest token it was given, so a request about one subtree never
   * sends another one back to the disk.
   */
  refresh: RefreshRequest | null
  /**
   * An open folder tells the panel it is on screen, so a change made inside it by another
   * program can be noticed and only that folder read again. Returns the call that stops.
   */
  watchDir: WatchDir
  /** Changed paths by `pathKey`, drawn as a one-letter badge on the row. */
  gitMarks: ReadonlyMap<string, GitMark>
  /** How many changed paths sit under each folder, by `pathKey`. */
  gitDirs: ReadonlyMap<string, number>
  /**
   * How each folder's rows are ordered. Every level of the tree reads it, so a change made
   * in the header re-reads no folder: the listings already on hand are sorted again.
   */
  sort: ExplorerSort
}

interface NodeProps extends TreeHandlers {
  depth: number
  /**
   * Folded folders, by `pathKey`: the user's own answer. It lives above the rows because
   * showing another view unmounts the Explorer, and a fold is a choice about the folder rather
   * than about the view on screen. A folder with no entry follows `expandLimit`.
   */
  folded: ReadonlyMap<string, boolean>
  /** Folds or opens a folder, remembering the answer for this root folder. */
  onFold: (key: string, folded: boolean) => void
}

interface LevelProps extends NodeProps {
  entries: FsEntry[]
}

function indent(depth: number) {
  return { paddingLeft: 12 + depth * 16 }
}

/**
 * The row a new file or folder is named in, shown at the end of the folder it will go into.
 *
 * It is an ordinary row with the name replaced by the input, because that is where the eye
 * already goes for a rename and where a name belongs in a tree. It carries no name of its
 * own, so `RowName` reads an empty one as "cancel" — which is what makes Escape and a
 * click elsewhere mean no without a case of its own.
 */
function NewRow({
  depth,
  kind,
  onCommit,
  onCancel
}: {
  depth: number
  kind: EntryKind
  onCommit: (name: string) => Promise<boolean>
  onCancel: () => void
}) {
  return (
    <div className="tree-row file" style={indent(depth)}>
      <span className="chev" />
      <span className="ti">
        {kind === 'dir' ? (
          <IconFolder />
        ) : kind === 'encrypted' ? (
          <IconFileLock />
        ) : (
          <FileIcon name="" />
        )}
      </span>
      <RowName
        editing
        name=""
        placeholder={kindPlaceholder(kind)}
        onCommit={onCommit}
        onCancel={onCancel}
      />
    </div>
  )
}

function FileRow({
  entry,
  depth,
  activePath,
  nameEllipsis,
  onOpenPath,
  renaming,
  onRename,
  onRenameEnd,
  onContextMenu: openMenu,
  selected,
  onToggleSelect,
  onSelectRange,
  onRowPress,
  siblings,
  gitMarks
}: NodeProps & { entry: FsEntry; siblings: NodeTarget[] }) {
  const key = pathKey(entry.path)
  const active = !!activePath && pathKey(activePath) === key
  const editing = renaming === key
  const mark = gitMarks.get(key)
  // Ignored is not a change to act on, so the row reads as present but out of the project.
  const ignored = mark?.tone === 'ignored'
  const target: NodeTarget = {
    path: entry.path,
    name: entry.name,
    isDir: false
  }
  return (
    <div
      className={`tree-row file${active ? ' ctx-active' : ''}${selected.has(key) ? ' sel' : ''}${
        ignored ? ' ctx-ignored' : ''
      }`}
      // The row's hover hint: name first, the full path and the file's size underneath.
      // Drawn by `GlobalTip`, the same bubble the rest of the app uses for its plain `title`s.
      data-tip={entry.name}
      data-tip-detail={`${entry.path} · ${sizeLabel(entry.bytes)}`}
      // The row's own path: a keyboard cut follows the last row pressed, and this is how
      // that press is turned back into the node it landed in.
      data-path={entry.path}
      // What a marquee selection records the row as: the same target a click would select.
      data-name={entry.name}
      // A file drop over this row belongs in the folder holding it.
      data-dir={parentOf(entry.path)}
      // A row can be dragged into a folder elsewhere in the tree. While its name is being
      // edited the press belongs to the field, or selecting the text would move the file.
      // A press on the row's own empty area (right of the name, not on its icon or text)
      // belongs to the marquee selection instead: the rows span the whole sidebar, so that
      // tail is the only blank space a mid-list drag can start from.
      onPointerDown={
        editing
          ? undefined
          : (e) => {
              if (e.target === e.currentTarget) return
              onRowPress(target, e)
            }
      }
      style={indent(depth)}
      // A click inside the row is the edit taking or losing the focus, not a request to
      // open the file the row happens to name.
      onClick={
        editing
          ? undefined
          : (e) => {
              // A modified click is about the selection, not about opening: it stops here
              // so the view's own handler does not clear what it just changed.
              if (e.ctrlKey || e.metaKey) {
                e.stopPropagation()
                onToggleSelect(target)
                return
              }
              if (e.shiftKey) {
                e.stopPropagation()
                onSelectRange(target, siblings)
                return
              }
              onOpenPath(entry.path)
            }
      }
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        openMenu(target, e.clientX, e.clientY)
      }}
    >
      <span className="chev" />
      <span className="ti">
        <FileIcon name={entry.name} />
      </span>
      <RowName
        editing={editing}
        name={entry.name}
        mode={nameEllipsis}
        onCommit={(name) =>
          onRename({ path: entry.path, name: entry.name, isDir: false }, name)
        }
        onCancel={onRenameEnd}
      />
      {mark && (
        <span
          className={`tree-git ${mark.tone}`}
          title={t('git.markTitle', {
            letter: mark.letter,
            state: t(
              mark.tone === 'ignored'
                ? 'git.markIgnored'
                : mark.staged
                  ? 'git.markStaged'
                  : 'git.markUnstaged'
            )
          })}
        >
          {mark.letter}
        </span>
      )}
    </div>
  )
}

function FolderNode({
  entry,
  depth,
  renaming,
  onRename,
  onRenameEnd,
  creating,
  onCreate,
  onCreateEnd,
  onContextMenu: openMenu,
  expandLimit,
  showFolderCounts,
  refreshed,
  refresh,
  selected,
  onToggleSelect,
  onSelectRange,
  onRowPress,
  siblings,
  ...handlers
}: NodeProps & { entry: FsEntry; siblings: NodeTarget[] }) {
  const key = pathKey(entry.path)
  // The setting decides a folder nobody has touched. Once this one is folded or opened by hand,
  // that answer outlives the rows: another view unmounts them, and a fold is about the folder,
  // not about which view is looked at. Read on mount only, so folding one folder re-renders
  // that node rather than every row on screen.
  const [collapsed, setCollapsed] = useState(
    () => handlers.folded.get(key) ?? depth >= expandLimit
  )
  /**
   * The listing, with the refetch counter it was read for. Keeping the counter next to the
   * entries is what lets one folder be re-read without touching the rest of the tree: a
   * plain state reset would fold it as well, and the rows the user opened are the reason
   * the folder was worth expanding.
   */
  const [listing, setListing] = useState<{
    token: number
    entries: FsEntry[]
  } | null>(null)
  /**
   * What sits directly inside this folder, for the counts on its row. Read from the disk rather
   * than counted from `listing`: the listing hides ignored names such as `node_modules`, and the
   * row has to say what the folder really holds, folded or not.
   */
  const [counts, setCounts] = useState<{ files: number; dirs: number } | null>(
    null
  )
  const rowRef = useRef<HTMLDivElement>(null)
  // Two ways to be asked for the same listing again: a counter of this folder's own, and the
  // counter of a refresh aimed at a folder above it. The higher one wins, so a folder always
  // re-reads at the newest request that covers it and never falls back to a stale question.
  const token = Math.max(refreshed[key] ?? 0, covers(refresh, entry.path))
  const editing = renaming === key
  const naming = !!creating && pathKey(creating.dir) === key
  const folderCount = handlers.gitDirs.get(key) ?? 0
  // An ignored directory is reported by git as one path ending in a slash, so the folder row
  // itself is what dims — there is no file inside it to carry the mark.
  const folderIgnored = handlers.gitMarks.get(key)?.tone === 'ignored'
  const target: NodeTarget = { path: entry.path, name: entry.name, isDir: true }

  // A folder being added to has to be open: an input row created inside a collapsed folder
  // would be off screen, taking the focus with it.
  useEffect(() => {
    if (!naming || !collapsed) return
    setCollapsed(false)
    handlers.onFold(key, false)
  }, [naming, collapsed, key, handlers.onFold])

  // An open folder is the only kind a change outside the app can make wrong: it has rows on
  // screen, and those rows are a reading of the disk that may no longer hold. Closing it
  // unregisters — the rows go with it, and opening it again reads the disk afresh.
  useEffect(() => {
    if (collapsed) return
    return handlers.watchDir(entry.path)
  }, [collapsed, entry.path, handlers.watchDir])

  useEffect(() => {
    // `>=` and not `===`: a listing read for a later counter than this folder has been asked
    // for is still current, and re-reading it would be work for no newer answer.
    if (collapsed || (listing !== null && listing.token >= token)) return
    let alive = true
    api
      .listDir(entry.path)
      .then((list) => {
        if (alive) setListing({ token, entries: list })
      })
      .catch((e) => {
        if (alive) setListing({ token, entries: [] })
        handlers.onError(`${entry.name}: ${errorMessage(e)}`)
      })
    return () => {
      alive = false
    }
    // handlers only report failures; they are not part of the fetch condition
  }, [collapsed, listing?.token, token, entry.name, entry.path])

  // The row's counts follow the same invalidation as the listing — anything that re-reads this
  // folder re-counts it too — and are read again on expand so a folder that changed while
  // folded shows fresh numbers. A failed read simply leaves the row without counts. With the
  // setting off no read is made at all: a row without counts costs the disk nothing.
  useEffect(() => {
    if (!showFolderCounts) {
      setCounts(null)
      return
    }
    let alive = true
    api
      .dirCounts(entry.path)
      .then((value) => {
        if (alive) setCounts(value)
      })
      .catch(() => {
        if (alive) setCounts(null)
      })
    return () => {
      alive = false
    }
  }, [entry.path, token, collapsed, showFolderCounts])

  // The row's width goes to the folder name first, then to the counts, which give way in
  // stages: whole, then shortened with an ellipsis to whatever room the name leaves, and only
  // hidden when not even the file group and the ellipsis fit. Everything is written straight to
  // the counts box — the fit is a property of the row's width, not a new value for React to
  // render — and measured here rather than left to flexbox alone, because the name must keep
  // its pixel of cut margin or NameText would shorten it to make room for the counts.
  useLayoutEffect(() => {
    const row = rowRef.current
    const countsEl = row?.querySelector<HTMLElement>('.tree-counts') ?? null
    if (!row || !countsEl) return
    const sync = () => {
      const nameEl = row.querySelector<HTMLElement>('.tn')
      if (editing || !counts || !nameEl) {
        countsEl.classList.add('hidden')
        countsEl.style.maxWidth = ''
        return
      }
      const style = getComputedStyle(row)
      const content =
        row.getBoundingClientRect().width -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight)
      const gap = parseFloat(style.columnGap) || 0
      // Everything that keeps its width whatever the row shows: chevron, icon, git badge.
      let others = 0
      let fixed = 0
      for (const child of Array.from(row.children)) {
        if (child === nameEl || child === countsEl) continue
        others += child.getBoundingClientRect().width
        fixed += 1
      }
      // RowName draws a folder without its trailing separator.
      const nameW = textWidth(nameEl, entry.name.replace(/\/$/, ''))
      // A zero count is left out, so a folder holding only files prints one group and a folder
      // holding only subdirectories the other. Each number keeps a two-digit slot
      // (`min-width: 2ch` in the stylesheet), so the icons line up down the column.
      const numMin = textWidth(countsEl, '00')
      const numWidth = (n: number) =>
        Math.max(textWidth(countsEl, String(n)), numMin)
      const fileGroup =
        counts.files > 0
          ? COUNT_ICON + COUNT_ICON_GAP + numWidth(counts.files)
          : 0
      const dirGroup =
        counts.dirs > 0
          ? COUNT_ICON + COUNT_ICON_GAP + numWidth(counts.dirs)
          : 0
      if (fileGroup === 0 && dirGroup === 0) {
        countsEl.classList.add('hidden')
        countsEl.style.maxWidth = ''
        return
      }
      const countsW =
        fileGroup +
        dirGroup +
        (fileGroup > 0 && dirGroup > 0 ? COUNT_GROUP_GAP : 0)
      // Room left for the counts once the whole name and every gap has been paid for. The two
      // spare pixels cover NameText's cut margin: a name that only just fits must not lose a
      // character to make room for the counts.
      const room = content - others - gap * (fixed + 1) - nameW - 2
      if (room >= countsW) {
        countsEl.classList.remove('hidden')
        countsEl.style.maxWidth = ''
        return
      }
      // A shortened counts is worth a line only while its first visible group and the ellipsis
      // fit; below that the row hides it and gives the width back to the name.
      const firstGroup = fileGroup > 0 ? fileGroup : dirGroup
      const minCounts = firstGroup + textWidth(countsEl, '…') + 2
      if (room >= minCounts) {
        countsEl.classList.remove('hidden')
        countsEl.style.maxWidth = `${Math.floor(room)}px`
        return
      }
      countsEl.classList.add('hidden')
      countsEl.style.maxWidth = ''
    }
    sync()
    return watchRowWidth(row, sync)
  }, [counts, editing, entry.name])

  // The rows already read stay on screen while a newer listing is on its way. Blanking them
  // for a loading row would unmount every folder open inside, and a folder that mounts starts
  // folded — which is exactly the shape the refresh was supposed to keep. The order is applied
  // here rather than by re-reading: the listing is the disk's answer, and sorting is a view of it.
  const children = useMemo(
    () => (listing ? sortEntries(listing.entries, handlers.sort) : null),
    [listing, handlers.sort]
  )

  return (
    <>
      <div
        ref={rowRef}
        className={`tree-row folder${collapsed ? ' collapsed' : ''}${selected.has(key) ? ' sel' : ''}${
          folderIgnored ? ' ctx-ignored' : ''
        }`}
        // The row's hover hint: name first, the full path underneath. Drawn by `GlobalTip`,
        // the same bubble the rest of the app uses for its plain `title`s.
        data-tip={entry.name.replace(/\/$/, '')}
        data-tip-detail={entry.path}
        // The row's own path, as for a file row: what Ctrl+X names.
        data-path={entry.path}
        // What a marquee selection records the row as: the same target a click would select.
        data-name={entry.name}
        // A file drop over a folder row belongs inside that folder.
        data-dir={entry.path.replace(/[\\/]+$/, '')}
        // A folder drags into another folder, taking everything in it along.
        onPointerDown={
          editing
            ? undefined
            : (e) => {
                // A press on the row's own empty area belongs to the marquee selection, as
                // on a file row: the rows span the whole sidebar, so that tail is the only
                // blank space a mid-list drag can start from.
                if (e.target === e.currentTarget) return
                onRowPress(target, e)
              }
        }
        style={indent(depth)}
        onClick={
          editing
            ? undefined
            : (e) => {
                if (e.ctrlKey || e.metaKey) {
                  e.stopPropagation()
                  onToggleSelect(target)
                  return
                }
                if (e.shiftKey) {
                  e.stopPropagation()
                  onSelectRange(target, siblings)
                  return
                }
                const next = !collapsed
                setCollapsed(next)
                handlers.onFold(key, next)
              }
        }
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          openMenu(target, e.clientX, e.clientY)
        }}
      >
        {/* An icon, not a character: it stays crisp at any DPI, and the expanded
            state is the same glyph turned a quarter turn (see the CSS). The arrow is a
            control of its own, so resting on it means no bubble about the folder. */}
        <span className="chev fold" data-tip-skip>
          <IconTreeChevron />
        </span>
        <span className="ti">
          <IconFolder />
        </span>
        <RowName
          editing={editing}
          name={entry.name}
          mode={handlers.nameEllipsis}
          onCommit={(name) =>
            onRename({ path: entry.path, name: entry.name, isDir: true }, name)
          }
          onCancel={onRenameEnd}
        />
        {showFolderCounts && counts && (counts.files > 0 || counts.dirs > 0) && (
          <span
            className="tree-counts"
            title={t('side.folderCounts', {
              files: counts.files,
              dirs: counts.dirs
            })}
          >
            {counts.files > 0 && (
              <span className="tree-count">
                <IconFile size={COUNT_ICON} />
                <span className="tree-count-num">{counts.files}</span>
              </span>
            )}
            {counts.dirs > 0 && (
              <span className="tree-count">
                <IconFolder size={COUNT_ICON} />
                <span className="tree-count-num">{counts.dirs}</span>
              </span>
            )}
          </span>
        )}
        {folderCount > 0 && (
          <span
            className="tree-git-count"
            title={t('git.dirChanges', { n: folderCount })}
          >
            {folderCount}
          </span>
        )}
      </div>
      {!collapsed && (
        <>
          {children === null ? (
            <div className="empty" style={indent(depth + 1)}>
              {t('side.loading')}
            </div>
          ) : (
            <TreeLevel
              {...handlers}
              entries={children}
              depth={depth + 1}
              expandLimit={expandLimit}
              showFolderCounts={showFolderCounts}
              renaming={renaming}
              onRename={onRename}
              onRenameEnd={onRenameEnd}
              onRowPress={onRowPress}
              creating={creating}
              onCreate={onCreate}
              onCreateEnd={onCreateEnd}
              onContextMenu={openMenu}
              selected={selected}
              onToggleSelect={onToggleSelect}
              onSelectRange={onSelectRange}
              refreshed={refreshed}
              refresh={refresh}
            />
          )}
          {/* At the end of the listing, where an entry sorts to anyway once it exists. It
              does not wait for the listing: the folder is known, so the input can be there
              while the rows above it are still on their way. */}
          {naming && (
            <NewRow
              depth={depth + 1}
              kind={creating.kind}
              onCommit={(name) => onCreate(entry.path, name, creating.kind)}
              onCancel={onCreateEnd}
            />
          )}
        </>
      )}
    </>
  )
}

function TreeLevel({ entries, depth, ...handlers }: LevelProps) {
  // The rows of this one folder, in the order they are drawn: what a Shift+click selects
  // between. Built once per listing rather than per row, and passed to every chunk because
  // a selection spans the rows of the folder, not just the chunk the click landed in.
  const siblings = useMemo<NodeTarget[]>(
    () =>
      entries.map((entry) => ({
        path: entry.path,
        name: entry.name,
        isDir: entry.isDir
      })),
    [entries]
  )
  // A folder can hold thousands of names. Making a row for every one of them in a single
  // commit blocks the paint for seconds, so the listing is cut into fixed chunks and each
  // frame draws one more. Cutting it once is what lets `TreeChunk`'s memo leave the chunks
  // already on screen alone when another one arrives.
  const chunks = useMemo(() => {
    const out: FsEntry[][] = []
    for (let start = 0; start < entries.length; start += LEVEL_CHUNK) {
      out.push(entries.slice(start, start + LEVEL_CHUNK))
    }
    return out
  }, [entries])
  const [drawn, setDrawn] = useState(1)
  // A re-read can return fewer entries than the one already drawn (a deletion). The counter
  // has to come back down with it, or the next read would start by drawing everything.
  useEffect(() => {
    if (drawn > chunks.length) setDrawn(chunks.length)
  }, [drawn, chunks.length])
  useEffect(() => {
    if (drawn >= chunks.length) return
    const frame = window.requestAnimationFrame(() => setDrawn((n) => n + 1))
    return () => window.cancelAnimationFrame(frame)
  }, [drawn, chunks.length])
  return (
    <>
      {chunks.slice(0, drawn).map((chunk, index) => (
        <TreeChunk
          key={index}
          {...handlers}
          entries={chunk}
          depth={depth}
          siblings={siblings}
        />
      ))}
    </>
  )
}

/**
 * One frame's worth of a listing.
 *
 * It is a component of its own so that appending the next chunk does not reconcile the rows
 * already drawn: their props are the same arrays and callbacks, so `memo` stops right there.
 */
const TreeChunk = memo(function TreeChunk({
  entries,
  depth,
  siblings,
  ...handlers
}: NodeProps & { entries: FsEntry[]; siblings: NodeTarget[] }) {
  return (
    <>
      {entries.map((entry) =>
        entry.isDir ? (
          <FolderNode
            key={entry.path}
            {...handlers}
            entry={entry}
            depth={depth}
            siblings={siblings}
          />
        ) : (
          <FileRow
            key={entry.path}
            {...handlers}
            entry={entry}
            depth={depth}
            siblings={siblings}
          />
        )
      )}
    </>
  )
})

interface Props
  extends Omit<
    TreeHandlers,
    | 'onContextMenu'
    | 'expandLimit'
    | 'renaming'
    | 'onRenameEnd'
    | 'refreshed'
    | 'refresh'
    | 'watchDir'
    | 'creating'
    | 'onCreate'
    | 'onCreateEnd'
    | 'selected'
    | 'onToggleSelect'
    | 'onSelectRange'
    | 'onRowPress'
  > {
  visible: boolean
  width: number
  /**
   * Text size in CSS pixels for the sidebar's list content: the file tree, the recent files and
   * the folder menu. It reaches them as the `--sidebar-font` custom property, because each of
   * those rules sets its own size and an inherited value on this element was simply overridden.
   * The panel's chrome — tabs, buttons, tooltips — keeps its own sizes.
   */
  fontSize: number
  /** Where a tree row's name is cut when the column cannot hold it: both ends, or the end. */
  nameEllipsis: NameEllipsis
  /** Store a new row order for the files to remember; `sort` is what is on screen. */
  onSortChange: (sort: ExplorerSort) => void
  /** Whether the folder rows show their file and subdirectory counts; toggled from the bar. */
  onShowFolderCountsChange: (show: boolean) => void
  view: SidebarView
  rootDir: string | null
  history: HistoryEntry[]
  /** Every file the store holds versions of, newest activity first. */
  versionList: VersionSummary[]
  /** The active file's timeline, newest first. Empty when it has no versions. */
  activeVersions: VersionEntry[]
  /** Expand folders when a directory is opened; off means every folder starts folded. */
  expandFolders: boolean
  /** How many levels to expand when `expandFolders` is on. */
  expandDepth: number
  onSetView: (view: SidebarView) => void
  onPickFolder: () => void
  onRemoveHistory: (path: string) => void
  /** Remove several entries in one write; the paths are the ones the list shows. */
  onRemoveHistoryMany: (paths: string[]) => void
  /** Ask to forget every opened file; the caller owns the confirmation dialog. */
  onClearHistory: () => void
  /** Hand a file to the OS's default application (validated on the backend). */
  onOpenSystem: (path: string) => void
  /** Read a file's raw bytes in a hex view instead of as text. */
  onOpenHex: (path: string) => void
  /** Folders this group's Explorer has been pointed at, newest first. */
  folderHistory: FolderHistoryEntry[]
  /** Forgets one folder so it stops being offered. */
  onRemoveFolder: (path: string) => void
  /** Reveals a path in the Windows Explorer. */
  onReveal: (path: string) => void
  /** Points the Explorer at a folder, the same action as the tab menu's. */
  onSetRoot: (dir: string) => void
  /** Opens the folder's pictures in a gallery tab, optionally landing on one of them. */
  onBrowseImages: (dir: string, startPath?: string) => void
  /**
   * Unpacks an archive and points the Explorer at the copy. The copy is read-only, so this is
   * how an archive is read without it ever becoming a second place to edit files.
   */
  onBrowseArchive: (path: string) => void
  /** Shows the pictures inside an archive without unpacking the rest of it. */
  onBrowseArchiveImages: (path: string) => void
  /**
   * Copy one file out of the unpacked archive to a folder the user picks: the only way a file
   * leaves the read-only copy in a form that can be saved over.
   */
  onExportFromArchive: (path: string) => void
  /**
   * The archive whose unpacked copy the Explorer is showing, or null when it shows a folder.
   * `source` is the archive itself, for the two buttons on the note.
   */
  archive: {
    dir: string
    source: string
    name: string
    entries: number
    bytes: number
  } | null
  /** Leave the unpacked copy and go back to the folder the archive lives in. */
  onCloseArchive: () => void
  /** Reveal the archive, not the copy, in Windows Explorer. */
  onShowArchive: (path: string) => void
  /** Open one version beside what the editor holds now. */
  onCompareVersion: (path: string, oid: string) => void
  /** Put a version's text into the editor, marked unsaved. */
  onRestoreVersion: (path: string, oid: string) => void
  /**
   * Creates a file, a folder or an encrypted file in `dir`; resolves false when the name was
   * refused, which leaves the input open with the text picked out. An encrypted one also
   * resolves false when the password question was answered with nothing, and resolves only
   * once the container is on disk.
   */
  onCreate: (dir: string, name: string, kind: EntryKind) => Promise<boolean>
  /**
   * Copies `source` into the folder `target`, whole if it is a folder. Resolves false when
   * nothing was copied, in which case the tree is left showing what it already has.
   */
  onPaste: (source: string, target: string) => Promise<boolean>
  /**
   * Moves `source` into the folder `target`, whole if it is a folder. Resolves false when the
   * move was refused — the name is taken, the target is inside the entry — in which case
   * nothing on disk changed and the tree still shows what it had.
   */
  onMove: (source: string, target: string) => Promise<boolean>
  /**
   * Pastes the files sitting on the system clipboard — the ones Explorer copied — into `dir`.
   * Resolves false when nothing landed, which leaves the tree showing what it already has.
   */
  onPasteFiles: (dir: string) => Promise<boolean>
  /**
   * Copies the paths Windows Explorer dropped onto the tree into `dir`. Resolves false when
   * nothing landed, which leaves the tree showing what it already has.
   */
  onDropFiles: (paths: string[], dir: string) => Promise<boolean>
  /** Open the paths dropped outside the Explorer as tabs, the way an editor takes a file. */
  onOpenDroppedFiles: (paths: string[]) => void
  /**
   * Deletes a file, or a folder and everything in it. The prompt is asked here rather than
   * in the tree, and the caller is only reached once the user has answered it.
   */
  onDelete: (target: NodeTarget, recycle: boolean) => Promise<boolean>
  /**
   * Renames the entries the tree has selected, as one batch. Every name is checked before
   * anything moves, so a refused one leaves the disk as it was. Resolves false then, which
   * keeps the dialog up with the names the user typed.
   */
  onBatchRename: (items: { path: string; name: string }[]) => Promise<boolean>
  /** Explorer decorations for the active repository's changed paths. */
  gitMarks: ReadonlyMap<string, GitMark>
  gitDirs: ReadonlyMap<string, number>
  /**
   * A local-only git change was made from the tree (ignore, assume). The repository root is
   * handed back because the affected repository is not necessarily the one the panel shows.
   */
  onGitLocalChanged: (repoRoot: string) => void
  /** Open the local Git settings dialog for a repository. */
  onOpenLocalSettings: (repoRoot: string) => void
  /** Show the git history of one tracked file in the Git page. */
  onShowHistory: (repoRoot: string, relPath: string) => void
  /** Compare one changed file against its repository state, as the Source panel does on click. */
  onGitDiff: (path: string) => void
  /**
   * The Source Control panel, mounted here so it shares the sidebar's width and scroll area.
   * It is passed as a node rather than as a dozen props: every one of its decisions is the
   * panel's own, and Sidebar only owns the column it sits in.
   */
  gitPanel: ReactNode
  /** The Notes view, mounted here for the same reason as `gitPanel`. */
  notesPanel: ReactNode
}

/** A byte count in the short form a note row can hold: `1.4 MB`, `812 KB`, `97 B`. */
function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export default function Sidebar(props: Props) {
  const {
    visible,
    width,
    fontSize,
    nameEllipsis,
    sort,
    onSortChange,
    view,
    rootDir,
    history,
    versionList,
    activeVersions,
    activePath,
    onOpenPath,
    onCompare,
    onError,
    onSetView,
    onPickFolder,
    onRemoveHistory,
    onRemoveHistoryMany,
    onClearHistory,
    onOpenSystem,
    onOpenHex,
    folderHistory,
    onRemoveFolder,
    onReveal,
    onSetRoot,
    onBrowseImages,
    onBrowseArchive,
    onBrowseArchiveImages,
    onExportFromArchive,
    archive,
    onCloseArchive,
    onShowArchive,
    onCompareVersion,
    onRestoreVersion,
    onGitLocalChanged,
    onOpenLocalSettings,
    onShowHistory,
    onGitDiff
  } = props
  /**
   * The files with history that are not the one on screen. Compared by `pathKey` rather than by
   * string, because the store spells paths the way the filesystem does and a tab may have been
   * opened with a different case or separator.
   */
  const others = useMemo(() => {
    const active = activePath ? pathKey(activePath) : ''
    return versionList.filter((item) => pathKey(item.path) !== active)
  }, [activePath, versionList])
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [menu, setMenu] = useState<MenuTarget | null>(null)
  /** History rows picked for a bulk remove, by `pathKey`. Independent of the tree's selection. */
  const [histSelected, setHistSelected] = useState<Set<string>>(new Set())
  /** The row a Shift+click measures its range from, within the history list. */
  const [histAnchor, setHistAnchor] = useState<string | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuAt = useMenuPlacement(menu, menuRef)
  /** The node's local git state once the probe has answered; null while asking or outside a repo. */
  const [localGit, setLocalGit] = useState<GitLocalPathState | null>(null)
  /** The path the probe was asked about, so a late answer for another row is dropped. */
  const localGitFor = useRef<string | null>(null)
  /** The row whose archive probe is the current one: a slow answer for an old row is dropped. */
  const archiveProbe = useRef<string | null>(null)
  /** `pathKey` of the node whose name is being edited in place. */
  const [renaming, setRenaming] = useState<string | null>(null)
  /** The folder a new entry is being named in, and what it will be. */
  const [creating, setCreating] = useState<CreatingTarget | null>(null)
  /** The node waiting on the delete prompt, or null. */
  const [deleting, setDeleting] = useState<NodeTarget | null>(null)
  /** The file or folder whose properties dialog is open, or null. */
  const [propsFor, setPropsFor] = useState<string | null>(null)
  /**
   * The rows picked for a batch, by `pathKey`, each with the name it answers to.
   *
   * A map rather than a set of paths: the dialog needs names, and a rename between picking
   * and opening it would leave a set of paths that no row explains any more.
   */
  const [selected, setSelected] = useState<Map<string, NodeTarget>>(new Map())
  /** `pathKey` of the row a Shift+click measures its range from. */
  const [anchor, setAnchor] = useState<string | null>(null)
  /** The entries waiting in the batch rename dialog, or null. */
  const [batch, setBatch] = useState<NodeTarget[] | null>(null)
  /** Whether the recent-folders menu is open under the picker button. */
  const [foldersOpen, setFoldersOpen] = useState(false)
  /** Counts refresh presses: each one remounts the glyph, which replays its one-turn spin. */
  const [refreshSpins, setRefreshSpins] = useState(0)
  /** Whether the row-order menu is open under the sort button. */
  const [sortOpen, setSortOpen] = useState(false)
  /** Where that menu opens: the sort button's corner, taken when it is pressed. */
  const [sortAt, setSortAt] = useState<{ x: number; y: number } | null>(null)
  const sortButton = useRef<HTMLButtonElement>(null)
  const sortMenu = useRef<HTMLDivElement>(null)
  const sortMenuAt = useMenuPlacement(sortAt, sortMenu)
  /**
   * Where the open panel sits: the arrow's screen rect, taken the moment it opens.
   *
   * The panel is `fixed` rather than anchored to the arrow, because every box between the two
   * of them scrolls and a scroll container clips both axes. See `.folder-menu`.
   *
   * `caret` is where the arrow's middle landed inside the panel, so the triangle keeps pointing
   * at it even when the clamp below has slid the panel back into the window.
   */
  const [foldersAt, setFoldersAt] = useState<{
    left: number
    top: number
    caret: number
  } | null>(null)
  const foldersArrow = useRef<HTMLButtonElement>(null)
  /** The open panel itself, so a wheel inside it can be told from a wheel anywhere else. */
  const foldersPanel = useRef<HTMLDivElement>(null)
  /**
   * What "Copy" or "Cut" last took, waiting to be pasted.
   *
   * A path rather than the bytes: the tree is a view of the disk, and the work is done by the
   * backend at paste time, so a folder copied and then edited still pastes what is there now.
   * It is also why the entry has to still exist when the paste happens — either gesture is a
   * promise about a place, not a snapshot carried across. `cut` is only a question of what the
   * paste does: the bytes move instead of being copied, and the entry is then out of the
   * clipboard, because a cut happens once.
   */
  const [clipboard, setClipboard] = useState<ClipTarget | null>(null)
  const [refreshed, setRefreshed] = useState<Record<string, number>>({})
  /** The refresh aimed at one folder, and what it covers. See `covers`. */
  const [refresh, setRefresh] = useState<RefreshRequest | null>(null)
  /** Only ever counts up: a folder compares tokens with `>=`, which is what needs that. */
  const refreshSeq = useRef(0)
  /**
   * The folders on screen, by path, with the stamp last read for each.
   *
   * `null` means "no reading yet": the folder has just been opened, or the app itself has just
   * re-read it. The next stamp becomes the baseline instead of counting as a change — otherwise
   * every listing the app writes would be followed by a second read of its own making.
   */
  const watchedDirs = useRef(new Map<string, number | null>())
  const watchDir = useCallback<WatchDir>((path) => {
    watchedDirs.current.set(path, null)
    return () => {
      watchedDirs.current.delete(path)
    }
  }, [])
  // 0 means "collapse everything", which is what having the setting off has to mean: a
  // negative or missing depth would otherwise expand the top level by accident.
  const expandLimit = props.expandFolders
    ? Math.max(1, Math.floor(props.expandDepth))
    : 0
  // `parentOf` answers "" for a drive root and a UNC share, which is what hides the row
  // there: there is genuinely nowhere to go up to.
  const parentDir = rootDir ? parentOf(rootDir) : ''
  // `C:\` is its own name, and a UNC share keeps both segments; only the trailing separator
  // goes, so the tooltip never names a dangling backslash.
  const parentName = parentDir
    ? parentDir.replace(/[\\/]+$/, '') || parentDir
    : ''

  /**
   * Ask which repository the row belongs to and what this machine already decided about it.
   * A failure is silence: a folder outside git has nothing to offer here, and an error toast
   * over a context menu would be noise about a menu the user has not chosen anything from.
   */
  const probeLocalGit = useCallback(async (path: string) => {
    const wanted = pathKey(path)
    localGitFor.current = wanted
    setLocalGit(null)
    try {
      const state = await api.gitLocalState(path)
      if (localGitFor.current === wanted) setLocalGit(state)
    } catch {
      if (localGitFor.current === wanted) setLocalGit(null)
    }
  }, [])

  /**
   * Whether the tree is showing an unpacked archive: a view of somebody else's bytes, so every
   * action that would write is left out of the menus rather than offered and refused. The
   * backend refuses the same actions through `archive::refuse_if_cached`, so this is the
   * courtesy, not the boundary.
   */
  const readOnly =
    archive !== null &&
    rootDir !== null &&
    pathKey(rootDir) === pathKey(archive.dir)

  /** What the local git group would offer for the row under the pointer. */
  const localGitActions = localGit
    ? {
        ignore: !localGit.tracked && !localGit.ignored,
        gitignore: !localGit.tracked && !localGit.ignored,
        unignore:
          !localGit.tracked && localGit.ignored && !!localGit.localPattern,
        assume: localGit.tracked && !localGit.assumed,
        unassume: localGit.tracked && localGit.assumed
      }
    : null

  /**
   * The archive the row under the pointer is, if it is one. Read from its bytes rather than its
   * name, so a `.zip` that is anything else does not offer a menu item that would only fail.
   */
  const [archiveHit, setArchiveHit] = useState<{
    path: string
    format: string
  } | null>(null)
  const probeArchive = useCallback(async (path: string) => {
    const wanted = pathKey(path)
    archiveProbe.current = wanted
    setArchiveHit(null)
    try {
      const format = await api.archiveDetect(path)
      if (archiveProbe.current === wanted && format)
        setArchiveHit({ path, format })
    } catch {
      if (archiveProbe.current === wanted) setArchiveHit(null)
    }
  }, [])

  /**
   * Apply one local-only change. Both outcomes are reported through `onError`, which is what
   * this panel already uses for a sentence that is not a failure (a copy, a paste).
   */
  const runLocalGit = async (
    kind: 'ignore' | 'gitignore' | 'unignore' | 'assume' | 'unassume'
  ) => {
    const target = menu
    const state = localGit
    if (!target || !state) return
    setMenu(null)
    localGitFor.current = null
    setLocalGit(null)
    const name = target.name.replace(/\/$/, '')
    try {
      if (kind === 'ignore') {
        await api.gitLocalIgnore(target.path)
        onError(t('side.localIgnoreDone', { name }))
      } else if (kind === 'gitignore') {
        await api.gitRepoIgnore(target.path)
        onError(t('side.gitignoreDone', { name }))
      } else if (kind === 'unignore') {
        if (!state.localPattern) return
        await api.gitLocalUnignore(state.repoRoot, state.localPattern)
        onError(t('side.localUnignoreDone', { name }))
      } else {
        await api.gitAssumeUnchanged(
          state.repoRoot,
          [target.path],
          kind === 'assume'
        )
        onError(
          t(kind === 'assume' ? 'side.assumeDone' : 'side.unassumeDone', {
            name
          })
        )
      }
      onGitLocalChanged(state.repoRoot)
    } catch (e) {
      onError(errorMessage(e))
    }
  }

  // Any click elsewhere, a scroll, or losing focus dismisses the menu. `mousedown` rather
  // than `click` so the click that opened it cannot immediately close it again.
  useEffect(() => {
    if (!menu) return
    const close = () => {
      localGitFor.current = null
      setLocalGit(null)
      setMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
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

  // The same dismissal for the folder menu: the button's own click stops propagation, so a
  // click elsewhere closes this and only this while the context menu keeps its own rules.
  useEffect(() => {
    if (!foldersOpen) return
    const close = () => setFoldersOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    // A wheel over the panel is how one reaches the folders at the bottom of a long history, so
    // it cannot dismiss it: inside the panel the gesture belongs to the list. Everywhere else
    // it still closes, which is what the rest of the menus do. (Dismissing on `mousedown` stays
    // right even for the scrollbar, because Chromium delivers no DOM mouse event for that.)
    const onWheel = (e: WheelEvent) => {
      if (foldersPanel.current?.contains(e.target as Node)) return
      close()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('wheel', onWheel, { passive: true })
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('wheel', onWheel)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [foldersOpen])

  // Same dismissal for the row-order menu. Its button stops `mousedown` for the same reason:
  // otherwise a press on it while the menu is open would close the menu and reopen it.
  useEffect(() => {
    if (!sortOpen) return
    const close = () => setSortOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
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
  }, [sortOpen])

  const copy = async (text: string) => {
    const ok = await copyText(text)
    onError(ok ? t('side.copied', { value: text }) : t('side.copyFailed'))
  }

  /** Path relative to the tree root, which is what a teammate would want pasted. */
  const relativeToRoot = (path: string) => {
    if (!rootDir) return path
    const root = rootDir.replace(/[\\/]+$/, '')
    return pathKey(path).startsWith(pathKey(root) + '/')
      ? path.slice(root.length + 1)
      : path
  }

  /**
   * Re-read one folder, and everything open inside it.
   *
   * The counter goes into that folder's own slot as well as into the request, because the
   * tree root has no folder component to inherit the request and reads its counter directly.
   * Refreshing a folder reaches what is inside it on purpose: a file added two levels down is
   * not on screen until the folders above it are read again, and re-reading only the folder
   * that was clicked is how a tree ends up looking refreshed but still lying.
   *
   * Every other folder keeps the expansion and the listing it had, which is the whole point:
   * the rows the user opened are the reason the tree was worth opening.
   */
  const bumpFolder = (dir: string) => {
    const token = ++refreshSeq.current
    setRefreshed((prev) => ({ ...prev, [pathKey(dir)]: token }))
    setRefresh({ path: dir, token })
    // What is about to be read becomes the folder's new baseline, so the poll does not report
    // this read's own change back as if another program had made it.
    if (watchedDirs.current.has(dir)) watchedDirs.current.set(dir, null)
    // A gallery tab is not part of the tree, so it cannot be bumped directly. The folder name
    // is enough for it to decide whether the change was inside what it is showing.
    window.dispatchEvent(
      new CustomEvent<string>('wrolp:folder-changed', { detail: dir })
    )
  }

  /**
   * Rename a node through the caller, then re-read just the folder that held it. Only a
   * rename that the disk accepted gets that far: a refused name leaves the edit open so it
   * can be corrected.
   */
  const commitRename = async (target: NodeTarget, name: string) => {
    if (!(await props.onRename(target, name))) return false
    setRenaming(null)
    // `parentOf` answers "" for a drive or share root, where the folder holding the entry is
    // the one the Explorer itself is showing.
    const parent = parentOf(target.path) || rootDir
    // A missing parent means there is no tree either: nothing is on screen that the rename
    // could have changed, so there is nothing to re-read.
    if (parent) bumpFolder(parent)
    return true
  }

  /**
   * Create the entry being named, then re-read the folder it went into.
   *
   * An encrypted file resolves once its password has been accepted and the container is on
   * disk, so the re-read happens after the file exists rather than after the click. A password
   * that was never given resolves false and leaves the name input where it was.
   */
  const commitCreate = async (dir: string, name: string, kind: EntryKind) => {
    if (!(await props.onCreate(dir, name, kind))) return false
    setCreating(null)
    bumpFolder(dir)
    return true
  }

  /**
   * A paste lands inside a folder, and a file has no inside. Right-clicking one still means
   * "here", so the folder holding it is where the copy goes — the same reading Explorer
   * gives, and the one that makes a paste offered next to any row do something useful.
   */
  const pasteTarget = (target: NodeTarget | null): string | null => {
    if (!target) return null
    // A right-click on the blank area names the folder being shown, which is the folder the
    // copy goes into — the only reading that is not a dead end.
    if (!target.path) return rootDir
    if (target.isDir) return target.path
    return parentOf(target.path) || rootDir
  }

  /**
   * Put whatever is waiting into `dir`, then re-read what changed.
   *
   * The internal clipboard comes first: an entry copied or cut inside the tree is the more
   * recent gesture, and pasting the system clipboard over it would silently ignore it. With
   * nothing inside the tree, the files Explorer copied are what a paste means.
   *
   * A cut is spent once it lands: the entry is now somewhere else, so offering the same move
   * again would only ever fail. Both ends of the tree are re-read then, because a move empties
   * the folder it came from as well as filling the one it went to.
   */
  const pasteInto = async (dir: string) => {
    if (readOnly) {
      onError(t('err.archive_read_only'))
      return
    }
    if (clipboard) {
      const source = clipboard.path
      const cut = clipboard.cut
      if (
        !(await (cut ? props.onMove(source, dir) : props.onPaste(source, dir)))
      )
        return
      if (cut) setClipboard(null)
      bumpFolder(dir)
      const from = parentOf(source)
      if (cut && from && pathKey(from) !== pathKey(dir)) bumpFolder(from)
      return
    }
    if (!(await props.onPasteFiles(dir))) return
    bumpFolder(dir)
  }

  /**
   * Paste whatever is waiting, from one row: the entry copied inside the tree if there is one,
   * the files on the system clipboard otherwise. Both land in the same folder and re-read it;
   * only the source the paths come from differs, so the menu offers one "Paste" rather than two
   * rows whose names differ by where the copy was made.
   */
  const runPasteAny = async (target: NodeTarget | null) => {
    const dir = pasteTarget(target)
    if (!dir) return
    await pasteInto(dir)
  }

  /**
   * Cut the row the last press landed in, which is what a Ctrl+X over the tree is aimed at.
   * One entry at a time: the clipboard a paste reads holds a single path, the same way the
   * menu's own Copy does.
   */
  const cutRow = (row: { path: string; isDir: boolean } | null) => {
    if (!row) return
    const path = row.path.replace(/[\\/]+$/, '')
    if (!path) return
    const known = selected.get(pathKey(path))
    const name = (known?.name ?? basename(path)).replace(/\/$/, '')
    setClipboard({ path, name, isDir: row.isDir, cut: true })
    onError(t('side.cutReady', { name }))
  }

  /**
   * Move one or more rows into a folder, then re-read both ends.
   *
   * One at a time, so a refused row does not take the rest with it. A row already in the
   * target, and a row that sits inside another row being moved, are dropped from the list
   * rather than asked for: the answer could only be a refusal. The folder that lost them and
   * the one that took them are each read once, at the end.
   */
  const runMove = async (sources: string[], dir: string) => {
    const wanted = sources.filter(
      (source) =>
        pathKey(source) !== pathKey(dir) &&
        pathKey(parentOf(source)) !== pathKey(dir)
    )
    const moved = wanted.filter(
      (source) =>
        !wanted.some(
          (other) =>
            pathKey(other) !== pathKey(source) && isUnder(source, other)
        )
    )
    const changed = new Set<string>()
    let any = false
    for (const source of moved) {
      if (!(await props.onMove(source, dir))) continue
      any = true
      const from = parentOf(source)
      if (from) changed.add(from)
    }
    if (!any) return
    changed.add(dir)
    for (const folder of changed) bumpFolder(folder)
    // The rows that moved are no longer in the folder they were picked in, so the highlight
    // they carried would point at nothing.
    clearSelection()
  }

  /**
   * The rows in flight: filled in once a press has travelled far enough to be a drag.
   *
   * A row that is part of the selection carries the selection; any other row carries itself,
   * which is what lets one file be moved without clearing what was picked before it.
   */
  const dragPaths = useRef<string[]>([])

  /**
   * A press that may still turn into a drag, and whether it already has.
   *
   * `el` is the row that was pressed, kept so the pointer can be captured on it: with the
   * capture in place a release outside the window still arrives, and a drag that lost its
   * pointerup would otherwise stay half-started.
   */
  const dragPress = useRef<{
    x: number
    y: number
    rows: NodeTarget[]
    el: HTMLElement
    pointerId: number
    active: boolean
  } | null>(null)
  /** When the click that follows a drag has to be swallowed, and 0 when there is none. */
  const suppressClick = useRef(0)

  const startDragPress = (
    target: NodeTarget,
    e: ReactPointerEvent<HTMLDivElement>
  ) => {
    if (e.button !== 0) return
    const key = pathKey(target.path)
    dragPress.current = {
      x: e.clientX,
      y: e.clientY,
      rows:
        selected.has(key) && selected.size > 1
          ? [...selected.values()]
          : [target],
      el: e.currentTarget,
      pointerId: e.pointerId,
      active: false
    }
  }

  /** The folder a drop at `el` would land in, or null where a drop means nothing. */
  const moveDirAt = (el: HTMLElement | null): string | null => {
    if (!el) return null
    const folder = el.closest<HTMLElement>('.tree-row.folder')
    if (folder) return folder.dataset.dir ?? null
    // A file row is not a place, and neither is the header: only the blank space of the tree
    // belongs to the folder the Explorer is showing.
    if (el.closest('.tree-row')) return null
    return el.closest('.tree') ? rootDir : null
  }

  /**
   * True when the rows in flight may land in `dir`.
   *
   * The folder a row is already in is not a destination: the move would put it back where it
   * came from, which is what dropping it on its own row has to mean — nothing at all.
   */
  const canMoveTo = (dir: string) =>
    !readOnly &&
    dragPaths.current.length > 0 &&
    dragPaths.current.every(
      (path) =>
        pathKey(path) !== pathKey(dir) &&
        pathKey(parentOf(path)) !== pathKey(dir) &&
        !isUnder(dir, path)
    )

  /**
   * Lights up the folder a drop would land in. Written straight to the row's class, the same
   * way the native drop highlight is: a drag reports a position many times a second, and
   * re-rendering the tree on each of those is not worth a highlight.
   */
  const moveTargetRow = useRef<HTMLElement | null>(null)
  const markMoveTarget = (row: HTMLElement | null) => {
    if (moveTargetRow.current === row) return
    moveTargetRow.current?.classList.remove('drop-target')
    row?.classList.add('drop-target')
    moveTargetRow.current = row
  }

  /**
   * The pointer moving while a row is pressed: the gesture becomes a drag once it has gone
   * `DRAG_THRESHOLD` from where it went down, and after that every move looks for the folder
   * underneath it.
   */
  const dragMove = (e: PointerEvent) => {
    const press = dragPress.current
    if (!press) return
    if (!press.active) {
      if (
        Math.abs(e.clientX - press.x) < DRAG_THRESHOLD &&
        Math.abs(e.clientY - press.y) < DRAG_THRESHOLD
      ) {
        return
      }
      press.active = true
      // A folder's listing spells its name with a trailing separator, and a path handed to
      // the backend must not: the separator would name a folder that does not exist as such.
      dragPaths.current = press.rows.map((row) =>
        row.path.replace(/[\\/]+$/, '')
      )
      document.body.classList.add('tree-dragging')
      try {
        press.el.setPointerCapture(press.pointerId)
      } catch {
        // The row was re-read out of the tree while it was pressed. The release still
        // reaches the window, so the gesture can finish without the capture.
      }
    }
    const under = document.elementFromPoint(
      e.clientX,
      e.clientY
    ) as HTMLElement | null
    const dir = moveDirAt(under)
    if (!dir || !canMoveTo(dir)) {
      markMoveTarget(null)
      return
    }
    markMoveTarget(under?.closest<HTMLElement>('.tree-row.folder') ?? null)
  }

  /** The pointer going up: land the rows where they were let go, or drop the gesture. */
  const dragEnd = (e: PointerEvent) => {
    const press = dragPress.current
    dragPress.current = null
    document.body.classList.remove('tree-dragging')
    if (!press?.active) {
      markMoveTarget(null)
      return
    }
    // The release is followed by a click, and that click is the tail of a drag rather than
    // a request to open the row it happens to land on.
    suppressClick.current = Date.now()
    const under = document.elementFromPoint(
      e.clientX,
      e.clientY
    ) as HTMLElement | null
    const dir = moveDirAt(under)
    const paths = dragPaths.current
    const allowed = !!dir && canMoveTo(dir)
    dragPaths.current = []
    markMoveTarget(null)
    if (!dir || !allowed) return
    void runMove(paths, dir)
  }

  /** A drag that will never be released on purpose: the pointer was cancelled, or the window lost it. */
  const dragCancel = () => {
    const press = dragPress.current
    dragPress.current = null
    if (press?.active) suppressClick.current = Date.now()
    dragPaths.current = []
    document.body.classList.remove('tree-dragging')
    markMoveTarget(null)
  }

  const dragHandlers = { move: dragMove, end: dragEnd, cancel: dragCancel }
  const dragHandlersRef = useRef(dragHandlers)
  dragHandlersRef.current = dragHandlers

  /**
   * A drag inside the tree is followed on the window, not by the HTML drag events: Tauri
   * claims WebView2's whole drag-and-drop channel on Windows (`dragDropEnabled`, which is what
   * makes a file dropped from Explorer arrive as a window event), and while it does, no
   * `dragstart` ever reaches the page. Pointer events are not affected by that.
   */
  useEffect(() => {
    const move = (e: PointerEvent) => dragHandlersRef.current.move(e)
    const end = (e: PointerEvent) => dragHandlersRef.current.end(e)
    const cancel = () => dragHandlersRef.current.cancel()
    const guardClick = (e: MouseEvent) => {
      const at = suppressClick.current
      if (!at) return
      suppressClick.current = 0
      // The click a release leaves behind arrives at once; anything later is the user's.
      if (Date.now() - at > 800) return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', end, true)
    window.addEventListener('pointercancel', cancel, true)
    window.addEventListener('blur', cancel)
    window.addEventListener('click', guardClick, true)
    return () => {
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', end, true)
      window.removeEventListener('pointercancel', cancel, true)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('click', guardClick, true)
    }
  }, [])

  /**
   * The marquee selection: pressing on the blank space around the rows and dragging draws a
   * rectangle, and every row it touches joins the selection — the way the Windows Explorer
   * file list selects. A plain drag replaces the selection; holding Ctrl adds to it.
   *
   * The gesture lives on the tree container, not on the rows: rows keep their click-to-open
   * and drag-to-move gestures, and a press on one of them never reaches this handler. The
   * row rectangles are read once when the drag actually starts, so a pointer move only does
   * cheap comparisons instead of a layout read per row.
   */
  const [marquee, setMarquee] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)
  const marqueePress = useRef<{
    tree: HTMLElement
    x: number
    y: number
    pointerId: number
    /** The selection the marquee adds to: the current one with Ctrl held, empty otherwise. */
    base: Map<string, NodeTarget>
    rows: { row: HTMLElement; rect: DOMRect }[]
    active: boolean
    /** The selected keys as last painted, so an unchanged set skips the re-render. */
    keys: string
  } | null>(null)

  const marqueeMove = (e: PointerEvent) => {
    const press = marqueePress.current
    if (!press) return
    if (!press.active) {
      if (
        Math.abs(e.clientX - press.x) < DRAG_THRESHOLD &&
        Math.abs(e.clientY - press.y) < DRAG_THRESHOLD
      ) {
        return
      }
      press.active = true
      document.body.classList.add('tree-marquee')
      press.rows = Array.from(
        press.tree.querySelectorAll<HTMLElement>('.tree-row[data-path]')
      ).map((row) => ({ row, rect: row.getBoundingClientRect() }))
      try {
        press.tree.setPointerCapture(press.pointerId)
      } catch {
        // The tree was re-rendered while pressed; the window still sees the release.
      }
    }
    const left = Math.min(press.x, e.clientX)
    const top = Math.min(press.y, e.clientY)
    const right = Math.max(press.x, e.clientX)
    const bottom = Math.max(press.y, e.clientY)
    setMarquee({ left, top, width: right - left, height: bottom - top })
    const next = new Map(press.base)
    for (const { row, rect } of press.rows) {
      if (
        rect.right <= left ||
        rect.left >= right ||
        rect.bottom <= top ||
        rect.top >= bottom
      ) {
        continue
      }
      const path = row.dataset.path
      if (!path) continue
      next.set(pathKey(path), {
        path,
        name: row.dataset.name ?? path,
        isDir: row.classList.contains('folder')
      })
    }
    const keys = [...next.keys()].join('\n')
    if (keys === press.keys) return
    press.keys = keys
    setSelected(next)
  }

  const marqueeEnd = () => {
    const press = marqueePress.current
    marqueePress.current = null
    document.body.classList.remove('tree-marquee')
    if (!press) return
    if (!press.active) return
    setMarquee(null)
    setAnchor(null)
    // The release is followed by a click on the tree, which clears the selection; the
    // selection the marquee just made must survive it.
    suppressClick.current = Date.now()
  }

  const marqueeCancel = () => {
    const press = marqueePress.current
    marqueePress.current = null
    document.body.classList.remove('tree-marquee')
    setMarquee(null)
    if (press?.active) setSelected(press.base)
  }

  const marqueeHandlers = { move: marqueeMove, end: marqueeEnd, cancel: marqueeCancel }
  const marqueeHandlersRef = useRef(marqueeHandlers)
  marqueeHandlersRef.current = marqueeHandlers

  useEffect(() => {
    const move = (e: PointerEvent) => marqueeHandlersRef.current.move(e)
    const end = () => marqueeHandlersRef.current.end()
    const cancel = () => marqueeHandlersRef.current.cancel()
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', end, true)
    window.addEventListener('pointercancel', cancel, true)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', end, true)
      window.removeEventListener('pointercancel', cancel, true)
      window.removeEventListener('blur', cancel)
    }
  }, [])

  /**
   * The two gestures that bring files in from Windows Explorer. Both are window-level, not
   * DOM events: WebView2 hands a file drop to Tauri rather than to the page, and the system
   * clipboard is read by the backend. A ref keeps each listener registered once while still
   * reading the folder, the view and the callbacks as they are now.
   */
  const dropState = {
    onDropFiles: props.onDropFiles,
    onOpenDroppedFiles: props.onOpenDroppedFiles,
    onPasteFiles: props.onPasteFiles,
    onError: props.onError,
    pasteInto,
    cutRow,
    bumpFolder,
    rootDir,
    readOnly,
    view,
    visible,
    width
  }
  const dropRef = useRef(dropState)
  dropRef.current = dropState

  /**
   * The element under a drag position.
   *
   * Tauri reports physical pixels and `elementFromPoint` wants CSS ones, so the position is
   * divided by the scale factor — always, with no "try it unscaled first" fallback. At 200%
   * that fallback found a row: the doubled x still lands inside the sidebar, and the doubled y
   * lands a few rows further down, so the folder under the pointer was reported as the one
   * after it.
   */
  const elementAt = (position: {
    x: number
    y: number
  }): HTMLElement | null => {
    const scale = window.devicePixelRatio || 1
    return document.elementFromPoint(
      position.x / scale,
      position.y / scale
    ) as HTMLElement | null
  }

  /**
   * Lights up the folder a drop would land in. Written straight to the row's class rather than
   * through state: a drag reports a position many times a second, and re-rendering the tree on
   * each of those is not worth a highlight.
   */
  const dropTargetRow = useRef<HTMLElement | null>(null)
  const markDropTarget = (
    phase: string,
    position: { x: number; y: number }
  ) => {
    const clear = () => {
      dropTargetRow.current?.classList.remove('drop-target')
      dropTargetRow.current = null
    }
    // Only a drag in the air lights anything: a drop ends it, and so does leaving the window.
    if (phase !== 'enter' && phase !== 'over') {
      clear()
      return
    }
    const state = dropRef.current
    if (!state.visible || state.view !== 'explorer') {
      clear()
      return
    }
    const row =
      elementAt(position)?.closest<HTMLElement>('.tree-row.folder') ?? null
    if (row === dropTargetRow.current) return
    clear()
    row?.classList.add('drop-target')
    dropTargetRow.current = row
  }

  /**
   * The same drop reaches the page twice: once as Tauri's `tauri://drag-drop` and once as
   * `wrolp:file-drop`, emitted by the window event loop. Whichever arrives first does the
   * work; the other is the same set of paths a moment later.
   */
  const lastDrop = useRef<{ key: string; at: number } | null>(null)
  const handleFileDrop = (
    paths: string[],
    position: { x: number; y: number }
  ) => {
    if (!paths.length) return
    const key = paths.join('\u0000')
    const now = Date.now()
    if (
      lastDrop.current &&
      lastDrop.current.key === key &&
      now - lastDrop.current.at < 800
    ) {
      return
    }
    lastDrop.current = { key, at: now }
    const state = dropRef.current
    const scale = window.devicePixelRatio || 1
    const hit = elementAt(position)
    // A hit test can come back empty during a native drag, so the sidebar's own column
    // is a second way to recognise a drop over the tree.
    const overSidebar =
      state.visible &&
      (!!hit?.closest('.sidebar') || position.x / scale <= state.width)
    const dir =
      hit?.closest<HTMLElement>('[data-dir]')?.dataset.dir || state.rootDir
    // Over the Explorer the files land in the folder it names. Everywhere else — the
    // editor, the other sidebar views, a hidden sidebar — a file dropped on an editor
    // opens as a tab, which is what makes the gesture visible wherever it lands.
    if (overSidebar && state.view === 'explorer' && dir) {
      // Dropping files onto an unpacked archive would copy them into a folder the next
      // clean-up deletes; the refusal is the one the backend would give anyway.
      if (state.readOnly) {
        state.onError(t('err.archive_read_only'))
        return
      }
      void state.onDropFiles(paths, dir).then((ok) => {
        if (ok) state.bumpFolder(dir)
      })
    } else {
      state.onOpenDroppedFiles(paths)
    }
  }
  const dropHandler = useRef(handleFileDrop)
  dropHandler.current = handleFileDrop
  const dragMark = useRef(markDropTarget)
  dragMark.current = markDropTarget

  useEffect(() => {
    let alive = true
    let stopWindow: (() => void) | undefined
    let stops: ((() => void) | undefined)[] = []
    void getCurrentWindow()
      .onDragDropEvent((event) => {
        const payload = event.payload
        if (payload.type === 'drop') {
          dragMark.current('leave', payload.position)
          dropHandler.current(payload.paths, payload.position)
          return
        }
        if (payload.type === 'enter' || payload.type === 'over') {
          dragMark.current(payload.type, payload.position)
          return
        }
        // `leave`: the drag was cancelled or left the window.
        dragMark.current('leave', { x: 0, y: 0 })
      })
      .then((f) => {
        if (alive) stopWindow = f
        else f()
      })
    const subscribe = (
      event: string,
      handler: (payload: {
        paths?: string[]
        phase?: string
        x: number
        y: number
      }) => void
    ) =>
      void listen<{ paths?: string[]; phase?: string; x: number; y: number }>(
        event,
        (e) => handler(e.payload)
      ).then((f) => {
        if (alive) stops.push(f)
        else f()
      })
    subscribe('wrolp:file-drop', (payload) => {
      const position = { x: payload.x, y: payload.y }
      dragMark.current('leave', position)
      if (payload.paths?.length) dropHandler.current(payload.paths, position)
    })
    subscribe('wrolp:file-drag', (payload) => {
      dragMark.current(payload.phase ?? 'leave', { x: payload.x, y: payload.y })
    })
    return () => {
      alive = false
      stopWindow?.()
      for (const stop of stops) stop?.()
      stops = []
      dragMark.current('leave', { x: 0, y: 0 })
    }
  }, [])

  /**
   * Where the last press landed in this sidebar. A shortcut follows the last place used, and
   * a press on a row names the row itself and the folder it belongs to; a press on the blank
   * space of the tree names the folder being shown and no row.
   */
  const sidebarPress = useRef<{
    used: boolean
    dir: string | null
    row: { path: string; isDir: boolean } | null
  }>({ used: false, dir: null, row: null })
  useEffect(() => {
    const track = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null
      const row = el?.closest<HTMLElement>('.tree-row') ?? null
      const path = row?.dataset.path
      sidebarPress.current = {
        used: !!el?.closest('.sidebar'),
        dir: el?.closest<HTMLElement>('[data-dir]')?.dataset.dir ?? null,
        row: path ? { path, isDir: !!row?.classList.contains('folder') } : null
      }
    }
    window.addEventListener('pointerdown', track, true)
    return () => window.removeEventListener('pointerdown', track, true)
  }, [])

  /**
   * Ctrl+X and Ctrl+V over the tree: cut the row the last press landed in, and paste into
   * the folder it named. Both go through the same clipboard the menu uses, so a cut followed
   * by a paste is one move rather than a copy, and neither gesture reaches the editor.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const key = e.key.toLowerCase()
      if (key !== 'v' && key !== 'x') return
      const el = e.target as HTMLElement | null
      // Monaco, a rename field and any dialog keep their own paste and cut.
      if (
        el?.closest(
          'input, textarea, [contenteditable], .monaco-editor, .modal'
        )
      )
        return
      // So does the rest of the window: a shortcut aimed at the editor is not a request to
      // work on files, even when the editor happens not to hold the focus.
      if (!sidebarPress.current.used) return
      const state = dropRef.current
      if (!state.visible || state.view !== 'explorer') return
      if (key === 'x') {
        e.preventDefault()
        state.cutRow(sidebarPress.current.row)
        return
      }
      const dir = sidebarPress.current.dir || state.rootDir
      if (!dir) return
      e.preventDefault()
      void state.pasteInto(dir)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /**
   * Carry out a delete the user has confirmed. The prompt is the only thing standing
   * between the menu and this, which is why nothing else calls the caller's delete.
   * `recycle` is the answer picked in the prompt: Recycle Bin or straight off disk.
   */
  const confirmDelete = async (recycle: boolean) => {
    const target = deleting
    if (!target) return
    const gone = await props.onDelete(target, recycle)
    setDeleting(null)
    // Only a delete that happened needs the folder re-read: a refused one left the listing
    // the tree already holds correct.
    if (gone) {
      // `parentOf` answers "" for a drive or share root, where the folder holding the
      // entry is the one the Explorer itself is showing.
      bumpFolder(parentOf(target.path) || rootDir || '')
    }
  }

  /**
   * The selection, and the two gestures that build it.
   *
   * A plain click leaves it alone as far as this is concerned — it is handled by the view and
   * clears the selection — so holding more than one row always takes a modifier, which is
   * also what keeps a plain click on a row meaning "open it" for everybody else.
   */
  const toggleSelect = (target: NodeTarget) => {
    const key = pathKey(target.path)
    setSelected((prev) => {
      const next = new Map(prev)
      if (next.has(key)) next.delete(key)
      else next.set(key, target)
      return next
    })
    setAnchor(key)
  }

  /** Everything between the anchor and this row, in the order the folder draws them. */
  const selectRange = (target: NodeTarget, siblings: NodeTarget[]) => {
    const key = pathKey(target.path)
    const to = siblings.findIndex((item) => pathKey(item.path) === key)
    const from =
      anchor === null
        ? -1
        : siblings.findIndex((item) => pathKey(item.path) === anchor)
    // No anchor in this folder — a first Shift+click, or one after a click in another folder:
    // the range is then the row itself, which is the only reading that is not a guess.
    if (from < 0 || to < 0) {
      setSelected(new Map([[key, target]]))
      setAnchor(key)
      return
    }
    const [start, end] = from <= to ? [from, to] : [to, from]
    setSelected(
      new Map(
        siblings.slice(start, end + 1).map((item) => [pathKey(item.path), item])
      )
    )
  }

  const clearSelection = () => {
    setSelected(new Map())
    setAnchor(null)
  }

  /** Ctrl+click on a history row: in or out of the bulk selection, nothing opened. */
  const toggleHistSelect = (path: string) => {
    const key = pathKey(path)
    setHistSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
    setHistAnchor(key)
  }

  /** Shift+click on a history row: everything between the anchor and it, in list order. */
  const histSelectRange = (path: string) => {
    const key = pathKey(path)
    const keys = history.map((item) => pathKey(item.path))
    const to = keys.indexOf(key)
    const from = histAnchor === null ? -1 : keys.indexOf(histAnchor)
    if (from < 0 || to < 0) {
      setHistSelected(new Set([key]))
      setHistAnchor(key)
      return
    }
    const [start, end] = from <= to ? [from, to] : [to, from]
    setHistSelected(new Set(keys.slice(start, end + 1)))
  }

  /**
   * Carry out a batch the dialog has worked out, then re-read every folder an entry came
   * from: rows are listings of one folder, so those folders are the whole of what changed.
   */
  const applyBatch = async (
    items: { path: string; name: string }[]
  ): Promise<boolean> => {
    const targets = batch
    if (!targets) return false
    if (!(await props.onBatchRename(items))) return false
    const dirs = new Set<string>()
    for (const target of targets) {
      const parent = parentOf(target.path) || rootDir
      if (parent) dirs.add(parent)
    }
    for (const dir of dirs) bumpFolder(dir)
    setBatch(null)
    clearSelection()
    return true
  }

  /**
   * Open the batch dialog on everything a folder holds, without the user selecting it row by
   * row. The listing is read here rather than taken from the tree: a folder may be folded, and
   * a command that only saw the rows on screen would be a different, hidden one.
   */
  const batchFolder = async (dir: string) => {
    const list = await api.listDir(dir).catch((e) => {
      onError(errorMessage(e))
      return null
    })
    if (!list) return
    if (list.length === 0) {
      onError(t('batch.emptyFolder'))
      return
    }
    setBatch(
      list.map((entry) => ({
        path: entry.path,
        // Folders carry their trailing separator here; the dialog works on bare names.
        name: basename(entry.path),
        isDir: entry.isDir
      }))
    )
  }

  // The Explorer's own folder is one more listing, so it takes the same pair of counters any
  // other folder does: its own slot, and a request aimed at it or at something above it.
  const rootToken = rootDir
    ? Math.max(refreshed[pathKey(rootDir)] ?? 0, covers(refresh, rootDir))
    : 0

  useEffect(() => {
    if (!rootDir) {
      setEntries([])
      return
    }
    let alive = true
    // A refresh that arrives while this read is in flight re-runs the effect and `alive`
    // drops the older answer, so the last question asked is the one that gets answered.
    api
      .listDir(rootDir)
      .then((list) => {
        if (alive) setEntries(list)
      })
      .catch((e) => {
        if (!alive) return
        setEntries([])
        onError(errorMessage(e))
      })
    return () => {
      alive = false
    }
    // Re-fetch on view switch, explicit refresh and a rename in this folder. The token only
    // ever counts up, so these do not re-run for a refresh aimed somewhere else in the tree.
  }, [rootDir, onError, view, rootToken])

  /**
   * `bumpFolder` through a ref: the poll below must not restart every time the tree re-renders,
   * and the function it calls is rebuilt on each of those.
   */
  const bumpRef = useRef(bumpFolder)
  bumpRef.current = bumpFolder

  // The tree of another folder is another set of open folders: the ones registered against the
  // old root went with it.
  useEffect(() => {
    watchedDirs.current.clear()
  }, [rootDir])

  /**
   * Keep the open folders honest about the disk.
   *
   * A directory's own stamp moves when an entry inside it is created, removed or renamed, so
   * one metadata call per open folder is enough to notice a file that appeared or went behind
   * the app's back — a `git checkout`, another program's save, a terminal `rm`. Only the
   * folders on screen are asked about: a folded folder has no rows to correct, and re-reading
   * the whole tree on a timer is how a sidebar becomes a source of disk load.
   *
   * The rows that changed are re-read through the same path the refresh button uses, so the
   * expansion and the folders below stay exactly as the user left them.
   */
  useEffect(() => {
    if (!visible || view !== 'explorer' || !rootDir) return
    // The root is a listing like any other but has no folder row of its own, so nothing else
    // registers it.
    if (!watchedDirs.current.has(rootDir))
      watchedDirs.current.set(rootDir, null)
    let alive = true
    let reported = false
    const tick = async () => {
      const paths = [...watchedDirs.current.keys()]
      if (paths.length === 0) return
      // A folder that cannot be read answers 0, which is a change like any other: the re-read
      // is what makes a row disappear once its folder is gone.
      const stamps = await api.dirStamps(paths).catch((e: unknown) => {
        // Worth saying once: without this the feature simply does nothing, and a silent
        // no-op is the hardest kind of bug to report. The usual cause is a build whose
        // backend predates the command.
        if (!reported) {
          reported = true
          console.warn('explorer: folder stamps unavailable', e)
        }
        return null
      })
      if (!alive || !stamps) return
      for (const stamp of stamps) {
        const seen = watchedDirs.current.get(stamp.path)
        // Closed while the answer was on its way: nothing on screen to correct.
        if (seen === undefined) continue
        watchedDirs.current.set(stamp.path, stamp.mtime)
        if (seen !== null && seen !== stamp.mtime) bumpRef.current(stamp.path)
      }
    }
    const timer = window.setInterval(() => {
      // A window nobody is looking at has no rows to correct.
      if (!document.hidden) void tick()
    }, DIR_POLL_MS)
    // Coming back to the window is the moment a stale tree is most likely to be looked at, so
    // the next reading is taken right away rather than up to a poll later.
    const onFocus = () => void tick()
    window.addEventListener('focus', onFocus)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [visible, view, rootDir])

  // Rows of another folder are not rows of this one, so a selection does not outlive a change
  // of what the tree is showing. The history's own selection dies on the same boundary: a
  // bulk remove aimed at the list must not stay armed once the list is off screen.
  useEffect(() => {
    setSelected(new Map())
    setAnchor(null)
    setHistSelected(new Set())
    setHistAnchor(null)
  }, [view, rootDir])

  /**
   * Folded folders by `pathKey`, the user's own answer. A ref rather than state: it is read
   * only when a row is created, and remembering a fold must not re-render a tree that already
   * shows the answer. It lives here because showing another view unmounts the Explorer, and the
   * fold is about the folder rather than about the view on screen.
   */
  const folded = useRef(new Map<string, boolean>())
  const rememberFold = useCallback((key: string, value: boolean) => {
    folded.current.set(key, value)
  }, [])
  // Another root folder is another tree, so the folds that named rows of the old one are
  // dropped before the new rows are created, not after: clearing once the tree was built could
  // hand a folder of the new root a fold that was made about a same-named folder of the old one.
  const foldedRoot = useRef(rootDir)
  if (foldedRoot.current !== rootDir) {
    foldedRoot.current = rootDir
    folded.current.clear()
  }

  /**
   * Where each view was scrolled to, by name. Only the active view is mounted, so its scrollTop
   * goes with it; this is what brings the position back when the view returns.
   */
  const scrollTops = useRef(new Map<string, number>())
  const viewHost = useRef<HTMLDivElement | null>(null)

  // Scroll does not bubble, but a capture listener still reaches the element that owns the bar:
  // the view itself in one stylesheet, the Explorer's tree in another. Remembering the target's
  // position covers both without asking which one is in force.
  useEffect(() => {
    const host = viewHost.current
    if (!host) return
    const remember = (e: Event) => {
      if (!(e.target instanceof HTMLElement) || !e.target.isConnected) return
      // The Source view's Changes list scrolls on its own; its position must not stand in for the
      // sidebar's scroll when the view is restored.
      if (e.target.closest('.git-changes-scroll')) return
      scrollTops.current.set(view, e.target.scrollTop)
    }
    host.addEventListener('scroll', remember, true)
    return () => host.removeEventListener('scroll', remember, true)
  }, [view])

  useLayoutEffect(() => {
    const host = viewHost.current
    const saved = scrollTops.current.get(view)
    if (!host || saved === undefined) return
    const tree = host.querySelector<HTMLElement>('.tree')
    const apply = () => {
      host.scrollTop = saved
      if (tree) tree.scrollTop = saved
    }
    apply()
    if (saved === 0) return
    // An Explorer that comes back re-reads the folders that were open, so the height the saved
    // position needs may not exist yet. Every row that lands is a chance to put it back, and
    // the user's first gesture ends the attempt so the view never fights them.
    const observer = new MutationObserver(apply)
    observer.observe(host, { childList: true, subtree: true })
    const stop = () => observer.disconnect()
    host.addEventListener('wheel', stop, { passive: true })
    host.addEventListener('pointerdown', stop)
    host.addEventListener('keydown', stop)
    return () => {
      observer.disconnect()
      host.removeEventListener('wheel', stop)
      host.removeEventListener('pointerdown', stop)
      host.removeEventListener('keydown', stop)
    }
  }, [view])

  // The order is a view of the listing, not another read of the disk: the rows already in
  // hand are sorted again, so changing it costs a render and never a directory visit.
  const sortedEntries = useMemo(
    () => sortEntries(entries, sort),
    [entries, sort]
  )

  // The row's repository mark decides whether it has a change worth comparing: an ignored path
  // is not a change, and an unmarked path has nothing to show.
  const menuGitMark = menu?.path
    ? props.gitMarks.get(pathKey(menu.path))
    : undefined
  const menuGitChanged =
    menuGitMark !== undefined && menuGitMark.tone !== 'ignored'

  /** Put media files on the active video playlist (or default list); audio joins the default list. */
  const addToPlaylist = async (paths: string[]) => {
    if (paths.length === 0) return
    try {
      const store = await api.videoState().catch(() => null)
      const activeNamed = store
        ? (store.playlists ?? []).find(
            (item) => item.id === (store.prefs.activePlaylist ?? '')
          )
        : undefined
      const videos = paths.filter(isVideo)
      const audios = paths.filter((path) => !isVideo(path))

      if (videos.length > 0) {
        const addedCount = await api.videoPlaylistAddMany(
          activeNamed?.id ?? '',
          videos
        )
        const skipped = videos.length - addedCount
        if (addedCount > 0) {
          const suffix =
            skipped > 0 ? t('video.playlistBatchSkipped', { n: skipped }) : ''
          if (activeNamed)
            onError(
              t('video.playlistBatchAddedTo', {
                n: addedCount,
                list: activeNamed.name
              }) + suffix
            )
          else if (videos.length === 1)
            onError(t('video.playlistAdded', { name: basename(videos[0]) }))
          else onError(t('video.playlistBatchAdded', { n: addedCount }) + suffix)
        } else if (videos.length === 1) {
          onError(t('video.playlistAlready', { name: basename(videos[0]) }))
        } else {
          onError(t('video.playlistAlreadyBatch', { n: videos.length }))
        }
      }

      if (audios.length > 0) {
        let audioAdded = 0
        for (const path of audios) {
          try {
            if (await api.videoPlaylistAdd(path)) audioAdded++
          } catch {
            /* counted below as skipped */
          }
        }
        if (videos.length === 0) {
          if (audioAdded > 0) {
            const skipped = audios.length - audioAdded
            const suffix =
              skipped > 0 ? t('video.playlistBatchSkipped', { n: skipped }) : ''
            onError(
              (audios.length === 1
                ? t('video.playlistAdded', { name: basename(audios[0]) })
                : t('video.playlistBatchAdded', { n: audioAdded })) + suffix
            )
          } else if (audios.length === 1) {
            onError(t('video.playlistAlready', { name: basename(audios[0]) }))
          } else {
            onError(t('video.playlistAlreadyBatch', { n: audios.length }))
          }
        }
      }
    } catch (e) {
      onError(errorMessage(e))
    }
  }

  /** Take media files off the active playlist (or default list when none selected). */
  const removeFromPlaylist = async (paths: string[]) => {
    if (paths.length === 0) return
    try {
      const store = await api.videoState().catch(() => null)
      const activeNamed = store
        ? (store.playlists ?? []).find(
            (item) => item.id === (store.prefs.activePlaylist ?? '')
          )
        : undefined
      if (activeNamed) {
        await api.videoPlaylistRemoveMany(activeNamed.id, paths)
        onError(
          paths.length === 1
            ? t('video.playlistRemoved', { name: basename(paths[0]) })
            : t('video.playlistRemovedBatch', { n: paths.length })
        )
        return
      }
      if (paths.length === 1) {
        const path = paths[0]
        await api.videoPlaylistRemove(path, parentOf(path))
        onError(t('video.playlistRemoved', { name: basename(path) }))
        return
      }
      // Sequential on default list: each removal rewrites the same store file.
      let removedCount = 0
      let failed = 0
      for (const path of paths) {
        try {
          await api.videoPlaylistRemove(path, parentOf(path))
          removedCount++
        } catch {
          failed++
        }
      }
      if (removedCount > 0)
        onError(t('video.playlistRemovedBatch', { n: removedCount }))
      if (failed > 0) onError(t('video.playlistRemoveFailed', { n: failed }))
    } catch (e) {
      onError(errorMessage(e))
    }
  }

  /** Media paths the playlist menu item acts on: the selection when right-click landed inside it. */
  const menuPlaylistPaths =
    menu && !menu.isDir
      ? selected.size > 1 && selected.has(pathKey(menu.path))
        ? [...selected.values()]
            .filter((item) => !item.isDir && (isVideo(item.path) || isAudio(item.path)))
            .map((item) => item.path)
        : isVideo(menu.path) || isAudio(menu.path)
          ? [menu.path]
          : []
      : []

  if (!visible) return null

  return (
    <div
      className="sidebar"
      // A custom property, not a `fontSize` here: three rules set their own size, and an
      // inherited value was simply overridden by the tree's own rule, which is why a font size
      // set at this element changed nothing on screen.
      style={{ width, '--sidebar-font': `${fontSize}px` } as CSSProperties}
    >
      <div className="sidebar-head">
        <button
          className={`side-tab${view === 'explorer' ? ' active' : ''}`}
          onClick={() => onSetView('explorer')}
        >
          {t('side.explorer')}
        </button>
        <button
          className={`side-tab${view === 'history' ? ' active' : ''}`}
          onClick={() => onSetView('history')}
        >
          {t('side.history')}
        </button>
        <button
          className={`side-tab${view === 'notes' ? ' active' : ''}`}
          onClick={() => onSetView('notes')}
        >
          {t('side.notes')}
        </button>
        <button
          className={`side-tab${view === 'versions' ? ' active' : ''}`}
          onClick={() => onSetView('versions')}
        >
          {t('side.versions')}
        </button>
        <button
          className={`side-tab${view === 'git' ? ' active' : ''}`}
          onClick={() => onSetView('git')}
        >
          {t('side.git')}
        </button>
      </div>

      {view === 'explorer' && (
        <div
          // `explorer` rather than only `active`: this is the one view with a header of its own
          // above the rows, and the stylesheet pins that header and scrolls the tree instead.
          className={`side-view explorer${view === 'explorer' ? ' active' : ''}`}
          ref={viewHost}
          // Every part of the Explorer answers a right-click with the tree's own menu: the
          // path bar, the buttons and the blank space below the rows alike. The browser's menu
          // offers nothing here a text editor can do, and a native one opening over a dark
          // panel reads as a broken app. `preventDefault` is unconditional for that reason —
          // even where no folder is open yet, there is one thing worth offering.
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            // A right-click on a row is that row's business; its own handler has already
            // answered it and stopped the event.
            if ((e.target as HTMLElement).closest('.tree-row')) return
            // The root menu has no node of its own: a probe still in flight for a row must not
            // paint its local-git group under this one.
            localGitFor.current = null
            setLocalGit(null)
            setMenu({
              path: '',
              name: '',
              isDir: true,
              x: e.clientX,
              y: e.clientY
            })
          }}
        >
          <div className="side-actions">
            {/* A split button: the picker on the left, the recent-folders menu as its right
              half. They belong together because they are two ways to answer the same
              question — where the Explorer should look — and splitting one control in two
              makes the alternative a click further away than it needs to be. `mousedown` is
              stopped so the window listener that dismisses the menu cannot close it on the
              very click that opened it. */}
            <div
              className="side-split"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <button
                className="side-btn side-split-main"
                onClick={onPickFolder}
              >
                {t('side.openFolder')}
              </button>
              <div className="side-split-tail">
                <button
                  ref={foldersArrow}
                  className={`side-btn side-split-arrow${foldersOpen ? ' active' : ''}`}
                  title={t('side.recentFolders')}
                  aria-label={t('side.recentFolders')}
                  aria-expanded={foldersOpen}
                  onClick={() => {
                    // Placed on the way open, not kept up to date: the panel closes itself on
                    // the next wheel or click, so the rect cannot go stale while it is shown.
                    if (!foldersOpen) {
                      const r = foldersArrow.current?.getBoundingClientRect()
                      if (r) {
                        // Centred on the arrow, so the panel reads as the arrow's own dropdown
                        // rather than as something hanging off its left edge.
                        const mid = r.left + r.width / 2
                        const left = Math.max(
                          8,
                          Math.min(
                            mid - FOLDER_MENU_WIDTH / 2,
                            window.innerWidth - FOLDER_MENU_WIDTH - 8
                          )
                        )
                        setFoldersAt({
                          left,
                          top: r.bottom + FOLDER_MENU_CARET,
                          caret: mid - left
                        })
                      }
                    }
                    setFoldersOpen((v) => !v)
                  }}
                >
                  {/* Down, not sideways: this opens a panel below itself, and `IconTreeChevron`
                    points right because it means "expand" in the tree. */}
                  <IconChevron size={14} />
                </button>
                {foldersOpen && foldersAt && (
                  <div
                    ref={foldersPanel}
                    className="folder-menu"
                    style={
                      {
                        left: foldersAt.left,
                        top: foldersAt.top,
                        // Where the arrow's middle sits inside the panel, so the caret points at
                        // it from wherever the panel ended up after the clamp.
                        '--caret': `${foldersAt.caret}px`
                      } as CSSProperties
                    }
                  >
                    {/* The list scrolls rather than the panel, because the caret is drawn outside
                      the panel's box and a scroll container would clip it away. */}
                    <div className="folder-menu-list" role="menu">
                      {folderHistory.length === 0 ? (
                        <div className="empty">{t('side.noFolderHistory')}</div>
                      ) : (
                        folderHistory.map((item) => (
                          <div
                            key={item.path}
                            className={`ctx-item folder-item${item.exists ? '' : ' gone'}`}
                            title={
                              item.exists
                                ? item.path
                                : `${item.path} — ${t('side.folderGone')}`
                            }
                            // A folder that is not there cannot be pointed at, so the row is
                            // shown but inert: greyed, and saying why on hover rather than
                            // failing on click.
                            onClick={() => {
                              if (!item.exists) return
                              onSetRoot(item.path)
                              setFoldersOpen(false)
                            }}
                          >
                            <span className="ctx-icon">
                              <IconOpenFolder size={14} />
                            </span>
                            <span className="folder-item-name">
                              {item.name}
                            </span>
                            <button
                              className="folder-item-remove"
                              title={t('side.removeFolder')}
                              onClick={(e) => {
                                e.stopPropagation()
                                onRemoveFolder(item.path)
                              }}
                            >
                              ×
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
            <button
              className="side-btn side-btn-icon"
              title={t('side.refresh')}
              onClick={() => {
                setRefreshSpins((n) => n + 1)
                // The whole tree is the root folder's own subtree, so this is the same request
                // the root's context menu makes: every open folder re-reads and stays open.
                if (!rootDir) return
                bumpFolder(rootDir)
                // The rows a selection was made against are re-read, so it does not survive
                // the refresh; the folders' expansion does.
                clearSelection()
              }}
            >
              {/* Keyed by the press count so a second press remounts the glyph and starts the
                turn over, rather than being swallowed by an animation still running. */}
              <span
                key={refreshSpins}
                className={`side-refresh-glyph${refreshSpins ? ' spin' : ''}`}
              >
                ↻
              </span>
            </button>
          </div>
          {/* Under the picker, above the rows: where the tree is and how it is read. The sort
            control sits after "go up" because both act on the folder on screen rather than on
            where the Explorer is pointed. */}
          <div className="side-root" title={rootDir ?? undefined}>
            <NameText
              name={rootDir ?? t('side.noFolder')}
              mode="middle"
              className="side-root-path"
            />
            <button
              className="side-root-btn"
              title={
                parentDir
                  ? t('side.upToParentNamed', { name: parentName })
                  : t('side.noParent')
              }
              aria-label={t('side.upToParent')}
              disabled={!parentDir}
              onClick={() => parentDir && onSetRoot(parentDir)}
            >
              <IconGoUp size={13} />
            </button>
            <button
              ref={sortButton}
              className={`side-root-btn${sortOpen ? ' active' : ''}`}
              title={t('side.sort')}
              aria-label={t('side.sort')}
              aria-expanded={sortOpen}
              // The menu closes on a `mousedown` anywhere: without this, pressing the button
              // while it is open would close it and then reopen it.
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => {
                if (sortOpen) {
                  setSortOpen(false)
                  return
                }
                // Placed on the way open: the menu closes itself on the next wheel or click,
                // so the rect cannot go stale while it is shown.
                const r = sortButton.current?.getBoundingClientRect()
                if (r) setSortAt({ x: r.left, y: r.bottom + SORT_MENU_GAP })
                setSortOpen(true)
              }}
            >
              <IconSort size={13} />
            </button>
            <button
              className={`side-root-btn${props.showFolderCounts ? ' on' : ''}`}
              title={t('side.folderCountsToggle')}
              aria-label={t('side.folderCountsToggle')}
              aria-pressed={props.showFolderCounts}
              onClick={() =>
                props.onShowFolderCountsChange(!props.showFolderCounts)
              }
            >
              <IconCounts size={13} />
            </button>
          </div>
          {sortOpen && sortAt && (
            <div
              ref={sortMenu}
              className="ctx-menu sort-menu"
              style={sortMenuAt}
              // A press inside the menu is the menu's own business; dismissing on the way down
              // would unmount the row before its click could land.
              onMouseDown={(e) => e.stopPropagation()}
            >
              {EXPLORER_SORTS.map((value) => (
                <div
                  key={value}
                  className="ctx-item"
                  onClick={() => {
                    onSortChange(value)
                    setSortOpen(false)
                  }}
                >
                  <span>{t(SORT_LABELS[value])}</span>
                  <span className="ctx-check">{sort === value ? '✓' : ''}</span>
                </div>
              ))}
            </div>
          )}
          {/* The unpacked copy is a view, not a folder: the note says where it came from, and
            the two buttons are how to leave it — one reveals the archive, the other deletes
            the copy and goes back to the folder it lived in. */}
          {archive && rootDir && pathKey(rootDir) === pathKey(archive.dir) && (
            <div className="archive-note" title={t('side.archiveReadOnly')}>
              <span className="archive-note-text">
                {t('side.archiveNote', {
                  name: archive.name,
                  count: archive.entries,
                  size: sizeLabel(archive.bytes)
                })}
              </span>
              <button
                className="archive-note-btn"
                onClick={() => onShowArchive(archive.source)}
              >
                {t('side.archiveReveal')}
              </button>
              <button className="archive-note-btn" onClick={onCloseArchive}>
                {t('side.archiveClose')}
              </button>
            </div>
          )}
          {/* The handler the tree used to carry now sits on the whole view, so the blank
            space below the rows is covered by the same one: the round trip to the root
            folder's own row is the only way to create anything in it. */}
          {marquee &&
            createPortal(
              <div
                className="marquee-box"
                style={{
                  left: marquee.left,
                  top: marquee.top,
                  width: marquee.width,
                  height: marquee.height
                }}
              />,
              document.body
            )}
          <div
            className="tree"
            onClick={clearSelection}
            onPointerDown={(e) => {
              if (e.button !== 0) return
              const target = e.target as HTMLElement
              // Blank space starts a marquee. The empty tail of a row counts as blank, since
              // rows span the whole sidebar and the area below the list is the only other
              // place to start from; a press on a row's content keeps its click and
              // drag-to-move gestures, and inputs keep their text editing.
              if (target.closest('input, textarea, select, button')) return
              const row = target.closest('.tree-row')
              if (row && (row !== target || !(row as HTMLElement).dataset.path)) return
              marqueePress.current = {
                tree: e.currentTarget,
                x: e.clientX,
                y: e.clientY,
                pointerId: e.pointerId,
                base: e.ctrlKey || e.metaKey ? new Map(selected) : new Map(),
                rows: [],
                active: false,
                keys: ''
              }
            }}
          >
            {rootDir === null ? (
              <div className="empty">{t('side.noFolder')}</div>
            ) : (
              <>
                <TreeLevel
                  // A different folder is a different listing: remounting resets how much of
                  // it has been drawn, while a refresh of the same folder keeps the rows the
                  // user already had on screen.
                  key={rootDir}
                  entries={sortedEntries}
                  depth={0}
                  activePath={activePath}
                  nameEllipsis={nameEllipsis}
                  sort={sort}
                  onOpenPath={onOpenPath}
                  onCompare={onCompare}
                  expandLimit={expandLimit}
                  showFolderCounts={props.showFolderCounts}
                  onError={onError}
                  renaming={renaming}
                  onRename={commitRename}
                  onRenameEnd={() => setRenaming(null)}
                  creating={creating}
                  onCreate={commitCreate}
                  onCreateEnd={() => setCreating(null)}
                  refreshed={refreshed}
                  refresh={refresh}
                  watchDir={watchDir}
                  folded={folded.current}
                  onFold={rememberFold}
                  gitMarks={props.gitMarks}
                  gitDirs={props.gitDirs}
                  selected={new Set(selected.keys())}
                  onToggleSelect={toggleSelect}
                  onSelectRange={selectRange}
                  onRowPress={startDragPress}
                  onContextMenu={(target, x, y) => {
                    // A right-click outside the selection means that row alone: keeping a
                    // selection the user is not looking at would make the menu act on rows
                    // other than the one under the pointer.
                    if (!selected.has(pathKey(target.path))) {
                      setSelected(new Map())
                      setAnchor(pathKey(target.path))
                    }
                    setMenu({ ...target, x, y })
                    if (target.isDir) {
                      setArchiveHit(null)
                    } else {
                      void probeArchive(target.path)
                    }
                    void probeLocalGit(target.path)
                  }}
                />
                {creating && pathKey(creating.dir) === pathKey(rootDir) && (
                  <NewRow
                    depth={0}
                    kind={creating.kind}
                    onCommit={(name) =>
                      commitCreate(rootDir, name, creating.kind)
                    }
                    onCancel={() => setCreating(null)}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}

      {view === 'history' && (
        <div
          className={`side-view${view === 'history' ? ' active' : ''}`}
          ref={viewHost}
        >
          {history.length > 0 && (
            <div className="side-actions">
              {histSelected.size > 0 && (
                <button
                  className="side-btn"
                  onClick={() => {
                    onRemoveHistoryMany(
                      history
                        .filter((h) => histSelected.has(pathKey(h.path)))
                        .map((h) => h.path)
                    )
                    setHistSelected(new Set())
                    setHistAnchor(null)
                  }}
                >
                  {t('side.removeSelected', { n: histSelected.size })}
                </button>
              )}
              <button className="side-btn" onClick={onClearHistory}>
                {t('side.clearHistory')}
              </button>
            </div>
          )}
          {history.length === 0 ? (
            <div className="empty">{t('side.noHistory')}</div>
          ) : (
            history.map((item) => {
              const key = pathKey(item.path)
              return (
                <div
                  key={item.path}
                  className={`hist-item${histSelected.has(key) ? ' selected' : ''}`}
                  title={item.path}
                  onClick={(e) => {
                    // Multi-select rides the same modifiers as the tree: Ctrl toggles, Shift
                    // spans. A plain click keeps opening the file, but first drops a selection
                    // that would otherwise keep a bulk remove armed against rows off screen.
                    if (e.ctrlKey || e.metaKey) {
                      toggleHistSelect(item.path)
                      return
                    }
                    if (e.shiftKey) {
                      histSelectRange(item.path)
                      return
                    }
                    if (histSelected.size > 0) {
                      setHistSelected(new Set())
                      setHistAnchor(null)
                    }
                    onOpenPath(item.path)
                  }}
                >
                  <span className="hi-name">{item.name}</span>
                  <span className="hi-path">{item.path}</span>
                  <button
                    className="hist-remove"
                    title={t('side.removeHistory')}
                    onClick={(e) => {
                      e.stopPropagation()
                      onRemoveHistory(item.path)
                    }}
                  >
                    ×
                  </button>
                </div>
              )
            })
          )}
        </div>
      )}

      {/* Versions: the active file's timeline opened, everything else folded to one line. The
          list of other files comes from the store's own folders, so it costs no history walk to
          show — which is why it says when a file was last recorded rather than how many times. */}
      {view === 'versions' && (
        <div
          className={`side-view${view === 'versions' ? ' active' : ''}`}
          ref={viewHost}
        >
          {activePath && !isUntitled(activePath) ? (
            <div className="ver-current">
              <div className="ver-head" title={activePath}>
                <IconVersions size={13} />
                <span className="ver-head-name">{basename(activePath)}</span>
              </div>
              {activeVersions.length === 0 ? (
                <div className="empty">{t('ver.noneForThis')}</div>
              ) : (
                activeVersions.map((v) => (
                  <div
                    key={v.oid}
                    className="ver-item"
                    // The row truncates its note, so the whole of it belongs in the tooltip: the title
                    // it shows, the lines written under that, and the ISO instant behind the formatted
                    // time.
                    title={`${formatWhen(v.ts)}${v.message ? ` · ${v.message}` : ''}\n${v.ts}${
                      v.body ? `\n\n${v.body}` : ''
                    }`}
                  >
                    <span className="vi-when">{formatWhen(v.ts)}</span>
                    {v.message && <span className="vi-note">{v.message}</span>}
                    <span className="vi-actions">
                      <button
                        className="vi-btn"
                        title={t('ver.compare')}
                        onClick={() => onCompareVersion(activePath, v.oid)}
                      >
                        <IconCompare size={13} />
                      </button>
                      <button
                        className="vi-btn"
                        title={t('ver.restore')}
                        onClick={() => onRestoreVersion(activePath, v.oid)}
                      >
                        <IconRevert size={13} />
                      </button>
                    </span>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="empty">{t('ver.noFile')}</div>
          )}
          {others.length > 0 && (
            <>
              <div className="ver-section">{t('ver.otherFiles')}</div>
              {others.map((item) => (
                <div
                  key={item.path}
                  className="hist-item"
                  title={item.path}
                  onClick={() => onOpenPath(item.path)}
                >
                  <span className="hi-name">{item.name}</span>
                  <span className="hi-path">{formatWhen(item.latestTs)}</span>
                </div>
              ))}
            </>
          )}
        </div>
      )}

      {view === 'notes' && (
        <div
          className={`side-view notes-view${view === 'notes' ? ' active' : ''}`}
          ref={viewHost}
        >
          {props.notesPanel}
        </div>
      )}

      {view === 'git' && (
        <div
          className={`side-view${view === 'git' ? ' active' : ''}`}
          ref={viewHost}
        >
          {props.gitPanel}
        </div>
      )}

      {menu && (
        <div
          className="ctx-menu"
          ref={menuRef}
          style={{ display: 'block', left: menuAt.left, top: menuAt.top }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {/* No node was aimed at: the menu is about the folder being shown. With no folder
              open there is nothing to put anything in, so the only thing on offer is
              choosing one — which is what the panel's own button does. */}
          {!menu.path ? (
            rootDir === null ? (
              <div
                className="ctx-item"
                onClick={() => {
                  onPickFolder()
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconOpenFolder size={14} />
                </span>
                {t('side.openFolder')}
              </div>
            ) : (
              <>
                <div
                  className="ctx-item"
                  onClick={() => {
                    onBrowseImages(rootDir)
                    setMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconImage size={14} />
                  </span>
                  {t('side.menuBrowseImages')}
                </div>
                <div
                  className="ctx-item"
                  onClick={() => {
                    bumpFolder(rootDir)
                    setMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconReload size={14} />
                  </span>
                  {t('side.menuRefresh')}
                </div>
                {/* Everything below writes into the folder, so an unpacked archive offers
                    none of it: the copy is a view, and "export" is how a file leaves it. The
                    headings live inside the guard for the same reason. */}
                {!readOnly && (
                  <>
                    <div className="ctx-title">{t('menu.group.edit')}</div>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        setCreating({ dir: rootDir, kind: 'file' })
                        setMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconFilePlus size={14} />
                      </span>
                      {t('side.menuNewFile')}
                    </div>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        setCreating({ dir: rootDir, kind: 'encrypted' })
                        setMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconFileLock size={14} />
                      </span>
                      {t('enc.menuNew')}
                    </div>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        setCreating({ dir: rootDir, kind: 'dir' })
                        setMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconFolderPlus size={14} />
                      </span>
                      {t('side.menuNewFolder')}
                    </div>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        const dir = rootDir
                        setMenu(null)
                        void batchFolder(dir)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconBatchRename size={14} />
                      </span>
                      {t('side.menuBatchFolder')}
                    </div>
                    {/* The folder being shown has no row of its own, so this is the only place
                        a paste into it can be asked for. Always offered: whether the system
                        clipboard holds files is only knowable at paste time, and a row that
                        appears and disappears with another program's clipboard would be a menu
                        that changes under the cursor. */}
                    <div className="ctx-title">{t('menu.group.clipboard')}</div>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        void runPasteAny({ path: '', name: '', isDir: true })
                        setMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconPaste size={14} />
                      </span>
                      {t('side.menuPaste')}
                    </div>
                  </>
                )}
              </>
            )
          ) : (
            <>
              {/* Only a file is opened in the editor. A folder is not, so it has nothing
                  to open and no item here: "Show in Windows Explorer" below is the one
                  that acts on it. */}
              {!menu.isDir && (
                <>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      onOpenPath(menu.path)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconFile size={14} />
                    </span>
                    {t('side.menuOpen')}
                  </div>
                  {/* A picture is also an entrance to the folder's pictures: the gallery opens
                      on the one that was right-clicked rather than at the top of the list. */}
                  {isPreviewableImage(menu.path) && (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        onBrowseImages(parentOf(menu.path), menu.path)
                        setMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconImage size={14} />
                      </span>
                      {t('side.menuBrowseFolderImages')}
                    </div>
                  )}
                  {readOnly && (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        onExportFromArchive(menu.path)
                        setMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconExport size={14} />
                      </span>
                      {t('side.menuExport')}
                    </div>
                  )}
                  {/* Offered only when the bytes say it is one: an archive is read by
                      unpacking it into the app's cache and showing that copy, and an item
                      that led to "not an archive" would be a menu lying about the file. */}
                  {archiveHit &&
                    pathKey(archiveHit.path) === pathKey(menu.path) && (
                      <>
                        <div
                          className="ctx-item"
                          onClick={() => {
                            onBrowseArchive(menu.path)
                            setMenu(null)
                          }}
                        >
                          <span className="ctx-icon">
                            <IconFolder size={14} />
                          </span>
                          {t('side.menuBrowseArchive')}
                        </div>
                        {/* The gallery reads a zip's or a 7z's entries in place; tar and tar.gz
                          answer with `archive_stream_only` and this entry simply says why when
                          it is tried. */}
                        <div
                          className="ctx-item"
                          onClick={() => {
                            onBrowseArchiveImages(menu.path)
                            setMenu(null)
                          }}
                        >
                          <span className="ctx-icon">
                            <IconImage size={14} />
                          </span>
                          {t('side.menuBrowseArchiveImages')}
                        </div>
                      </>
                    )}
                  {/* Media files can join the player's playlist from here, one at a time or a
                      Ctrl/Shift multi-selection acted on together. */}
                  {menuPlaylistPaths.length > 0 ? (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        const targets = menuPlaylistPaths
                        setMenu(null)
                        void addToPlaylist(targets)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconPlus size={14} />
                      </span>
                      {menuPlaylistPaths.length > 1
                        ? t('side.menuAddToPlaylistN', {
                            n: menuPlaylistPaths.length
                          })
                        : t('side.menuAddToPlaylist')}
                    </div>
                  ) : null}
                  {menuPlaylistPaths.length > 0 ? (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        const targets = menuPlaylistPaths
                        setMenu(null)
                        void removeFromPlaylist(targets)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconClose size={14} />
                      </span>
                      {menuPlaylistPaths.length > 1
                        ? t('side.menuRemoveFromPlaylistN', {
                            n: menuPlaylistPaths.length
                          })
                        : t('video.remove')}
                    </div>
                  ) : null}
                  <div
                    className="ctx-item"
                    onClick={() => {
                      onCompare(menu.path)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconCompare size={14} />
                    </span>
                    {t('cmp.menu')}
                  </div>
                  {/* The same comparison the Source Control panel opens when its row is
                      clicked, offered straight from the Explorer row for a path git reports
                      as changed. Ignored paths are not changes and get no entry. */}
                  {menuGitChanged && (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        const target = menu.path
                        setMenu(null)
                        onGitDiff(target)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconCompareSaved size={14} />
                      </span>
                      {t('side.menuGitDiff')}
                    </div>
                  )}
                  <div
                    className="ctx-item"
                    onClick={() => {
                      onOpenSystem(menu.path)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconExternal size={14} />
                    </span>
                    {t('side.menuOpenSystem')}
                  </div>
                  {/* The bytes, for a file whose text is not the question. Offered for every
                      file: a binary one the editor refuses has no other view, and a text one
                      may still be worth reading as bytes. */}
                  <div
                    className="ctx-item"
                    onClick={() => {
                      onOpenHex(menu.path)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconHex size={14} />
                    </span>
                    {t('side.menuHex')}
                  </div>
                </>
              )}
              <div
                className="ctx-item"
                onClick={() => {
                  onReveal(menu.path)
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconReveal size={14} />
                </span>
                {t('side.menuReveal')}
              </div>
              {/* Beside the row that reveals the file in Explorer: both answer "where is
                  this and what is it", one by handing the path to Windows and one here.
                  A folder has the same facts to show, so both kinds of row offer it. */}
              <div
                className="ctx-item"
                onClick={() => {
                  setPropsFor(menu.path)
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconInfo size={14} />
                </span>
                {t('side.menuProperties')}
              </div>
              {/* Locating the folder is its own answer, like revealing a file is: it sits
                  with the other "where is this" rows rather than beside delete, where it
                  used to be. */}
              {menu.isDir && (
                <>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      onBrowseImages(menu.path)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconImage size={14} />
                    </span>
                    {t('side.menuBrowseImages')}
                  </div>
                  {/* Re-reads this folder and everything open inside it, and leaves every
                      other folder exactly as it is: the tree keeps its shape, which is what
                      the toolbar's own refresh cannot do. */}
                  <div
                    className="ctx-item"
                    onClick={() => {
                      bumpFolder(menu.path)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconReload size={14} />
                    </span>
                    {t('side.menuRefresh')}
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      onSetRoot(menu.path)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconTarget size={14} />
                    </span>
                    {t('side.menuSetRoot')}
                  </div>
                </>
              )}
              {/* Nothing in this block is offered in a read-only view, so the heading goes
                  with them rather than sitting over an empty stretch of menu. */}
              {!readOnly && (
                <div className="ctx-title">{t('menu.group.edit')}</div>
              )}
              {/* Both edits replace this menu, so the node they were aimed at is
                  remembered first. A new entry goes *into* a folder, never out of a
                  file, which is why these are offered on a folder only. */}
              {menu.isDir && (
                <>
                  {!readOnly && (
                    <>
                      <div
                        className="ctx-item"
                        onClick={() => {
                          setCreating({ dir: menu.path, kind: 'file' })
                          setMenu(null)
                        }}
                      >
                        <span className="ctx-icon">
                          <IconFilePlus size={14} />
                        </span>
                        {t('side.menuNewFile')}
                      </div>
                      <div
                        className="ctx-item"
                        onClick={() => {
                          setCreating({ dir: menu.path, kind: 'encrypted' })
                          setMenu(null)
                        }}
                      >
                        <span className="ctx-icon">
                          <IconFileLock size={14} />
                        </span>
                        {t('enc.menuNew')}
                      </div>
                      <div
                        className="ctx-item"
                        onClick={() => {
                          setCreating({ dir: menu.path, kind: 'dir' })
                          setMenu(null)
                        }}
                      >
                        <span className="ctx-icon">
                          <IconFolderPlus size={14} />
                        </span>
                        {t('side.menuNewFolder')}
                      </div>
                    </>
                  )}
                  {/* The same command as the selection's, aimed at everything the folder
                      holds: a folder is a unit of work, and picking its rows one by one to
                      say "all of them" is busywork. */}
                  {!readOnly && (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        const dir = menu.path
                        setMenu(null)
                        void batchFolder(dir)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconBatchRename size={14} />
                      </span>
                      {t('side.menuBatchFolder')}
                    </div>
                  )}
                </>
              )}
              {/* Two or more rows are a different question from one: one pattern applied to
                  each, previewed first. Offered only while the row under the pointer is part
                  of the selection, so the count and the target cannot disagree. */}
              {!readOnly &&
                selected.size >= 2 &&
                selected.has(pathKey(menu.path)) && (
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setBatch([...selected.values()])
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconBatchRename size={14} />
                    </span>
                    {t('side.menuBatchRename', { count: selected.size })}
                  </div>
                )}
              {!readOnly && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    setRenaming(pathKey(menu.path))
                    setMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconPencil size={14} />
                  </span>
                  {t('side.menuRename')}
                </div>
              )}
              {/* A file still belongs to a folder, and "all of them" is a question about that
                  folder: the same command its own row offers, aimed at the one holding this
                  file. A folder's menu already has it for the folder itself. */}
              {!readOnly && !menu.isDir && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    const dir = parentOf(menu.path) || rootDir
                    setMenu(null)
                    if (dir) void batchFolder(dir)
                  }}
                >
                  <span className="ctx-icon">
                    <IconBatchRename size={14} />
                  </span>
                  {t('side.menuBatchFolder')}
                </div>
              )}
              <div className="ctx-title">{t('menu.group.clipboard')}</div>
              {/* A copy here and a paste there, so both are offered on every row: what is
                  taken is the path, not the bytes, which is what lets a folder be copied
                  whole and pasted somewhere the tree can then show it. */}
              <div
                className="ctx-item"
                onClick={() => {
                  setClipboard({
                    path: menu.path,
                    name: menu.name,
                    isDir: menu.isDir,
                    cut: false
                  })
                  // Nothing else moves when a copy is taken, so without a word about it the
                  // menu closing would be the only sign that anything happened.
                  onError(
                    t('side.copyReady', { name: menu.name.replace(/\/$/, '') })
                  )
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconCopy size={14} />
                </span>
                {t('side.menuCopy')}
              </div>
              {!readOnly && (
                <>
                  {/* A cut is the same clipboard with a different paste: the entry is taken
                      from where it is rather than duplicated, so the word about it says so. */}
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setClipboard({
                        path: menu.path,
                        name: menu.name,
                        isDir: menu.isDir,
                        cut: true
                      })
                      onError(
                        t('side.cutReady', {
                          name: menu.name.replace(/\/$/, '')
                        })
                      )
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconCut size={14} />
                    </span>
                    {t('side.menuCut')}
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      void runPasteAny(menu)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconPaste size={14} />
                    </span>
                    {t('side.menuPaste')}
                  </div>
                </>
              )}
              {/* All four put text on the clipboard; the mark on the front sheet names which
                  text, so the rows read apart without reaching for the label. */}
              <div
                className="ctx-item"
                onClick={() => {
                  void copy(menu.name)
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconCopyName size={14} />
                </span>
                {t('side.menuCopyName')}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  void copy(menu.path)
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconCopyPath size={14} />
                </span>
                {t('side.menuCopyPath')}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  void copy(relativeToRoot(menu.path))
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconCopyRelative size={14} />
                </span>
                {t('side.menuCopyRelative')}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  void copy(parentOf(menu.path))
                  setMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconCopyParent size={14} />
                </span>
                {t('side.menuCopyParent')}
              </div>
              {localGit && (
                <>
                  <div className="ctx-title">{t('menu.group.git')}</div>
                  {!menu.isDir && localGit.tracked && (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        const target = localGit
                        setMenu(null)
                        onShowHistory(target.repoRoot, target.relPath)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconVersions size={14} />
                      </span>
                      {t('side.menuHistory')}
                    </div>
                  )}
                  {localGitActions?.ignore && (
                    <div
                      className="ctx-item"
                      onClick={() => void runLocalGit('ignore')}
                    >
                      <span className="ctx-icon">
                        <IconEyeOff size={14} />
                      </span>
                      {t('side.menuLocalIgnore')}
                    </div>
                  )}
                  {localGitActions?.gitignore && (
                    <div
                      className="ctx-item"
                      onClick={() => void runLocalGit('gitignore')}
                    >
                      <span className="ctx-icon">
                        <IconGitignore size={14} />
                      </span>
                      {t('side.menuGitignore')}
                    </div>
                  )}
                  {localGitActions?.unignore && (
                    <div
                      className="ctx-item"
                      onClick={() => void runLocalGit('unignore')}
                    >
                      <span className="ctx-icon">
                        <IconEye size={14} />
                      </span>
                      {t('side.menuUnignore')}
                    </div>
                  )}
                  {localGitActions?.assume && (
                    <div
                      className="ctx-item"
                      onClick={() => void runLocalGit('assume')}
                    >
                      <span className="ctx-icon">
                        <IconFreeze size={14} />
                      </span>
                      {t('side.menuAssume')}
                    </div>
                  )}
                  {localGitActions?.unassume && (
                    <div
                      className="ctx-item"
                      onClick={() => void runLocalGit('unassume')}
                    >
                      <span className="ctx-icon">
                        <IconThaw size={14} />
                      </span>
                      {t('side.menuUnassume')}
                    </div>
                  )}
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setMenu(null)
                      onOpenLocalSettings(localGit.repoRoot)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconLocal size={14} />
                    </span>
                    {t('side.menuLocalSettings')}
                  </div>
                </>
              )}
              {!readOnly && (
                <div className="ctx-title">{t('menu.group.danger')}</div>
              )}
              {/* Delete opens a prompt rather than acting, so the target is handed over
                  whole: it is the prompt that shows the name and calls the delete. */}
              {!readOnly && (
                <div
                  className="ctx-item ctx-danger"
                  onClick={() => {
                    setDeleting({
                      path: menu.path,
                      name: menu.name,
                      isDir: menu.isDir
                    })
                    setMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconTrash size={14} />
                  </span>
                  {t('side.menuDelete')}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {deleting && (
        <DeleteEntryDialog
          name={deleting.name.replace(/\/$/, '')}
          isDir={deleting.isDir}
          onDelete={(recycle) => void confirmDelete(recycle)}
          onCancel={() => setDeleting(null)}
        />
      )}

      {propsFor && (
        <FilePropertiesDialog
          path={propsFor}
          onClose={() => setPropsFor(null)}
        />
      )}

      {batch && (
        <BatchRenameDialog
          entries={batch}
          onApply={applyBatch}
          onCancel={() => setBatch(null)}
        />
      )}
    </div>
  )
}
