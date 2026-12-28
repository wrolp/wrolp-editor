import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode
} from 'react'
import { formatClock, formatWhen, t, translateError } from '../lib/i18n'
import { gitCommitFileRowKey, gitStatusRowKey, pathKey } from '../lib/types'
import type {
  FolderHistoryEntry,
  GitCommitFile,
  GitHooksInfo,
  GitLocalPathState,
  GitLogEntry,
  GitProgress,
  GitRefLabel,
  GitRemote,
  GitStatusEntry
} from '../lib/tauri'
import { api, copyText, errorMessage, parentOf } from '../lib/tauri'
import { badgeTone } from '../lib/gitStatus'
import { basename } from '../lib/path'
import { useMenuPlacement } from '../hooks/useMenuPlacement'
import type { NameEllipsis } from '../lib/nameEllipsis'
import NameText from './NameText'
import { LOG_PAGE_CHOICES, type GitController } from '../hooks/useGit'
import type { GitRepoRow } from '../hooks/useGitRepos'
import { buildGraph } from '../lib/gitGraph'
import GitAuthDialog from './GitAuthDialog'
import GitRemotesDialog from './GitRemotesDialog'
import GitRowMenu from './GitRowMenu'
import GraphCell from './GitGraphRow'
import {
  IconBranch,
  IconChevron,
  IconCommit,
  IconCopy,
  IconFetch,
  IconFile,
  IconFolder,
  IconList,
  IconLocal,
  IconOutline,
  IconPull,
  IconPush,
  IconReload,
  IconRemote,
  IconRevert,
  IconStage,
  IconStop,
  IconUnstage
} from './icons'

interface Props {
  /** The group folder: what the scan started from and what "initialize repository" acts on. */
  workspaceRoot: string | null
  /** The repository currently shown below the list. */
  repoRoot: string | null
  repoRows: GitRepoRow[]
  repoScanning: boolean
  repoTruncated: boolean
  /** More repositories than the Explorer decoration limit. */
  decorateCapped: boolean
  repoScanError: string | null
  onSelectRepo: (root: string) => void
  onAddRepo: () => void
  /**
   * Move the Explorer to another folder. The panel follows it: the scan runs from that folder,
   * so what is shown afterwards is that folder's repository, not an extra entry in the list.
   */
  onSwitchWorkspace: () => void
  /** Folders this group's Explorer has been pointed at, newest first. */
  folderHistory: FolderHistoryEntry[]
  /** Point the Explorer at one of those folders. */
  onOpenFolder: (dir: string) => void
  onRemoveRepo: (root: string) => void
  onRescanRepos: () => void
  onInitWorkspace: () => Promise<void>
  /** Clone a remote into the group's folder, for a folder that has no repository yet. */
  onCloneRepo: () => void
  git: GitController
  active: boolean
  /** `pathKey` of open tabs holding unsaved edits: the disk text is not what the editor shows. */
  dirtyPaths: Set<string>
  onOpenFile: (path: string) => void
  /** `root` is the repository this panel is showing, not the group folder above it. */
  onDiff: (
    file: GitStatusEntry,
    scope: 'workdir' | 'index',
    root: string | null
  ) => void
  onCommitFileDiff: (
    commit: GitLogEntry,
    file: GitCommitFile,
    root: string | null
  ) => void
  /** The status or commit-file row whose comparison is on screen, or null when none is. */
  activeDiffRow: string | null
  /** Read one changed file as the commit holds it, read-only, without its parent beside it. */
  onCommitFileVersion: (
    commit: GitLogEntry,
    file: GitCommitFile,
    root: string | null
  ) => void
  /** Open the three-way merge editor for one conflicted path. */
  onMergeConflict: (file: GitStatusEntry) => void
  onError: (message: string) => void
  /** A short sentence about something that succeeded, shown like an error but not as one. */
  onNotice: (message: string) => void
  /** Open the local Git settings dialog for one repository. */
  onOpenLocalSettings: (root: string) => void
  /** Open the full-width Git management page on this group's selected repository. */
  onOpenPage: () => void
  /** Open one commit's changed files as a new tab. */
  onOpenCommitTab: (entry: GitLogEntry, root: string | null) => void
  /** Whether the file lists group their rows by folder instead of listing whole paths. */
  treeView: boolean
  /** Switch that grouping on or off. Remembered in the settings, like the other view switches. */
  onTreeViewChange: (next: boolean) => void
  /** Whether the AI is switched on in Settings; the commit-message generator hides until then. */
  aiEnabled: boolean
  /**
   * Where a name too long for its row loses characters, the same value the tree and the tab
   * strip use. The defaults agree — the middle — so a path keeps both its head and its
   * extension without anybody choosing it.
   */
  nameEllipsis: NameEllipsis
}

type Scope = 'workdir' | 'index'

/** One letter in front of a path, the way `git status --short` writes the two columns. */
function badgeLetter(file: GitStatusEntry, scope: Scope): string {
  if (file.kind === 'conflicted') return 'U'
  return (scope === 'index' ? file.index : file.workdir) ?? '?'
}

function splitPath(path: string): { name: string; dir: string } {
  const cut = path.lastIndexOf('/')
  if (cut < 0) return { name: path, dir: '' }
  return { name: path.slice(cut + 1), dir: path.slice(0, cut) }
}

/** A remote as the two pickers show it: the name, and a mark on the stored default. */
function remoteLabel(item: GitRemote): string {
  return item.isDefault
    ? `${item.name} · ${t('git.remotes.default')}`
    : item.name
}

/** A folder in the grouped view. `path` is the repo-relative folder, and also its key. */
interface GitTreeDir {
  name: string
  path: string
  dirs: GitTreeDir[]
  files: GitStatusEntry[]
}

/**
 * Fold a flat status list into the folders its paths name.
 *
 * The status comes back sorted by path, so folders and files are created in that order and the
 * tree needs no sort of its own. A file directly in the repository root sits at the top level,
 * beside the folders rather than in a row of its own.
 */
function buildGitTree(files: GitStatusEntry[]): GitTreeDir {
  const root: GitTreeDir = { name: '', path: '', dirs: [], files: [] }
  for (const file of files) {
    const parts = file.path.split('/')
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i]
      let next = node.dirs.find((dir) => dir.name === name)
      if (!next) {
        next = {
          name,
          path: parts.slice(0, i + 1).join('/'),
          dirs: [],
          files: []
        }
        node.dirs.push(next)
      }
      node = next
    }
    node.files.push(file)
  }
  return root
}

/** Everything under a folder, which is the number its row shows. */
function countGitTree(dir: GitTreeDir): number {
  return dir.dirs.reduce(
    (n, child) => n + countGitTree(child),
    dir.files.length
  )
}

/** One row of a file list, kept flat so the list can be windowed by row. */
type GitListRow =
  | { kind: 'dir'; node: GitTreeDir; depth: number; scope: Scope }
  | { kind: 'file'; file: GitStatusEntry; depth: number; scope: Scope }

/** Lay a file list out in display order, with grouped folders ahead of the files beside them. */
function flattenGitRows(
  files: GitStatusEntry[],
  treeView: boolean,
  collapsedDirs: Record<string, boolean>,
  scope: Scope
): GitListRow[] {
  if (!treeView) {
    return files.map((file) => ({ kind: 'file', file, depth: 0, scope }))
  }
  const rows: GitListRow[] = []
  const walk = (node: GitTreeDir, depth: number) => {
    for (const dir of node.dirs) {
      rows.push({ kind: 'dir', node: dir, depth, scope })
      if (!collapsedDirs[dir.path]) walk(dir, depth + 1)
    }
    for (const file of node.files) {
      rows.push({ kind: 'file', file, depth, scope })
    }
  }
  walk(buildGitTree(files), 0)
  return rows
}

/**
 * Fallback heights until the probe in the panel reads the ones the stylesheet actually gives.
 * They match the default `.git-row` and `.git-row.git-dir-row` boxes.
 */
const FILE_ROW_HEIGHT = 26
const DIR_ROW_HEIGHT = 22
/** Pixels drawn above and below the visible band so a fast wheel never reveals blank space. */
const ROW_OVERSCAN_PX = 320

/** First index of a prefix-sum array whose value is at least `value`. */
function lowerBound(prefix: Float64Array, value: number): number {
  let lo = 0
  let hi = prefix.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (prefix[mid] < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * A file list that only mounts the rows near the viewport.
 *
 * A repository with thousands of untracked files used to mount every row at once — thousands of
 * name labels and their observers — and every switch of the sidebar's view tab rebuilt them from
 * scratch. The rows above and below the band are stand-in blocks of the same height, so the
 * scrollbar still measures the whole list.
 */
function WindowedGitRows({
  rows,
  heights,
  active,
  renderRow
}: {
  rows: GitListRow[]
  heights: { file: number; dir: number }
  active: boolean
  renderRow: (row: GitListRow) => ReactNode
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLElement | null>(null)
  const prefix = useMemo(() => {
    const sums = new Float64Array(rows.length + 1)
    for (let i = 0; i < rows.length; i += 1) {
      sums[i + 1] =
        sums[i] + (rows[i].kind === 'dir' ? heights.dir : heights.file)
    }
    return sums
  }, [rows, heights])
  // The band is mirrored in a ref so the layout effect below can re-measure after every render
  // without scheduling an update of its own; setting state on every render, even with the same
  // value, made React hit its update-depth limit as soon as anything re-rendered the panel.
  const bandRef = useRef({ start: 0, end: 0 })
  const [band, setBand] = useState({ start: 0, end: 0 })
  const update = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const host = hostRef.current ?? scrollHost(el)
    if (!host) return
    hostRef.current = host
    const total = rows.length
    if (total === 0) {
      const cur = bandRef.current
      if (cur.start !== 0 || cur.end !== 0) {
        const next = { start: 0, end: 0 }
        bandRef.current = next
        setBand(next)
      }
      return
    }
    const listTop =
      el.getBoundingClientRect().top -
      host.getBoundingClientRect().top +
      host.scrollTop
    const top = host.scrollTop - listTop
    const bottom = top + host.clientHeight
    const start = Math.max(
      0,
      Math.min(total, lowerBound(prefix, top - ROW_OVERSCAN_PX) - 1)
    )
    const end = Math.max(
      start,
      Math.min(total, lowerBound(prefix, bottom + ROW_OVERSCAN_PX) + 1)
    )
    const cur = bandRef.current
    if (cur.start === start && cur.end === end) return
    const next = { start, end }
    bandRef.current = next
    setBand(next)
  }, [prefix, rows.length])

  useLayoutEffect(() => {
    if (!active || rows.length === 0) return
    const el = listRef.current
    if (!el) return
    const host = scrollHost(el)
    if (!host) return
    hostRef.current = host
    host.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    const observer = new ResizeObserver(update)
    observer.observe(host)
    update()
    return () => {
      host.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      observer.disconnect()
      if (hostRef.current === host) hostRef.current = null
    }
  }, [active, rows.length, update])

  // Sections above a list can fold or change height without moving the scroll position; re-ask
  // where the list starts after every render. `update` returns without touching state when the
  // band has not moved, so this only writes back when the visible rows actually change.
  useLayoutEffect(() => {
    if (active) update()
  })

  const total = rows.length
  const start = Math.min(band.start, total)
  const end = Math.min(Math.max(band.end, start), total)
  return (
    <div ref={listRef}>
      <div style={{ height: prefix[start] }} aria-hidden="true" />
      {rows.slice(start, end).map((row) => renderRow(row))}
      <div style={{ height: prefix[total] - prefix[end] }} aria-hidden="true" />
    </div>
  )
}

/**
 * The Changes list with a fading overlay scrollbar of its own.
 *
 * Chromium paints scrollbar pseudo-elements without transitions, so a native bar can only switch
 * on and off. This hides the native bar and draws a thumb that follows the scroll position above
 * the list; the stylesheet fades it in on hover or keyboard focus and starts fading it out a
 * second after the pointer leaves. Being an overlay, it never takes width from the rows.
 */
function ChangesScroll({ children }: { children: ReactNode }) {
  const shellRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const shell = shellRef.current
    const host = hostRef.current
    const thumb = thumbRef.current
    if (!shell || !host || !thumb) return
    let frame = 0
    const sync = () => {
      frame = 0
      const overflow = host.scrollHeight - host.clientHeight
      shell.dataset.scrollable = overflow > 0 ? 'true' : 'false'
      if (overflow <= 0) return
      const track = host.clientHeight
      const height = Math.min(
        track,
        Math.max(24, Math.round(track * (track / host.scrollHeight)))
      )
      const top = (host.scrollTop / overflow) * (track - height)
      thumb.style.height = `${height}px`
      thumb.style.transform = `translateY(${Math.round(top)}px)`
    }
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(sync)
    }
    host.addEventListener('scroll', schedule, { passive: true })
    const observer = new ResizeObserver(schedule)
    observer.observe(host)
    // The rows are windowed, so the list's height changes as folds and file counts do; watching
    // the content box keeps the thumb's size and reach in step with the real scroll range.
    const content = host.firstElementChild
    if (content) observer.observe(content)
    sync()
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      host.removeEventListener('scroll', schedule)
      observer.disconnect()
    }
  }, [])

  return (
    <div ref={shellRef} className="git-changes-shell">
      <div ref={hostRef} className="git-changes-scroll">
        {children}
      </div>
      <div ref={thumbRef} className="git-changes-thumb" aria-hidden="true" />
    </div>
  )
}

