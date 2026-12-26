import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent
} from 'react'
import { LOG_PAGE_CHOICES, type GitController } from '../hooks/useGit'
import { buildGraph } from '../lib/gitGraph'
import { formatWhen, t } from '../lib/i18n'
import { gitCommitFileRowKey } from '../lib/types'
import {
  api,
  copyText,
  errorMessage,
  pickSaveAs,
  type CommitStats,
  type GitCommitFile,
  type GitHooksInfo,
  type GitLogEntry,
  type GitRefLabel
} from '../lib/tauri'
import GraphCell from './GitGraphRow'
import SidebarResizer from './SidebarResizer'

/** The i18n key behind each change kind, for the badge's tooltip. */
const CHANGE_LABEL: Record<string, string> = {
  added: 'git.pageAdded',
  modified: 'git.pageModified',
  deleted: 'git.pageDeleted',
  renamed: 'git.pageRenamed'
}

/**
 * Everything the row can say about a commit without expanding it: the full hash, who wrote it,
 * when, and the whole message rather than the subject line the row has room for.
 */
function commitTooltip(entry: GitLogEntry): string {
  const message = (entry.message || entry.summary).trim()
  return `${entry.oid}\n${entry.author} <${entry.email}>\n${formatWhen(entry.time)}\n\n${message}`
}

/**
 * The hooks this app actually invokes, and through what: a commit and a push leave libgit2 for
 * the system `git`; a branch switch and a pull keep libgit2 and run the post hook afterwards.
 * Anything else in the hooks directory is listed too, marked as not triggered here — a reader
 * seeing `pre-rebase` deserves to know the page does not run it.
 */
const HOOKS_WE_RUN = new Set([
  'pre-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-push',
  'post-checkout',
  'post-merge'
])

/** The class a file's status letter takes: the same four colours as the change badges. */
const FILE_TONE: Record<string, string> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'renamed',
  T: 'modified'
}

/** Columns a drag can resize, with the width each refuses to go below. */
type ColumnKey = 'graph' | 'changes' | 'author' | 'date' | 'email'
const COLUMN_MIN: Record<ColumnKey, number> = {
  graph: 40,
  changes: 56,
  author: 48,
  date: 64,
  email: 80
}
const COLUMN_START: Record<ColumnKey, number> = {
  graph: 40,
  changes: 118,
  author: 120,
  date: 132,
  email: 180
}
/**
 * The short hash is a fixed column: seven characters and the cell's copy target are the whole
 * content, so it neither takes part in the fit-to-width scaling nor has a drag handle. Letting
 * it shrink with the window is what cut the hash off on a narrow one.
 */
const SHA_WIDTH = 78

/** What one request reads, and the ceiling the page keeps for itself. */
const ALL_PAGE = 200
const ROW_LIMIT = 5000

/**
 * Where the page remembers itself: column widths, the open commit and the table's scroll
 * position, per repository. It is chrome state, not a preference of the document — losing it
 * costs nothing, which is why it lives in `localStorage` instead of the settings file the
 * backend owns.
 */
const STORE_KEY = 'wrolp.gitPage'

interface PageStore {
  widths?: Partial<Record<ColumnKey, number>>
  /** Set the first time a column is dragged: only then are the widths the reader's choice. */
  customized?: boolean
  /** Width of the left column (the view list), dragged by the reader. */
  navWidth?: number
  /** Which of the two lists the page last showed. */
  view?: 'history' | 'branches'
  repos?: Record<string, { expanded?: string; scrollTop?: number }>
}

function readStore(): PageStore {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' ? (parsed as PageStore) : {}
  } catch {
    // A corrupt entry is not worth an error: the page simply starts at its defaults.
    return {}
  }
}

function writeStore(next: PageStore): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(next))
  } catch {
    // Storage can be full or refused; the page works without remembering anything.
  }
}

/**
 * The widths a stored entry contributes. Only the draggable columns are read; a hash width
 * saved by an older build is dropped instead of being carried forward as dead data.
 */
function storedWidths(): Partial<Record<ColumnKey, number>> {
  const widths = readStore().widths ?? {}
  const out: Partial<Record<ColumnKey, number>> = {}
  for (const key of Object.keys(COLUMN_START) as ColumnKey[]) {
    const value = widths[key]
    if (typeof value === 'number') out[key] = value
  }
  return out
}

interface Props {
  git: GitController
  /** The repository the group has selected; the page follows it rather than holding its own. */
  repoRoot: string | null
  repoName: string
  /** Repository-relative path of one file whose history is being shown, or null for all. */
  pathFilter: string | null
  onClearPathFilter: () => void
  /** Open one commit's changed files as a tab, the same view the sidebar opens. */
  onOpenCommit: (entry: GitLogEntry) => void
  /** Open one changed file's diff against the commit. */
  onOpenCommitFile: (entry: GitLogEntry, file: GitCommitFile) => void
  /** The commit-file row whose comparison is on screen, or null when none is. */
  activeDiffRow: string | null
  /** Read one changed file as the commit holds it, read-only. */
  onOpenCommitFileVersion: (entry: GitLogEntry, file: GitCommitFile) => void
  onOpenLocalSettings: (root: string) => void
  /** Open the script behind a hook name, the same way a file row opens it. */
  onOpenFile: (path: string) => void
  /** Fall back to the Source Control sidebar, which is where the everyday actions live. */
  onOpenSourcePanel: () => void
  /** Something worth reading happened without being a failure (a hash copied). */
  onNotice: (message: string) => void
  /**
   * A read this page owns failed. The history is paged here rather than through the controller,
   * so the controller's toast never sees these errors.
   */
  onError: (message: string) => void
}

/**
 * The full-width Git management page.
 *
 * This first version is a reading surface: the history and the branch list, both driven by the
 * same `useGit` controller the sidebar uses, so there is one poller and one answer. The history
 * is a table rather than a stack of cards — a column per fact is what makes a long list
 * comparable at a glance, and it is the shape git's own log viewers use.
 *
 * Writing (merge, tag, stash, reset, remote details) is not wired here yet — the page says so
 * rather than offering buttons that would only duplicate the sidebar.
 */