/**
 * Two off-screen rows that report the real heights of the list's file and folder rows. Measuring
 * them instead of hard-coding keeps compact density and a changed sidebar font in step with the
 * window's sums.
 */
function GitRowProbe({
  onHeights
}: {
  onHeights: (file: number, dir: number) => void
}) {
  const fileRef = useRef<HTMLDivElement>(null)
  const dirRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const measure = () => {
      const file = fileRef.current?.getBoundingClientRect().height ?? 0
      const dir = dirRef.current?.getBoundingClientRect().height ?? 0
      if (file > 0 && dir > 0) onHeights(file, dir)
    }
    measure()
    const observer = new ResizeObserver(measure)
    if (fileRef.current) observer.observe(fileRef.current)
    if (dirRef.current) observer.observe(dirRef.current)
    return () => observer.disconnect()
  }, [onHeights])
  return (
    <div className="git-row-probe" aria-hidden="true">
      <div ref={fileRef} className="git-row">
        <span className="git-badge M">M</span>
        <span className="git-name pinned">
          <span className="name-ghost">x</span>
        </span>
        <span className="git-dir pinned">
          <span className="name-ghost">y</span>
        </span>
        <span className="git-actions">
          <span className="git-action">
            <IconStage size={13} />
          </span>
          <span className="git-action">
            <IconRevert size={13} />
          </span>
          <span className="git-action">
            <IconFile size={13} />
          </span>
        </span>
      </div>
      <div ref={dirRef} className="git-row git-dir-row">
        <span className="git-chev">
          <IconChevron size={11} />
        </span>
        <span className="git-folder">
          <IconFolder size={13} />
        </span>
        <span className="git-name pinned">
          <span className="name-ghost">x</span>
        </span>
        <span className="git-count">1</span>
      </div>
    </div>
  )
}

/** How many actions fit in the header row; the rest move into the overflow menu. */
const HEAD_ACTIONS = 8

/** One log row's height. `.git-log-row` in the stylesheet is 22px, and a window needs the number. */
const LOG_ROW_HEIGHT = 22
/** Rows drawn above and below the visible band so a fast wheel does not show blank space. */
const LOG_OVERSCAN = 5

/**
 * The nearest ancestor that scrolls vertically.
 *
 * The history is not a scroll container of its own: the sidebar view holding the panel is the
 * one that scrolls, so the window is worked out inside that element rather than the panel.
 */
function scrollHost(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
    node = node.parentElement
  }
  return null
}

/**
 * One button in the panel header. `anchor` is whatever was clicked, so an action that opens a
 * menu can put it under the control the user actually pressed — the row's button or the "…".
 */
interface HeadAction {
  key: string
  label: string
  icon: ReactNode
  disabled?: boolean
  run: (anchor: HTMLElement) => void
}

function progressText(progress: GitProgress): string {
  switch (progress.phase) {
    case 'starting':
      return t('git.progressStarting')
    case 'receiving':
      return progress.total > 0
        ? t('git.progressReceiving', {
            received: progress.received,
            total: progress.total
          })
        : t('git.progressReceivingUnknown', { bytes: progress.bytes })
    case 'sending':
      return t('git.progressSending', {
        sent: progress.received,
        total: progress.total
      })
    case 'message':
      return progress.text ?? ''
    case 'merging':
      return t('git.progressMerging')
    case 'writing':
      return t('git.progressWriting')
    case 'canceling':
      return t('git.progressCanceling')
    default:
      return t('git.progressDone')
  }
}

export default function GitPanel({
  workspaceRoot,
  repoRoot,
  repoRows,
  repoScanning,
  repoTruncated,
  decorateCapped,
  repoScanError,
  onSelectRepo,
  onAddRepo,
  onSwitchWorkspace,
  folderHistory,
  onOpenFolder,
  onRemoveRepo,
  onRescanRepos,
  onInitWorkspace,
  onCloneRepo,
  git,
  active,
  dirtyPaths,
  onOpenFile,
  onDiff,
  onCommitFileDiff,
  activeDiffRow,
  onCommitFileVersion,
  onMergeConflict,
  onError,
  onNotice,
  onOpenLocalSettings,
  onOpenPage,
  onOpenCommitTab,
  treeView,
  onTreeViewChange,
  aiEnabled,
  nameEllipsis
}: Props) {
  const [message, setMessage] = useState('')
  /**
   * Folders the grouped view has closed. Keyed by repository-relative folder, and kept here
   * rather than in the settings: which folders somebody happens to have collapsed is a state of
   * this reading, not a preference of theirs.
   */
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>(
    {}
  )
  /**
   * Whether this repository has hooks. A commit with any of them is made by the system `git`
   * (libgit2 never runs hooks), so the box says so instead of letting the user wonder why a
   * formatter did or did not touch the staged files. Stored with the root it was read for:
   * the previous repository's answer must not stand in for the new one while its read is
   * still in flight, or the line reads as "the switch did not happen".
   */
  const [hooks, setHooks] = useState<{
    root: string
    info: GitHooksInfo
  } | null>(null)
  const [amend, setAmend] = useState(false)
  /** The message HEAD had when amend was turned on, so switching it off can drop just that text. */
  const [amendBase, setAmendBase] = useState('')
  const amendSeq = useRef(0)
  const [branchesOpen, setBranchesOpen] = useState(false)
  const [newBranch, setNewBranch] = useState('')
  /** The right-click menu on a branch row: switch, delete (local) and copy the name. */
  const [branchMenu, setBranchMenu] = useState<{
    x: number
    y: number
    name: string
    remote: boolean
    current: boolean
  } | null>(null)
  const branchMenuRef = useRef<HTMLDivElement>(null)
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [rowHeights, setRowHeights] = useState({
    file: FILE_ROW_HEIGHT,
    dir: DIR_ROW_HEIGHT
  })
  const onRowHeights = useCallback((file: number, dir: number) => {
    setRowHeights((current) =>
      Math.abs(current.file - file) < 0.25 &&
      Math.abs(current.dir - dir) < 0.25
        ? current
        : { file, dir }
    )
  }, [])
  const [discardAsk, setDiscardAsk] = useState<GitStatusEntry[] | null>(null)
  const [abortAsk, setAbortAsk] = useState(false)
  const [identityName, setIdentityName] = useState('')
  const [identityEmail, setIdentityEmail] = useState('')
  // Open by default: on a repository, the history is the thing the panel is opened to read, and
  // the section only reads it once the view is actually on screen (`active` below), so a closed
  // view still costs nothing.
  const [logOpen, setLogOpen] = useState(true)
  const [logAsked, setLogAsked] = useState(false)
  /** The slice of the history drawn while no commit is expanded, and the element it starts at. */
  const [logWindow, setLogWindow] = useState({ start: 0, end: 0 })
  const logRowsRef = useRef<HTMLDivElement>(null)
  /** The scrolling sidebar found once, rather than looked up on every scroll event. */
  const logHostRef = useRef<HTMLElement | null>(null)
  /** The repository whose remote addresses are being edited. */
  const [remotesOpen, setRemotesOpen] = useState(false)
  /** A branch delete waiting for a modal answer; `unmerged` turns it into "delete anyway". */
  const [confirmDelete, setConfirmDelete] = useState<{
    name: string
    unmerged: boolean
  } | null>(null)
  /** A tag delete and a reset, confirmed through the same dialog as the branch delete. */
  const [tagAsk, setTagAsk] = useState<{ name: string } | null>(null)
  const [resetAsk, setResetAsk] = useState<{
    oid: string
    mode: 'soft' | 'mixed' | 'hard'
  } | null>(null)
  /** The create dialog: a branch or tag, from HEAD or from a commit the reader right-clicked. */
  const [create, setCreate] = useState<{
    kind: 'branch' | 'tag'
    from: string | null
  } | null>(null)
  const [createName, setCreateName] = useState('')
  const [createMessage, setCreateMessage] = useState('')
  const [createCheckout, setCreateCheckout] = useState(true)
  const [commitOpen, setCommitOpen] = useState<string | null>(null)
  const [commitFiles, setCommitFiles] = useState<GitCommitFile[]>([])
  const [commitFilesLoading, setCommitFilesLoading] = useState(false)
  /** The row whose local-only menu is open, and the probe's answer for it. */
  const [rowMenu, setRowMenu] = useState<{
    file: GitStatusEntry
    x: number
    y: number
  } | null>(null)
  const [rowLocal, setRowLocal] = useState<GitLocalPathState | null>(null)
  const rowMenuFor = useRef<string | null>(null)
  /** The commit row whose own menu is open. */
  const [commitMenu, setCommitMenu] = useState<{
    entry: GitLogEntry
    x: number
    y: number
  } | null>(null)
  const commitMenuRef = useRef<HTMLDivElement>(null)
  const commitMenuAt = useMenuPlacement(commitMenu, commitMenuRef)
  /** A file row under an expanded commit, right-clicked for its own menu. */
  const [commitFileMenu, setCommitFileMenu] = useState<{
    entry: GitLogEntry
    file: GitCommitFile
    x: number
    y: number
  } | null>(null)
  const commitFileMenuRef = useRef<HTMLDivElement>(null)
  const commitFileMenuAt = useMenuPlacement(commitFileMenu, commitFileMenuRef)
  /** Whether the right-clicked commit file is still present in the working tree. */
  const [commitFileExists, setCommitFileExists] = useState<boolean | null>(null)
  const commitFileMenuFor = useRef<string | null>(null)
  /** A name badge on a history row, with the branch or tag it stands for already resolved. */
  const [refMenu, setRefMenu] = useState<{
    name: string
    kind: GitRefLabel['kind']
    oid: string
    x: number
    y: number
  } | null>(null)
  const refMenuRef = useRef<HTMLDivElement>(null)
  const refMenuAt = useMenuPlacement(refMenu, refMenuRef)
  /** The recent-folders menu under the switch button, plus "pick another folder" behind it. */
  const [folderMenu, setFolderMenu] = useState<{ x: number; y: number } | null>(
    null
  )
  const folderMenuRef = useRef<HTMLDivElement>(null)
  const folderBtnRef = useRef<HTMLButtonElement>(null)
  const folderMenuAt = useMenuPlacement(folderMenu, folderMenuRef)
  /** The header row and what it measures itself against when deciding what still fits. */
  const headRowRef = useRef<HTMLDivElement>(null)
  const headBranchRef = useRef<HTMLButtonElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const [fitted, setFitted] = useState(HEAD_ACTIONS)
  const [headMenu, setHeadMenu] = useState<{ x: number; y: number } | null>(
    null
  )
  const headMenuRef = useRef<HTMLDivElement>(null)
  const headMenuAt = useMenuPlacement(headMenu, headMenuRef)
  /** The "+" menu: an existing folder to add, or a remote to clone into this one. */
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null)
  const addMenuRef = useRef<HTMLDivElement>(null)
  const addMenuAt = useMenuPlacement(addMenu, addMenuRef)
  /** The push menu: the branch alone, with every tag, or forced. */
  const [pushMenu, setPushMenu] = useState<{ x: number; y: number } | null>(
    null
  )
  const pushMenuRef = useRef<HTMLDivElement>(null)
  const pushMenuAt = useMenuPlacement(pushMenu, pushMenuRef)
  /** The force-push question, and whether the answer sends the tags along. */
  const [forcePushOpen, setForcePushOpen] = useState(false)
  const [forcePushTags, setForcePushTags] = useState(false)
  /** The pull menu: which remote to pull from, asked when the repository has several. */
  const [pullMenu, setPullMenu] = useState<{ x: number; y: number } | null>(null)
  const pullMenuRef = useRef<HTMLDivElement>(null)
  const pullMenuAt = useMenuPlacement(pullMenu, pullMenuRef)
  /** The list as it is this render, for the measurement effect, which must not re-run per render. */
  const headActionsRef = useRef<HeadAction[]>([])

  useEffect(() => {
    if (!folderMenu) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (
        folderMenuRef.current?.contains(target) ||
        folderBtnRef.current?.contains(target)
      )
        return
      setFolderMenu(null)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [folderMenu])

  useEffect(() => {
    if (!headMenu) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (
        headMenuRef.current?.contains(target) ||
        moreBtnRef.current?.contains(target)
      )
        return
      setHeadMenu(null)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [headMenu])

  useEffect(() => {
    if (!addMenu) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (addMenuRef.current?.contains(target)) return
      setAddMenu(null)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [addMenu])

  useEffect(() => {
    if (!pushMenu) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (pushMenuRef.current?.contains(target)) return
      setPushMenu(null)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [pushMenu])

  // The pull menu closes the same way as its sibling: a click anywhere outside it.
  useEffect(() => {
    if (!pullMenu) return
    const close = (event: MouseEvent) => {
      if (pullMenuRef.current?.contains(event.target as Node)) return
      setPullMenu(null)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [pullMenu])

  // The branch menu closes the same way: a click anywhere outside it, or Escape.
  useEffect(() => {
    if (!branchMenu) return
    const close = (event: MouseEvent) => {
      if (
        branchMenuRef.current &&
        !branchMenuRef.current.contains(event.target as Node)
      ) {
        setBranchMenu(null)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBranchMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [branchMenu])

  const openBranchMenu = (
    event: ReactMouseEvent,
    name: string,
    remote: boolean,
    current: boolean
  ) => {
    event.preventDefault()
    event.stopPropagation()
    setBranchMenu({ x: event.clientX, y: event.clientY, name, remote, current })
  }

  /** Accept the delete dialog; a not-merged branch re-opens it as "delete anyway". */
  const runDeleteConfirm = () => {
    if (!confirmDelete) return
    const { name, unmerged } = confirmDelete
    setConfirmDelete(null)
    void git.deleteBranch(name, unmerged).then((result) => {
      if (result.unmerged) setConfirmDelete({ name, unmerged: true })
    })
  }

  const openCreate = (kind: 'branch' | 'tag', from: string | null) => {
    setCreateName('')
    setCreateMessage('')
    setCreateCheckout(true)
    setCreate({ kind, from })
  }

  const runCreate = async () => {
    if (!create) return
    const name = createName.trim()
    if (!name) return
    const from = create.from
    setCreate(null)
    if (create.kind === 'branch') await git.createBranch(name, createCheckout, from)
    else await git.createTag(name, createMessage.trim() || null, from)
  }

  // A different folder is a different repository; a half-typed message and a pending discard
  // question from the old one must not carry over.
  useEffect(() => {
    setMessage('')
    setCommitMenu(null)
    setAmend(false)
    setAmendBase('')
    amendSeq.current += 1
    setBranchesOpen(false)
    setDiscardAsk(null)
    // Back to the default for the new repository rather than to what the last one was left at.
    setLogOpen(true)
    setLogAsked(false)
    setConfirmDelete(null)
    setCommitOpen(null)
    setCommitFiles([])
    setAbortAsk(false)
    setIdentityName('')
    setIdentityEmail('')
    setRemotesOpen(false)
    setPullMenu(null)
  }, [repoRoot])

  // Hooks belong to the repository: re-read them when the panel switches to another one, and
  // again when the panel is shown, since a hook may have been added by another tool meanwhile.
  useEffect(() => {
    if (!repoRoot || !active) {
      setHooks(null)
      return
    }
    let cancelled = false
    void api
      .gitHooks(repoRoot)
      .then((info) => {
        if (!cancelled) setHooks({ root: repoRoot, info })
      })
      .catch(() => {
        // A repository that cannot be read has no hooks to honour; the commit itself will say.
        if (!cancelled) setHooks(null)
      })
    return () => {
      cancelled = true
    }
  }, [repoRoot, active])
  const repoHooks = hooks && hooks.root === repoRoot ? hooks.info : null

  useEffect(() => {
    // A list already in hand is left as it is: the panel is remounted whenever its view is
    // shown again, and re-reading the first page would throw away the pages already loaded.
    if (logOpen && active && git.status && !logAsked && git.log.length === 0) {
      setLogAsked(true)
      void git.loadLog()
    }
  }, [logOpen, active, git.status, logAsked, git.log.length, git.loadLog])

  const status = git.status
  const stagedFiles = useMemo(
    () =>
      status?.files.filter(
        (f) => f.kind !== 'conflicted' && f.index !== null
      ) ?? [],
    [status]
  )
  // A path can be in both lists at once (`M` in the index and `M` in the working tree), and it
  // must be: the two halves are different changes, and one button cannot stage the other.
  const changedFiles = useMemo(
    () =>
      status?.files.filter(
        (f) => f.kind !== 'conflicted' && f.workdir !== null
      ) ?? [],
    [status]
  )
  const conflictedFiles = useMemo(
    () => status?.files.filter((f) => f.kind === 'conflicted') ?? [],
    [status]
  )
  const stagedRows = useMemo(
    () => flattenGitRows(stagedFiles, treeView, collapsedDirs, 'index'),
    [stagedFiles, treeView, collapsedDirs]
  )
  const changedRows = useMemo(
    () => flattenGitRows(changedFiles, treeView, collapsedDirs, 'workdir'),
    [changedFiles, treeView, collapsedDirs]
  )

  /**
   * The graph for every commit the panel holds.
   *
   * Laid out over the whole array rather than page by page: the list is append-only and capped at
   * a few hundred rows, so re-laying it out on each append is cheap, and it cannot drift from the
   * array after a refresh the way a carried lane state could.
   */
  const graphRows = useMemo(
    () =>
      logOpen
        ? buildGraph(
            git.log.map((entry) => ({
              oid: entry.oid,
              parents: entry.parents
            }))
          ).rows
        : [],
    [logOpen, git.log]
  )

  /**
   * Whether the history can be scrolled as a fixed-height window.
   *
   * An expanded commit carries file rows of their own, so its section no longer answers to one
   * row height. That case, and the moment before those rows are known, is drawn whole: the expansion
   * is the part that has to be exact, and it is a single row rather than the length of the log.
   */
  const windowedLog =
    logOpen && commitOpen === null && !commitFilesLoading && git.log.length > 0

  /** Work out which rows the scrolling sidebar is showing, from the list's place inside it. */
  const updateLogWindow = useCallback(() => {
    const rows = logRowsRef.current
    if (!rows) return
    const host = logHostRef.current ?? scrollHost(rows)
    if (!host) return
    logHostRef.current = host
    const listTop =
      rows.getBoundingClientRect().top -
      host.getBoundingClientRect().top +
      host.scrollTop
    const top = Math.max(0, host.scrollTop - listTop)
    const bottom = Math.max(0, host.scrollTop + host.clientHeight - listTop)
    const total = git.log.length
    const start = Math.max(0, Math.floor(top / LOG_ROW_HEIGHT) - LOG_OVERSCAN)
    const end = Math.min(
      total,
      Math.ceil(bottom / LOG_ROW_HEIGHT) + LOG_OVERSCAN
    )
    setLogWindow((current) =>
      current.start === start && current.end === end ? current : { start, end }
    )
  }, [git.log.length])

  useLayoutEffect(() => {
    if (!windowedLog || !active) return
    const rows = logRowsRef.current
    if (!rows) return
    const host = scrollHost(rows)
    if (!host) return
    logHostRef.current = host
    updateLogWindow()
    host.addEventListener('scroll', updateLogWindow, { passive: true })
    window.addEventListener('resize', updateLogWindow)
    const observer = new ResizeObserver(updateLogWindow)
    observer.observe(host)
    return () => {
      host.removeEventListener('scroll', updateLogWindow)
      window.removeEventListener('resize', updateLogWindow)
      observer.disconnect()
      if (logHostRef.current === host) logHostRef.current = null
    }
  }, [
    windowedLog,
    active,
    updateLogWindow,
    folded,
    repoRows.length,
    repoTruncated,
    decorateCapped
  ])

  const logTotal = git.log.length
  const logStart = Math.min(logWindow.start, logTotal)
  const logEnd = Math.min(Math.max(logWindow.end, logStart), logTotal)

  const head = status?.repo.head
  const busy = git.busy !== null
  const merging = status?.repo.state === 'merge'
  // A merge commit records that the branches met even when the resolution equals HEAD, so it
  // needs no staged text — only the absence of unresolved conflicts.
  const canAmend = amend && !!head && !head.unborn && !merging
  const canCommit =
    !!message.trim() &&
    !busy &&
    // Staged text does not make a merge committable while any conflict stage remains.
    !(merging && conflictedFiles.length > 0) &&
    // A message-only amend is a real amend: it needs no staged text.
    (stagedFiles.length > 0 || merging || canAmend)

  /**
   * The remote the buttons start from: the stored default, else the branch's upstream, else
   * `origin`, else the first — the same order the backend resolves a missing name with. A
   * repository with several remotes asks per click instead of keeping a picker on screen.
   */
  const homeRemote = useMemo(() => {
    const upstream = head?.upstream?.split('/')[0]
    return (
      git.remotes.find((item) => item.isDefault)?.name ??
      git.remotes.find((item) => item.name === upstream)?.name ??
      git.remotes.find((item) => item.name === 'origin')?.name ??
      git.remotes[0]?.name ??
      null
    )
  }, [git.remotes, head?.upstream])

  const manyRemotes = git.remotes.length > 1

  /**
   * The remote pickers list the stored default first, so the row a plain click falls back to is
   * the first one read; the others keep the order the config gave them.
   */
  const orderedRemotes = useMemo(() => {
    const preferred = git.remotes.filter((item) => item.isDefault)
    return preferred.length
      ? [...preferred, ...git.remotes.filter((item) => !item.isDefault)]
      : git.remotes
  }, [git.remotes])

  const doPull = async (target: string | null) => {
    const result = await git.pullRemote(target)
    if (!result) return
    const key =
      result.result === 'up_to_date'
        ? 'git.pullUpToDate'
        : result.result === 'fast_forward'
          ? 'git.pullFastForward'
          : result.result === 'merged'
            ? 'git.pullMerged'
            : 'git.pullConflicted'
    onNotice(t(key, { n: result.conflicted.length }))
  }

  const doPush = async (
    target: string | null,
    options: { tags?: boolean; force?: boolean } = {}
  ) => {
    if (await git.pushRemote(target, options)) onNotice(t('git.pushDone'))
  }

  /** Which remote to pull from: one remote needs no question, several open a menu. */
  const askPull = (anchor: HTMLElement) => {
    if (git.remotes.length <= 1) {
      void doPull(homeRemote)
      return
    }
    if (pullMenu) {
      setPullMenu(null)
      return
    }
    const rect = anchor.getBoundingClientRect()
    setPullMenu({ x: rect.left, y: rect.bottom + 2 })
  }

  /** The push button's menu, opened under it: plain, with tags, or forced. */
  const openPushMenu = (anchor: HTMLElement) => {
    if (pushMenu) {
      setPushMenu(null)
      return
    }
    const rect = anchor.getBoundingClientRect()
    setPushMenu({ x: rect.left, y: rect.bottom + 2 })
  }

  const suggestedUser = git.auth?.credentials.find(
    (credential) => credential.host === git.authAsk?.host
  )?.username

  const openRowMenu = (
    event: ReactMouseEvent<HTMLDivElement>,
    file: GitStatusEntry
  ) => {
    event.preventDefault()
    event.stopPropagation()
    const wanted = pathKey(file.abs)
    rowMenuFor.current = wanted
    setRowLocal(null)
    setRowMenu({ file, x: event.clientX, y: event.clientY })
    void api
      .gitLocalState(file.abs)
      .then((state) => {
        if (rowMenuFor.current === wanted) setRowLocal(state)
      })
      .catch(() => {
        if (rowMenuFor.current === wanted) setRowLocal(null)
      })
  }

  const closeRowMenu = useCallback(() => {
    rowMenuFor.current = null
    setRowMenu(null)
    setRowLocal(null)
  }, [])

  /**
   * Open a commit file's small menu. The file's working-tree copy is probed once, when the menu
   * opens, so "Open file" is only offered for a path that is actually on disk now — a file a
   * historical commit deleted (or that a later commit renamed away) is not clickable here.
   */
  const openCommitFileMenu = (
    event: ReactMouseEvent<HTMLDivElement>,
    entry: GitLogEntry,
    file: GitCommitFile
  ) => {
    event.preventDefault()
    event.stopPropagation()
    const wanted = `${entry.oid}:${file.path}`
    commitFileMenuFor.current = wanted
    setCommitFileExists(null)
    setCommitFileMenu({ entry, file, x: event.clientX, y: event.clientY })
    void api
      .statFile(file.abs)
      .then((stat) => {
        if (commitFileMenuFor.current === wanted)
          setCommitFileExists(stat !== null)
      })
      .catch(() => {
        // A stat that cannot even run reads as "not there": safer than offering an open that
        // is about to fail, and `statFile`'s own contract reserves null for "missing".
        if (commitFileMenuFor.current === wanted) setCommitFileExists(false)
      })
  }

  const closeCommitFileMenu = useCallback(() => {
    commitFileMenuFor.current = null
    setCommitFileMenu(null)
    setCommitFileExists(null)
  }, [])

  /** Run one local-only action and say what happened; `run` already reports failures. */
  const runRowAction = async (action: () => Promise<boolean>, done: string) => {
    if (await action()) onNotice(done)
  }

  useEffect(() => {
    if (!commitMenu) return
    const close = () => setCommitMenu(null)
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
  }, [commitMenu])

  useEffect(() => {
    if (!commitFileMenu) return
    const close = () => closeCommitFileMenu()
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
  }, [commitFileMenu, closeCommitFileMenu])

  useEffect(() => {
    if (!refMenu) return
    const close = () => setRefMenu(null)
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
  }, [refMenu])

  const openCommit = async (entry: GitLogEntry) => {
    if (commitOpen === entry.oid) {
      setCommitOpen(null)
      return
    }
    setCommitOpen(entry.oid)
    setCommitFiles([])
    setCommitFilesLoading(true)
    try {
      if (!repoRoot) return
      const files = await api.gitCommitFiles(repoRoot, entry.oid)
      setCommitFiles(files)
    } catch (e) {
      onError(errorMessage(e))
    } finally {
      setCommitFilesLoading(false)
    }
  }

  /**
   * Turning amend on loads the last commit's message into the box: an amend edits that message,
   * and starting from a blank box would silently replace it. Turning it off removes the text only
   * if it is still untouched, so a draft typed after the toggle survives.
   */
  const toggleAmend = async (on: boolean) => {
    const mine = ++amendSeq.current
    setAmend(on)
    if (!on) {
      setMessage((current) => (current === amendBase ? '' : current))
      setAmendBase('')
      return
    }
    if (!repoRoot) return
    try {
      const last = await api.gitHeadCommit(repoRoot)
      if (mine !== amendSeq.current) return
      if (!last) {
        setAmend(false)
        return
      }
      const text = last.message.replace(/\s+$/, '')
      setAmendBase(text)
      setMessage(text)
    } catch (e) {
      if (mine === amendSeq.current) {
        setAmend(false)
        onError(errorMessage(e))
      }
    }
  }

  const submit = async () => {
    if (!canCommit) return
    // A merge left over from before the toggle must not be amended: the backend refuses it, and
    // the button reads "Finish merge" for the same reason.
    const result = await git.commit(message, amend && canAmend)
    if (result) {
      setMessage('')
      setAmend(false)
      setAmendBase('')
    }
  }

  /**
   * The commit-message generator: streams the model's answer into the box, which the reader
   * still reviews before committing. The op id discards a stale stream, and the 50 ms flush
   * keeps a fast delta stream from re-rendering on every token.
   */
  const [genBusy, setGenBusy] = useState(false)
  const genOp = useRef<string | null>(null)
  const genFull = useRef('')
  const genTimer = useRef<number | null>(null)

  const generateMessage = () => {
    const root = repoRoot
    if (!root || genBusy) return
    const opId = crypto.randomUUID()
    genOp.current = opId
    genFull.current = ''
    setGenBusy(true)

    const finish = () => {
      if (genTimer.current !== null) {
        window.clearTimeout(genTimer.current)
        genTimer.current = null
      }
    }

    void api
      .aiCommitMessage(root, opId, (event) => {
        if (genOp.current !== opId) return
        if (event.type === 'delta') {
          genFull.current += event.text
          if (genTimer.current === null) {
            genTimer.current = window.setTimeout(() => {
              genTimer.current = null
              setMessage(genFull.current)
            }, 50)
          }
        } else if (event.type === 'done') {
          finish()
          setMessage(event.text)
          genOp.current = null
          setGenBusy(false)
        } else {
          finish()
          // Keep whatever already landed; the reader can throw it away.
          genOp.current = null
          setGenBusy(false)
          onError(
            errorMessage(
              `${event.code}${event.detail ? `:${event.detail}` : ''}`
            )
          )
        }
      })
      .catch((e) => {
        if (genOp.current !== opId) return
        finish()
        genOp.current = null
        setGenBusy(false)
        onError(errorMessage(e))
      })
  }

  const stopGenerate = () => {
    // The Done event that follows clears the busy state; the half-written text stays.
    if (genOp.current) void api.aiCancel(genOp.current)
  }

  const runDiscard = async () => {
    if (!discardAsk) return
    const files = discardAsk
    setDiscardAsk(null)
    await git.discard(files)
  }

  const branchLabel = (() => {
    if (!head) return ''
    if (head.unborn) return head.branch ?? t('git.unborn')
    if (head.detached) return `${t('git.detached')} ${head.short ?? ''}`.trim()
    return head.branch ?? 'HEAD'
  })()

  const copyBranchName = (name: string) => {
    void copyText(name).then((ok) => {
      if (ok) onNotice(t('side.copied', { value: name }))
      else onError(t('side.copyFailed'))
    })
  }

  /** The recent-folders menu, opened under whichever control asked for it. */
  const openFolderMenu = (anchor: HTMLElement) => {
    if (folderMenu) {
      setFolderMenu(null)
      return
    }
    // With no history there is nothing to choose between, so the picker is the whole gesture;
    // once there is, the list opens and the picker is its last entry.
    if (folderHistory.length === 0) {
      onSwitchWorkspace()
      return
    }
    const rect = anchor.getBoundingClientRect()
    setFolderMenu({ x: rect.left, y: rect.bottom + 2 })
  }

  /**
   * The header's actions, in the order they appear. The row shows as many as fit and moves the
   * rest into the "…" menu one at a time, right to left — a fixed row is what turns a narrow
   * panel into a wall of squeezed icons.
   */
  const headActions: HeadAction[] = [
    {
      key: 'page',
      // The page is the wide view of the same repository: history, branches and, later, the
      // write operations the panel does not have room for.
      label: t('git.pageOpen'),
      icon: <IconBranch size={13} />,
      disabled: !repoRoot,
      run: onOpenPage
    },
    {
      key: 'fetch',
      label: t('git.fetch'),
      icon: <IconFetch size={13} />,
      disabled: busy || !homeRemote,
      run: () => void git.fetchRemote(homeRemote)
    },
    {
      key: 'pull',
      label: t('git.pull'),
      icon: <IconPull size={13} />,
      disabled: busy || !homeRemote,
      run: (anchor) => askPull(anchor)
    },
    {
      key: 'push',
      label: t('git.push'),
      icon: <IconPush size={13} />,
      disabled: busy || !homeRemote,
      run: (anchor) => openPushMenu(anchor)
    },
    {
      key: 'refresh',
      label: t('git.refresh'),
      icon: <IconReload size={13} />,
      run: () => void git.refresh()
    },
    {
      key: 'local',
      label: t('git.local.settings'),
      icon: <IconLocal size={13} />,
      run: () => {
        if (repoRoot) onOpenLocalSettings(repoRoot)
      }
    },
    {
      key: 'remotes',
      label: t('git.remotes.manage'),
      icon: <IconRemote size={13} />,
      disabled: !repoRoot,
      run: () => setRemotesOpen(true)
    },
    {
      key: 'add',
      // Two ways to end up with a repository in this folder: one that already exists somewhere,
      // or one that still lives on a server. The "+" asks which instead of assuming.
      label: t('git.repos.add'),
      icon: <span className="git-plus">＋</span>,
      run: (anchor) => {
        if (addMenu) {
          setAddMenu(null)
          return
        }
        const rect = anchor.getBoundingClientRect()
        setAddMenu({ x: rect.left, y: rect.bottom + 2 })
      }
    }
  ]
  headActionsRef.current = headActions

  // How many of them fit. The branch button keeps its own width (capped in CSS), so the space is
  // simply what the row has left; 22px per button plus its 1px gap, and one slot for "…" once
  // something is hidden. A resize of the sidebar or the window re-runs this.
  useLayoutEffect(() => {
    const row = headRowRef.current
    if (!row) return
    const measure = () => {
      const branch = headBranchRef.current?.offsetWidth ?? 0
      const counter =
        row.querySelector<HTMLElement>('.git-counter')?.offsetWidth ?? 0
      const space = Math.max(
        0,
        row.clientWidth - branch - counter - (counter > 0 ? 12 : 8)
      )
      const total = headActionsRef.current.length
      let fit = Math.floor(space / 23)
      if (fit < total) fit = Math.floor(Math.max(0, space - 24) / 23)
      setFitted(Math.min(total, Math.max(0, fit)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [repoRoot, branchLabel, head?.ahead, head?.behind])

  const errorCode = git.error ? git.error.split(':')[0] : ''

  /** One history row, with its file rows underneath when it is the expanded commit. */
  const renderLogRow = (entry: GitLogEntry, index: number) => {
    const open = commitOpen === entry.oid
    const row = graphRows[index]
    return (
      <div key={entry.oid}>
        <div
          className={`git-log-row${open ? ' open' : ''}`}
          title={`${entry.oid}\n${entry.author} · ${formatWhen(entry.time)}${
            entry.message.trimEnd() ? `\n\n${entry.message.trimEnd()}` : ''
          }`}
          onClick={() => void openCommit(entry)}
          onContextMenu={(event) => {
            // Taking the event before the row's click handler is what keeps a
            // right-click from expanding or collapsing the commit as well.
            event.preventDefault()
            event.stopPropagation()
            setCommitMenu({ entry, x: event.clientX, y: event.clientY })
          }}
        >
          {row && (
            <GraphCell
              row={row}
              head={entry.refs.some((ref) => ref.kind === 'head')}
              names={entry.refs.map((ref) => ref.name).join(', ')}
            />
          )}
          <span className="git-log-short">{entry.short}</span>
          <span className="git-log-summary">
            {entry.summary || t('git.noMessage')}
          </span>
          {entry.refs.length > 0 && (
            <span className="git-refs">
              {entry.refs.slice(0, 2).map((ref) => (
                <span
                  key={`${ref.kind}:${ref.name}`}
                  className={`git-ref ${ref.kind}`}
                  title={ref.name}
                  onContextMenu={(event) => {
                    // The row's menu is about the commit; the badge's is about this one name,
                    // so it must not fall through and open the commit menu on top of it.
                    event.preventDefault()
                    event.stopPropagation()
                    setRefMenu({
                      // HEAD itself says nothing in a terminal; the branch it points at does.
                      name:
                        ref.kind === 'head'
                          ? (head?.branch ?? ref.name)
                          : ref.name,
                      kind: ref.kind,
                      oid: entry.oid,
                      x: event.clientX,
                      y: event.clientY
                    })
                  }}
                >
                  {ref.name}
                </span>
              ))}
              {entry.refs.length > 2 && (
                <span
                  className="git-ref more"
                  title={entry.refs.map((ref) => ref.name).join(', ')}
                >
                  +{entry.refs.length - 2}
                </span>
              )}
            </span>
          )}
          <span className="git-log-time">{formatWhen(entry.time)}</span>
          {/* The same instant without the date, for a row whose tip carries names in a narrow
              sidebar. The full one above is hidden by a container query there; the row's title has
              it in any case. */}
          <span className="git-log-clock">{formatClock(entry.time)}</span>
        </div>
        {open &&
          (commitFilesLoading ? (
            <div className="git-log-file muted">{t('git.loading')}</div>
          ) : (
            commitFiles.map((file) => {
              const { name, dir } = splitPath(file.path)
              return (
                <div
                  key={`${entry.oid}:${file.path}`}
                  className={`git-log-file${
                    activeDiffRow === gitCommitFileRowKey(entry.oid, file.abs)
                      ? ' selected'
                      : ''
                  }`}
                  // Name over the folder holding it, the same hint the Explorer's rows draw.
                  // A rename row keeps its folder and adds where the file came from.
                  data-tip={basename(file.abs)}
                  data-tip-detail={
                    file.oldPath
                      ? `${parentOf(file.abs)} · ${t('git.renamedFrom', { path: file.oldPath })}`
                      : parentOf(file.abs)
                  }
                  onClick={() => onCommitFileDiff(entry, file, repoRoot)}
                  onContextMenu={(event) =>
                    openCommitFileMenu(event, entry, file)
                  }
                >
                  <span className={`git-badge ${badgeTone(file.status)}`}>
                    {file.status}
                  </span>
                  <NameText
                    name={name}
                    mode={nameEllipsis}
                    className="git-name"
                    pinned
                  />
                  <NameText
                    name={dir}
                    mode={nameEllipsis}
                    className="git-dir"
                    pinned
                  />
                  <span className="git-actions">
                    <button
                      className="git-action"
                      title={t('git.open')}
                      onClick={(e) => {
                        e.stopPropagation()
                        onOpenFile(file.abs)
                      }}
                    >
                      <IconFile size={13} />
                    </button>
                  </span>
                </div>
              )
            })
          ))}
      </div>
    )
  }

  /**
   * One file row. The two lists differ only in which half of the status the letter reads and
   * which buttons the row offers, so both shapes live here rather than being written twice.
   *
   * `depth` is the folder level in the grouped view. There the folder is already a row above,
   * so the row drops the dimmed path it carries in the flat view.
   */
  const fileRow = (file: GitStatusEntry, scope: Scope, depth: number) => {
    const { name, dir } = splitPath(file.path)
    const letter = badgeLetter(file, scope)
    return (
      <div
        key={`${scope}:${file.path}`}
        className={`git-row${
          activeDiffRow === gitStatusRowKey(scope, file.abs) ? ' selected' : ''
        }`}
        style={depth > 0 ? { paddingLeft: 12 + depth * 12 } : undefined}
        // Name over the folder holding it, the same hint the Explorer's rows draw.
        // A rename row keeps its folder and adds where the file came from.
        data-tip={basename(file.abs)}
        data-tip-detail={
          file.oldPath
            ? `${parentOf(file.abs)} · ${t('git.renamedFrom', { path: file.oldPath })}`
            : parentOf(file.abs)
        }
        onClick={() => onDiff(file, scope, repoRoot)}
        onContextMenu={(event) => openRowMenu(event, file)}
      >
        <span className={`git-badge ${badgeTone(letter)}`}>{letter}</span>
        <NameText name={name} mode={nameEllipsis} className="git-name" pinned />
        {!treeView && (
          <NameText name={dir} mode={nameEllipsis} className="git-dir" pinned />
        )}
        {dirtyPaths.has(pathKey(file.abs)) && (
          <span className="git-dirty" title={t('git.unsaved')}>
            ●
          </span>
        )}
        <span className="git-actions">
          {scope === 'index' ? (
            <button
              className="git-action"
              title={t('git.unstage')}
              onClick={(e) => {
                e.stopPropagation()
                void git.unstage([file])
              }}
            >
              <IconUnstage size={13} />
            </button>
          ) : (
            <>
              <button
                className="git-action"
                title={t('git.stage')}
                onClick={(e) => {
                  e.stopPropagation()
                  void git.stage([file])
                }}
              >
                <IconStage size={13} />
              </button>
              <button
                className="git-action"
                title={t('git.discardFile')}
                onClick={(e) => {
                  e.stopPropagation()
                  setDiscardAsk([file])
                }}
              >
                <IconRevert size={13} />
              </button>
            </>
          )}
          <button
            className="git-action"
            title={t('git.open')}
            onClick={(e) => {
              e.stopPropagation()
              onOpenFile(file.abs)
            }}
          >
            <IconFile size={13} />
          </button>
        </span>
      </div>
    )
  }

  /** A folder row of the grouped view: a fold toggle, the folder and how much is under it. */
  const dirRow = (node: GitTreeDir, depth: number, scope: Scope) => {
    const collapsed = !!collapsedDirs[node.path]
    return (
      <div
        key={`${scope}:dir:${node.path}`}
        className="git-row git-dir-row"
        style={{ paddingLeft: 12 + depth * 12 }}
        title={node.path}
        onClick={() =>
          setCollapsedDirs((folded) => ({ ...folded, [node.path]: !collapsed }))
        }
      >
        <span className={`git-chev${collapsed ? ' rot' : ''}`}>
          <IconChevron size={11} />
        </span>
        <span className="git-folder">
          <IconFolder size={13} />
        </span>
        <NameText
          name={node.name}
          mode={nameEllipsis}
          className="git-name"
          pinned
        />
        <span className="git-count">{countGitTree(node)}</span>
      </div>
    )
  }

  /** One flat row rendered with the same row builders the unwindowed lists used. */
  const renderListRow = (row: GitListRow) =>
    row.kind === 'dir'
      ? dirRow(row.node, row.depth, row.scope)
      : fileRow(row.file, row.scope, row.depth)

  /**
   * The directory switcher sits above the repository list and the head row so moving the
   * Explorer's folder is always one click away — the head row's actions overflow on a narrow
   * sidebar, and with no repository there is no head row at all.
   */
  const dirSwitch = (
    <div className="git-dir-switch">
      <button
        ref={folderBtnRef}
        className={`git-dir-btn${folderMenu ? ' active' : ''}`}
        title={
          workspaceRoot
            ? `${workspaceRoot}\n${t('git.switchFolder')}`
            : t('git.switchFolder')
        }
        aria-label={t('git.switchFolder')}
        aria-haspopup="menu"
        aria-expanded={!!folderMenu}
        onClick={(event) => openFolderMenu(event.currentTarget)}
      >
        <IconFolder size={13} />
        <span className="git-dir-name">
          {workspaceRoot ? basename(workspaceRoot) : t('git.switchFolder')}
        </span>
        <IconChevron size={11} />
      </button>
    </div>
  )

  const folderMenuEl = (
    <div
      className="ctx-menu git-folder-menu"
      ref={folderMenuRef}
      style={{
        display: 'block',
        left: folderMenuAt.left,
        top: folderMenuAt.top
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {folderHistory.map((entry) => (
        <div
          key={entry.path}
          className={`ctx-item${
            pathKey(entry.path) === pathKey(workspaceRoot ?? '')
              ? ' current'
              : ''
          }`}
          title={entry.path}
          onClick={() => {
            setFolderMenu(null)
            onOpenFolder(entry.path)
          }}
        >
          <span className="git-folder-name">{entry.name}</span>
          {!entry.exists && <span className="git-folder-missing">×</span>}
        </div>
      ))}
      <div className="ws-sep" />
      <div
        className="ctx-item"
        onClick={() => {
          setFolderMenu(null)
          onSwitchWorkspace()
        }}
      >
        {t('git.switchFolder')}
      </div>
    </div>
  )

  if (!workspaceRoot && repoRows.length === 0) {
    return (
      <div className="git-panel">
        {dirSwitch}
        <div className="empty">{t('git.noFolder')}</div>
        {folderMenu && folderMenuEl}
      </div>
    )
  }

  return (
    <div className="git-panel">
      {dirSwitch}
      <GitRowProbe onHeights={onRowHeights} />
      {repoRows.length > 1 && (
        <div className="git-repos">
          <div className="git-repos-head">
            <span className="git-repos-title">{t('git.repos.heading')}</span>
            <button
              className="git-icon-btn"
              title={t('git.repos.rescan')}
              aria-label={t('git.repos.rescan')}
              disabled={repoScanning}
              onClick={onRescanRepos}
            >
              <IconReload size={12} />
            </button>
          </div>
          {repoRows.map((row) => (
            <div
              key={row.root}
              className={`git-repo-row${row.root === repoRoot ? ' current' : ''}${row.unavailable ? ' unavailable' : ''}`}
              title={
                row.manual
                  ? t('git.repos.manualTitle', { path: row.root })
                  : row.root
              }
              onClick={() => onSelectRepo(row.root)}
            >
              <span className="git-repo-name">{row.name}</span>
              {row.relative && row.relative !== '.' && (
                <span className="git-repo-rel">{row.relative}</span>
              )}
              {row.unavailable ? (
                <span className="git-repo-badge">
                  {t('git.repos.unavailable')}
                </span>
              ) : (
                <>
                  {row.state !== 'clean' && (
                    <span
                      className="git-repo-state"
                      title={t(`git.state.${row.state}`)}
                    >
                      ●
                    </span>
                  )}
                  {row.branch && (
                    <span className="git-repo-branch">{row.branch}</span>
                  )}
                  {row.ahead > 0 && (
                    <span className="git-repo-sync">↑{row.ahead}</span>
                  )}
                  {row.behind > 0 && (
                    <span className="git-repo-sync">↓{row.behind}</span>
                  )}
                  {row.changed > 0 && (
                    <span className="git-repo-count">{row.changed}</span>
                  )}
                </>
              )}
              {row.manual && (
                <button
                  className="git-repo-remove"
                  title={t('git.repos.remove')}
                  onClick={(event) => {
                    event.stopPropagation()
                    onRemoveRepo(row.root)
                  }}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          {repoTruncated && (
            <div className="git-repos-note">{t('git.repos.truncated')}</div>
          )}
          {decorateCapped && (
            <div className="git-repos-note">
              {t('git.repos.decorateLimited')}
            </div>
          )}
        </div>
      )}

      {!repoRoot ? (
        repoScanning || repoRows.length > 0 ? (
          <div className="empty">{t('git.loading')}</div>
        ) : (
          <div className="git-empty">
            {repoScanError && (
              <div className="git-empty-title">
                {translateError(repoScanError)}
              </div>
            )}
            {!repoScanError && (
              <div className="git-empty-title">{t('git.repos.empty')}</div>
            )}
            <div className="git-bulk">
              <button className="git-small-btn" onClick={onAddRepo}>
                {t('git.repos.add')}
              </button>
              {workspaceRoot && (
                <button className="git-small-btn" onClick={onCloneRepo}>
                  {t('git.clone')}
                </button>
              )}
              {workspaceRoot && (
                <button
                  className="git-small-btn"
                  onClick={() => void onInitWorkspace()}
                >
                  {t('git.init')}
                </button>
              )}
            </div>
          </div>
        )
      ) : (
        <>
          <div className="git-head">
            <div className="git-head-row" ref={headRowRef}>
              <button
                ref={headBranchRef}
                className={`git-branch-btn${branchesOpen ? ' active' : ''}`}
                title={
                  head?.upstream
                    ? t('git.upstream', { name: head.upstream })
                    : branchLabel
                }
                onClick={() => {
                  setBranchesOpen((open) => !open)
                  setConfirmDelete(null)
                }}
                disabled={!status}
              >
                <IconBranch size={13} />
                <span className="git-branch-name">
                  {branchLabel || t('git.loading')}
                </span>
                <IconChevron size={11} />
              </button>
              {head && (head.ahead > 0 || head.behind > 0) && (
                <span
                  className="git-counter"
                  title={t('git.aheadBehind', {
                    ahead: head.ahead,
                    behind: head.behind
                  })}
                >
                  {head.ahead > 0 && (
                    <span className="ahead">
                      <span className="git-arrow">↑</span>
                      {head.ahead}
                    </span>
                  )}
                  {head.behind > 0 && (
                    <span className="behind">
                      <span className="git-arrow">↓</span>
                      {head.behind}
                    </span>
                  )}
                </span>
              )}
              <div className="git-head-actions">
                {headActions.slice(0, fitted).map((action) => (
                  <button
                    key={action.key}
                    className={`git-icon-btn${action.key === 'add' ? ' git-add-repo' : ''}`}
                    title={action.label}
                    aria-label={action.label}
                    disabled={action.disabled}
                    onClick={(event) => action.run(event.currentTarget)}
                  >
                    {action.icon}
                  </button>
                ))}
                {fitted < headActions.length && (
                  <button
                    ref={moreBtnRef}
                    className="git-icon-btn"
                    title={t('git.moreActions')}
                    aria-label={t('git.moreActions')}
                    aria-haspopup="menu"
                    aria-expanded={!!headMenu}
                    onClick={(event) => {
                      if (headMenu) {
                        setHeadMenu(null)
                        return
                      }
                      const rect = event.currentTarget.getBoundingClientRect()
                      setHeadMenu({ x: rect.left, y: rect.bottom + 2 })
                    }}
                  >
                    <span className="git-plus">…</span>
                  </button>
                )}
              </div>
            </div>
            {status && (
              <div className="git-root" title={status.repo.root}>
                {status.repo.root}
              </div>
            )}
            {status &&
              status.repo.state !== 'clean' &&
              status.repo.state !== 'merge' && (
                <div className="git-state">
                  {t(`git.state.${status.repo.state}`)}
                </div>
              )}
          </div>

          {git.progress && (
            <div className="git-progress">
              <div
                className="git-progress-text"
                title={progressText(git.progress)}
              >
                {progressText(git.progress)}
              </div>
              <div className="git-progress-row">
                <div className="git-progress-bar">
                  <span style={{ width: `${git.progress.percent}%` }} />
                </div>
                <span className="git-progress-percent">
                  {git.progress.percent}%
                </span>
                <button
                  className="git-icon-btn"
                  title={t('git.cancel')}
                  aria-label={t('git.cancel')}
                  onClick={git.cancelNetwork}
                >
                  <IconStop size={12} />
                </button>
              </div>
            </div>
          )}

          {branchesOpen && status && (
            <div className="git-branches">
              {git.branches
                .filter((b) => !b.remote)
                .map((b) => (
                  <div
                    key={b.name}
                    className={`git-branch-row${b.current ? ' current' : ''}`}
                    onContextMenu={(event) =>
                      openBranchMenu(event, b.name, false, b.current)
                    }
                  >
                    <button
                      className="git-branch-pick"
                      disabled={b.current || busy}
                      title={b.upstream ?? b.name}
                      onClick={() => {
                        void git
                          .switchBranch(b.name)
                          .then(() => setBranchesOpen(false))
                      }}
                    >
                      {b.current ? '●' : ''} {b.name}
                    </button>
                    <button
                      className="git-icon-btn"
                      title={t('git.copyBranch')}
                      aria-label={t('git.copyBranch')}
                      onClick={() => copyBranchName(b.name)}
                    >
                      <IconCopy size={12} />
                    </button>
                    {!b.current && (
                      <button
                        className="git-icon-btn git-branch-del"
                        title={t('git.deleteBranch', { name: b.name })}
                        disabled={busy}
                        onClick={() =>
                          setConfirmDelete({ name: b.name, unmerged: false })
                        }
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              {git.branches.some((b) => b.remote) && (
                <div className="git-branch-note">{t('git.remoteBranches')}</div>
              )}
              {git.branches
                .filter((b) => b.remote)
                .map((b) => (
                  <div
                    key={b.name}
                    className="git-branch-row remote"
                    title={t('git.checkoutRemoteHint', { name: b.name })}
                    onContextMenu={(event) =>
                      openBranchMenu(event, b.name, true, false)
                    }
                  >
                    <button
                      className="git-branch-pick"
                      disabled={busy}
                      onClick={() => {
                        void git.switchBranch(b.name).then((ok) => {
                          if (ok) setBranchesOpen(false)
                        })
                      }}
                    >
                      {b.name}
                    </button>
                    <button
                      className="git-icon-btn"
                      title={t('git.copyBranch')}
                      aria-label={t('git.copyBranch')}
                      onClick={() => copyBranchName(b.name)}
                    >
                      <IconCopy size={12} />
                    </button>
                  </div>
                ))}
              <div className="git-new-branch">
                <input
                  value={newBranch}
                  placeholder={t('git.newBranchName')}
                  onChange={(e) => setNewBranch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return
                    const name = newBranch.trim()
                    if (!name || busy) return
                    void git.createBranch(name, true).then((ok) => {
                      if (ok) {
                        setNewBranch('')
                        setBranchesOpen(false)
                      }
                    })
                  }}
                />
                <button
                  className="git-small-btn"
                  disabled={!newBranch.trim() || busy}
                  onClick={() => {
                    const name = newBranch.trim()
                    if (!name) return
                    void git.createBranch(name, true).then((ok) => {
                      if (ok) {
                        setNewBranch('')
                        setBranchesOpen(false)
                      }
                    })
                  }}
                >
                  {t('git.createBranch')}
                </button>
              </div>
              {branchMenu && (
                <div
                  className="ctx-menu"
                  ref={branchMenuRef}
                  style={{ left: branchMenu.x, top: branchMenu.y }}
                >
                  <div className="ctx-title">{branchMenu.name}</div>
                  <div
                    className={`ctx-item${branchMenu.current ? ' disabled' : ''}`}
                    onClick={() => {
                      const name = branchMenu.name
                      setBranchMenu(null)
                      if (!branchMenu.current) {
                        void git.switchBranch(name).then((ok) => {
                          if (ok) setBranchesOpen(false)
                        })
                      }
                    }}
                  >
                    {branchMenu.remote
                      ? t('git.checkoutRemoteHint', { name: branchMenu.name })
                      : t('git.switchBranch')}
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      copyBranchName(branchMenu.name)
                      setBranchMenu(null)
                    }}
                  >
                    {t('git.copyBranch')}
                  </div>
                  {!branchMenu.remote && !branchMenu.current && (
                    <div
                      className="ctx-item ctx-danger"
                      onClick={() => {
                        setConfirmDelete({
                          name: branchMenu.name,
                          unmerged: false
                        })
                        setBranchMenu(null)
                      }}
                    >
                      {t('git.deleteBranch', { name: branchMenu.name })}
                    </div>
                  )}
                </div>
              )}
              {confirmDelete && (
                <div
                  className="modal-overlay"
                  onMouseDown={(event) => {
                    if (event.target === event.currentTarget)
                      setConfirmDelete(null)
                  }}
                >
                  <div className="modal git-confirm-modal">
                    <h3 className="modal-title">
                      {t('git.deleteBranch', { name: confirmDelete.name })}
                    </h3>
                    <p className="git-confirm-text">
                      {confirmDelete.unmerged
                        ? t('git.branchUnmergedAsk', {
                            name: confirmDelete.name
                          })
                        : t('git.branchDeleteConfirm', {
                            name: confirmDelete.name
                          })}
                    </p>
                    <div className="modal-actions">
                      <button
                        className="btn primary"
                        onClick={runDeleteConfirm}
                      >
                        {confirmDelete.unmerged
                          ? t('git.forceDelete')
                          : t('git.confirmDelete')}
                      </button>
                      <button
                        className="btn"
                        onClick={() => setConfirmDelete(null)}
                      >
                        {t('git.cancel')}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {git.error && errorCode === 'git_not_repo' && (
            <div className="git-empty">
              <div className="git-empty-title">{t('git.notRepo')}</div>
              <div className="git-empty-path" title={repoRoot ?? undefined}>
                {repoRoot}
              </div>
              <button
                className="side-btn"
                disabled={busy}
                onClick={() => void onInitWorkspace()}
              >
                {t('git.init')}
              </button>
            </div>
          )}

          {git.error && errorCode === 'git_bare' && (
            <div className="git-empty">{t('git.bare')}</div>
          )}

          {git.error &&
            errorCode !== 'git_not_repo' &&
            errorCode !== 'git_bare' && (
              <div className="git-empty">
                <div className="git-empty-title">
                  {translateError(git.error)}
                </div>
                <button className="side-btn" onClick={() => void git.refresh()}>
                  {t('git.retry')}
                </button>
              </div>
            )}

          {!git.error && !status && git.loading && (
            <div className="empty">{t('git.loading')}</div>
          )}

          {status && (
            <>
              {status.repo.state === 'merge' && (
                <div className="git-merge">
                  <span>
                    {t('git.mergeInProgress', { n: conflictedFiles.length })}
                  </span>
                  <button
                    className="git-small-btn danger"
                    onClick={() => setAbortAsk(true)}
                  >
                    {t('git.abortMerge')}
                  </button>
                </div>
              )}

              {abortAsk && (
                <div className="git-confirm">
                  <span className="git-confirm-text">
                    {t('git.abortMergeAsk')}
                  </span>
                  <button
                    className="git-small-btn danger"
                    onClick={() => {
                      setAbortAsk(false)
                      void git.abortMerge()
                    }}
                  >
                    {t('git.abortMerge')}
                  </button>
                  <button
                    className="git-small-btn"
                    onClick={() => setAbortAsk(false)}
                  >
                    {t('git.cancel')}
                  </button>
                </div>
              )}

              {status.truncated && (
                <div className="git-note">
                  {t('git.truncated', { n: status.files.length })}
                </div>
              )}

              {discardAsk && (
                <div className="git-confirm">
                  <span className="git-confirm-text">
                    {t('git.discardAsk', { n: discardAsk.length })}
                  </span>
                  <button
                    className="git-small-btn danger"
                    onClick={() => void runDiscard()}
                  >
                    {t('git.discard')}
                  </button>
                  <button
                    className="git-small-btn"
                    onClick={() => setDiscardAsk(null)}
                  >
                    {t('git.cancel')}
                  </button>
                </div>
              )}

              {conflictedFiles.length > 0 && (
                <section className="git-section-block">
                  <div className="git-section">
                    <span>{t('git.conflicted')}</span>
                    <span className="git-count">{conflictedFiles.length}</span>
                  </div>
                  {conflictedFiles.map((file) => {
                    const { name, dir } = splitPath(file.path)
                    return (
                      <div
                        key={`u:${file.path}`}
                        className="git-row conflict"
                        // Name over the folder holding it, the same hint the Explorer's rows draw.
                        data-tip={basename(file.abs)}
                        data-tip-detail={parentOf(file.abs)}
                        onClick={() => onMergeConflict(file)}
                      >
                        <span className="git-badge conflict">U</span>
                        <NameText
                          name={name}
                          mode={nameEllipsis}
                          className="git-name"
                          pinned
                        />
                        <NameText
                          name={dir}
                          mode={nameEllipsis}
                          className="git-dir"
                          pinned
                        />
                        <span className="git-actions">
                          <button
                            className="git-action-text"
                            title={t('git.oursHint')}
                            onClick={(e) => {
                              e.stopPropagation()
                              void git.resolveConflict(file, 'ours')
                            }}
                          >
                            {t('git.ours')}
                          </button>
                          <button
                            className="git-action-text"
                            title={t('git.theirsHint')}
                            onClick={(e) => {
                              e.stopPropagation()
                              void git.resolveConflict(file, 'theirs')
                            }}
                          >
                            {t('git.theirs')}
                          </button>
                          <button
                            className="git-action-text"
                            title={t('git.markersHint')}
                            onClick={(e) => {
                              e.stopPropagation()
                              void git.resolveConflict(file, 'markers')
                            }}
                          >
                            {t('git.markers')}
                          </button>
                          <button
                            className="git-action"
                            title={t('git.open')}
                            onClick={(e) => {
                              e.stopPropagation()
                              onOpenFile(file.abs)
                            }}
                          >
                            <IconFile size={13} />
                          </button>
                        </span>
                      </div>
                    )
                  })}
                </section>
              )}

              {stagedFiles.length > 0 && (
                <section className="git-section-block">
                  <div className="git-section-row">
                    <button
                      className="git-section"
                      onClick={() =>
                        setFolded((f) => ({ ...f, staged: !f.staged }))
                      }
                    >
                      <span
                        className={`git-chev${folded.staged ? ' rot' : ''}`}
                      >
                        <IconChevron size={11} />
                      </span>
                      <span>{t('git.staged')}</span>
                      <span className="git-count">{stagedFiles.length}</span>
                    </button>
                    <button
                      className="git-section-action"
                      title={t('git.unstageAll')}
                      aria-label={t('git.unstageAll')}
                      disabled={busy}
                      onClick={() => void git.unstage(stagedFiles)}
                    >
                      <IconUnstage size={13} />
                    </button>
                  </div>
                  {!folded.staged && stagedRows.length > 0 && (
                    <WindowedGitRows
                      rows={stagedRows}
                      heights={rowHeights}
                      active={active}
                      renderRow={renderListRow}
                    />
                  )}
                </section>
              )}

              <section className="git-section-block">
                <div className="git-section-row">
                  <button
                    className="git-section"
                    onClick={() =>
                      setFolded((f) => ({ ...f, changed: !f.changed }))
                    }
                  >
                    <span className={`git-chev${folded.changed ? ' rot' : ''}`}>
                      <IconChevron size={11} />
                    </span>
                    <span>{t('git.changes')}</span>
                    <span className="git-count">{changedFiles.length}</span>
                  </button>
                  {/* Both lists follow this one switch, so it lives where the longer of them is
                  named rather than beside each heading. The icon is the view it switches to. */}
                  <button
                    className="git-section-action"
                    title={treeView ? t('git.flatList') : t('git.groupByDir')}
                    aria-label={
                      treeView ? t('git.flatList') : t('git.groupByDir')
                    }
                    aria-pressed={treeView}
                    onClick={() => onTreeViewChange(!treeView)}
                  >
                    {treeView ? (
                      <IconList size={13} />
                    ) : (
                      <IconOutline size={13} />
                    )}
                  </button>
                  {changedFiles.length > 0 && (
                    <button
                      className="git-section-action"
                      title={t('git.stageAll')}
                      aria-label={t('git.stageAll')}
                      disabled={busy}
                      onClick={() => void git.stage(changedFiles)}
                    >
                      <IconStage size={13} />
                    </button>
                  )}
                </div>
                {!folded.changed && changedFiles.length === 0 && (
                  <div className="git-clean">{t('git.clean')}</div>
                )}
                {!folded.changed && changedRows.length > 0 && (
                  <ChangesScroll>
                    <WindowedGitRows
                      rows={changedRows}
                      heights={rowHeights}
                      active={active}
                      renderRow={renderListRow}
                    />
                  </ChangesScroll>
                )}
                {!folded.changed && changedFiles.length > 1 && (
                  <div className="git-bulk">
                    <button
                      className="git-small-btn"
                      disabled={busy}
                      onClick={() => void git.stage(changedFiles)}
                    >
                      {t('git.stageAll')}
                    </button>
                    <button
                      className="git-small-btn"
                      disabled={busy}
                      onClick={() => setDiscardAsk(changedFiles)}
                    >
                      {t('git.discardAll')}
                    </button>
                  </div>
                )}
              </section>

              <div className="git-commit">
                <textarea
                  rows={3}
                  value={message}
                  placeholder={t('git.commitPlaceholder')}
                  disabled={busy}
                  onChange={(e) => setMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault()
                      void submit()
                    }
                  }}
                />
                <div className="git-commit-row">
                  <span className="git-commit-count">
                    {merging
                      ? t('git.mergeReady', { n: conflictedFiles.length })
                      : t('git.stagedCount', { n: stagedFiles.length })}
                  </span>
                  {/* A merge commit is not a description of staged text, so the generator steps
                  aside for it; and it needs something staged to describe. */}
                  {aiEnabled && !merging && stagedFiles.length > 0 && (
                    <button
                      className="git-gen-btn"
                      title={genBusy ? t('git.genStop') : t('git.genMessage')}
                      disabled={busy}
                      onClick={genBusy ? stopGenerate : generateMessage}
                    >
                      {genBusy ? t('git.genStop') : t('git.genMessage')}
                    </button>
                  )}
                  <label className="git-amend" title={t('git.amendHint')}>
                    <input
                      type="checkbox"
                      checked={amend}
                      disabled={busy || !head || !!head.unborn || merging}
                      onChange={(e) => void toggleAmend(e.target.checked)}
                    />
                    {t('git.amend')}
                  </label>
                  <button
                    className="git-commit-btn"
                    disabled={!canCommit}
                    onClick={() => void submit()}
                  >
                    {git.busy === 'commit'
                      ? t('git.committing')
                      : merging
                        ? t('git.finishMerge')
                        : amend && canAmend
                          ? t('git.amendCommit')
                          : t('git.commit')}
                  </button>
                </div>
                {repoHooks?.enabled && (
                  <div className="git-hooks">
                    <span className="git-hooks-label">
                      {t('git.hooksActive')}
                    </span>
                    {repoHooks.names.map((name) => (
                      <button
                        key={name}
                        type="button"
                        className="git-hook"
                        // The script is the user's own file: opening it is a read, the same as any
                        // other text, and the editor shows the shebang line as written.
                        title={`${t('git.hookOpen')}\n${repoHooks.dir ? `${repoHooks.dir}/${name}` : name}`}
                        onClick={() => {
                          if (repoHooks.dir)
                            onOpenFile(`${repoHooks.dir}/${name}`)
                        }}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {git.identityAsk && (
                <div className="git-identity">
                  <div className="git-identity-title">
                    {t('git.identityNeeded')}
                  </div>
                  <input
                    className="grp-input"
                    placeholder={t('git.identityName')}
                    value={identityName}
                    onChange={(e) => setIdentityName(e.target.value)}
                  />
                  <input
                    className="grp-input"
                    placeholder={t('git.identityEmail')}
                    value={identityEmail}
                    onChange={(e) => setIdentityEmail(e.target.value)}
                  />
                  <div className="git-bulk">
                    <button
                      className="git-small-btn"
                      disabled={!identityName.trim() || !identityEmail.trim()}
                      onClick={() =>
                        void git.saveIdentity(
                          identityName.trim(),
                          identityEmail.trim()
                        )
                      }
                    >
                      {t('git.identitySave')}
                    </button>
                    <button
                      className="git-small-btn"
                      onClick={git.dismissIdentityAsk}
                    >
                      {t('git.cancel')}
                    </button>
                  </div>
                </div>
              )}

              <section className="git-section-block git-log">
                <div className="git-section-row">
                  <button
                    className="git-section"
                    onClick={() => setLogOpen((open) => !open)}
                  >
                    <span className={`git-chev${logOpen ? '' : ' rot'}`}>
                      <IconChevron size={11} />
                    </span>
                    <span>{t('git.history')}</span>
                    {git.log.length > 0 && (
                      <span className="git-count">{git.log.length}</span>
                    )}
                  </button>
                  {/* The header is a button, so the refresh sits beside it rather than inside it.
                  History is read apart from the status poll: this is what asks again after
                  another program commits, fetches or rebases. */}
                  <button
                    className="git-section-action"
                    title={t('git.refreshHistory')}
                    aria-label={t('git.refreshHistory')}
                    disabled={git.logLoading}
                    onClick={() => void git.refreshLog()}
                  >
                    <IconReload size={13} />
                  </button>
                </div>
                {logOpen && (
                  <>
                    {logTotal > 0 && (
                      <div ref={logRowsRef}>
                        {windowedLog ? (
                          <>
                            {/* Padding stands in for the rows above and below the window, so the
                            scrollbar keeps the height the whole list would have. */}
                            <div
                              style={{ height: logStart * LOG_ROW_HEIGHT }}
                            />
                            {git.log
                              .slice(logStart, logEnd)
                              .map((entry, offset) =>
                                renderLogRow(entry, logStart + offset)
                              )}
                            <div
                              style={{
                                height: (logTotal - logEnd) * LOG_ROW_HEIGHT
                              }}
                            />
                          </>
                        ) : (
                          git.log.map(renderLogRow)
                        )}
                      </div>
                    )}
                    {git.logHasMore && (
                      <div className="git-bulk">
                        <select
                          className="git-page-select"
                          value={git.logPage}
                          disabled={git.logLoading}
                          title={t('git.pageSize')}
                          aria-label={t('git.pageSize')}
                          onChange={(e) =>
                            git.setLogPage(Number(e.target.value))
                          }
                        >
                          {LOG_PAGE_CHOICES.map((size) => (
                            <option key={size} value={size}>
                              {size}
                            </option>
                          ))}
                        </select>
                        <button
                          className="git-small-btn"
                          disabled={git.logLoading}
                          onClick={() => void git.loadLog(true)}
                        >
                          {git.logLoading
                            ? t('git.loading')
                            : t('git.loadMore')}
                        </button>
                        <button
                          className="git-small-btn"
                          disabled={git.logLoading}
                          onClick={() => void git.loadAllLog()}
                        >
                          {git.logLoading ? t('git.loading') : t('git.loadAll')}
                        </button>
                      </div>
                    )}
                    {git.logCapped && (
                      <div className="git-clean">{t('git.logCapped')}</div>
                    )}
                    {git.log.length === 0 && !git.logLoading && (
                      <div className="git-clean">{t('git.noCommits')}</div>
                    )}
                  </>
                )}
              </section>
            </>
          )}
        </>
      )}

      {folderMenu && folderMenuEl}

      {addMenu && (
        <div
          className="ctx-menu"
          ref={addMenuRef}
          style={{ display: 'block', left: addMenuAt.left, top: addMenuAt.top }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div
            className="ctx-item"
            onClick={() => {
              setAddMenu(null)
              onAddRepo()
            }}
          >
            <span className="ctx-icon">
              <IconFolder size={14} />
            </span>
            {t('git.repos.add')}
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              setAddMenu(null)
              onCloneRepo()
            }}
          >
            <span className="ctx-icon">
              <IconRemote size={14} />
            </span>
            {t('git.clone')}
          </div>
        </div>
      )}

      {pushMenu && (
        <div
          className="ctx-menu"
          ref={pushMenuRef}
          style={{
            display: 'block',
            left: pushMenuAt.left,
            top: pushMenuAt.top
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {/* With several remotes the destination is asked here, at the moment of the push, and
              every row is that push; tags and force then follow the default the marker names. */}
          {manyRemotes &&
            orderedRemotes.map((item) => (
              <div
                key={item.name}
                className="ctx-item"
                onClick={() => {
                  setPushMenu(null)
                  void doPush(item.name)
                }}
              >
                {t('git.pushTo', { name: remoteLabel(item) })}
              </div>
            ))}
          {manyRemotes && <div className="ws-sep" />}
          {!manyRemotes && (
            <div
              className="ctx-item"
              onClick={() => {
                setPushMenu(null)
                void doPush(homeRemote)
              }}
            >
              {t('git.push')}
            </div>
          )}
          <div
            className="ctx-item"
            onClick={() => {
              setPushMenu(null)
              void doPush(homeRemote, { tags: true })
            }}
          >
            {manyRemotes
              ? t('git.pushTagsTo', { name: homeRemote })
              : t('git.pushTags')}
          </div>
          <div className="ws-sep" />
          <div
            className="ctx-item ctx-danger"
            onClick={() => {
              setPushMenu(null)
              setForcePushTags(false)
              setForcePushOpen(true)
            }}
          >
            {manyRemotes
              ? t('git.forcePushTo', { name: homeRemote })
              : t('git.forcePush')}
          </div>
        </div>
      )}

      {pullMenu && (
        <div
          className="ctx-menu"
          ref={pullMenuRef}
          style={{
            display: 'block',
            left: pullMenuAt.left,
            top: pullMenuAt.top
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {/* The pull asks the same question at the same moment: which remote, with the stored
              default marked so it is recognisable before it is read twice. */}
          {orderedRemotes.map((item) => (
            <div
              key={item.name}
              className="ctx-item"
              onClick={() => {
                setPullMenu(null)
                void doPull(item.name)
              }}
            >
              {remoteLabel(item)}
            </div>
          ))}
        </div>
      )}

      {forcePushOpen && (
        <div
          className="modal-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setForcePushOpen(false)
          }}
        >
          <div className="modal git-confirm-modal">
            <h3 className="modal-title">{t('git.forcePush')}</h3>
            <p className="git-confirm-text">{t('git.forcePushAsk')}</p>
            <label className="git-auth-check">
              <input
                type="checkbox"
                checked={forcePushTags}
                onChange={(event) => setForcePushTags(event.target.checked)}
              />
              <span>{t('git.forcePushTags')}</span>
            </label>
            <div className="modal-actions">
              <button
                className="btn primary"
                onClick={() => {
                  setForcePushOpen(false)
                  void doPush(homeRemote, { force: true, tags: forcePushTags })
                }}
              >
                {t('git.forcePush')}
              </button>
              <button className="btn" onClick={() => setForcePushOpen(false)}>
                {t('git.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {headMenu && (
        <div
          className="ctx-menu git-more-menu"
          ref={headMenuRef}
          style={{
            display: 'block',
            left: headMenuAt.left,
            top: headMenuAt.top
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {headActions.slice(fitted).map((action) => (
            <div
              key={action.key}
              className={`ctx-item${action.disabled ? ' disabled' : ''}`}
              onClick={() => {
                if (action.disabled) return
                setHeadMenu(null)
                // The "…" is the control this row was opened from, so a submenu lands under it.
                action.run(moreBtnRef.current ?? document.body)
              }}
            >
              <span className="ctx-icon">{action.icon}</span>
              {action.label}
            </div>
          ))}
        </div>
      )}

      {remotesOpen && repoRoot && (
        <GitRemotesDialog
          name={splitPath(repoRoot).name}
          remotes={git.remotes}
          onSave={(name, url) => git.saveRemote(name, url)}
          onRename={(name, newName) => git.renameRemote(name, newName)}
          onSetDefault={(name) => git.setDefaultRemote(name)}
          onRemove={(name) => git.removeRemote(name)}
          onClose={() => setRemotesOpen(false)}
          onError={onError}
        />
      )}

      {refMenu && (
        <div
          className="ctx-menu"
          ref={refMenuRef}
          style={{ display: 'block', left: refMenuAt.left, top: refMenuAt.top }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="ctx-title">{refMenu.name}</div>
          <div
            className="ctx-item"
            onClick={() => {
              const { name, kind, oid } = refMenu
              setRefMenu(null)
              if (kind === 'tag') void git.checkoutCommit(oid)
              else void git.switchBranch(name)
            }}
          >
            <span className="ctx-icon">
              <IconBranch size={14} />
            </span>
            {refMenu.kind === 'tag'
              ? t('git.checkoutTag')
              : t('git.switchBranch')}
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              const name = refMenu.name
              setRefMenu(null)
              copyBranchName(name)
            }}
          >
            <span className="ctx-icon">
              <IconCopy size={14} />
            </span>
            {t('git.copyBranch')}
          </div>
          {(refMenu.kind === 'tag' || refMenu.kind === 'local') && (
            <div
              className="ctx-item ctx-danger"
              onClick={() => {
                const { name, kind } = refMenu
                setRefMenu(null)
                if (kind === 'tag') setTagAsk({ name })
                else setConfirmDelete({ name, unmerged: false })
              }}
            >
              {refMenu.kind === 'tag'
                ? t('git.deleteTag')
                : t('git.deleteBranch', { name: refMenu.name })}
            </div>
          )}
        </div>
      )}

      {commitMenu && (
        <div
          className="ctx-menu"
          ref={commitMenuRef}
          style={{
            display: 'block',
            left: commitMenuAt.left,
            top: commitMenuAt.top
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div
            className="ctx-item"
            onClick={() => {
              const entry = commitMenu.entry
              setCommitMenu(null)
              onOpenCommitTab(entry, repoRoot)
            }}
          >
            <span className="ctx-icon">
              <IconCommit size={14} />
            </span>
            {t('git.log.openCommitTab')}
          </div>
          <div className="ws-sep" />
          <div
            className="ctx-item"
            onClick={() => {
              const oid = commitMenu.entry.oid
              setCommitMenu(null)
              openCreate('branch', oid)
            }}
          >
            {t('git.createFromCommit')}
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              const oid = commitMenu.entry.oid
              setCommitMenu(null)
              openCreate('tag', oid)
            }}
          >
            {t('git.tagHere')}
          </div>
          <div className="ws-sep" />
          <div className="ctx-title">{t('git.menuResetTitle')}</div>
          <div
            className="ctx-item"
            onClick={() => {
              setResetAsk({ oid: commitMenu.entry.oid, mode: 'soft' })
              setCommitMenu(null)
            }}
          >
            {t('git.resetSoft')}
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              setResetAsk({ oid: commitMenu.entry.oid, mode: 'mixed' })
              setCommitMenu(null)
            }}
          >
            {t('git.resetMixed')}
          </div>
          <div
            className="ctx-item ctx-danger"
            onClick={() => {
              setResetAsk({ oid: commitMenu.entry.oid, mode: 'hard' })
              setCommitMenu(null)
            }}
          >
            {t('git.resetHard')}
          </div>
          {/* The full hash rather than the short one on the row: a hash off the screen is
              something to paste into a terminal, and the full one is the same string there. */}
          <div className="ws-sep" />
          <div
            className="ctx-item"
            onClick={() => {
              const entry = commitMenu.entry
              setCommitMenu(null)
              void copyText(entry.oid).then((ok) => {
                if (ok) onNotice(t('side.copied', { value: entry.oid }))
                else onError(t('side.copyFailed'))
              })
            }}
          >
            <span className="ctx-icon">
              <IconCopy size={14} />
            </span>
            {t('git.log.copyHash')}
          </div>
        </div>
      )}

      {commitFileMenu && (
        <div
          className="ctx-menu"
          ref={commitFileMenuRef}
          style={{
            display: 'block',
            left: commitFileMenuAt.left,
            top: commitFileMenuAt.top
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div
            className={`ctx-item${
              commitFileExists === false ? ' disabled' : ''
            }`}
            onClick={() => {
              // Disabled while the probe says the working tree has no file at this path.
              if (commitFileExists === false) return
              const file = commitFileMenu.file
              closeCommitFileMenu()
              onOpenFile(file.abs)
            }}
          >
            <span className="ctx-icon">
              <IconFile size={14} />
            </span>
            {t('git.open')}
          </div>
          {/* The commit's own copy, whether or not the path is in the working tree today: a
              file a later commit deleted is exactly what this is for. */}
          <div
            className="ctx-item"
            onClick={() => {
              const { entry, file } = commitFileMenu
              closeCommitFileMenu()
              onCommitFileVersion(entry, file, repoRoot)
            }}
          >
            <span className="ctx-icon">
              <IconFile size={14} />
            </span>
            {t('git.openVersion')}
          </div>
        </div>
      )}

      {rowMenu && (
        <GitRowMenu
          state={rowLocal}
          x={rowMenu.x}
          y={rowMenu.y}
          onClose={closeRowMenu}
          onOpen={() => {
            const file = rowMenu.file
            closeRowMenu()
            onOpenFile(file.abs)
          }}
          onIgnore={() => {
            const file = rowMenu.file
            closeRowMenu()
            void runRowAction(
              () => git.ignoreLocal(file),
              t('side.localIgnoreDone', { name: splitPath(file.path).name })
            )
          }}
          onIgnoreRepo={() => {
            const file = rowMenu.file
            closeRowMenu()
            void runRowAction(
              () => git.ignoreInGitignore(file),
              t('side.gitignoreDone', { name: splitPath(file.path).name })
            )
          }}
          onAssume={(enabled) => {
            const file = rowMenu.file
            closeRowMenu()
            void runRowAction(
              () => git.setAssume([file], enabled),
              t(enabled ? 'side.assumeDone' : 'side.unassumeDone', {
                name: splitPath(file.path).name
              })
            )
          }}
          onOpenSettings={() => {
            closeRowMenu()
            if (repoRoot) onOpenLocalSettings(repoRoot)
          }}
        />
      )}

      {/* One dialog for the two remaining destructive answers: a tag delete and a reset. The
          branch delete already has its own modal up in the branch list. */}
      {(tagAsk || resetAsk) && (
        <div
          className="modal-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setTagAsk(null)
              setResetAsk(null)
            }
          }}
        >
          <div className="modal git-confirm-modal">
            <h3 className="modal-title">
              {tagAsk ? t('git.deleteTag') : t('git.menuResetTitle')}
            </h3>
            <p className="git-confirm-text">
              {tagAsk
                ? t('git.deleteTagConfirm', { name: tagAsk.name })
                : resetAsk?.mode === 'hard'
                  ? t('git.resetHard')
                  : resetAsk?.mode === 'mixed'
                    ? t('git.resetMixed')
                    : t('git.resetSoft')}
            </p>
            <div className="modal-actions">
              <button
                className="btn primary"
                onClick={() => {
                  if (tagAsk) {
                    const name = tagAsk.name
                    setTagAsk(null)
                    void git.deleteTag(name)
                  } else if (resetAsk) {
                    const { oid, mode } = resetAsk
                    setResetAsk(null)
                    void git.resetTo(oid, mode)
                  }
                }}
              >
                {t('git.confirm')}
              </button>
              <button
                className="btn"
                onClick={() => {
                  setTagAsk(null)
                  setResetAsk(null)
                }}
              >
                {t('git.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {create && (
        <div
          className="modal-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setCreate(null)
          }}
        >
          <div className="modal git-confirm-modal">
            <h3 className="modal-title">
              {create.kind === 'branch' ? t('git.newBranch') : t('git.newTag')}
            </h3>
            <label className="git-auth-field">
              <span>
                {create.kind === 'branch'
                  ? t('git.newBranchName')
                  : t('git.newTagName')}
              </span>
              <input
                className="grp-input"
                value={createName}
                autoFocus
                onChange={(event) => setCreateName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && createName.trim())
                    void runCreate()
                  if (event.key === 'Escape') setCreate(null)
                }}
              />
            </label>
            {create.kind === 'tag' && (
              <label className="git-auth-field">
                <span>{t('git.tagMessage')}</span>
                <textarea
                  className="grp-input"
                  rows={3}
                  value={createMessage}
                  onChange={(event) => setCreateMessage(event.target.value)}
                />
              </label>
            )}
            {create.kind === 'branch' && (
              <label className="git-auth-check">
                <input
                  type="checkbox"
                  checked={createCheckout}
                  onChange={(event) => setCreateCheckout(event.target.checked)}
                />
                <span>{t('git.checkoutAfterCreate')}</span>
              </label>
            )}
            <div className="modal-actions">
              <button
                className="btn primary"
                disabled={!createName.trim()}
                onClick={() => void runCreate()}
              >
                {t('git.createBranch')}
              </button>
              <button className="btn" onClick={() => setCreate(null)}>
                {t('git.cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {git.authAsk && (
        <GitAuthDialog
          ask={git.authAsk}
          username={suggestedUser ?? undefined}
          onClose={git.closeAuthAsk}
          onSaveHttps={git.saveHttpsCredential}
          onSaveSsh={git.saveSshCredential}
          onTrustHost={git.trustHost}
          onTrustCert={git.trustCert}
        />
      )}
    </div>
  )
}