export default function GitPage({
  git,
  repoRoot,
  repoName,
  pathFilter,
  onClearPathFilter,
  onOpenCommit,
  onOpenCommitFile,
  activeDiffRow,
  onOpenCommitFileVersion,
  onOpenLocalSettings,
  onOpenFile,
  onOpenSourcePanel,
  onNotice,
  onError
}: Props) {
  /**
   * Held in a ref rather than a dependency: the caller passes an inline arrow, so a new function
   * arrives on every render of the app. In a dependency list that would rebuild `loadRows` each
   * time, and the effect below would re-read the history on every status poll — the "Reading…"
   * label flashing every few seconds.
   */
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  const head = git.status?.repo.head ?? null
  const branch = head
    ? head.unborn
      ? (head.branch ?? t('git.unborn'))
      : head.detached
        ? `${t('git.detached')} ${head.short ?? ''}`.trim()
        : (head.branch ?? 'HEAD')
    : ''

  /**
   * The history shown here, separate from the controller's list.
   *
   * The sidebar shares `useGit`, and its log is the whole history with no query. Filtering in
   * the controller would narrow the sidebar too, and the two are on screen at the same time.
   * So the page owns its paging: same repository, same 5 s status poll, its own rows.
   */
  const [rows, setRows] = useState<GitLogEntry[]>([])
  const rowsRef = useRef<GitLogEntry[]>([])
  rowsRef.current = rows
  const [rowsLoading, setRowsLoading] = useState(false)
  /**
   * Whether the "Reading…" note is worth showing. A local read usually answers in a few
   * milliseconds, and painting the note for one frame on every keystroke reads as a flicker;
   * it appears only when the read actually takes long enough to be waited for.
   */
  const [showLoading, setShowLoading] = useState(false)
  const [rowsHasMore, setRowsHasMore] = useState(false)
  const [rowsCapped, setRowsCapped] = useState(false)
  const [scanCapped, setScanCapped] = useState(false)
  const [pageSize, setPageSize] = useState(100)
  /** `all`, `head` or `ref:<name>`. */
  const [scope, setScope] = useState('all')
  const [search, setSearch] = useState('')
  /** What the box holds; `search` follows it after a pause so a keystroke is not a request. */
  const [searchInput, setSearchInput] = useState('')
  const rowSeq = useRef(0)
  /** The HEAD the rows were read against; `undefined` until a status has arrived. */
  const seenHead = useRef<string | null | undefined>(undefined)
  /** The controller's ref-move count the rows were read against; `undefined` until seen once. */
  const seenEpoch = useRef<number | undefined>(undefined)

  /**
   * One pass over the whole list, not per row: the lanes are a property of the order the
   * commits arrived in, and recomputing them per row would open a branch per row instead of
   * continuing the line the previous row left waiting.
   */
  const filtered = search !== '' || pathFilter !== null
  const layout = useMemo(() => buildGraph(rows), [rows])
  /** Enough for the widest row, so the column does not resize as merges come into view. */
  const graphWidth = useMemo(
    () =>
      filtered ? 40 : Math.max(40, ...layout.rows.map((row) => row.lanes * 10)),
    [layout, filtered]
  )

  /**
   * Read one page. `more` continues from the rows already shown; the backend counts `skip` in
   * matches, so a filtered list pages through what it kept rather than what it walked.
   */
  const loadRows = useCallback(
    async (more = false) => {
      if (!repoRoot) {
        setRows([])
        setRowsHasMore(false)
        setRowsCapped(false)
        setScanCapped(false)
        return
      }
      const mine = ++rowSeq.current
      setRowsLoading(true)
      try {
        const page = await api.gitLogPage(
          repoRoot,
          pageSize,
          more ? rowsRef.current.length : 0,
          scope,
          search || null,
          pathFilter
        )
        // A slow answer from an older query must not replace the rows of a newer one.
        if (mine !== rowSeq.current) return
        const next = more ? [...rowsRef.current, ...page.entries] : page.entries
        setRows(next)
        setRowsHasMore(!page.reachedEnd && next.length < ROW_LIMIT)
        setRowsCapped(next.length >= ROW_LIMIT)
        setScanCapped(page.scanCapped)
      } catch (e) {
        if (mine === rowSeq.current) onErrorRef.current(errorMessage(e))
      } finally {
        if (mine === rowSeq.current) setRowsLoading(false)
      }
    },
    [repoRoot, pageSize, scope, search, pathFilter]
  )

  /** Walk the rest of the filtered history in one go, collecting pages before painting once. */
  const loadAllRows = useCallback(async () => {
    if (!repoRoot) return
    const mine = ++rowSeq.current
    setRowsLoading(true)
    try {
      let collected: GitLogEntry[] = []
      let done = false
      let capped = false
      while (collected.length < ROW_LIMIT) {
        const page = await api.gitLogPage(
          repoRoot,
          ALL_PAGE,
          collected.length,
          scope,
          search || null,
          pathFilter
        )
        if (mine !== rowSeq.current) return
        collected = [...collected, ...page.entries]
        capped = capped || page.scanCapped
        if (page.reachedEnd) {
          done = true
          break
        }
        // A page that added nothing cannot be asked past: there is nowhere left to walk.
        if (page.entries.length === 0) break
      }
      setRows(collected)
      setRowsHasMore(!done && collected.length < ROW_LIMIT && !capped)
      setRowsCapped(collected.length >= ROW_LIMIT)
      setScanCapped(capped)
    } catch (e) {
      if (mine === rowSeq.current) onErrorRef.current(errorMessage(e))
    } finally {
      if (mine === rowSeq.current) setRowsLoading(false)
    }
  }, [repoRoot, scope, search, pathFilter])

  // The box follows the typing; the request follows the box. 300 ms is long enough to finish a
  // word and short enough that the list feels tied to the field.
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput.trim()), 300)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  // A different repository, scope, query or page size starts again from the newest commit.
  useEffect(() => {
    void loadRows()
  }, [loadRows])

  useEffect(() => {
    if (!rowsLoading) {
      setShowLoading(false)
      return
    }
    const timer = window.setTimeout(() => setShowLoading(true), 200)
    return () => window.clearTimeout(timer)
  }, [rowsLoading])

  /**
   * How many files each shown commit touched, keyed by oid.
   *
   * Asked for separately rather than folded into `git log`: each entry costs a tree diff, and
   * the sidebar — which shares the controller — has no column for the answer. The page asks
   * once per batch and keeps what it got, so scrolling back does not read the same commits
   * again.
   */
  const [stats, setStats] = useState<Record<string, CommitStats>>({})

  useEffect(() => {
    if (!repoRoot || rows.length === 0) return
    const missing = rows
      .map((entry) => entry.oid)
      .filter((oid) => stats[oid] === undefined)
    if (missing.length === 0) return
    let cancelled = false
    void api
      .gitCommitStats(repoRoot, missing.slice(0, 200))
      .then((list) => {
        if (cancelled) return
        setStats((previous) => {
          const next = { ...previous }
          for (const row of list) next[row.oid] = row
          return next
        })
      })
      .catch(() => {
        // The counts are decoration: a failure leaves the column empty, not an error banner.
      })
    return () => {
      cancelled = true
    }
  }, [repoRoot, rows, stats])

  /**
   * The commit whose file list is open, and the lists read so far. One at a time: the table is
   * a list of commits, and a reader comparing two of them wants the two rows next to each
   * other, not two panels competing for the same column.
   */
  const [expanded, setExpanded] = useState<string | null>(
    () => readStore().repos?.[repoRoot ?? '']?.expanded ?? null
  )
  const [files, setFiles] = useState<Record<string, GitCommitFile[]>>({})
  const [filesLoading, setFilesLoading] = useState(false)

  /** Widths the reader dragged the columns to; the message column keeps whatever is left. */
  const [widths, setWidths] = useState<Record<ColumnKey, number>>(() => ({
    ...COLUMN_START,
    ...storedWidths()
  }))
  const drag = useRef<{
    key: ColumnKey
    startX: number
    startWidth: number
  } | null>(null)

  /** Which list the main column is showing. The nav is a switch, so one is on screen at a time. */
  const [view, setView] = useState<'history' | 'branches'>(() =>
    readStore().view === 'branches' ? 'branches' : 'history'
  )

  /**
   * The left column's width, dragged by the divider between it and the list. The bounds are
   * the reader's side of the page: the list needs a name and a count, the table needs room for
   * its five fixed columns, and neither may be squeezed out entirely.
   */
  const NAV_DEFAULT = 220
  const [navWidth, setNavWidth] = useState(
    () => readStore().navWidth ?? NAV_DEFAULT
  )

  /**
   * The hooks this repository has, listed in the nav so they are known before a commit.
   * Kept together with the root they were read for: until the new repository's answer
   * arrives, the previous one's list must not stand in for it — a stale list reads as
   * "the page did not follow the switch", and the read can queue behind status walks.
   */
  const [hooks, setHooks] = useState<{
    root: string
    info: GitHooksInfo
  } | null>(null)
  useEffect(() => {
    if (!repoRoot) {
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
        // A repository the page cannot read has nothing to list; the table will say why.
        if (!cancelled) setHooks(null)
      })
    return () => {
      cancelled = true
    }
  }, [repoRoot])
  const repoHooks = hooks && hooks.root === repoRoot ? hooks.info : null

  useEffect(() => {
    writeStore({ ...readStore(), view })
  }, [view])

  /** The table's own scroller, so its position can be read and put back. */
  const tableRef = useRef<HTMLDivElement>(null)
  const pendingScroll = useRef<number>(
    readStore().repos?.[repoRoot ?? '']?.scrollTop ?? 0
  )
  const restoredScroll = useRef(false)

  /**
   * True once the reader has dragged a column. Until then the columns shrink to fit the table,
   * so a narrow window does not produce a horizontal scrollbar nobody asked for; after a drag
   * the widths are the reader's own and may overflow, with the bar as the way back.
   */
  const [resized, setResized] = useState(() => readStore().customized === true)
  const [wrapWidth, setWrapWidth] = useState(0)

  useLayoutEffect(() => {
    const element = tableRef.current
    if (!element) return
    setWrapWidth(element.clientWidth)
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setWrapWidth(entry.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  /** Room the message column keeps for itself when the columns are being fitted. */
  const MESSAGE_MIN = 150

  /**
   * The widths actually drawn: the stored ones, scaled down to the table's width while the
   * reader has not customized anything. The graph column is left alone — the lanes need their
   * pixels — and the hash column is fixed, so the text columns give way first.
   */
  const tuned = useMemo(() => {
    const graph = Math.max(widths.graph, graphWidth)
    const keys: ColumnKey[] = ['changes', 'author', 'date', 'email']
    const total = keys.reduce((sum, key) => sum + widths[key], 0)
    // The hash column keeps its width, so the space it takes is off the table before the rest
    // is shared out; without it the message column pays for the fixed column twice.
    const budget = wrapWidth - graph - SHA_WIDTH - MESSAGE_MIN
    if (resized || wrapWidth === 0 || budget <= 0 || total <= budget) {
      return { ...widths, graph }
    }
    const factor = budget / total
    const next = { ...widths, graph }
    for (const key of keys) {
      next[key] = Math.max(COLUMN_MIN[key], Math.round(widths[key] * factor))
    }
    return next
  }, [widths, graphWidth, resized, wrapWidth])

  /**
   * Rows picked with Ctrl/Cmd or Shift. A selection is per-repository, like the open commit:
   * the oids mean nothing in another history, so switching repositories clears it.
   */
  const [selected, setSelected] = useState<Set<string>>(new Set())
  /** Where a Shift+click range starts: the last row the reader clicked. */
  const selectAnchor = useRef<string | null>(null)

  const toggleSelected = (oid: string) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(oid)) next.delete(oid)
      else next.add(oid)
      return next
    })
    selectAnchor.current = oid
  }

  /** Every row between the anchor and this one, in the order they are drawn. */
  const selectRange = (to: string) => {
    const from = selectAnchor.current
    if (!from) {
      toggleSelected(to)
      return
    }
    const start = rows.findIndex((entry) => entry.oid === from)
    const end = rows.findIndex((entry) => entry.oid === to)
    if (start < 0 || end < 0) return
    const [first, last] = start <= end ? [start, end] : [end, start]
    setSelected((previous) => {
      const next = new Set(previous)
      for (let index = first; index <= last; index += 1) next.add(rows[index].oid)
      return next
    })
  }

  /** The picked commits, in the order the table shows them rather than the click order. */
  const selectedOids = () =>
    rows.filter((entry) => selected.has(entry.oid)).map((entry) => entry.oid)

  /** Save one `.patch` holding every picked commit, as a plain unified diff. */
  const exportPatch = async () => {
    if (!repoRoot) return
    const oids = selectedOids()
    if (oids.length === 0) return
    try {
      const patch = await api.gitCommitPatch(repoRoot, oids)
      const target = await pickSaveAs('history.patch')
      if (!target) return
      await api.saveFile(target, patch)
      onNotice(t('git.pagePatchSaved', { name: target }))
    } catch (e) {
      onError(errorMessage(e))
    }
  }

  const copySelectedShas = () => {
    const oids = selectedOids()
    if (oids.length === 0) return
    void copyText(oids.join('\n')).then((ok) =>
      onNotice(
        ok ? t('git.pageShasCopied', { n: String(oids.length) }) : t('side.copyFailed')
      )
    )
  }

  /**
   * A different repository is a different history: counts, the open commit and the scroll
   * position all belong to the repository that produced them. The widths are the page's own
   * shape, so they come along unchanged.
   */
  useEffect(() => {
    const saved = readStore().repos?.[repoRoot ?? '']
    setStats({})
    setFiles({})
    setSelected(new Set())
    selectAnchor.current = null
    setExpanded(saved?.expanded ?? null)
    setWidths({ ...COLUMN_START, ...storedWidths() })
    pendingScroll.current = saved?.scrollTop ?? 0
    restoredScroll.current = false
    setConfirm(null)
    setRows([])
    setRowsHasMore(false)
    setRowsCapped(false)
    setScanCapped(false)
    // A branch-scoped filter belongs to the repository that had that branch. Returning to the
    // defaults only when they are not already there keeps the repo switch from asking twice.
    setScope((current) => (current === 'all' ? current : 'all'))
    setSearch((current) => (current === '' ? current : ''))
    setSearchInput((current) => (current === '' ? current : ''))
    seenHead.current = undefined
    seenEpoch.current = undefined
  }, [repoRoot])

  // A commit, a checkout or a reset moves HEAD; the rows were read against the old one. This is
  // the same trigger the sidebar uses, so the two lists never disagree about what is newest.
  const headOid = head?.oid ?? null
  useEffect(() => {
    if (!git.status) return
    if (seenHead.current === undefined) {
      seenHead.current = headOid
      return
    }
    if (seenHead.current === headOid) return
    seenHead.current = headOid
    void loadRows()
  }, [git.status, headOid, loadRows])

  /**
   * A push, a fetch or a branch or tag change leaves HEAD where it was, so the status watch
   * above never fires — yet the ref chips on these rows are what it moved. The controller
   * counts those moves; the first count seen is the baseline, exactly like `seenHead`.
   */
  const refsEpoch = git.refsEpoch
  useEffect(() => {
    if (seenEpoch.current === undefined) {
      seenEpoch.current = refsEpoch
      return
    }
    if (seenEpoch.current === refsEpoch) return
    seenEpoch.current = refsEpoch
    void loadRows()
  }, [refsEpoch, loadRows])

  useEffect(() => {
    if (!repoRoot || !expanded || files[expanded] !== undefined) return
    let cancelled = false
    setFilesLoading(true)
    void api
      .gitCommitFiles(repoRoot, expanded)
      .then((list) => {
        if (cancelled) return
        setFiles((previous) => ({ ...previous, [expanded]: list }))
      })
      .catch(() => {
        // Same as the counts: an unreadable list reads as an empty one.
      })
      .finally(() => {
        if (!cancelled) setFilesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [repoRoot, expanded, files])

  // Remember what changed, one entry at a time: the next mount reopens the page as it was left.
  // Widths are only written once the reader has dragged something — the fitted defaults are a
  // answer to this window's size, not a preference worth carrying to the next one.
  useEffect(() => {
    if (!resized) return
    writeStore({ ...readStore(), widths, customized: true })
  }, [widths, resized])

  useEffect(() => {
    if (!repoRoot) return
    const store = readStore()
    const repos = { ...(store.repos ?? {}) }
    repos[repoRoot] = {
      ...(repos[repoRoot] ?? {}),
      expanded: expanded ?? undefined
    }
    writeStore({ ...store, repos })
  }, [expanded, repoRoot])

  const scrollTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(scrollTimer.current), [])

  /** Written after the scrolling stops: a wheel would otherwise rewrite storage per notch. */
  const onTableScroll = () => {
    window.clearTimeout(scrollTimer.current)
    scrollTimer.current = window.setTimeout(() => {
      if (!repoRoot) return
      const store = readStore()
      const repos = { ...(store.repos ?? {}) }
      repos[repoRoot] = {
        ...(repos[repoRoot] ?? {}),
        scrollTop: tableRef.current?.scrollTop ?? 0
      }
      writeStore({ ...store, repos })
    }, 200)
  }

  // The rows arrive after the first paint, so the remembered position can only be applied once
  // there is something to scroll. It also has to wait for the history view to be on screen:
  // a display:none box has no scrollHeight, so assigning it then would silently drop the value
  // and mark it restored anyway.
  useEffect(() => {
    if (view !== 'history' || restoredScroll.current || rows.length === 0) return
    const element = tableRef.current
    if (!element) return
    element.scrollTop = pendingScroll.current
    restoredScroll.current = true
  }, [rows.length, repoRoot, view])

  useEffect(() => {
    const move = (event: MouseEvent) => {
      const active = drag.current
      if (!active) return
      const width = Math.max(
        COLUMN_MIN[active.key],
        active.startWidth + event.clientX - active.startX
      )
      setWidths((previous) => ({ ...previous, [active.key]: width }))
    }
    const stop = () => {
      if (!drag.current) return
      drag.current = null
      document.body.classList.remove('col-resizing')
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', stop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', stop)
    }
  }, [])

  const startResize = (key: ColumnKey) => (event: ReactMouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    // Adopt what is on screen before the first movement: an auto-fitted column would otherwise
    // jump back to its stored width the moment the drag starts.
    if (!resized) {
      setWidths(tuned)
      setResized(true)
    }
    drag.current = { key, startX: event.clientX, startWidth: tuned[key] }
    // The whole window follows the drag; the body class keeps the cursor consistent over cells
    // that would otherwise set their own.
    document.body.classList.add('col-resizing')
  }

  /**
   * A destructive git action waiting for a modal answer. Branch and tag deletion, and every
   * reset, go through one dialog: a name being deleted or a history rewrite deserves a real
   * question, not a button whose label changes while the finger is already on it.
   */
  type GitConfirm =
    | { kind: 'branch'; name: string; unmerged: boolean }
    | { kind: 'tag'; name: string }
    | { kind: 'reset'; oid: string; mode: 'soft' | 'mixed' | 'hard' }
    | { kind: 'forcePush' }
    | null
  const [confirm, setConfirm] = useState<GitConfirm>(null)
  /** The force-push answer's tag checkbox: off, the branch is forced alone. */
  const [forcePushTags, setForcePushTags] = useState(false)
  const [branchBusy, setBranchBusy] = useState<string | null>(null)

  /**
   * The create dialog: a branch or a tag, from HEAD or from a commit the reader right-clicked.
   * `from` is the commit oid; null means the current HEAD.
   */
  type GitCreate = { kind: 'branch' | 'tag'; from: string | null } | null
  const [create, setCreate] = useState<GitCreate>(null)
  const [createName, setCreateName] = useState('')
  const [createMessage, setCreateMessage] = useState('')
  const [createCheckout, setCreateCheckout] = useState(true)

  const switchToBranch = async (name: string) => {
    if (branchBusy) return
    setBranchBusy(name)
    try {
      // Errors (dirty tree, unfinished operation) are reported by the controller itself.
      await git.switchBranch(name)
    } finally {
      setBranchBusy(null)
    }
  }

  /** The delete confirmation, when accepted, is the delete itself. */
  const removeBranch = async (name: string, force: boolean) => {
    if (branchBusy) return
    setBranchBusy(name)
    try {
      const result = await git.deleteBranch(name, force)
      if (result.ok) {
        setConfirm(null)
      } else if (result.unmerged && !force)
        setConfirm({ kind: 'branch', name, unmerged: true })
      else setConfirm(null)
    } finally {
      setBranchBusy(null)
    }
  }

  /** Totals for the commit whose files are open, which the status line reports. */
  const expandedFiles = expanded ? files[expanded] : undefined
  const expandedTotals = expandedFiles?.reduce(
    (sum, file) => ({
      added: sum.added + file.added,
      deleted: sum.deleted + file.deleted
    }),
    { added: 0, deleted: 0 }
  )

  const copySha = (entry: GitLogEntry) => {
    void copyText(entry.oid).then((ok) =>
      onNotice(ok ? t('git.pageCopied') : t('side.copyFailed'))
    )
  }

  const copyMessage = (entry: GitLogEntry) => {
    void copyText((entry.message || entry.summary).trim()).then((ok) =>
      onNotice(ok ? t('git.pageMessageCopied') : t('side.copyFailed'))
    )
  }

  /**
   * The right-click menu on a history row: on a ref badge it acts on that branch or tag; on the
   * row itself it offers resetting the current branch to the commit.
   */
  const [rowMenu, setRowMenu] = useState<{
    x: number
    y: number
    entry: GitLogEntry
    ref: GitRefLabel | null
  } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!rowMenu) return
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setRowMenu(null)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRowMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [rowMenu])

  /** The push button's menu: plain, with tags, or forced through the confirm dialog. */
  const [pushMenu, setPushMenu] = useState<{ x: number; y: number } | null>(
    null
  )
  const pushMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!pushMenu) return
    const close = (event: MouseEvent) => {
      if (
        pushMenuRef.current &&
        !pushMenuRef.current.contains(event.target as Node)
      ) {
        setPushMenu(null)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPushMenu(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [pushMenu])

  /**
   * The right-click menu on a changed file under an expanded commit: open the working-tree copy
   * of that path, offered only while the file is actually on disk now — a path a historical
   * commit deleted, or that a later commit renamed away, is not clickable here.
   */
  const [fileMenu, setFileMenu] = useState<{
    x: number
    y: number
    entry: GitLogEntry
    file: GitCommitFile
  } | null>(null)
  const fileMenuRef = useRef<HTMLDivElement>(null)
  /** Whether the right-clicked file is still present in the working tree; null while probing. */
  const [fileExists, setFileExists] = useState<boolean | null>(null)
  const fileMenuFor = useRef<string | null>(null)

  useEffect(() => {
    if (!fileMenu) return
    const close = (event: MouseEvent) => {
      if (
        fileMenuRef.current &&
        !fileMenuRef.current.contains(event.target as Node)
      ) {
        fileMenuFor.current = null
        setFileMenu(null)
        setFileExists(null)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        fileMenuFor.current = null
        setFileMenu(null)
        setFileExists(null)
      }
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [fileMenu])

  const openFileMenu = (
    event: ReactMouseEvent,
    entry: GitLogEntry,
    file: GitCommitFile
  ) => {
    event.preventDefault()
    event.stopPropagation()
    const wanted = `${entry.oid}:${file.path}`
    fileMenuFor.current = wanted
    setFileExists(null)
    setFileMenu({ x: event.clientX, y: event.clientY, entry, file })
    void api
      .statFile(file.abs)
      .then((stat) => {
        if (fileMenuFor.current === wanted) setFileExists(stat !== null)
      })
      .catch(() => {
        // A stat that cannot run reads as "not there": safer than offering an open that is
        // about to fail, and `statFile` reserves null for a genuinely missing path.
        if (fileMenuFor.current === wanted) setFileExists(false)
      })
  }

  const openPushMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (pushMenu) {
      setPushMenu(null)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    setPushMenu({ x: rect.left, y: rect.bottom + 2 })
  }

  const runPush = (options: { tags?: boolean; force?: boolean }) => {
    setPushMenu(null)
    void git.pushRemote(null, options)
  }

  const openRowMenu = (
    event: ReactMouseEvent,
    entry: GitLogEntry,
    ref: GitRefLabel | null
  ) => {
    event.preventDefault()
    event.stopPropagation()
    setRowMenu({ x: event.clientX, y: event.clientY, entry, ref })
  }

  /** Switch to the ref the menu was opened over: a branch, or a detached checkout for a tag. */
  const menuSwitch = async () => {
    if (!rowMenu?.ref) return
    const { ref, entry } = rowMenu
    setRowMenu(null)
    if (ref.kind === 'tag') await git.checkoutCommit(entry.oid)
    else await git.switchBranch(ref.name)
  }

  /** Delete the ref through the same confirmation dialog as the branch view. */
  const menuDelete = () => {
    if (!rowMenu?.ref) return
    const { ref } = rowMenu
    setRowMenu(null)
    if (ref.kind === 'tag') setConfirm({ kind: 'tag', name: ref.name })
    else setConfirm({ kind: 'branch', name: ref.name, unmerged: false })
  }

  const menuReset = (mode: 'soft' | 'mixed' | 'hard') => {
    if (!rowMenu) return
    const oid = rowMenu.entry.oid
    setRowMenu(null)
    setConfirm({ kind: 'reset', oid, mode })
  }

  /** The confirm dialog's one action, which differs only in what it does afterwards. */
  const runConfirm = () => {
    if (!confirm) return
    const action = confirm
    if (action.kind === 'branch')
      void removeBranch(action.name, action.unmerged)
    else if (action.kind === 'forcePush') {
      setConfirm(null)
      runPush({ force: true, tags: forcePushTags })
    } else if (action.kind === 'tag') {
      setConfirm(null)
      // The chip this removes is on a row; the controller's ref count re-reads them.
      void git.deleteTag(action.name)
    } else {
      setConfirm(null)
      // A reset moves HEAD, which reloads on its own; the explicit call also covers the case
      // where the target is the commit HEAD already points at.
      void git.resetTo(action.oid, action.mode).then(() => void loadRows())
    }
  }

  const openCreateBranch = (from: string | null) => {
    setCreateName('')
    setCreateMessage('')
    setCreateCheckout(true)
    setCreate({ kind: 'branch', from })
  }

  const openCreateTag = (from: string | null) => {
    setCreateName('')
    setCreateMessage('')
    setCreate({ kind: 'tag', from })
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

  return (
    <div className="git-page">
      <div className="git-page-bar">
        <span className="git-page-repo" title={repoRoot ?? undefined}>
          {repoName || t('git.pageNoRepo')}
        </span>
        {head && <span className="git-page-branch">{branch}</span>}
        {head && (head.ahead > 0 || head.behind > 0) && (
          <span className="git-page-sync">
            ↑{head.ahead} ↓{head.behind}
          </span>
        )}
        {git.status && git.status.repo.state !== 'clean' && (
          <span className="git-page-state">{git.status.repo.state}</span>
        )}
        <span className="git-page-spacer" />
        {/* A fetch or push moves a remote-tracking ref; `refsEpoch` above is what re-reads the
            rows, so a push from the sidebar and one from here land the same way. */}
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot || !!git.busy}
          onClick={() => void git.fetchRemote(null)}
        >
          {t('git.fetch')}
        </button>
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot || !!git.busy}
          onClick={() => void git.pullRemote(null)}
        >
          {t('git.pull')}
        </button>
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot || !!git.busy}
          onClick={openPushMenu}
        >
          {t('git.push')}
        </button>
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot || rowsLoading}
          onClick={() => {
            void git.refresh()
            void loadRows()
          }}
        >
          {t('git.refresh')}
        </button>
        <button
          type="button"
          className="git-page-action"
          onClick={onOpenSourcePanel}
        >
          {t('git.pageSourcePanel')}
        </button>
      </div>

      {!repoRoot ? (
        <div className="git-page-empty">
          <div className="git-page-empty-title">{t('git.pageNoRepo')}</div>
          <button
            type="button"
            className="git-page-action"
            onClick={onOpenSourcePanel}
          >
            {t('git.pageSourcePanel')}
          </button>
        </div>
      ) : (
        <div className="git-page-body">
          <div className="git-page-nav" style={{ width: navWidth }}>
            {/* A switch rather than two stacked lists: each view gets the whole height, which is
                what the history table needs for its own scrollbar. */}
            <button
              type="button"
              className={`git-page-nav-row${view === 'history' ? ' active' : ''}`}
              aria-pressed={view === 'history'}
              onClick={() => setView('history')}
            >
              {t('git.pageHistory')}
              <span className="git-page-count">{rows.length}</span>
            </button>
            <button
              type="button"
              className={`git-page-nav-row${view === 'branches' ? ' active' : ''}`}
              aria-pressed={view === 'branches'}
              onClick={() => setView('branches')}
            >
              {t('git.pageBranches')}
              <span className="git-page-count">{git.branches.length}</span>
            </button>
            <span className="git-page-spacer" />
            {/* Hooks are listed where the view is chosen: before a commit is written, the
                reader should know which checks are about to run and which are not. */}
            {repoHooks && repoHooks.names.length > 0 && (
              <div className="git-page-hooks">
                <div className="git-page-nav-title">
                  {t('git.pageHooks')}
                  <span className="git-page-count">
                    {repoHooks.names.length}
                  </span>
                </div>
                {repoHooks.names.map((name) => {
                  const wired = HOOKS_WE_RUN.has(name)
                  return (
                    <button
                      key={name}
                      type="button"
                      className={`git-page-hook${wired ? '' : ' idle'}`}
                      title={`${
                        wired
                          ? t('git.pageHookWired', { name })
                          : t('git.pageHookIdle', { name })
                      }\n${t('git.pageHookOpen')}`}
                      onClick={() => {
                        if (repoHooks.dir)
                          onOpenFile(`${repoHooks.dir}/${name}`)
                      }}
                    >
                      {name}
                    </button>
                  )
                })}
              </div>
            )}
            <button
              type="button"
              className="git-page-nav-row"
              onClick={() => onOpenLocalSettings(repoRoot)}
            >
              {t('git.local.settings')}
            </button>
          </div>
          {/* The app's own divider, so the drag feels like the sidebar's: same 5 px hit area,
              same gradient on hover, same double-click to reset, same `body.resizing` cursor. */}
          <SidebarResizer
            value={navWidth}
            defaultValue={NAV_DEFAULT}
            min={132}
            max={420}
            reserve={320}
            onChange={setNavWidth}
            onCommit={(width) => {
              // Persisted at the end of the drag, not on every pointer move.
              writeStore({ ...readStore(), navWidth: width })
            }}
          />

          <div className="git-page-main">
            <div
              className={`git-page-section-title${view === 'history' ? '' : ' git-page-hidden'}`}
            >
              {t('git.pageHistory')}
            </div>
            {/* Scope and quick search are one row above the table: the two questions a reader
                asks of a long history, asked where the answer appears. */}
            {view === 'history' && (
              <div className="git-page-filters">
                <select
                  className="git-page-scope"
                  value={scope}
                  disabled={rowsLoading}
                  title={t('git.pageScope')}
                  aria-label={t('git.pageScope')}
                  onChange={(event) => setScope(event.target.value)}
                >
                  <option value="all">{t('git.pageScopeAll')}</option>
                  <option value="head">{t('git.pageScopeHead')}</option>
                  {git.branches.some((item) => !item.remote) && (
                    <optgroup label={t('git.pageScopeBranches')}>
                      {git.branches
                        .filter((item) => !item.remote)
                        .map((item) => (
                          <option
                            key={`l:${item.name}`}
                            value={`ref:${item.name}`}
                          >
                            {item.name}
                          </option>
                        ))}
                    </optgroup>
                  )}
                  {git.branches.some((item) => item.remote) && (
                    <optgroup label={t('git.pageScopeRemote')}>
                      {git.branches
                        .filter((item) => item.remote)
                        .map((item) => (
                          <option
                            key={`r:${item.name}`}
                            value={`ref:${item.name}`}
                          >
                            {item.name}
                          </option>
                        ))}
                    </optgroup>
                  )}
                </select>
                <input
                  className="git-page-search"
                  value={searchInput}
                  placeholder={t('git.pageSearchPlaceholder')}
                  aria-label={t('git.pageSearchPlaceholder')}
                  onChange={(event) => setSearchInput(event.target.value)}
                />
                {pathFilter !== null && (
                  <span className="git-page-path-filter" title={pathFilter}>
                    <span className="git-page-path-label">
                      {t('git.pagePathFilter')}
                    </span>
                    <span className="git-page-path-text">{pathFilter}</span>
                    <button
                      type="button"
                      className="git-page-path-clear"
                      title={t('git.pageClearPath')}
                      aria-label={t('git.pageClearPath')}
                      onClick={onClearPathFilter}
                    >
                      ×
                    </button>
                  </span>
                )}
                {(searchInput !== '' ||
                  scope !== 'all' ||
                  pathFilter !== null) && (
                  <button
                    type="button"
                    className="git-page-filter-clear"
                    onClick={() => {
                      setSearchInput('')
                      setSearch('')
                      setScope('all')
                      if (pathFilter !== null) onClearPathFilter()
                    }}
                  >
                    {t('git.pageClearFilters')}
                  </button>
                )}
                {showLoading && (
                  <span className="git-page-note">{t('git.pageLoading')}</span>
                )}
              </div>
            )}
            {view === 'history' && filtered && (
              <div className="git-page-note">
                {t('git.pageFilteredNoGraph')}
              </div>
            )}
            {view === 'history' && scanCapped && (
              <div className="git-page-note">{t('git.pageScanCapped')}</div>
            )}
            <div
              className={`git-page-table-wrap${view === 'history' ? '' : ' git-page-hidden'}`}
              ref={tableRef}
              onScroll={onTableScroll}
            >
              <table className="git-page-table">
                <colgroup>
                  <col style={{ width: tuned.graph }} />
                  <col style={{ width: SHA_WIDTH }} />
                  <col style={{ width: tuned.changes }} />
                  <col />
                  <col style={{ width: tuned.author }} />
                  <col style={{ width: tuned.date }} />
                  <col style={{ width: tuned.email }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>
                      {t('git.pageColGraph')}
                      <span
                        className="git-page-col-resize"
                        onMouseDown={startResize('graph')}
                      />
                    </th>
                    <th>{t('git.pageColSha')}</th>
                    <th>
                      {t('git.pageColChanges')}
                      <span
                        className="git-page-col-resize"
                        onMouseDown={startResize('changes')}
                      />
                    </th>
                    <th>{t('git.pageColMessage')}</th>
                    <th>
                      {t('git.pageColAuthor')}
                      <span
                        className="git-page-col-resize"
                        onMouseDown={startResize('author')}
                      />
                    </th>
                    <th>
                      {t('git.pageColDate')}
                      <span
                        className="git-page-col-resize"
                        onMouseDown={startResize('date')}
                      />
                    </th>
                    <th>
                      {t('git.pageColEmail')}
                      <span
                        className="git-page-col-resize"
                        onMouseDown={startResize('email')}
                      />
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={7} className="git-page-note">
                        {rowsLoading
                          ? t('git.pageLoading')
                          : filtered || scope !== 'all'
                            ? t('git.pageNoMatch')
                            : t('git.pageEmptyHistory')}
                      </td>
                    </tr>
                  )}
                  {rows.map((entry, index) => {
                    const isHead = entry.refs.some((ref) => ref.kind === 'head')
                    const names = entry.refs.map((ref) => ref.name).join(', ')
                    const stat = stats[entry.oid]
                    // Fixed order — added, modified, deleted, renamed — so two rows can be
                    // compared by eye without reading the letters again.
                    const changes = stat
                      ? (
                          [
                            ['added', stat.added, 'A'],
                            ['modified', stat.modified, 'M'],
                            ['deleted', stat.deleted, 'D'],
                            ['renamed', stat.renamed, 'R']
                          ] as const
                        ).filter(([, count]) => count > 0)
                      : []
                    const isOpen = expanded === entry.oid
                    const list = files[entry.oid] ?? []
                    return (
                      <Fragment
                        // The oid is the commit's identity; the index only keeps React from
                        // reusing a row when two walkers hand the same commit in twice.
                        key={`${entry.oid}:${index}`}
                      >
                        <tr
                          className={`${isHead ? 'current ' : ''}${isOpen ? 'expanded ' : ''}${
                            selected.has(entry.oid) ? 'selected' : ''
                          }`.trim()}
                          onClick={(event) => {
                            // Ctrl/Cmd picks rows, Shift extends the range; a plain click keeps
                            // toggling the file list, which is the gesture the table already had.
                            if (event.ctrlKey || event.metaKey) {
                              toggleSelected(entry.oid)
                              return
                            }
                            if (event.shiftKey) {
                              selectRange(entry.oid)
                              return
                            }
                            // A plain click is "read this one", so it drops a selection built
                            // with the modifiers instead of leaving old picks highlighted.
                            if (selected.size > 0) setSelected(new Set())
                            selectAnchor.current = entry.oid
                            setExpanded(isOpen ? null : entry.oid)
                          }}
                          onDoubleClick={() => onOpenCommit(entry)}
                          onContextMenu={(event) =>
                            openRowMenu(event, entry, null)
                          }
                          title={commitTooltip(entry)}
                        >
                          <td className="graph">
                            {/* A text filter drops commits, and a lane whose parent was dropped
                                can never close. The column stays for alignment; the graph is
                                only drawn when the walk is whole. */}
                            {!filtered && (
                              <GraphCell
                                row={layout.rows[index]}
                                head={isHead}
                                names={names}
                              />
                            )}
                          </td>
                          <td className="oid">
                            {/* Copying the hash from the cell is the one action the column keeps;
                                opening the commit is the row's own click. */}
                            <button
                              type="button"
                              className="git-page-sha"
                              title={t('git.pageCopySha')}
                              onClick={(event) => {
                                event.stopPropagation()
                                copySha(entry)
                              }}
                            >
                              {entry.short}
                            </button>
                          </td>
                          <td className="changes">
                            {changes.map(([kind, count, letter]) => (
                              <span
                                key={kind}
                                className={`git-page-change ${kind}`}
                                title={t(CHANGE_LABEL[kind], {
                                  n: String(count)
                                })}
                              >
                                {letter}
                                {count}
                              </span>
                            ))}
                          </td>
                          <td className="message">
                            {/* The names lead: a branch or tag is what identifies the row at a
                                glance, and it must survive the truncation that the subject
                                line is there to absorb. */}
                            <div className="git-page-message">
                              {entry.refs.length > 0 && (
                                <span className="git-page-refs">
                                  {entry.refs.map((ref) => (
                                    <span
                                      key={`${ref.kind}:${ref.name}`}
                                      className={`git-page-ref ${ref.kind}`}
                                      onContextMenu={(event) =>
                                        openRowMenu(event, entry, ref)
                                      }
                                    >
                                      {ref.name}
                                    </span>
                                  ))}
                                </span>
                              )}
                              <span className="git-page-summary">
                                {entry.summary || t('git.noMessage')}
                              </span>
                            </div>
                          </td>
                          <td className="author">{entry.author}</td>
                          <td className="date">{formatWhen(entry.time)}</td>
                          <td className="email">{entry.email}</td>
                        </tr>
                        {isOpen && (
                          <tr className="git-page-files-row">
                            <td colSpan={7}>
                              <div className="git-page-files">
                                {/* The row only has room for a subject; the commit itself is
                                    read here — the whole message, who wrote it, and the hash
                                    the reader can copy. */}
                                <div className="git-page-commit-info">
                                  <div className="git-page-commit-message">
                                    {(entry.message || entry.summary).trim()}
                                  </div>
                                  <div className="git-page-commit-meta">
                                    <span
                                      className="git-page-commit-sha"
                                      title={t('git.pageCopySha')}
                                    >
                                      {entry.oid}
                                    </span>
                                    <span>
                                      {entry.author}
                                      {entry.email ? ` <${entry.email}>` : ''}
                                    </span>
                                    <span>{formatWhen(entry.time)}</span>
                                    {entry.parents.length > 0 && (
                                      <span>
                                        {t('git.pageParents')}:{' '}
                                        {entry.parents
                                          .map((oid) => oid.slice(0, 7))
                                          .join(' ')}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <div className="git-page-files-head">
                                  <span>
                                    {filesLoading &&
                                    files[entry.oid] === undefined
                                      ? t('git.pageFilesLoading')
                                      : t('git.pageChangedFiles', {
                                          n: String(list.length)
                                        })}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      onOpenCommit(entry)
                                    }}
                                  >
                                    {t('git.pageOpenCommit')}
                                  </button>
                                </div>
                                {files[entry.oid] !== undefined &&
                                  list.length === 0 && (
                                    <div className="git-page-files-empty">
                                      {t('git.pageFilesEmpty')}
                                    </div>
                                  )}
                                {list.map((file) => {
                                  /**
                                   * The file the history was opened for, under whatever name the
                                   * commit uses for it: a rename lists the new path with the old
                                   * one beside it, and the commits before a move list only the
                                   * old one.
                                   */
                                  const focus = entry.focusPath ?? pathFilter
                                  const isOther =
                                    focus !== null &&
                                    file.path !== focus &&
                                    file.oldPath !== focus
                                  return (
                                    <button
                                      type="button"
                                      key={`${file.status}:${file.path}`}
                                      className={`git-page-file${isOther ? ' git-page-file-other' : ''}${
                                        activeDiffRow ===
                                        gitCommitFileRowKey(entry.oid, file.abs)
                                          ? ' selected'
                                          : ''
                                      }`}
                                      title={file.oldPath ?? file.path}
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        onOpenCommitFile(entry, file)
                                      }}
                                      onContextMenu={(event) =>
                                        openFileMenu(event, entry, file)
                                      }
                                    >
                                      <span
                                        className={`git-page-file-status ${FILE_TONE[file.status] ?? 'modified'}`}
                                      >
                                        {file.status}
                                      </span>
                                      <span className="git-page-file-path">
                                        {file.path}
                                      </span>
                                      {(file.added > 0 || file.deleted > 0) && (
                                        <span
                                          className="git-page-file-lines"
                                          title={t('git.pageFileLines', {
                                            added: String(file.added),
                                            deleted: String(file.deleted)
                                          })}
                                        >
                                          <span className="added">
                                            +{file.added}
                                          </span>
                                          <span className="deleted">
                                            −{file.deleted}
                                          </span>
                                        </span>
                                      )}
                                      {file.oldPath && (
                                        <span className="git-page-file-old">
                                          ← {file.oldPath}
                                        </span>
                                      )}
                                    </button>
                                  )
                                })}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
            {/* The pager sits outside the table's scroll box, so it stays reachable while the
                history is long. The page size is offered even when the list has ended: it is
                the setting for the next read, not a property of the current page. */}
            {view === 'history' && (
              <div className="git-page-pager">
                <select
                  className="git-page-page-size"
                  value={pageSize}
                  disabled={rowsLoading}
                  title={t('git.pageSize')}
                  aria-label={t('git.pageSize')}
                  onChange={(event) => setPageSize(Number(event.target.value))}
                >
                  {LOG_PAGE_CHOICES.map((size) => (
                    <option key={size} value={size}>
                      {size}
                    </option>
                  ))}
                </select>
                {/* How much of the history is on screen, where the page size and the loading
                    controls are: after a few "load more" presses the table alone no longer says
                    it, and a filter that matches nothing still has to read as "0 loaded". */}
                <span className="git-page-pager-count">
                  {t('git.pageLoaded', { n: String(rows.length) })}
                </span>
                {rowsHasMore && (
                  <>
                    <button
                      type="button"
                      className="git-page-more"
                      disabled={rowsLoading}
                      onClick={() => void loadRows(true)}
                    >
                      {rowsLoading ? t('git.loading') : t('git.loadMore')}
                    </button>
                    <button
                      type="button"
                      className="git-page-more"
                      disabled={rowsLoading}
                      onClick={() => void loadAllRows()}
                    >
                      {rowsLoading ? t('git.loading') : t('git.loadAll')}
                    </button>
                  </>
                )}
                {rowsCapped && (
                  <span className="git-page-note">{t('git.logCapped')}</span>
                )}
                {selected.size > 0 && (
                  <>
                    {/* What a multi-row pick is for: take the commits somewhere else. */}
                    <button
                      type="button"
                      className="git-page-more"
                      title={t('git.pageExportPatchHint')}
                      onClick={() => void exportPatch()}
                    >
                      {t('git.pageExportPatch')}
                    </button>
                    <button type="button" className="git-page-more" onClick={copySelectedShas}>
                      {t('git.pageCopyShas')}
                    </button>
                    <button
                      type="button"
                      className="git-page-more"
                      onClick={() => setSelected(new Set())}
                    >
                      {t('git.pageClearSelection')}
                    </button>
                  </>
                )}
              </div>
            )}

            <div
              className={`git-page-section-title${view === 'branches' ? '' : ' git-page-hidden'}`}
            >
              {t('git.pageBranches')}
            </div>
            <div
              className={`git-page-create${view === 'branches' ? '' : ' git-page-hidden'}`}
            >
              <button
                type="button"
                className="git-page-more"
                disabled={!repoRoot || !!git.busy}
                onClick={() => openCreateBranch(null)}
              >
                {t('git.newBranch')}
              </button>
              <button
                type="button"
                className="git-page-more"
                disabled={!repoRoot || !!git.busy}
                onClick={() => openCreateTag(null)}
              >
                {t('git.newTag')}
              </button>
            </div>
            <div
              className={`git-page-list git-page-branch-list${view === 'branches' ? '' : ' git-page-hidden'}`}
            >
              {git.branches.length === 0 && (
                <div className="git-page-note">
                  {t('git.pageEmptyBranches')}
                </div>
              )}
              {git.branches.map((item) => {
                const busy = branchBusy === item.name
                return (
                  <div
                    // A local and a remote branch can share a name, so the pair is the key.
                    key={`${item.remote ? 'r' : 'l'}:${item.name}`}
                    className={`git-page-row${item.current ? ' current' : ''}`}
                  >
                    <span className="git-page-branch-name">
                      {item.current ? '● ' : ''}
                      {item.name}
                    </span>
                    {item.upstream && (
                      <span className="git-page-upstream">{item.upstream}</span>
                    )}
                    <span className="git-page-branch-actions">
                      {!item.current && (
                        <button
                          type="button"
                          title={
                            item.remote
                              ? t('git.checkoutRemoteHint', { name: item.name })
                              : t('git.switchBranch')
                          }
                          disabled={busy}
                          onClick={() => void switchToBranch(item.name)}
                        >
                          {t('git.switchBranch')}
                        </button>
                      )}
                      {/* A remote-tracking name is a pointer to someone else's branch; this
                          panel only deletes local ones. The current branch is refused by the
                          backend too, so its button is offered disabled rather than hidden. */}
                      {!item.remote && (
                        <button
                          type="button"
                          title={t('git.deleteBranch', { name: item.name })}
                          disabled={busy || item.current}
                          onClick={() =>
                            setConfirm({
                              kind: 'branch',
                              name: item.name,
                              unmerged: false
                            })
                          }
                        >
                          {t('git.delete')}
                        </button>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}

      <div className="git-page-status">
        <span className="git-page-status-text">
          {git.error ??
            (git.loading ? t('git.pageLoading') : t('git.pageReadOnlyNote'))}
        </span>
        <span className="git-page-status-counts">
          {t('git.pageLoaded', { n: String(rows.length) })}
          {selected.size > 0 && (
            <>
              <span className="git-page-status-sep">·</span>
              <span className="git-page-selected">
                {t('git.pageSelected', { n: String(selected.size) })}
              </span>
            </>
          )}
          {expandedTotals &&
            (expandedTotals.added > 0 || expandedTotals.deleted > 0) && (
              <>
                <span className="git-page-status-sep">·</span>
                <span className="added">+{expandedTotals.added}</span>
                <span className="deleted">−{expandedTotals.deleted}</span>
              </>
            )}
        </span>
      </div>

      {rowMenu && (
        <div
          className="ctx-menu"
          ref={menuRef}
          style={{ left: rowMenu.x, top: rowMenu.y }}
        >
          {rowMenu.ref ? (
            <>
              <div className="ctx-title">{rowMenu.ref.name}</div>
              <div className="ctx-item" onClick={() => void menuSwitch()}>
                {rowMenu.ref.kind === 'tag'
                  ? t('git.checkoutTag')
                  : t('git.switchBranch')}
              </div>
              <div className="ctx-item ctx-danger" onClick={() => menuDelete()}>
                {rowMenu.ref.kind === 'tag'
                  ? t('git.deleteTag')
                  : t('git.deleteBranch', { name: rowMenu.ref.name })}
              </div>
            </>
          ) : (
            <>
              <div className="ctx-title">{t('git.menuResetTitle')}</div>
              <div
                className="ctx-item"
                onClick={() => {
                  setRowMenu(null)
                  openCreateBranch(rowMenu.entry.oid)
                }}
              >
                {t('git.createFromCommit')}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setRowMenu(null)
                  openCreateTag(rowMenu.entry.oid)
                }}
              >
                {t('git.tagHere')}
              </div>
              <div className="ws-sep" />
              <div className="ctx-item" onClick={() => menuReset('soft')}>
                {t('git.resetSoft')}
              </div>
              <div className="ctx-item" onClick={() => menuReset('mixed')}>
                {t('git.resetMixed')}
              </div>
              <div
                className="ctx-item ctx-danger"
                onClick={() => menuReset('hard')}
              >
                {t('git.resetHard')}
              </div>
              <div className="ws-sep" />
              <div
                className="ctx-item"
                onClick={() => {
                  setRowMenu(null)
                  copySha(rowMenu.entry)
                }}
              >
                {t('git.pageCopySha')}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  setRowMenu(null)
                  copyMessage(rowMenu.entry)
                }}
              >
                {t('git.pageCopyMessage')}
              </div>
            </>
          )}
        </div>
      )}

      {fileMenu && (
        <div
          className="ctx-menu"
          ref={fileMenuRef}
          style={{ left: fileMenu.x, top: fileMenu.y }}
        >
          <div
            className={`ctx-item${fileExists === false ? ' disabled' : ''}`}
            onClick={() => {
              // Disabled while the probe says the working tree has no file at this path.
              if (fileExists === false) return
              const file = fileMenu.file
              fileMenuFor.current = null
              setFileMenu(null)
              setFileExists(null)
              onOpenFile(file.abs)
            }}
          >
            {t('git.open')}
          </div>
          {/* The commit's own copy: a path a later commit changed or deleted still reads. */}
          <div
            className="ctx-item"
            onClick={() => {
              const { entry, file } = fileMenu
              fileMenuFor.current = null
              setFileMenu(null)
              setFileExists(null)
              onOpenCommitFileVersion(entry, file)
            }}
          >
            {t('git.openVersion')}
          </div>
        </div>
      )}

      {pushMenu && (
        <div
          className="ctx-menu"
          ref={pushMenuRef}
          style={{ left: pushMenu.x, top: pushMenu.y }}
        >
          <div
            className="ctx-item"
            onClick={() => {
              runPush({})
            }}
          >
            {t('git.push')}
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              runPush({ tags: true })
            }}
          >
            {t('git.pushTags')}
          </div>
          <div className="ws-sep" />
          <div
            className="ctx-item ctx-danger"
            onClick={() => {
              setPushMenu(null)
              setForcePushTags(false)
              setConfirm({ kind: 'forcePush' })
            }}
          >
            {t('git.forcePush')}
          </div>
        </div>
      )}

      {confirm && (
        <div
          className="modal-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setConfirm(null)
          }}
        >
          <div className="modal git-confirm-modal">
            <h3 className="modal-title">
              {confirm.kind === 'branch'
                ? t('git.deleteBranch', { name: confirm.name })
                : confirm.kind === 'tag'
                  ? t('git.deleteTag')
                  : confirm.kind === 'forcePush'
                    ? t('git.forcePush')
                    : t('git.menuResetTitle')}
            </h3>
            <p className="git-confirm-text">
              {confirm.kind === 'branch'
                ? confirm.unmerged
                  ? t('git.branchUnmergedAsk', { name: confirm.name })
                  : t('git.branchDeleteConfirm', { name: confirm.name })
                : confirm.kind === 'tag'
                  ? t('git.deleteTagConfirm', { name: confirm.name })
                  : confirm.kind === 'forcePush'
                    ? t('git.forcePushAsk')
                    : confirm.mode === 'hard'
                      ? t('git.resetHard')
                      : confirm.mode === 'mixed'
                        ? t('git.resetMixed')
                        : t('git.resetSoft')}
            </p>
            {confirm.kind === 'forcePush' && (
              <label className="git-auth-check">
                <input
                  type="checkbox"
                  checked={forcePushTags}
                  onChange={(event) => setForcePushTags(event.target.checked)}
                />
                <span>{t('git.forcePushTags')}</span>
              </label>
            )}
            <div className="modal-actions">
              <button className="btn primary" onClick={runConfirm}>
                {confirm.kind === 'branch'
                  ? confirm.unmerged
                    ? t('git.forceDelete')
                    : t('git.confirmDelete')
                  : confirm.kind === 'forcePush'
                    ? t('git.forcePush')
                    : t('git.confirm')}
              </button>
              <button className="btn" onClick={() => setConfirm(null)}>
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
                placeholder={
                  create.kind === 'branch'
                    ? t('git.newBranchName')
                    : t('git.newTagName')
                }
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
                  placeholder={t('git.tagMessage')}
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
    </div>
  )
}
