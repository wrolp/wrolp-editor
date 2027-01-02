import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties
} from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import ImagePreview from './components/ImagePreview'
import ImageGallery, { type ImageGalleryHandle } from './components/ImageGallery'
import HtmlPreview from './components/HtmlPreview'
import Editor from './components/Editor'
import ComparePane from './components/ComparePane'
import ExportProgress from './components/ExportProgress'
import GitCloneDialog from './components/GitCloneDialog'
import MergeView from './components/MergeView'
import MarkdownPreview from './components/MarkdownPreview'
import MarkdownWysiwyg from './components/MarkdownWysiwyg'
import VideoPreview from './components/VideoPreview'
import DetachedVideoControls from './components/DetachedVideoControls'
import AndroidCastPanel from './components/AndroidCastPanel'
import AudioPreview from './components/AudioPreview'
import DotPreview from './components/DotPreview'
import PaneErrorBoundary from './components/PaneErrorBoundary'
import DraftRestoreDialog from './components/DraftRestoreDialog'
import NewGroupDialog from './components/NewGroupDialog'
import NotesPanel from './components/NotesPanel'
import PasteImageDialog from './components/PasteImageDialog'
import SettingsPanel, {
  type SettingsCategory
} from './components/SettingsPanel'
import FileSettingsDialog from './components/FileSettingsDialog'
import Sidebar, { type EntryKind } from './components/Sidebar'
import SidebarResizer from './components/SidebarResizer'
import StatusBar from './components/StatusBar'
import type { PdfViewerHandle } from './components/PdfViewer'
import TitleBar, { type PreviewMode } from './components/TitleBar'
import Toast, { type ToastKind } from './components/Toast'
import GlobalTip from './components/GlobalTip'
import GroupChip from './components/GroupChip'
import GitPanel from './components/GitPanel'
import GitPage from './components/GitPage'
import GitLocalSettingsDialog from './components/GitLocalSettingsDialog'
import CommitTabView from './components/CommitTabView'
import DraftRestoreSummary from './components/DraftRestoreSummary'
import ComparePickerDialog from './components/ComparePickerDialog'
import ClearHistoryDialog from './components/ClearHistoryDialog'
import RunConfirmDialog from './components/RunConfirmDialog'
import UnopenablePane from './components/UnopenablePane'
import HexViewer from './components/HexViewer'
import CloseConfirmDialog from './components/CloseConfirmDialog'
import ReloadConfirmDialog from './components/ReloadConfirmDialog'
import DeletedFileDialog from './components/DeletedFileDialog'
import StaleChangeDialog from './components/StaleChangeDialog'
import AdminPermissionDialog from './components/AdminPermissionDialog'
import ConflictCompareModal from './components/ConflictCompareModal'
import VersionDiffModal from './components/VersionDiffModal'
import VersionNoteDialog from './components/VersionNoteDialog'
import SaveFileDialog from './components/SaveFileDialog'
import PasswordDialog from './components/PasswordDialog'
import {
  IconClose,
  IconCompare,
  IconCopy,
  IconDetect,
  IconExport,
  IconExternal,
  IconFile,
  IconFolder,
  IconHex,
  IconIndentWidth,
  IconLineEnding,
  IconLock,
  IconMinimap,
  IconModePreview,
  IconMoveTo,
  IconPencil,
  IconPrint,
  IconRecord,
  IconReload,
  IconReveal,
  IconSave,
  IconSettings,
  IconSidebar,
  IconStickyScroll,
  IconStop,
  IconSwap,
  IconTabStop,
  IconVersions,
  IconWhitespace,
  IconWordWrap
} from './components/icons'
import { createPortal } from 'react-dom'
import AiChatPanel from './components/AiChatPanel'
import AiInlineEditPanel from './components/AiInlineEditPanel'
import { useCastAudio } from './hooks/useCastAudio'
import { useDraft } from './hooks/useDraft'
import {
  useAiChat,
  type AiContextSnippet,
  type CurrentFileRef
} from './hooks/useAiChat'
import { useEditorTabs } from './hooks/useEditorTabs'
import { useInlineCompletion } from './hooks/useInlineCompletion'
import { useInlineEdit } from './hooks/useInlineEdit'
import { useGit } from './hooks/useGit'
import { useGitRepos } from './hooks/useGitRepos'
import { useGroups } from './hooks/useGroups'
import { useUpdateCheck } from './hooks/useUpdateCheck'
import { useVersions } from './hooks/useVersions'
import { useWindowFrame } from './hooks/useWindowFrame'
import { useMenuPlacement } from './hooks/useMenuPlacement'
import { setLang, t, translateError } from './lib/i18n'
import { DEFAULT_STICKY_COLORS } from './lib/stickyColors'
import { parseExplorerSort } from './lib/explorerSort'
import { parseConflicts } from './lib/mergeConflicts'
import {
  basename,
  isAudio,
  isBitmapImage,
  isCsv,
  isDot,
  isExecutableExt,
  isHtml,
  isMarkdown,
  isOfficeDoc,
  isPreviewableImage,
  isSvg,
  isUnder,
  isUntitled,
  isVideo,
  langOf,
  modelUri,
  officeKind,
  openableExtensions,
  rekeyPath
} from './lib/path'
import { applyTypeScriptChecks } from './lib/monaco'
import { printMarkdown } from './lib/markdownExport'
import { renderDocx, saveDocx } from './lib/docxExport'
import {
  decodeStackPositions,
  encodeStackPositions
} from './lib/stackPositions'
import { progressMap, resumePosition } from './lib/videoPlaylist'
import {
  LINE_ENDINGS,
  activeGitDiffRowKey,
  isFileTab,
  isLockedBlank,
  lineEndingFor,
  pathKey,
  sideKey,
  type AiEnhanceAction,
  type AiSelection,
  type CompareRef,
  type CompareSide,
  type DiffStats,
  type GitMark,
  type GitMarkTone,
  type EditStats,
  type EditorHandle,
  type EditorMenuCommand,
  type SidebarView,
  type Tab
} from './lib/types'
import {
  api,
  copyText,
  errorMessage,
  listen,
  parentOf,
  pickFile,
  pickFiles,
  pickFolder,
  pickSaveAs,
  revealItemInDir,
  type AndroidCastState,
  type FileSettings,
  type FolderHistoryEntry,
  type GitCommitFile,
  type GitLogEntry,
  type GitStatusEntry,
  type GitStatusView,
  type HistoryEntry,
  type MenuTarget,
  type RenameInput,
  type Settings,
  type VersionEntry,
  type VersionState,
  type VersionSummary
} from './lib/tauri'
import type { GallerySource } from './lib/gallerySource'

/**
 * The reader pulls in pdf.js, which is larger than everything else the previews load put
 * together. Loading it only when a PDF is opened keeps it out of the startup bundle.
 */
const PdfViewer = lazy(() => import('./components/PdfViewer'))

/**
 * The three Office renderers are loaded the same way, and for the same reason: together they
 * are several times the size of the editor, and a session that never opens a document pays
 * nothing for them.
 */
const OfficeViewer = lazy(() => import('./components/OfficeViewer'))

/** The colour family of one `git status` letter, shared by the panel and the Explorer. */
function gitTone(letter: string): GitMarkTone {
  if (letter === '!') return 'ignored'
  if (letter === 'A' || letter === '?') return 'add'
  if (letter === 'D') return 'del'
  if (letter === 'R' || letter === 'C') return 'ren'
  if (letter === 'U') return 'conflict'
  if (letter === 'T') return 'type'
  return 'mod'
}

/** One status entry with the repository it came from, for opening its comparison. */
interface GatheredGitFile {
  root: string
  file: GitStatusEntry
}

/**
 * The files every repository's status reports, one entry per path, with the nearest repository
 * winning when two of them cover the same file. The Explorer can only draw one mark per row.
 */
function gatheredGitFiles(
  repos: { root: string; status: GitStatusView }[],
  repoRoots: string[],
  shownRoot: string
): GatheredGitFile[] {
  const byPath = new Map<string, GatheredGitFile>()
  // A parent repository can report files that belong to a nested repository as untracked.
  // Those files are the nested repository's business: keep only what the nearest listed
  // repository reports, so a clean nested repository does not colour its files in the Explorer.
  // Longest first, so the first root that contains a path is the nearest one: with dozens of
  // repositories and thousands of changed paths, scanning every root per path is what makes the
  // Explorer draw slowly.
  const roots = [...repoRoots].sort((a, b) => b.length - a.length)
  const nearestRoot = (path: string): string => {
    for (const root of roots) {
      if (isUnder(path, root)) return root
    }
    return ''
  }
  for (const { root, status } of repos) {
    for (const file of status.files) {
      if (!isUnder(file.abs, shownRoot)) continue
      if (pathKey(nearestRoot(file.abs)) !== pathKey(root)) continue
      byPath.set(pathKey(file.abs), { root, file })
    }
  }
  return [...byPath.values()]
}

/** The chat dock's draggable width; the backend only enforces the minimum. */
const AI_DOCK_MIN_WIDTH = 300
const AI_DOCK_DEFAULT_WIDTH = 360

const DEFAULT_SETTINGS: Settings = {
  fontSize: 14,
  minimap: true,
  sidebarVisible: true,
  // The bar is where the cursor, selection counts and the file's encoding are read, so a fresh
  // install shows it; it costs one row of height and can be turned off once it is in the way.
  showStatusBar: true,
  sidebarView: 'explorer',
  sidebarWidth: 240,
  // 12 px is what the file tree was pinned at before this was a setting, so the sidebar looks the
  // same on the first run of a new build and only changes when somebody asks for a different size.
  sidebarFont: 12,
  // A long name keeps both ends by default: the end of a file name is where the extension is,
  // and the old end-only cut put the extension off screen first.
  explorerNameEllipsis: 'middle',
  // The order the listing arrived in before the menu existed, so a fresh install reads the
  // tree exactly as every build before this one did.
  explorerSort: 'name-asc',
  // Follow the OS on a fresh install, so a Chinese Windows opens in Chinese without a visit to
  // Settings; the stored value stays "system" rather than the language it resolved to.
  language: 'system',
  restoreSession: true,
  // A new comparison takes over the comparison tab on screen instead of stacking another one;
  // the setting is there for reading two diffs side by side.
  compareReuseTab: true,
  // The comparison opens unfolded and, until its own switch is touched, follows the global
  // wrap: both are remembered once the user makes them a choice. The split/unified switch is
  // remembered the same way, and starts out decided by the pane's width.
  compareFold: false,
  compareWrap: null,
  compareSplit: null,
  // A draft is the only copy of typing that never reached the disk, so startup puts it back
  // and stays out of the way; `ask` is for users who want to see each one first.
  draftRestore: 'auto',
  sidebarRoot: '',
  // The Explorer opens folded: showing the whole tree on open hides how deep the folder
  // goes, and costs one directory listing per level before anything is read.
  expandFolders: false,
  expandDepth: 1,
  // Folder rows carry their file and subdirectory counts unless somebody turns them off.
  showFolderCounts: true,
  // Nothing is excluded out of the box: the verb is registered per recognized type, so a
  // file the app cannot open has no menu to begin with.
  excludedExtensions: [],
  compactMode: false,
  encoding: 'auto',
  renderWhitespace: 'selection',
  wordWrap: false,
  stickyScroll: true,
  // Monaco's TypeScript worker sees one file and nothing it imports, so with checks on every
  // import is underlined as unresolved. Off until somebody asks for the checks.
  typescriptChecks: false,
  theme: 'system',
  // A drawing is read against the window it sits in, so it follows the app theme by default
  // instead of arriving as a white sheet on a dark pane.
  dotTheme: 'auto',
  videoMissing: 'remove',
  tabSize: 2,
  insertSpaces: true,
  detectIndentation: true,
  // LF for a document that has no line endings of its own: what the editor already used before
  // this was a setting, so nothing changes for anybody who never opens the panel.
  lineEnding: 'lf',
  // Both off: a save that tidies on its own rewrites lines the user never touched, and in markdown
  // two trailing spaces are the line break. The file comes back byte for byte until asked.
  trimTrailingWhitespace: false,
  insertFinalNewline: false,
  // Auto-save is a behaviour change with a file as its side effect, so it starts off. Once it is
  // turned on, five seconds is how long a file has to go without an edit before it is written.
  autoSave: false,
  autoSaveInterval: 5,
  scrollBeyondLastLine: true,
  // A document is opened to be read and written, so the editor is what a file opens to.
  // The preview is one keystroke away; a preview nobody asked for costs a pane.
  previewLayout: 'text',
  // A capped line length is the readable default; the other two are for readers who want
  // the text to use the room they gave it.
  previewWidth: 'narrow',
  // Formulas are on by default; a file can opt out from the preview's context menu.
  mathRenderingDefault: true,
  mathFiles: {},
  // HTML previews shown dark. Empty until a file is turned over in its pane's corner; the map
  // only ever holds files somebody decided on, so a page nobody asked about keeps its own look.
  htmlDarkFiles: {},
  // Empty until a file is put in a layout by hand: every file then follows the global choice.
  previewModes: {},
  // Right by default: the Explorer is on the left, and a contents column beside it would read
  // as a second sidebar.
  tocSide: 'right',
  // Folded to its tab until asked for: the column takes width from the page, and a document
  // opened to be read should not lose that width before the list is wanted.
  tocOpen: false,
  // The width the divider starts at, matching the stylesheet before it could be dragged.
  tocWidth: 216,
  // The same reasoning for a PDF's bookmarks, on a setting of its own: the reader opens one
  // document at a time, and the column should be somewhere it has been put on purpose.
  pdfOutlineSide: 'right',
  pdfOutlineOpen: false,
  pdfOutlineWidth: 220,
  // Where a Word document's contents column sits: left, where it first appeared.
  wordTocSide: 'left',
  // A slideshow's pace and whether it starts over: five seconds is long enough to look and
  // short enough to feel like a show, and looping is what a slideshow is expected to do.
  galleryInterval: 5,
  // The stacked view's automatic-scroll pace, remembered so the next gallery opens at the
  // speed the reader last chose rather than starting over at 40 px/s.
  galleryScrollSpeed: 40,
  // Obfuscated blob of the last stacked-gallery position per folder, restored when revisited.
  galleryStackPositions: '',
  // Stacked pictures span the whole column until the reader narrows them.
  galleryStackWidth: 100,
  galleryLoop: true,
  // The stack stops at its first and last pictures until the reader asks the toolbar for the
  // wrap-around loop.
  galleryStackLoop: false,
  // The stack until somebody picks another layout; from then on the toolbar's choice is what
  // the next gallery opens in.
  galleryMode: 'stack',
  // The number and name sit as a caption line above each picture, lined up with its left edge.
  // The settings can pin the line below the picture instead, move it to the other edge, or show
  // it as a hover tooltip at a corner, or hide it altogether.
  galleryStackLabel: true,
  galleryStackLabelPlace: 'above-left',
  // Unpacked archives and the thumbnails made from them are deleted when the app closes: an
  // archive that asked for a password must not leave readable copies on disk after the fact.
  // A positive number keeps them that many days instead, swept on the next unpack.
  archiveKeepDays: 0,
  // The checkerboard rather than a colour: it is the one backdrop that stays readable whatever
  // is in the picture, because it is drawn from the theme the picture is being judged against.
  imageBackdrop: 'checker',
  // White paper: a document is written for a white sheet, and the tint is something a reader
  // asks for rather than something an update turns on.
  pdfPaper: '#ffffff',
  // Word pages take a tint of their own: a document's colours are its author's, so the paper
  // behind them is the one thing this viewer can tone down without changing what was written.
  wordPaper: '#ffffff',
  // An encrypted file is left unlocked for as long as it is being used, then locked: long
  // enough to read and edit without being asked again, short enough that walking away from
  // the machine does not leave the key sitting in memory indefinitely.
  encryptIdleMinutes: 10,
  // Recording a version writes on every save and is never cleaned up on its own, so this starts
  // off. The per-file switch and "创建版本" are available either way.
  versioningEnabled: false,
  versioningShowLimit: 30,
  versioningMaxFileSize: 524288,
  gitScanDepth: 2,
  gitTreeView: false,
  autoSaveVersions: false,
  askNoteOnSave: false,
  // Empty is `wrolp/backups`, one folder away from the state it protects. Twenty snapshots is a
  // few weeks of daily ones.
  backupDir: '',
  notesDir: '',
  stickyIdleOpacity: 100,
  stickyTextOpaque: true,
  stickyFadeDelay: 2,
  stickyColors: [...DEFAULT_STICKY_COLORS],
  ocrAuto: false,
  backupRetain: 20,
  // Checking costs one request and tells the user a new version exists; installing still waits
  // for a click. Off is there for anyone who would rather not talk to the release endpoint.
  autoCheckUpdates: true,
  // AI stays off until a provider, a model and (for a remote host) a key have been set; until
  // then the Source panel offers no AI entry. One endpoint to start with: the settings page has
  // something to show, and another can be added beside it.
  aiEnabled: false,
  // The dock opens from the title bar, so a fresh install has no half-configured chat column.
  aiOpen: false,
  // File access is the one AI permission that can change a document; it stays off until asked.
  aiFilesEnabled: false,
  // Wide enough for a code block to be read without wrapping, and only as wide as the drag
  // itself makes it: the stored value is clamped to the same range on the way back in.
  aiWidth: AI_DOCK_DEFAULT_WIDTH,
  aiEndpoints: [
    {
      id: 'default',
      name: '',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini'
    }
  ],
  aiActive: 'default',
  // Empty: completion follows the active endpoint until one is set aside for it.
  aiCompletionEndpoint: '',
  // Ghost text lands within a typing pause, so a completion finishes the line by default; a
  // reader on a fast endpoint can let it finish the whole construct instead.
  aiCompletionLength: 'line',
  aiTimeoutMs: 90000,
  // The chat starts by sending what is selected and nothing else: selecting text is the most
  // deliberate way to say "this is what I mean", and an empty selection sends no file at all.
  aiContextScope: 'selection'
}

/**
 * The instruction each in-place rewrite sends; the inline-edit preview is its gate. Every
 * selection action that changes the document lives here, so it is checked the same way.
 */
const AI_ENHANCE_PROMPT: Record<AiEnhanceAction, string> = {
  optimize: 'ai.enhanceOptimize',
  polish: 'ai.enhancePolish',
  expand: 'ai.enhanceExpand',
  shorten: 'ai.enhanceShorten',
  translateEn: 'ai.enhanceTranslateEn',
  translateZh: 'ai.enhanceTranslateZh',
  comment: 'ai.enhanceComment'
}

/**
 * The two tones a picture is drawn on behind its transparent pixels.
 *
 * `checker` leaves both to the stylesheet, so they follow the theme. A picked colour sets them
 * equal, which paints the same grid flat: one rule then covers both, and the grid is what keeps
 * a pale picture from disappearing into its own backdrop.
 */
function backdropTones(value: string): CSSProperties | undefined {
  if (value === 'checker') return undefined
  return { '--img-tone-a': value, '--img-tone-b': value } as CSSProperties
}

/**
 * The persisted per-file layouts, reduced to the ones this build can show.
 *
 * The map arrives from settings.json, which an older build or a hand edit may have filled with
 * anything; a value with no meaning would leave a file in a layout that does not exist.
 */
function storedPreviewModes(
  map: Record<string, string> | undefined
): Record<string, PreviewMode> {
  const out: Record<string, PreviewMode> = {}
  for (const [path, mode] of Object.entries(map ?? {})) {
    if (
      mode === 'text' ||
      mode === 'split' ||
      mode === 'preview' ||
      mode === 'wysiwyg'
    )
      out[path] = mode
  }
  return out
}

/**
 * A persisted per-file boolean map (formula rendering, HTML turned dark), reduced to the ones
 * this build can use.
 *
 * The map comes from settings.json, which an older build or a hand edit may have filled with
 * anything. Only booleans are kept, and an untitled buffer's key is dropped: its path means
 * nothing after this session.
 */
function storedBoolFiles(
  map: Record<string, boolean> | undefined
): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [path, enabled] of Object.entries(map ?? {})) {
    if (typeof enabled === 'boolean' && !isUntitled(path)) out[path] = enabled
  }
  return out
}

/**
 * How a line ending is written where somebody reads it: the setting spells it `crlf` and the
 * status bar shows `CRLF` — the same three letters every other editor uses, so nothing here is
 * translated. Nothing to report comes out empty rather than as a guess.
 */
function eolLabel(value: string | null): string {
  return value ? value.trim().toUpperCase() : ''
}

/** The line ending a save of this tab writes. Empty for a tab that is not a text file: a
 * picture has no text to end, and Settings and comparison tabs are not files. */
function eolShownFor(tab: Tab | null, defaultEol: string): string {
  if (!tab || !isFileTab(tab) || tab.isBinary || tab.unopenable) return ''
  return eolLabel(lineEndingFor(tab, defaultEol))
}

/**
 * How often the idle lock looks at the clock. Half a minute against a limit measured in
 * minutes: the check is one subtraction, and being late by less than half a minute is not
 * something a user setting a ten-minute lock can tell.
 */
const IDLE_LOCK_CHECK_MS = 30_000

/**
 * How often a running window asks whether a backup is due. The backend only writes one per
 * day, so this is a cheap check; it is here so a window left open overnight still gets one.
 */
const BACKUP_CHECK_MS = 60 * 60 * 1000

/** The only values Monaco accepts for `renderWhitespace`. */
const WHITESPACE_MODES = [
  'none',
  'boundary',
  'selection',
  'all',
  'trailing'
] as const

/** Narrows the stored setting; the backend already rejects anything else. */
function whitespaceMode(value: string): (typeof WHITESPACE_MODES)[number] {
  return (WHITESPACE_MODES as readonly string[]).includes(value)
    ? (value as (typeof WHITESPACE_MODES)[number])
    : 'selection'
}

/** Never let a save-on-close turn into a window that cannot be closed. */
const CLOSE_FLUSH_TIMEOUT_MS = 2000
/** The same rule for the daily snapshot, which is worth writing but not worth holding a window. */
const CLOSE_BACKUP_TIMEOUT_MS = 1000

/**
 * Whether the OS is asking for a dark UI. `prefers-color-scheme: light` is the query to
 * watch rather than the absence of `dark`: a browser that does not support the feature
 * reports no match for either, and "no preference" has to resolve to the dark theme this
 * app has always looked like.
 */
function usePrefersDark(): boolean {
  const [dark, setDark] = useState(
    () => !window.matchMedia('(prefers-color-scheme: light)').matches
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = () => setDark(!mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return dark
}

/**
 * What fills the preview pane: rendered markdown, a Graphviz drawing, a picture, or a live
 * HTML page.
 */
type PreviewKind = 'markdown' | 'dot' | 'image' | 'html' | null

/** A pasted picture held while the reader names the file it becomes. */
interface ImageSaveAsk {
  dir: string
  defaultName: string
  /** Returns a localized failure to show in place, or null once the file is written. */
  save: (name: string) => Promise<string | null>
  /** The dialog is finished; true only when the picture was saved. */
  settle: (saved: boolean) => void
}

/**
 * How long a toast stays up on its own. Long enough to read a two-line error once, without
 * being so long that the next message arrives before the last one has gone.
 */
const TOAST_MS = 4000
/**
 * How long a toast stays after the pointer leaves it. A message worth hovering is worth a
 * moment to finish reading, and moving the hand away should not be the thing that closes it.
 * Separate from `TOAST_MS` because an auto-dismiss and a post-hover grace are different
 * decisions.
 */
const TOAST_LINGER_MS = 2500
/**
 * How often the casting phone's place is written to the video store while it plays. The same
 * pace as the desktop player's own progress saves, so an interrupted cast loses no more than
 * the player itself would.
 */
const CAST_PROGRESS_EVERY_MS = 5000

/**
 * Width of the tab menu's flyout, in pixels. Kept in step with `.ctx-flyout` in the
 * stylesheet: it is what decides whether there is room to open beside the row or only over
 * it, and the measured correction afterwards can pull the flyout inward but not re-flip it.
 */
const FLYOUT_WIDTH = 270

/**
 * The per-file settings the tab menu writes, in the order the dialog lists them. The label is
 * an i18n key, so the table is fixed and each read takes the language the window is in.
 */
const FILE_SETTING_ROWS = [
  {
    key: 'renderWhitespace',
    label: 'settings.renderWhitespace',
    icon: IconWhitespace
  },
  { key: 'wordWrap', label: 'settings.wordWrap', icon: IconWordWrap },
  {
    key: 'stickyScroll',
    label: 'settings.stickyScroll',
    icon: IconStickyScroll
  },
  { key: 'tabSize', label: 'settings.tabSize', icon: IconIndentWidth },
  { key: 'insertSpaces', label: 'settings.insertSpaces', icon: IconTabStop },
  {
    key: 'detectIndentation',
    label: 'settings.detectIndentation',
    icon: IconDetect
  },
  { key: 'minimap', label: 'settings.minimap', icon: IconMinimap },
  { key: 'aiCompletion', label: 'fileSettings.aiCompletion', icon: IconPencil },
  { key: 'encoding', label: 'settings.encoding', icon: IconFile },
  { key: 'lineEnding', label: 'settings.lineEnding', icon: IconLineEnding },
  {
    key: 'versioning',
    label: 'fileSettingsMenu.versioning',
    icon: IconVersions
  }
  // `satisfies` rather than an annotation: the literal keys are what let the value table below
  // be checked against exactly the rows this menu lists, instead of against every field of
  // `FileSettings` — the language, for one, is chosen in the editor's own right-click menu.
] satisfies {
  key: keyof FileSettings
  label: string
  icon: ComponentType<{ size?: number }>
}[]

export default function App() {
  const [toastState, setToastState] = useState<{
    message: string
    kind: ToastKind
    visible: boolean
  }>({ message: '', kind: 'info', visible: false })
  const toastTimer = useRef<number | undefined>(undefined)
  /** Whether a pointer is resting on the toast, which is what stops the countdown. */
  const toastHeld = useRef(false)
  const hideToast = useCallback(
    () => setToastState((s) => ({ ...s, visible: false })),
    []
  )
  /** Replace whatever countdown is running with one that hides the toast after `ms`. */
  const scheduleHide = useCallback(
    (ms: number) => {
      window.clearTimeout(toastTimer.current)
      toastTimer.current = window.setTimeout(hideToast, ms)
    },
    [hideToast]
  )
  const toast = useCallback(
    (message: string, kind: ToastKind = 'info') => {
      setToastState({ message, kind, visible: true })
      window.clearTimeout(toastTimer.current)
      // A message that lands while the pointer is still on the previous one is shown held too,
      // so the toast never drops out from under the hand reading it.
      if (!toastHeld.current) scheduleHide(TOAST_MS)
    },
    [scheduleHide]
  )
  const holdToast = useCallback(() => {
    toastHeld.current = true
    window.clearTimeout(toastTimer.current)
  }, [])
  const releaseToast = useCallback(() => {
    toastHeld.current = false
    scheduleHide(TOAST_LINGER_MS)
  }, [scheduleHide])

  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS)
  /** A settings category requested from outside the page (the AI dock's shortcut). */
  const [settingsFocus, setSettingsFocus] = useState<{
    category: SettingsCategory
    seq: number
  } | null>(null)
  // Asked on its own after startup and every six hours; a version it finds is announced, and
  // the install itself stays a click in Settings → About.
  useUpdateCheck(settings.autoCheckUpdates, (version) => {
    toast(t('settings.updateAvailable', { version }))
  })
  // `system` is resolved here rather than in the backend: the OS preference can change while
  // the app is open, and only the frontend is listening to it.
  const systemDark = usePrefersDark()
  const theme =
    settings.theme === 'light'
      ? 'light'
      : settings.theme === 'dark'
        ? 'dark'
        : systemDark
          ? 'dark'
          : 'light'

  // The palette is keyed on :root[data-theme] rather than on the app node, and that is not
  // cosmetic: body and html sit outside .app, and the alias variables (--titlebar and
  // friends) are substituted where they are declared, so a theme that only reached .app
  // would leave the window background and the title bar on the dark palette.
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  // The TypeScript worker is global, so its validation follows the setting here rather than
  // in each editor; the module turns it off at load, this turns it on when asked.
  useEffect(() => {
    applyTypeScriptChecks(settings.typescriptChecks)
  }, [settings.typescriptChecks])
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [aiOpen, setAiOpen] = useState(DEFAULT_SETTINGS.aiOpen)
  // Bumped when the editor's menu sends a selection to the dock; the panel puts the text into
  // its composer, so the dock being open already still shows the hand-off.
  const [chatHandoff, setChatHandoff] = useState<{
    token: number
    text: string
  }>({
    token: 0,
    text: ''
  })
  const [aiWidth, setAiWidth] = useState(DEFAULT_SETTINGS.aiWidth)
  const [sidebarWidth, setSidebarWidth] = useState(
    DEFAULT_SETTINGS.sidebarWidth
  )
  const [sidebarView, setSidebarView] = useState<SidebarView>('explorer')
  const [rootDir, setRootDir] = useState<string | null>(null)
  /**
   * The archive the Explorer is showing through its unpacked copy, if any.
   *
   * The copy is a real folder, so everything below this point reads it like any other tree. It
   * is deliberately not written into the group: the folder is temporary, and a group whose root
   * pointed into the cache would reopen on a folder the next clean-up may have deleted.
   */
  const [archiveView, setArchiveView] = useState<{
    dir: string
    source: string
    name: string
    entries: number
    bytes: number
  } | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  /** Folders the Explorer has been pointed at, newest first. */
  const [folderHistory, setFolderHistory] = useState<FolderHistoryEntry[]>([])
  const [cursor, setCursor] = useState({ line: 1, column: 1 })
  /**
   * Preview layout per file. A missing key means "auto": markdown opens side by side,
   * anything else is text only. Kept in `settings.previewModes` across restarts, and mirrored
   * here so a toggle can compose with the previous one without waiting for a render.
   */
  const [previewPref, setPreviewPref] = useState<Record<string, PreviewMode>>(
    {}
  )
  const previewPrefRef = useRef(previewPref)
  previewPrefRef.current = previewPref
  /**
   * Formula rendering per file. A missing key follows `settings.mathRenderingDefault`, which is
   * on by default; an entry records a choice the reader made from the preview's context menu.
   */
  const [mathFiles, setMathFiles] = useState<Record<string, boolean>>({})
  const mathFilesRef = useRef(mathFiles)
  mathFilesRef.current = mathFiles
  /** The effective formula choice for a file: its own entry, or the app default. */
  const mathRenderingOf = (path: string | null | undefined): boolean =>
    path
      ? (mathFiles[path] ?? settings.mathRenderingDefault)
      : settings.mathRenderingDefault
  /**
   * HTML pages turned dark, per file. A missing key is the page's own colours, so a file the
   * reader never toggled is untouched; the choice is kept in `settings.htmlDarkFiles`.
   */
  const [htmlDarkFiles, setHtmlDarkFiles] = useState<Record<string, boolean>>({})
  const htmlDarkFilesRef = useRef(htmlDarkFiles)
  htmlDarkFilesRef.current = htmlDarkFiles
  /** Whether this file's HTML preview is shown dark. */
  const htmlDarkOf = (path: string | null | undefined): boolean =>
    !!path && !!htmlDarkFiles[path]
  /** Files whose "open as text" hint the reader closed; the next file still gets told. */
  const [hintClosed, setHintClosed] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const [scrollRatio, setScrollRatio] = useState(0)
  /**
   * The ratio the preview's scroll just put on the editor. The editor's own report of that
   * move is not news: forwarding it moves the shared ratio to a number the preview then
   * scrolls itself to — a different place from the one the reader is at — and doing that on
   * every wheel tick is what made the HTML pane shake under the wheel.
   */
  const editorEcho = useRef<number | null>(null)
  const [stats, setStats] = useState<EditStats>({
    selectionChars: 0,
    selectionLines: 0,
    totalChars: 0
  })
  /**
   * Bumped on every buffer change, and the signal the preview text is keyed on. `stats` cannot
   * serve: it also changes on caret moves, and reading a whole document for each arrow key is
   * exactly the cost this avoids.
   */
  const [contentRev, setContentRev] = useState(0)
  const [menuTarget, setMenuTarget] = useState<MenuTarget | null>(null)
  /** Added/removed lines of the comparison on screen; null for every other tab. */
  const [diffStats, setDiffStats] = useState<DiffStats | null>(null)
  /**
   * Where the PDF reader on screen stands, reported by the reader itself. Keyed by path so a
   * number left over from the last document cannot be shown against the next one.
   */
  const [pdfPlace, setPdfPlace] = useState<{
    path: string
    page: number
    total: number
  } | null>(null)
  /** The reader's handle, so the status bar's page box can take it somewhere. */
  const pdfRef = useRef<PdfViewerHandle | null>(null)
  /** The gallery's handle, so the status bar's page box can take the column somewhere. */
  const galleryRef = useRef<ImageGalleryHandle | null>(null)
  /**
   * Where the stacked gallery on screen stands, reported by the gallery itself. Keyed by tab
   * so a count left over from another gallery cannot be shown against the active one.
   */
  const [galleryStack, setGalleryStack] = useState<{
    tabId: number
    current: number
    total: number
  } | null>(null)
  const [menuBusy, setMenuBusy] = useState(false)
  const [fileSettingsPath, setFileSettingsPath] = useState<string | null>(null)
  const [tabMenu, setTabMenu] = useState<{
    tabId: number
    x: number
    y: number
    panel: 'root' | 'open' | 'move' | 'copy' | 'moveAll'
  } | null>(null)
  const tabMenuRef = useRef<HTMLDivElement>(null)
  const tabMenuAt = useMenuPlacement(tabMenu, tabMenuRef)
  /**
   * Where the file-settings flyout sits, or null while it is closed. A flyout beside the
   * row rather than a panel in place of the menu: the file actions stay where the eye left
   * them, and the settings are a side trip rather than a place the menu moved to.
   */
  const [settingsMenuAt, setSettingsMenuAt] = useState<{
    left: number
    top: number
  } | null>(null)
  const settingsMenuRef = useRef<HTMLDivElement>(null)
  /**
   * Where the flyout sat when it opened. A choice list is hung from the row that was clicked,
   * lower down the list, so "back" has to put the flyout where it was rather than leave it at
   * that height — otherwise returning to the list reads as the menu having slid downward.
   */
  const settingsMenuHome = useRef<{ left: number; top: number } | null>(null)
  /**
   * The setting whose choices the flyout is showing, or null while it lists the settings.
   * A choice list replaces the list in the same flyout, the way the group rows swap the tab
   * menu: one surface, one back row.
   */
  const [settingsPick, setSettingsPick] = useState<keyof FileSettings | null>(
    null
  )
  /**
   * The encodings the backend accepts, as `[value, label]` pairs. Read from the backend once
   * per run rather than copied here, so this list and the dialog's cannot drift apart.
   */
  const [settingsEncodings, setSettingsEncodings] = useState<
    [string, string][] | null
  >(null)
  /** The tab whose name is being edited in place, or null. */
  const [renamingTab, setRenamingTab] = useState<number | null>(null)
  /** The tabs waiting on the unsaved-changes prompt, in the order they were closed. */
  const [closeAsk, setCloseAsk] = useState<number[]>([])
  /** The tab waiting on the reload-over-unsaved-edits prompt, or null. */
  const [reloadAsk, setReloadAsk] = useState<number | null>(null)
  /** "Review individually" in the batch dialog: walk the queue one file at a time. */
  const [reviewEach, setReviewEach] = useState(false)
  /** A group is named by the user, so creating one needs a name first. */
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  /** Path of the file a comparison starts from, while the other side is being chosen. */
  const [compareFrom, setCompareFrom] = useState<CompareRef | null>(null)
  /** The repository whose local Git settings dialog is open, or null. */
  const [localSettingsRoot, setLocalSettingsRoot] = useState<string | null>(
    null
  )
  /** Cloning a remote into the group's folder, for a folder that has no repository yet. */
  const [cloneOpen, setCloneOpen] = useState(false)
  /** The clear-history confirmation, shown before the whole recent-files list is dropped. */
  const [confirmingClear, setConfirmingClear] = useState(false)
  /** The file whose "open with the default app" is paused on the run-confirmation. */
  const [runConfirm, setRunConfirm] = useState<{
    path: string
    name: string
  } | null>(null)
  /** The picture-name dialog a paste opens; see `requestImageSave`. */
  const [imageSaveAsk, setImageSaveAsk] = useState<ImageSaveAsk | null>(null)
  /** A second paste while that dialog is up must not overwrite the first request. */
  const imageSaveBusy = useRef(false)
  /**
   * A PDF export in flight: what it is doing and how far it got. The first export of a
   * picture-heavy document spends its time reading each image through the backend, and a
   * click that does nothing visible for several seconds reads as a broken command.
   */
  const [exportJob, setExportJob] = useState<{
    stage: 'render' | 'print'
    done: number
    total: number
  } | null>(null)
  const exportAbort = useRef<AbortController | null>(null)

  const editorRef = useRef<EditorHandle | null>(null)
  /** The same handle as state, because the inline provider is registered from an effect. */
  const [editorHandle, setEditorHandle] = useState<EditorHandle | null>(null)
  const draft = useDraft(toast)

  // Stable callback for useEditorTabs: the real work needs the group plumbing below,
  // which in turn needs the tabs, so it is reached through a ref instead of a dependency.
  const fileOpened = useRef<(dir: string) => void>(() => {})
  const onFileOpened = useCallback((dir: string) => fileOpened.current(dir), [])
  /** Same handover as `onFileOpened`: the save dialog state is declared below the tabs hook. */
  const saveAskRun = useRef<
    (name: string, defaultDir?: string) => Promise<string | null>
  >(() => Promise.resolve(null))
  const askSavePath = useCallback(
    (name: string, defaultDir?: string) =>
      saveAskRun.current(name, defaultDir),
    []
  )

  const versions = useVersions({ toast })
  const tabs = useEditorTabs({
    toast,
    draft,
    editorRef,
    onFileOpened,
    encodingPref: settings.encoding,
    draftRestorePref: settings.draftRestore,
    lineEndingPref: settings.lineEnding,
    cleanupPref: {
      trimTrailingWhitespace: settings.trimTrailingWhitespace,
      insertFinalNewline: settings.insertFinalNewline
    },
    compareReuseTab: settings.compareReuseTab,
    autoSave: {
      enabled: settings.autoSave,
      intervalSec: settings.autoSaveInterval
    },
    versions: versions.recorder,
    autoSaveVersions: settings.autoSaveVersions,
    // Only the copy on screen, whose digest folder is the one the tab's path sits in: a tab
    // opened from an archive that has since been closed is not read-only any more — the folder
    // is gone, and its backend writes fail on their own.
    archiveSourceOf: (path) =>
      archiveView &&
      pathKey(path) !== pathKey(archiveView.dir) &&
      isUnder(path, archiveView.dir)
        ? {
            archive: archiveView.source,
            entry: path.slice(archiveView.dir.length).replace(/^[\\/]+/, '')
          }
        : null,
    askSavePath
  })

  /**
   * What the chat will attach, read at the moment the send button is pressed. A selection is
   * sent as it stands; the whole-file mode sends the saved text when the buffer is dirty, so a
   * message never carries edits the reader has not saved by accident.
   */
  const collectAiContext = useCallback((): AiContextSnippet | null => {
    if (!settings.aiEnabled || settings.aiContextScope === 'none') return null
    const tab = tabs.editorTab
    if (!tab || !isFileTab(tab) || tab.isBinary || tab.unopenable || tab.locked)
      return null
    if (settings.aiContextScope === 'selection') {
      const editor = editorRef.current?.editor
      const model = editor?.getModel()
      const selection = editor?.getSelection()
      if (!editor || !model || !selection || selection.isEmpty()) return null
      const text = model.getValueInRange(selection)
      if (!text.trim()) return null
      const label =
        selection.startLineNumber === selection.endLineNumber
          ? t('ai.contextLine', {
              name: tab.name,
              line: String(selection.startLineNumber)
            })
          : t('ai.contextLines', {
              name: tab.name,
              from: String(selection.startLineNumber),
              to: String(selection.endLineNumber)
            })
      return { label, text }
    }
    const text = tab.dirty
      ? tab.original
      : (tabs.tabText(tab.id) ?? tab.original)
    if (!text.trim()) return null
    return {
      label: tab.dirty
        ? t('ai.contextSaved', { name: tab.name })
        : t('ai.contextFile', { name: tab.name }),
      text
    }
  }, [
    settings.aiEnabled,
    settings.aiContextScope,
    tabs.editorTab,
    tabs.tabText
  ])

  /** The file a file-access turn may work on: the one the editor is showing. */
  const aiCurrentFile = useCallback((): CurrentFileRef | null => {
    const tab = tabs.fileTab
    if (
      !tab ||
      !isFileTab(tab) ||
      tab.isBinary ||
      tab.unopenable ||
      tab.locked
    ) {
      return null
    }
    return { id: tab.id, path: tab.path, name: tab.name }
  }, [tabs.fileTab])

  /** The captured tab's live text, read only after the reader approved. */
  const aiReadFile = useCallback(
    (
      id: number,
      path: string
    ): { text: string; truncated: boolean } | { error: string } => {
      const tab = tabs.tabs.find((item) => item.id === id)
      if (
        !tab ||
        tab.path !== path ||
        !isFileTab(tab) ||
        tab.isBinary ||
        tab.unopenable ||
        tab.locked
      ) {
        return { error: t('ai.filesNotReadable') }
      }
      const text = tabs.tabText(id) ?? tab.original
      const limit = 32_768
      if (text.length > limit) {
        return { text: text.slice(0, limit), truncated: true }
      }
      return { text, truncated: false }
    },
    [tabs.tabText, tabs.tabs]
  )

  /** An approved exact replacement, applied as one ordinary undoable edit. */
  const aiApplyFileEdit = useCallback(
    (
      id: number,
      path: string,
      oldText: string,
      newText: string
    ): { ok: true } | { error: string } => {
      const tab = tabs.tabs.find((item) => item.id === id)
      if (!tab || tab.path !== path || !isFileTab(tab) || tab.locked) {
        return { error: t('ai.filesNotEditable') }
      }
      const handle = editorRef.current
      const editor = handle?.editor
      const model = editor?.getModel()
      const expected = handle
        ? handle.monaco.editor.getModel(handle.monaco.Uri.parse(modelUri(path)))
        : null
      if (!handle || !editor || !model || !expected || model !== expected) {
        return { error: t('ai.filesSwitchBack') }
      }
      const text = model.getValue()
      const at = text.indexOf(oldText)
      if (at < 0) return { error: t('ai.filesOldMissing') }
      if (text.indexOf(oldText, at + 1) >= 0) {
        return { error: t('ai.filesOldMultiple') }
      }
      const start = model.getPositionAt(at)
      const end = model.getPositionAt(at + oldText.length)
      try {
        editor.pushUndoStop()
        editor.executeEdits('ai-file-edit', [
          {
            range: new handle.monaco.Range(
              start.lineNumber,
              start.column,
              end.lineNumber,
              end.column
            ),
            text: newText,
            forceMoveMarkers: true
          }
        ])
        editor.pushUndoStop()
      } catch {
        return { error: t('ai.filesNotEditable') }
      }
      return { ok: true }
    },
    [tabs.tabs]
  )

  const ai = useAiChat({
    enabled: settings.aiEnabled,
    collectContext: collectAiContext,
    onError: (message: string) => toast(message, 'error'),
    filesEnabled: settings.aiFilesEnabled,
    currentFile: aiCurrentFile,
    readFile: aiReadFile,
    applyFileEdit: aiApplyFileEdit
  })

  const aiCompletionFile = tabs.editorTab
  const aiCompletionToggleAvailable = settings.aiEnabled && !!aiCompletionFile
  // Per file, with no global switch to follow: only a file that was switched on completes.
  const inlineCompletionOn =
    aiCompletionToggleAvailable &&
    aiCompletionFile?.fileSettings.aiCompletion === true

  const toggleInlineCompletion = useCallback(() => {
    const tab = tabs.editorTab
    if (!tab) return
    void tabs.setFileSettings(tab.path, {
      ...tab.fileSettings,
      aiCompletion: tab.fileSettings.aiCompletion === true ? null : true
    })
  }, [tabs])

  const inlineAi = useInlineCompletion({
    enabled: inlineCompletionOn,
    handle: editorHandle,
    maxFileSize: settings.versioningMaxFileSize
  })

  const inlineEdit = useInlineEdit({
    enabled: settings.aiEnabled,
    handle: editorHandle
  })

  /** The same choice, worded for the bar above the composer; no text is read for it. */
  const aiContextLabel = useMemo(() => {
    if (!settings.aiEnabled || settings.aiContextScope === 'none') return null
    const tab = tabs.editorTab
    if (
      !tab ||
      !isFileTab(tab) ||
      tab.isBinary ||
      tab.unopenable ||
      tab.locked
    ) {
      return t('ai.contextNoFile')
    }
    if (settings.aiContextScope === 'selection') {
      const selection = editorRef.current?.editor.getSelection()
      if (stats.selectionChars === 0 || !selection || selection.isEmpty()) {
        return t('ai.contextNoSelection')
      }
      return selection.startLineNumber === selection.endLineNumber
        ? t('ai.contextLine', {
            name: tab.name,
            line: String(selection.startLineNumber)
          })
        : t('ai.contextLines', {
            name: tab.name,
            from: String(selection.startLineNumber),
            to: String(selection.endLineNumber)
          })
    }
    return tab.dirty
      ? t('ai.contextSaved', { name: tab.name })
      : t('ai.contextFile', { name: tab.name })
  }, [
    settings.aiEnabled,
    settings.aiContextScope,
    settings.language,
    tabs.editorTab,
    stats
  ])

  /** Put a code block into the buffer as a normal edit: dirty, drafted, undoable. */
  const insertAiText = useCallback(
    (text: string) => {
      const handle = editorRef.current
      const editor = handle?.editor
      const selection = editor?.getSelection()
      if (!editor || !selection || !editor.getModel()) {
        toast(t('ai.insertUnavailable'))
        return
      }
      editor.pushUndoStop()
      editor.executeEdits('ai-insert', [
        { range: selection, text, forceMoveMarkers: true }
      ])
      editor.pushUndoStop()
      editor.focus()
    },
    [toast]
  )

  const groups = useGroups({
    onError: (message: string) => toast(message, 'error')
  })
  const activeGroup = useMemo(
    () =>
      groups.store.items.find((item) => item.id === groups.store.active) ??
      null,
    [groups.store]
  )
  const manualRoots = useMemo(() => activeGroup?.gitRoots ?? [], [activeGroup])
  const repos = useGitRepos({
    rootDir,
    manualRoots,
    savedSelected: activeGroup?.gitSelected ?? '',
    depth: settings.gitScanDepth,
    // Both views need the list: the Source panel shows it, the Explorer decorates from it.
    active:
      sidebarVisible && (sidebarView === 'git' || sidebarView === 'explorer'),
    decorating: sidebarVisible && sidebarView === 'explorer',
    onError: (message: string) => toast(message, 'error'),
    onSelect: (root) => groups.setGitSelected(groups.store.active, root)
  })
  const selectedRepo = repos.selectedRoot
  // The Git page reads the same controller as the sidebar: one poller, one answer, whichever
  // surface is on screen.
  const gitPageOpen = tabs.activeTab?.gitPage === true
  // The list row whose comparison is on screen. Derived from the active tab rather than kept
  // beside the lists, so switching or closing a comparison moves the highlight with it.
  const activeGitDiffRow = activeGitDiffRowKey(tabs.activeTab?.compare)
  const git = useGit({
    rootDir: selectedRepo,
    // The Explorer decorates rows with the selected repository's status, so it keeps this
    // controller polling too; the other repositories are read by useGitRepos.
    active:
      (sidebarVisible &&
        (sidebarView === 'git' || sidebarView === 'explorer')) ||
      gitPageOpen,
    onError: (message: string) => toast(message, 'error'),
    onFilesChanged: () => void tabs.checkDisk()
  })
  const dirtyPaths = useMemo(
    () =>
      new Set(
        tabs.tabs
          .filter((tab) => isFileTab(tab) && tab.dirty)
          .map((tab) => pathKey(tab.path))
      ),
    [tabs.tabs]
  )
  // A save is not a folder event, so the panel would otherwise wait for its next poll to notice
  // that the working tree just changed. Only a shrinking dirty set is a save; typing is not.
  const dirtyCount = dirtyPaths.size
  const dirtyWas = useRef(dirtyCount)
  useEffect(() => {
    if (
      dirtyWas.current > dirtyCount &&
      (sidebarView === 'git' || sidebarView === 'explorer')
    ) {
      void git.refresh()
    }
    dirtyWas.current = dirtyCount
  }, [dirtyCount, sidebarView, git.refresh])

  // Explorer decorations: a letter per changed file, and a count per folder above it. Every
  // repository under the group folder contributes; the nearest one wins when two cover a path.
  const repoStatuses = useMemo(() => {
    const list: { root: string; status: GitStatusView }[] = []
    for (const status of repos.statusByRepo.values()) {
      list.push({ root: status.repo.root, status })
    }
    if (git.status && selectedRepo) {
      const key = pathKey(selectedRepo)
      const index = list.findIndex((item) => pathKey(item.root) === key)
      if (index >= 0)
        list[index] = { root: git.status.repo.root, status: git.status }
      else list.push({ root: git.status.repo.root, status: git.status })
    }
    return list
  }, [repos.statusByRepo, selectedRepo, git.status])

  const gitFiles = useMemo(
    () =>
      rootDir
        ? gatheredGitFiles(
            repoStatuses,
            repos.rows.map((row) => row.root),
            rootDir
          )
        : [],
    [repoStatuses, repos.rows, rootDir]
  )

  const gitMarks = useMemo(() => {
    const marks = new Map<string, GitMark>()
    for (const { file } of gitFiles) {
      const letter =
        file.kind === 'ignored'
          ? '!'
          : file.kind === 'conflicted'
            ? 'U'
            : (file.workdir ?? file.index ?? '?')
      marks.set(pathKey(file.abs), {
        letter,
        tone: gitTone(letter),
        staged: file.index !== null
      })
    }
    return marks
  }, [gitFiles])

  const gitDirs = useMemo(() => {
    const counts = new Map<string, number>()
    if (!rootDir) return counts
    const rootKey = pathKey(rootDir)
    for (const { file } of gitFiles) {
      // An ignored path is not a change, so it does not count towards a folder's badge.
      if (file.kind === 'ignored') continue
      let dir = parentOf(file.abs)
      while (isUnder(dir, rootDir) && pathKey(dir) !== rootKey) {
        const key = pathKey(dir)
        counts.set(key, (counts.get(key) ?? 0) + 1)
        const parent = parentOf(dir)
        // `""` is past the root: a drive root or a share has no parent to count.
        if (!parent || parent === dir) break
        dir = parent
      }
    }
    return counts
  }, [gitFiles, rootDir])

  /** Changed paths by absolute path, so the Explorer's menu can diff the row it was opened on. */
  const gitFileIndex = useMemo(
    () => new Map(gitFiles.map((item) => [pathKey(item.file.abs), item])),
    [gitFiles]
  )
  /**
   * A local-only git change (exclude line, assume bit) does not touch the worktree, so the file
   * watcher has nothing to report. Refresh the panel when the change belongs to the repository
   * it is showing, and the list counts in every case; decorations for another repository arrive
   * with their normal poll.
   */
  const refreshGitLocal = useCallback(
    (repoRoot: string) => {
      if (selectedRepo && pathKey(selectedRepo) === pathKey(repoRoot))
        void git.refresh()
      void repos.refreshSummaries()
    },
    [git.refresh, repos.refreshSummaries, selectedRepo]
  )
  const addGitRepository = useCallback(async () => {
    const chosen = await pickFolder()
    if (!chosen) return
    try {
      const info = await api.gitRepoInfo(chosen)
      const existing = repos.rows.find(
        (row) => pathKey(row.root) === pathKey(info.root)
      )
      if (existing) {
        repos.select(info.root)
        return
      }
      if (manualRoots.length >= 20) {
        toast(t('git.repos.tooMany'), 'warn')
        return
      }
      groups.setGitRoots(groups.store.active, [...manualRoots, info.root])
      repos.select(info.root)
    } catch (e) {
      toast(errorMessage(e), 'error')
    }
  }, [groups, manualRoots, repos, toast])
  /**
   * Show one tracked file's git history in the Git page. The repository is selected first so the
   * page is reading the repository the file belongs to; one that is not in the scanned list (a
   * nested repository below the scan depth) is added as a manual repository, because the page
   * only reads the selected one.
   */
  const showFileHistory = useCallback(
    (repoRoot: string, relPath: string) => {
      const known = repos.rows.some(
        (row) => pathKey(row.root) === pathKey(repoRoot)
      )
      if (
        !known &&
        !manualRoots.some((root) => pathKey(root) === pathKey(repoRoot))
      ) {
        if (manualRoots.length >= 20) {
          toast(t('git.repos.tooMany'), 'warn')
          return
        }
        groups.setGitRoots(groups.store.active, [...manualRoots, repoRoot])
      }
      repos.select(repoRoot)
      void tabs.openGitPage({ root: repoRoot, path: relPath })
    },
    [groups, manualRoots, repos, tabs, toast]
  )

  const removeGitRepository = useCallback(
    (root: string) => {
      groups.setGitRoots(
        groups.store.active,
        manualRoots.filter((item) => pathKey(item) !== pathKey(root))
      )
    },
    [groups, manualRoots]
  )

  const initGitWorkspace = useCallback(async () => {
    if (!rootDir) return
    try {
      await api.gitInit(rootDir)
      await repos.rescan()
    } catch (e) {
      toast(errorMessage(e), 'error')
    }
  }, [repos, rootDir, toast])

  // What the status bar says: the live status of the selected repository when the panel has
  // one, otherwise its summary (it keeps the last answer while the panel is not polling).
  const selectedSummary = selectedRepo
    ? repos.summaries.get(pathKey(selectedRepo))
    : undefined
  const statusBarHead =
    git.status?.repo.head ?? selectedSummary?.repo.head ?? null
  const statusBarChanged = git.status
    ? git.status.files.filter((file) => file.kind !== 'ignored').length
    : (selectedSummary?.files ?? 0)
  const statusBarRepo =
    repos.rows.length > 1
      ? repos.rows.find(
          (row) => pathKey(row.root) === pathKey(selectedRepo ?? '')
        )?.name
      : undefined

  // The window goes back where it was before anything else measures it.
  const frame = useWindowFrame({
    onError: (message: string) => toast(message, 'error'),
    onNotice: toast
  })
  /** Startup must finish before the live state is mirrored into the store. */
  const [booted, setBooted] = useState(false)

  const refreshHistory = useCallback(() => {
    api
      .getHistory()
      .then(setHistory)
      .catch((e) => toast(errorMessage(e), 'error'))
  }, [toast])

  /** Every file the store holds history for, re-read whenever a version is recorded or dropped. */
  const [versionList, setVersionList] = useState<VersionSummary[]>([])
  const refreshVersions = useCallback(() => {
    versions
      .listAll()
      .then(setVersionList)
      // Empty rather than an error: this list is a convenience, and a sidebar that shouts about a
      // store it could not read is worse than one that waits for the next save.
      .catch(() => setVersionList([]))
  }, [versions.listAll])

  /** What the version rules say about the tab the menu is on, read while the menu is open. */
  const [menuVersions, setMenuVersions] = useState<VersionState | null>(null)

  /**
   * Which group the folder menu belongs to, or `""` while no group is on screen.
   *
   * Held in a ref so the callbacks that record and re-read stay stable: the list is per group
   * now, and reading the id off the store instead would rebuild them on every switch.
   */
  const folderGroupRef = useRef(groups.store.active)
  folderGroupRef.current = groups.store.active

  /**
   * Re-read the folder list of the group on screen.
   *
   * Silent on failure: the folder menu is a shortcut, and a menu that cannot be read is an
   * empty one, not an error worth a toast. The folders themselves are on disk regardless.
   */
  const refreshFolderHistory = useCallback(() => {
    api
      .getFolderHistory(folderGroupRef.current)
      .then(setFolderHistory)
      .catch(() => setFolderHistory([]))
  }, [])

  /** The per-file panel only makes sense for a real file, not an untitled buffer. */
  const setFileSettingsFor = useCallback((path: string) => {
    setFileSettingsPath(isUntitled(path) ? null : path)
  }, [])

  const refreshMenu = useCallback(async () => {
    // The probe walks the known file types to count the exclusion masks, so it needs that
    // list — but the menu covers every file, so nothing else about the answer depends on it.
    try {
      const target = await api.contextMenuTarget(openableExtensions())
      setMenuTarget(target)
      if (!target.installed) {
        toast(t('app.tipMenu'))
      } else if (!target.matchesCurrent) {
        toast(t('app.tipStaleMenu'))
      }
      return target
    } catch (e) {
      toast(errorMessage(e), 'error')
      return null
    }
  }, [settings.excludedExtensions, toast])

  // Startup: settings, group session, then files from argv or a second instance.
  const bootStarted = useRef(false)
  /**
   * The group store could not be read. The default-group effect must not run then: a failed
   * read says nothing about whether groups exist, and creating one would write an empty store
   * over a list that is still on disk.
   */
  const groupsUnreadable = useRef(false)
  useEffect(() => {
    if (bootStarted.current) return
    bootStarted.current = true
    const boot = async () => {
      // Geometry first: measuring tabs and the editor against the wrong width would
      // just have to be redone a frame later.
      await frame.restore()
      let loadedSettings = DEFAULT_SETTINGS
      try {
        loadedSettings = await api.getSettings()
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
      setLang(loadedSettings.language)
      setSettings(loadedSettings)
      setPreviewPref(storedPreviewModes(loadedSettings.previewModes))
      setMathFiles(storedBoolFiles(loadedSettings.mathFiles))
      setHtmlDarkFiles(storedBoolFiles(loadedSettings.htmlDarkFiles))
      setSidebarVisible(loadedSettings.sidebarVisible)
      setAiOpen(loadedSettings.aiOpen)
      setAiWidth(loadedSettings.aiWidth)
      setSidebarView(
        loadedSettings.sidebarView === 'history'
          ? 'history'
          : loadedSettings.sidebarView === 'notes'
            ? 'notes'
            : loadedSettings.sidebarView === 'versions'
              ? 'versions'
              : loadedSettings.sidebarView === 'git'
                ? 'git'
                : 'explorer'
      )
      setSidebarWidth(loadedSettings.sidebarWidth)

      // Refresh the day's snapshot with the configuration this session opens on, before
      // anything here can change it. A failure is not worth a toast over a backup nobody
      // asked to make right now.
      await api.maybeAutoBackup(true).catch(() => undefined)

      const store = await groups.load().catch((e) => {
        toast(errorMessage(e), 'error')
        groupsUnreadable.current = true
        return null
      })
      const active = store?.active
        ? (store.items.find((w) => w.id === store.active) ?? null)
        : null
      // The Explorer folder belongs to the group, but it used to be one global setting. Adopt
      // that folder into the groups of an install from before that, once, so it opens where
      // it left off; from then on every group remembers its own.
      groupsRef.current.adoptRoot(loadedSettings.sidebarRoot)
      const root = active?.root || loadedSettings.sidebarRoot || ''
      rootRef.current = root || null
      setRootDir(root || null)
      if (active && loadedSettings.restoreSession && active.tabs.length > 0) {
        const result = await tabs.restoreTabs(active.tabs, active.active)
        if (result.skipped > 0)
          toast(t('grp.skipped', { n: result.skipped }), 'warn')
      }

      try {
        // Anything handed over by the context menu lands in the group already on screen.
        for (const path of await api.takeStartupFiles())
          await tabs.openPath(path)
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
      setBooted(true)
    }
    void boot()
    // Mount only: openPath reads the current tab state through refs.
  }, [])

  // A window that stays open across midnight should still get that day's snapshot. This is
  // the non-forcing check: it fills in a missing day and leaves an existing snapshot alone.
  useEffect(() => {
    if (!booted) return
    const timer = window.setInterval(() => {
      void api.maybeAutoBackup().catch(() => undefined)
    }, BACKUP_CHECK_MS)
    return () => window.clearInterval(timer)
  }, [booted])

  // A second instance hands its file to this window; that listener must exist on every
  // mount, unlike the boot sequence which must only run once.
  useEffect(() => {
    refreshHistory()
    const unlisten = listen<string>(
      'open-file',
      (event) => void tabs.openPath(event.payload)
    )
    // The recent-files list has one writer on the backend, which announces every write: this
    // is how an entry appears in the History view as soon as the file is opened, instead of
    // only after a restart. A file handed over by a second instance arrives the same way.
    const unlistenHistory = listen('history-changed', () => refreshHistory())
    return () => {
      unlisten.then((f) => f())
      unlistenHistory.then((f) => f())
    }
    // `refreshHistory` and the tab handle are read for their first values only; the listeners
    // are set up once and must not be torn down and re-made when either is rebuilt.
  }, [refreshHistory])

  // Each group has its own folder menu, so it is read on mount and again whenever the group on
  // screen changes — before boot resolves this reads the no-group bucket, which is harmless.
  useEffect(() => {
    refreshFolderHistory()
  }, [refreshFolderHistory, groups.store.active])

  // Probing the menu means asking about one specific set of file types, so it waits for the
  // settings that carry the exclusions. Doing it at mount would ask about the wrong set.
  // The callback is reached through a ref so that changing the exclusion list does not
  // re-probe — and re-show the "add the menu" tip — every time a setting is saved.
  const refreshMenuRef = useRef(refreshMenu)
  refreshMenuRef.current = refreshMenu
  useEffect(() => {
    if (!booted) return
    void refreshMenuRef.current().then((target) => {
      // A build that wrote the entries under a spelling the shell never reads leaves the
      // user with a menu that cannot appear and a switch that reads "on". Rewriting it here
      // restores what they asked for, instead of making them toggle it off and on again.
      if (target?.staleLayout)
        void reapplyMenu(settingsRef.current.excludedExtensions)
    })
    // The settings are read through a ref for the same reason the callback is: this must
    // run once, when startup finishes.
  }, [booted])

  /** What the store should remember about the screen right now. */
  const pausedCommit = useRef(false)
  const groupsRef = useRef(groups)
  groupsRef.current = groups
  const snapshotOf = useRef(tabs.snapshotTabs)
  snapshotOf.current = tabs.snapshotTabs
  const rootRef = useRef<string | null>(null)
  rootRef.current = rootDir
  const saveSettingsRef = useRef<(patch: Partial<Settings>) => void>(() => {})
  /** Latest settings, for the one-shot startup work that must not re-run on every change. */
  const settingsRef = useRef(settings)
  settingsRef.current = settings

  const commitLive = useCallback((immediate?: boolean) => {
    // Suspended while a switch is rebuilding the tab set, otherwise the half-cleared tabs
    // would be written into the group being switched to.
    if (pausedCommit.current) return
    groupsRef.current.commit(snapshotOf.current(), immediate)
  }, [])

  useEffect(() => {
    if (!booted) return
    commitLive()
  }, [booted, commitLive, tabs.tabs, tabs.activeId, tabs.cursorRev])

  fileOpened.current = (dir: string) => {
    // The Explorer follows a file only while the group has no folder of its own; after that,
    // moving it is a deliberate action (Open folder… / Show folder in sidebar).
    if (!rootRef.current) {
      rootRef.current = dir
      setRootDir(dir)
      groupsRef.current.setRoot(dir)
    }
    commitLive(true)
  }

  /**
   * There is always somewhere to put a tab: a window with no groups starts with a default one,
   * so nothing depends on the user remembering to create it before work gets persisted. The
   * snapshot is committed right away because the tab that triggered this may already be open —
   * its own commit ran while there was no group to write into.
   */
  useEffect(() => {
    if (!booted || groups.store.items.length > 0) return
    // A store that could not be read is not an empty store: creating a group here would
    // overwrite whatever is on disk with a single default one.
    if (groupsUnreadable.current) return
    groupsRef.current.create(t('grp.default'), rootRef.current ?? '')
    commitLive(true)
  }, [booted, commitLive, groups.store.items.length])

  // Land the caret where the group remembered, once the model for that tab is attached.
  // The callback is kept in a ref and only the active tab id is a dependency: the controller
  // object used to change on every render, which turned this into a ~60fps rAF loop while an
  // editor was mounted.
  const applyPendingCursorRef = useRef(tabs.applyPendingCursor)
  applyPendingCursorRef.current = tabs.applyPendingCursor
  useEffect(() => {
    applyPendingCursorRef.current()
    // The readout only follows Monaco's cursor events, which a model switch may not fire:
    // without this the status bar keeps showing the previous tab's position.
    const raf = requestAnimationFrame(() => {
      const position = editorRef.current?.editor.getPosition()
      if (!position) return
      // Same place as before: returning the previous state keeps React from scheduling a
      // render for a frame that changed nothing.
      setCursor((prev) =>
        prev.line === position.lineNumber && prev.column === position.column
          ? prev
          : { line: position.lineNumber, column: position.column }
      )
    })
    return () => cancelAnimationFrame(raf)
  }, [tabs.activeId])

  /** Replace the whole tab set with another group's, keeping the outgoing one intact. */
  const switchGroup = useCallback(
    async (id: string) => {
      const target = groupsRef.current.store.items.find((w) => w.id === id)
      if (!target) return
      pausedCommit.current = true
      try {
        await draft.flushAll()
        groupsRef.current.commit(snapshotOf.current(), true)
        groupsRef.current.select(id)
        // The Explorer belongs to the group as much as the tabs do: bring its folder back.
        rootRef.current = target.root || null
        setRootDir(target.root || null)
        tabs.clearAllTabs()
        if (target.tabs.length > 0) {
          const result = await tabs.restoreTabs(target.tabs, target.active)
          if (result.skipped > 0)
            toast(t('grp.skipped', { n: result.skipped }), 'warn')
        }
        // Files that could not be read must not stay in the store for next startup to retry.
        groupsRef.current.commit(snapshotOf.current(), true)
      } finally {
        pausedCommit.current = false
      }
      toast(t('grp.switched', { name: target.name }), 'success')
    },
    [draft, tabs, toast]
  )

  /**
   * Remove a group from the list. Deleting the one on screen runs the same teardown as a
   * switch: the tabs on screen still belong to the group that is going away, and leaving them
   * there let the next commit write them into whichever group became active — one group's
   * files appearing in another.
   */
  const removeGroup = useCallback(
    async (id: string) => {
      const store = groupsRef.current.store
      if (store.active !== id) {
        groupsRef.current.remove(id)
        return
      }
      const next = store.items.find((item) => item.id !== id) ?? null
      pausedCommit.current = true
      try {
        await draft.flushAll()
        // Park the outgoing tabs before the record goes, so the store being written stays
        // coherent for the moment it still exists.
        groupsRef.current.commit(snapshotOf.current(), true)
        groupsRef.current.remove(id)
        tabs.clearAllTabs()
        if (next) {
          groupsRef.current.select(next.id)
          rootRef.current = next.root || null
          setRootDir(next.root || null)
          if (next.tabs.length > 0) {
            const result = await tabs.restoreTabs(next.tabs, next.active)
            if (result.skipped > 0)
              toast(t('grp.skipped', { n: result.skipped }), 'warn')
          }
        } else {
          // Nothing is left to show; the startup effect makes a default group next time.
          rootRef.current = null
          setRootDir(null)
        }
        groupsRef.current.commit(snapshotOf.current(), true)
      } finally {
        pausedCommit.current = false
      }
    },
    [draft, tabs, toast]
  )

  /**
   * Open a group with a name the user typed. It starts empty: the tabs on screen belong to
   * the group they came from, so those are parked first and the window is cleared after.
   */
  const createGroup = useCallback(
    async (name: string) => {
      pausedCommit.current = true
      try {
        await draft.flushAll()
        groupsRef.current.commit(snapshotOf.current(), true)
        const { group: created, problem } = groupsRef.current.create(
          name,
          rootRef.current ?? ''
        )
        if (!created) {
          // The dialog validated the name already; a race here just leaves things as they were.
          if (problem === 'duplicate') toast(t('grp.nameDuplicate'), 'warn')
          return null
        }
        tabs.clearAllTabs()
        groupsRef.current.commit({ tabs: [], active: '' }, true)
        return created
      } finally {
        pausedCommit.current = false
      }
    },
    [draft, tabs, toast]
  )

  /**
   * Forget a group's tabs but keep the entry, per the "Close group" menu item. Its Explorer
   * folder stays: the group still exists, and closing tabs is not moving the tree.
   */
  const clearGroup = useCallback(
    async (id: string) => {
      const target = groupsRef.current.store.items.find((w) => w.id === id)
      pausedCommit.current = true
      try {
        await draft.flushAll()
        groupsRef.current.clearContents(id)
        tabs.clearAllTabs()
        if (target) toast(t('grp.cleared', { name: target.name }), 'success')
      } finally {
        pausedCommit.current = false
      }
    },
    [draft, tabs, toast]
  )

  /**
   * Set once a restore has replaced the files on disk.
   *
   * From that moment the copy in memory is the state the snapshot replaced, not the state to
   * keep, and every flush below writes memory over disk. The reload at the end of the restore
   * fires `blur` and `visibilitychange`, so without this flag the restore is undone a moment
   * after it lands — which is exactly what happened: the snapshot's groups were written, the
   * old empty store was flushed back over them, and the restart read the empty one.
   */
  const restoring = useRef(false)

  const flushEverything = useCallback(async () => {
    if (restoring.current) return
    await draft.flushAll()
    await groups.flush()
    await frame.flush()
  }, [draft, frame, groups])

  /**
   * Put a configuration snapshot back and start the window over.
   *
   * Everything pending is written first: a debounced group commit landing after the restore
   * would put the replaced state straight back, and reloading would drop any draft that had
   * not reached its file. Drafts themselves are not part of a snapshot, so they survive the
   * restore and are offered again as usual.
   */
  const restoreBackup = useCallback(
    async (path: string) => {
      await flushEverything()
      // From here on, nothing may write the state in memory: what is on disk is the snapshot,
      // and the reload's own blur/visibility events would otherwise flush the replaced state
      // back over it. Cleared only when the restore fails, so the app keeps working.
      restoring.current = true
      try {
        await api.restoreConfigBackup(path)
      } catch (e) {
        restoring.current = false
        throw e
      }
      window.location.reload()
    },
    [flushEverything]
  )

  // Flush pending drafts when the window loses focus to shrink what a kill can lose.
  useEffect(() => {
    const onBlur = () => void flushEverything()
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onBlur)
    return () => {
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onBlur)
    }
  }, [flushEverything])

  /**
   * The idle lock: give up the keys of every encrypted file once the user has been away for
   * as long as the setting says.
   *
   * Drafts are flushed first, and the order matters. A draft of an encrypted file is sealed
   * with the same key, so a write attempted after the key is gone is dropped rather than
   * written — unsaved text would quietly stop being kept. Flushing while the key still
   * exists is what stops that.
   *
   * What is deliberately not done is clearing the screen. The text on display was decrypted
   * with a password the user typed; what the lock means is that nothing more can be written
   * or drafted from here, not that the document is taken back from someone reading it.
   */
  const idleMinutes = settings.encryptIdleMinutes
  // Reached through a ref so the timer is not rebuilt — and the idle clock not reset — by
  // every re-render of the app around it.
  const idleLockRef = useRef<() => Promise<void>>(async () => {})
  idleLockRef.current = async () => {
    await draft.flushAll()
    await api.lockAll().catch(() => {})
    tabs.lockEncrypted()
  }
  useEffect(() => {
    // 0 is the user asking never to be locked out; anything negative is a bad settings file.
    if (idleMinutes <= 0) return
    const limit = idleMinutes * 60_000
    let last = Date.now()
    // Any input counts as presence, not only typing in the editor: scrolling and clicking
    // around a document is using it, and locking underneath that is locking a reader out.
    const activity = () => {
      last = Date.now()
    }
    window.addEventListener('keydown', activity)
    window.addEventListener('pointerdown', activity)
    const timer = setInterval(() => {
      if (Date.now() - last < limit) return
      // Restarted from the moment of locking, not from the last input, so a window left
      // alone is checked once per idle period rather than on every tick from then on.
      last = Date.now()
      void idleLockRef.current()
    }, IDLE_LOCK_CHECK_MS)
    return () => {
      clearInterval(timer)
      window.removeEventListener('keydown', activity)
      window.removeEventListener('pointerdown', activity)
    }
  }, [idleMinutes])

  // Refocusing the window is the moment a change made elsewhere is about to matter, so the disk
  // is asked then rather than only when the hook's own timer next comes round.
  const checkDiskRef = useRef(tabs.checkDisk)
  checkDiskRef.current = tabs.checkDisk
  useEffect(() => {
    const unlisten = getCurrentWindow().onFocusChanged(
      ({ payload: focused }) => {
        if (focused) void checkDiskRef.current()
      }
    )
    return () => {
      void unlisten.then((f) => f())
    }
  }, [])

  // Closing the window is the last moment the session is still intact, so write it now.
  const flushRef = useRef(flushEverything)
  flushRef.current = flushEverything
  const closeApproved = useRef(false)
  useEffect(() => {
    const unlisten = getCurrentWindow().onCloseRequested(async (event) => {
      if (closeApproved.current) return
      event.preventDefault()
      closeApproved.current = true
      const timeout = new Promise((resolve) =>
        setTimeout(resolve, CLOSE_FLUSH_TIMEOUT_MS)
      )
      try {
        await Promise.race([flushRef.current(), timeout])
      } catch {
        // A state file that will not write must not trap the window open.
      }
      // The flush is what makes the group store final, so the day's snapshot is refreshed
      // after it. The cap is its own: a backup that will not finish is still no reason to
      // leave a closing window on screen.
      try {
        await Promise.race([
          api.maybeAutoBackup(true),
          new Promise((resolve) => setTimeout(resolve, CLOSE_BACKUP_TIMEOUT_MS))
        ])
      } catch {
        // Same rule as the flush: closing wins over a side file.
      }
      // destroy(), not close(): close() would raise CloseRequested again, and the window
      // would sit waiting for a handler that correctly declines to interfere.
      await getCurrentWindow().destroy()
    })
    return () => {
      void unlisten.then((f) => f())
    }
  }, [])

  /**
   * Rewrite the verb for the current exclusion list. Called after that setting changes so
   * the new list takes effect by itself: the registry entries are the only place an
   * exclusion is honored, and making the user toggle the switch off and on again would be a
   * step that exists only because of how the registry works.
   */
  const reapplyMenu = useCallback(
    async (excluded: string[]) => {
      try {
        await api.installContextMenu(openableExtensions(), excluded)
        refreshMenu()
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [refreshMenu, toast]
  )

  const saveSettings = useCallback(
    (patch: Partial<Settings>) => {
      const next = { ...settings, ...patch }
      if (patch.language) setLang(patch.language)
      setSettings(next)
      // Returned so a screen that has to read the new value back — the backup folder, whose
      // listing is resolved by the backend — can wait for the write instead of racing it.
      const saved = api.saveSettings(next).catch((e) => {
        toast(errorMessage(e), 'error')
      })
      // The verb is registered per file type, so a new exclusion only takes effect once the
      // entries are rewritten — and only if the menu is on; otherwise the list is simply
      // waiting for the next install.
      if (patch.excludedExtensions && menuTarget?.installed) {
        void reapplyMenu(next.excludedExtensions)
      }
      return saved
    },
    [menuTarget, reapplyMenu, settings, toast]
  )
  saveSettingsRef.current = saveSettings
  /** Remember one folder's stacked-gallery position without dropping the other folders. */
  const saveGalleryStackPosition = useCallback(
    (key: string, position: { index: number; offset: number } | null) => {
      const next = { ...decodeStackPositions(settingsRef.current.galleryStackPositions) }
      if (position === null) delete next[key]
      else next[key] = { index: position.index, offset: position.offset }
      void saveSettings({ galleryStackPositions: encodeStackPositions(next) })
    },
    [saveSettings]
  )
  const galleryStackPositions = useMemo(
    () => decodeStackPositions(settings.galleryStackPositions),
    [settings.galleryStackPositions]
  )

  /**
   * Whether a selection action can reach a model at all: an endpoint with a URL and a model,
   * and — unless it is loopback — a stored key. The menu offers the actions whenever the app
   * has an AI endpoint; when this says no, the reason is said as a toast rather than by
   * hiding the menu.
   */
  const aiUsable = useCallback(async (): Promise<boolean> => {
    const endpoint =
      settings.aiEndpoints.find(
        (candidate) => candidate.id === settings.aiActive
      ) ?? settings.aiEndpoints[0]
    if (!endpoint || !endpoint.baseUrl.trim() || !endpoint.model.trim()) {
      toast(translateError('ai_endpoint_missing'), 'error')
      return false
    }
    // Loopback needs no key; anything else does, and only the credential store knows.
    if (!endpoint.baseUrl.trim().startsWith('http://')) {
      const key = await api.aiKey(endpoint.id).catch(() => '')
      if (!key.trim()) {
        toast(translateError('ai_key_missing'), 'error')
        return false
      }
    }
    return true
  }, [settings.aiActive, settings.aiEndpoints, toast])

  /** The file and lines the reader pointed at, for the context the model is shown. */
  const selectionContextLabel = useCallback(() => {
    const name = tabs.fileTab?.name ?? ''
    const selection = editorRef.current?.editor.getSelection()
    if (!selection) return name
    const from = selection.startLineNumber
    const to = selection.endLineNumber
    return from === to
      ? t('ai.contextLine', { name, line: String(from) })
      : t('ai.contextLines', { name, from: String(from), to: String(to) })
  }, [tabs.fileTab])

  /**
   * Explain the selection inside the editor: the answer streams in the same panel the rewrites
   * use and the document is never touched. It runs whenever an endpoint resolves, whatever the
   * AI switch says; when it cannot run, the reason is the toast from `aiUsable`.
   */
  const explainSelection = useCallback(() => {
    void (async () => {
      if (!(await aiUsable())) return
      inlineEdit.ask(t('ai.askExplain'), selectionContextLabel())
    })()
  }, [aiUsable, inlineEdit, selectionContextLabel])

  /**
   * One in-place rewrite from the editor's menu: the preset instruction is sent straight away
   * and the answer opens in the inline-edit preview, where `Enter` writes it and `Esc` walks
   * away. The selection itself is read by the inline edit off the editor, which still holds it.
   */
  const enhanceSelection = useCallback(
    (action: AiEnhanceAction) => {
      void (async () => {
        if (!(await aiUsable())) return
        inlineEdit.enhance(t(AI_ENHANCE_PROMPT[action]))
      })()
    },
    [aiUsable, inlineEdit]
  )

  /**
   * Hand the selection to the chat dock: open it (and switch AI on when it was off), put the
   * selected text into the composer, and leave the question to the reader. The dock's own
   * context setting also attaches what it is set to when the message is sent.
   */
  const sendSelectionToChat = useCallback(
    (selected: AiSelection) => {
      void (async () => {
        if (!(await aiUsable())) return
        if (!settings.aiEnabled || !aiOpen) {
          setAiOpen(true)
          void saveSettings({
            ...(settings.aiEnabled ? {} : { aiEnabled: true }),
            ...(aiOpen ? {} : { aiOpen: true })
          })
        }
        setChatHandoff((current) => ({
          token: current.token + 1,
          text: selected.text
        }))
      })()
    },
    [aiOpen, aiUsable, saveSettings, settings.aiEnabled]
  )

  /**
   * Replace the per-file layout map and write it back.
   *
   * The ref is what makes two quick clicks compose: `saveSettings` would otherwise build the
   * next settings object from the render's copy of the map, and the second write would silently
   * drop the first choice.
   */
  const commitPreviewModes = useCallback(
    (next: Record<string, PreviewMode>) => {
      previewPrefRef.current = next
      setPreviewPref(next)
      // An untitled buffer's path means nothing after this session — the next one starts at
      // `untitled://1` again — so it is kept on screen but never written down.
      const persistable: Record<string, PreviewMode> = {}
      for (const [path, mode] of Object.entries(next)) {
        if (!isUntitled(path)) persistable[path] = mode
      }
      saveSettingsRef.current({ previewModes: persistable })
    },
    []
  )

  /** Replace the per-file formula choices and write the persistable ones back. */
  const commitMathFiles = useCallback((next: Record<string, boolean>) => {
    mathFilesRef.current = next
    setMathFiles(next)
    // An untitled buffer's path is not stable across sessions, so it stays on screen only.
    const persistable: Record<string, boolean> = {}
    for (const [path, enabled] of Object.entries(next)) {
      if (!isUntitled(path)) persistable[path] = enabled
    }
    saveSettingsRef.current({ mathFiles: persistable })
  }, [])

  /** Replace the per-file dark choices and write the persistable ones back. */
  const commitHtmlDarkFiles = useCallback((next: Record<string, boolean>) => {
    htmlDarkFilesRef.current = next
    setHtmlDarkFiles(next)
    // Same rule as the formula choices: an untitled path is not stable across sessions.
    const persistable: Record<string, boolean> = {}
    for (const [path, enabled] of Object.entries(next)) {
      if (!isUntitled(path)) persistable[path] = enabled
    }
    saveSettingsRef.current({ htmlDarkFiles: persistable })
  }, [])

  /**
   * Move the Explorer to another folder. The folder belongs to the group on screen, so
   * switching away and back brings it back; it does not open or switch a group.
   */
  const setSidebarRoot = useCallback(
    (dir: string) => {
      rootRef.current = dir
      setRootDir(dir)
      groupsRef.current.setRoot(dir)
      // Every way of moving the Explorer goes through here — the folder picker, the parent
      // button, "Set as Explorer folder", a rename that moves the root — so this one call
      // records all of them, into the menu of the group that is on screen. Recording is a
      // backend write that reorders the menu, and it is awaited nowhere on purpose: the folder
      // must open whether or not this succeeds.
      void api
        .recordFolderHistory(folderGroupRef.current, dir)
        .then(refreshFolderHistory)
        .catch(() => refreshFolderHistory())
    },
    [refreshFolderHistory]
  )

  /** The archive password question, if one is on screen. */
  const [archiveAsk, setArchiveAsk] = useState<{
    name: string
    error: string | null
    resolve: (answer: { password: string } | null) => void
  } | null>(null)

  /** The save destination question for a buffer that has no path yet. */
  const [saveAsk, setSaveAsk] = useState<{
    name: string
    defaultDir: string | null
    resolve: (target: string | null) => void
  } | null>(null)
  saveAskRun.current = (name, defaultDir) =>
    new Promise<string | null>((resolve) => {
      setSaveAsk({ name, defaultDir: defaultDir ?? null, resolve })
    })

  const askArchivePassword = useCallback(
    (path: string, error: string | null) =>
      new Promise<{ password: string } | null>((resolve) => {
        setArchiveAsk({ name: basename(path), error, resolve })
      }),
    []
  )

  /**
   * Run one archive call, asking for a password when the candidates in Rust could not open it.
   *
   * The automatic chain (this session, remembered, rule, default) is tried in Rust first; the
   * question appears only after all of it failed, and a wrong answer reopens it with the reason.
   * Cancelling rethrows the original error, so the caller's message is the one that was true
   * before the question was asked.
   */
  const withArchivePassword = useCallback(
    async <T,>(
      path: string,
      run: (password?: string) => Promise<T>
    ): Promise<T> => {
      try {
        return await run()
      } catch (first) {
        const code = String(first)
        if (
          !code.includes('archive_password_required') &&
          !code.includes('archive_bad_password')
        ) {
          throw first
        }
        let error = code.includes('archive_bad_password')
          ? errorMessage(first)
          : null
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const answer = await askArchivePassword(path, error)
          if (answer === null) throw first
          try {
            return await run(answer.password)
          } catch (next) {
            if (!String(next).includes('archive_bad_password')) throw next
            error = errorMessage(next)
          }
        }
        throw first
      }
    },
    [askArchivePassword]
  )

  /**
   * Unpack an archive and show the copy in the Explorer.
   *
   * The scan the tree already does then reads the copy like any folder, which is the whole
   * point of unpacking instead of teaching every feature a virtual path. What the copy does not
   * get is the group's root: it is temporary, so it is shown without being recorded.
   */
  const browseArchive = useCallback(
    async (path: string) => {
      try {
        const out = await withArchivePassword(path, (password) =>
          api.extractArchive(path, password)
        )
        setArchiveView({
          dir: out.dir,
          source: path,
          name: basename(path),
          entries: out.entries,
          bytes: out.bytes
        })
        rootRef.current = out.dir
        setRootDir(out.dir)
        setSidebarView('explorer')
        setSidebarVisible(true)
        if (out.skipped.length > 0) {
          toast(t('side.archiveSkipped', { count: out.skipped.length }), 'warn')
        }
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [toast, withArchivePassword]
  )

  /**
   * Show the pictures inside an archive without unpacking it.
   *
   * The probe decides the opening mode: a zip whose pictures are all in subfolders would open
   * an empty grid otherwise, so the second attempt asks with subfolders and the tab starts in
   * that mode. A format that cannot be read in place answers `archive_stream_only`, which is
   * shown as it is — the way out is "browse the archive" beside this entry.
   */
  const browseArchiveImages = useCallback(
    async (path: string) => {
      try {
        await withArchivePassword(path, async (password) => {
          let recursive = false
          try {
            await api.archiveListImages(path, '', false, password)
          } catch (e) {
            if (!String(e).includes('archive_no_images')) throw e
            await api.archiveListImages(path, '', true, password)
            recursive = true
          }
          await tabs.openGalleryArchive(path, '', undefined, recursive)
        })
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [tabs, toast, withArchivePassword]
  )

  /**
   * Copy one file out of the archive's copy to a folder the user picks, then open that copy.
   *
   * The export is the only way a file leaves the read-only folder in an editable form, so it
   * is also where the tab becomes ordinary: what opens afterwards has no archive source and
   * saves like any other file.
   */
  const exportFromArchive = useCallback(
    async (path: string) => {
      const start = archiveView ? parentOf(archiveView.source) : parentOf(path)
      const dir = await pickFolder(start || undefined).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!dir) return
      try {
        const out = await api.exportFromArchive(path, dir)
        toast(t('side.exported', { name: out.name }), 'success')
        await tabs.openPath(out.path)
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [archiveView, tabs, toast]
  )

  /** Leave the unpacked copy: go back beside the archive and delete the copy. */
  const closeArchive = useCallback(() => {
    const view = archiveView
    setArchiveView(null)
    if (!view) return
    const back = parentOf(view.source)
    rootRef.current = back
    setRootDir(back)
    void api.clearArchiveCache(view.dir).catch(() => undefined)
  }, [archiveView])

  /**
   * Move everything this window keys by a path, after the backend has moved the entry.
   *
   * The stores on disk are the backend's to rewrite; what is moved here is the copy a render
   * and the next save read from. Both path-keyed pieces of UI state are in this list for the
   * same reason: the stored layout choice for a path, and the file whose panel is open.
   *
   * The Explorer's own folder is deliberately not here: it is a setting, and moving it also
   * records it in the folder history, so the caller does that once with the final path rather
   * than once per pair.
   */
  const rehomePairs = useCallback(
    (pairs: { oldPath: string; path: string; name?: string }[]) => {
      // One simultaneous substitution, the same rule the hooks apply: a batch can swap two
      // paths, so each pair is tried against the path as it was and the first match wins.
      const mapPath = (path: string) => {
        for (const pair of pairs) {
          const next = rekeyPath(path, pair.oldPath, pair.path)
          if (next !== path) return next
        }
        return path
      }
      tabs.rekeyTabsMany(pairs)
      groupsRef.current.rekeyPathsMany(pairs)
      const rekeyedModes: Record<string, PreviewMode> = {}
      for (const [key, mode] of Object.entries(previewPrefRef.current)) {
        rekeyedModes[mapPath(key)] = mode
      }
      commitPreviewModes(rekeyedModes)
      const rekeyedMathFiles: Record<string, boolean> = {}
      for (const [key, enabled] of Object.entries(mathFilesRef.current)) {
        rekeyedMathFiles[mapPath(key)] = enabled
      }
      commitMathFiles(rekeyedMathFiles)
      // Same lifetime as the formula choices, and the same hazard: a rename moves the key.
      // An HTML file carries its dark state along with the file, not with the old name.
      const rekeyedHtmlDark: Record<string, boolean> = {}
      for (const [key, enabled] of Object.entries(htmlDarkFilesRef.current)) {
        rekeyedHtmlDark[mapPath(key)] = enabled
      }
      commitHtmlDarkFiles(rekeyedHtmlDark)
      setFileSettingsPath((prev) => (prev === null ? prev : mapPath(prev)))
    },
    [commitHtmlDarkFiles, commitMathFiles, commitPreviewModes, tabs]
  )

  /**
   * Rename a file or a folder on disk, then move everything the app keys by its path.
   *
   * Pending drafts are written first: a debounced draft that landed after the backend had
   * re-homed them would put one back under the old path. Everything after the rename is one
   * synchronous batch, so no render can catch a tab whose model is still under the old one.
   * Resolves false when the name was refused, which is what keeps the edit open.
   */
  const renameEntry = useCallback(
    async (path: string, name: string): Promise<boolean> => {
      await draft.flushAll()
      const out = await api.renamePath(path, name).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!out) return false
      // The same name as before: nothing moved and nothing follows it. A change of case is
      // not this — the key stays the same there, but the spelling and the labels do change.
      if (out.path === out.oldPath && out.name === basename(out.oldPath))
        return true
      rehomePairs([out])
      if (rootRef.current && isUnder(rootRef.current, out.oldPath)) {
        setSidebarRoot(rekeyPath(rootRef.current, out.oldPath, out.path))
      }
      refreshHistory()
      toast(t('rename.done', { name: out.name }), 'success')
      return true
    },
    [draft, rehomePairs, refreshHistory, setSidebarRoot, toast]
  )

  /**
   * Rename the entries the Explorer has selected.
   *
   * Pending drafts are written first for the same reason as a single rename. Everything after
   * the backend answers is applied at once, as a substitution over the paths as they were —
   * which is also what makes a swap land on the right sides.
   */
  const renameMany = useCallback(
    async (items: RenameInput[]): Promise<boolean> => {
      await draft.flushAll()
      const out = await api.renameEntries(items).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!out) return false
      // A change of case keeps the same key, so it is not a `path` move — but the spelling
      // and the tab labels follow it, so it still counts as one.
      const moved = out.filter(
        (pair) =>
          pair.path !== pair.oldPath || pair.name !== basename(pair.oldPath)
      )
      if (moved.length === 0) return true
      rehomePairs(moved)
      const root = rootRef.current
      const hit = root
        ? moved.find((pair) => isUnder(root, pair.oldPath))
        : undefined
      if (root && hit) setSidebarRoot(rekeyPath(root, hit.oldPath, hit.path))
      refreshHistory()
      toast(t('batch.done', { count: moved.length }), 'success')
      return true
    },
    [draft, rehomePairs, refreshHistory, setSidebarRoot, toast]
  )

  /**
   * Move a file or a folder into another folder, then re-home what follows its path.
   *
   * Pending drafts are written first for the same reason a rename writes them: a debounced
   * draft that landed after the backend had re-homed them would put one back under the old
   * path. A refused move touches nothing, which is what leaves the tree as it was.
   */
  const moveEntryTo = useCallback(
    async (source: string, target: string): Promise<boolean> => {
      await draft.flushAll()
      const out = await api.moveEntry(source, target).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!out) return false
      // A move back into the folder it came from answers with the same path and nothing moved.
      if (out.path === out.oldPath) return true
      rehomePairs([out])
      if (rootRef.current && isUnder(rootRef.current, out.oldPath)) {
        setSidebarRoot(rekeyPath(rootRef.current, out.oldPath, out.path))
      }
      refreshHistory()
      toast(t('side.moved', { name: basename(out.path) }), 'success')
      return true
    },
    [draft, rehomePairs, refreshHistory, setSidebarRoot, toast]
  )

  /**
   * Create a file, a folder, or an encrypted file in the Explorer's tree.
   *
   * A new file opens straight away: it is empty, so there is nothing to decide about it, and
   * an Explorer that made a file and left the user somewhere else has made one they then
   * have to go and find. Resolves false when the name was refused, which is what keeps the
   * tree's input open with the text picked out.
   *
   * An encrypted file is handed to the tabs hook rather than created here: it needs a password
   * first, and the question that collects one already belongs to that hook, along with the
   * open and the toast that follow. What comes back is the same answer under the same meaning,
   * only settled once a container exists instead of once a call returns.
   */
  const createEntry = useCallback(
    async (dir: string, name: string, kind: EntryKind): Promise<boolean> => {
      if (kind === 'encrypted') return tabs.createEncryptedIn(dir, name)
      const made = await (
        kind === 'dir' ? api.createDir(dir, name) : api.createFile(dir, name)
      ).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!made) return false
      toast(
        t('side.created', { name: made.name.replace(/\/$/, '') }),
        'success'
      )
      if (kind === 'file') void tabs.openPath(made.path)
      return true
    },
    [tabs, toast]
  )

  /**
   * Paste a copy of one entry into a folder.
   *
   * Nothing is replaced at the destination: the backend takes the next free spelling of the
   * name, and the name it got is what gets shown, so a paste that had to be numbered is not
   * a surprise discovered later. A new file is not opened — a copy is a file beside another,
   * and opening it would take the user's caret to a place they did not choose.
   */
  const pasteEntry = useCallback(
    async (source: string, target: string): Promise<boolean> => {
      const made = await api.copyEntry(source, target).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!made) return false
      toast(t('side.pasted', { name: made.name.replace(/\/$/, '') }), 'success')
      return true
    },
    [toast]
  )

  /**
   * Put a pasted picture behind the name dialog and finish it once a name is chosen.
   *
   * The save runs while the dialog is still up, so a taken or invalid name is an inline
   * error the reader can fix rather than a toast that arrives after the dialog is gone.
   * One picture at a time: a second paste while the first is being named is refused, not
   * allowed to replace the request the first caller is still waiting on.
   */
  const requestImageSave = useCallback(
    (
      dir: string,
      defaultName: string,
      save: (name: string) => Promise<void>
    ): Promise<boolean> => {
      if (imageSaveBusy.current) return Promise.resolve(false)
      imageSaveBusy.current = true
      return new Promise<boolean>((resolve) => {
        const settle = (saved: boolean) => {
          imageSaveBusy.current = false
          setImageSaveAsk(null)
          resolve(saved)
        }
        setImageSaveAsk({
          dir,
          defaultName,
          settle,
          save: async (name) => {
            try {
              await save(name)
              return null
            } catch (e) {
              return errorMessage(e)
            }
          }
        })
      })
    },
    []
  )

  /**
   * Paste what Explorer copied into a folder.
   *
   * The backend takes each source by the same rules as a copy inside the tree, so nothing is
   * overwritten; a source it could not take is counted rather than fatal. "Nothing landed" is
   * already an error carrying the reason, which is what the toast shows.
   *
   * A clipboard holding a picture is not a copy of a file: it asks for the name the picture
   * will carry first, and only then writes it.
   */
  const pasteFiles = useCallback(
    async (dir: string): Promise<boolean> => {
      const kind = await api.clipboardPasteKind().catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!kind) return false
      if (kind === 'image') {
        const defaultName = await api.pastedImageName(dir).catch((e) => {
          toast(errorMessage(e), 'error')
          return null
        })
        if (!defaultName) return false
        return requestImageSave(dir, defaultName, async (name) => {
          const entry = await api.pasteClipboardImage(dir, name)
          toast(t('side.pastedImage', { name: entry.name }), 'success')
        })
      }
      if (kind === 'empty') {
        toast(t('err.clipboard_empty'))
        return false
      }
      const report = await api.pasteClipboardFiles(dir).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!report) return false
      toast(
        t(report.failed > 0 ? 'side.pastedFilesSome' : 'side.pastedFiles', {
          count: report.copied.length,
          failed: report.failed
        })
      )
      return true
    },
    [requestImageSave, toast]
  )

  /** Files dropped anywhere but the Explorer open as tabs, one per path. */
  const openDroppedFiles = useCallback(
    (paths: string[]) => {
      for (const path of paths) void tabs.openPath(path)
    },
    [tabs]
  )

  /**
   * Copy the paths a file drop carried into the Explorer folder they were dropped on. The
   * window owns the drop event; the tree only says which folder that was.
   */
  const dropFiles = useCallback(
    async (paths: string[], dir: string): Promise<boolean> => {
      const report = await api.copyDroppedFiles(paths, dir).catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!report) return false
      toast(
        t(report.failed > 0 ? 'side.droppedFilesSome' : 'side.droppedFiles', {
          count: report.copied.length,
          failed: report.failed
        })
      )
      return true
    },
    [toast]
  )

  /**
   * Delete a file, or a folder and everything in it. Only reached once the prompt has been
   * answered, which is the only thing standing between a stray click and a recursive delete.
   *
   * `recycle` is the prompt's answer: true moves the entry to the system Recycle Bin where it
   * can be restored, false erases it straight off disk.
   *
   * A tab showing a deleted file is left open: its text lives in the editor, not in the
   * file, so closing it would throw away work the delete did not touch. Saving it writes the
   * file again, which is the one surprise here and the same one every editor has. The tab
   * strip is not rewritten either — a file that is gone is not re-keyed to anything, and a
   * stored tab for it is skipped on the next start rather than refused.
   */
  const deleteEntry = useCallback(
    async (
      target: {
        path: string
        name: string
        isDir: boolean
      },
      recycle: boolean
    ): Promise<boolean> => {
      try {
        await api.removeEntry(target.path, recycle)
        toast(
          t('side.deleted', { name: target.name.replace(/\/$/, '') }),
          'success'
        )
        // The backend dropped the entry from the recent-files list, so the sidebar's own
        // copy of it is stale until it is read again.
        refreshHistory()
        // A file deleted here may well be one with a tab open, and the tab's text is then
        // the only copy of it. The periodic check would find that within a few seconds;
        // asking now is the difference between an answer and a surprise.
        void tabs.checkDisk()
        return true
      } catch (e) {
        toast(errorMessage(e), 'error')
        // Nothing moved, so the tree's listing is still correct. The prompt closes either
        // way: the toast is the answer, and a dialog left up over a menu that has already
        // gone would strand it with nothing to point at.
        return false
      }
    },
    [refreshHistory, tabs, toast]
  )

  const renameTab = useCallback(
    async (id: number, name: string) => {
      const tab = tabs.tabs.find((t) => t.id === id)
      if (!tab) return false
      if (!(await renameEntry(tab.path, name))) return false
      setRenamingTab(null)
      return true
    },
    [renameEntry, tabs.tabs]
  )

  const openFiles = useCallback(async () => {
    const paths = await pickFiles(rootDir || undefined).catch((e) => {
      toast(errorMessage(e), 'error')
      return []
    })
    for (const path of paths) await tabs.openPath(path)
  }, [rootDir, tabs, toast])

  /**
   * Open tabs that can be the other side of a comparison against `left`: every text
   * buffer there is, except the left source itself. Untitled buffers count — their text
   * is exactly what an unsaved side is made of — while a picture has no text to compare
   * and the settings panel and other comparisons are not documents at all. A disk source
   * drops the tabs of its own file, which keeps "compare a file with itself" a question
   * only the tab's own menu asks.
   *
   * A locked encrypted tab is out too. Behind its lock there is no text — the buffer is
   * the empty stand-in for a document nobody has decrypted — so offering it as a side
   * would offer a comparison against nothing.
   */
  const compareCandidates = useCallback(
    (left: CompareRef) =>
      tabs.tabs
        .filter(
          (tab) =>
            isFileTab(tab) &&
            !tab.isBinary &&
            !tab.unopenable &&
            !isLockedBlank(tab)
        )
        .filter((tab) => !(left.kind === 'buffer' && tab.id === left.tabId))
        .filter(
          (tab) =>
            !(left.kind === 'disk' && pathKey(tab.path) === pathKey(left.path))
        )
        .map((tab) => ({
          key: sideKey('buffer', tab.path),
          tabId: tab.id,
          path: tab.path,
          name: tab.name,
          dirty: tab.dirty,
          untitled: isUntitled(tab.path)
        })),
    [tabs.tabs]
  )

  /** The system file picker, for a file that is not open in a tab. */
  const browseCompareWith = useCallback(
    async (left: CompareRef) => {
      const right = await pickFile().catch((e) => {
        toast(errorMessage(e), 'error')
        return null
      })
      if (!right) return
      // The same file on both sides says nothing — unless one side is the tab's buffer,
      // which is the one way a file is compared against its own unsaved text.
      if (sideKey(left.kind, left.path) === sideKey('disk', right)) {
        toast(t('cmp.same'))
        return
      }
      await tabs.openCompare(left, { kind: 'disk', path: right })
    },
    [tabs, toast]
  )

  /**
   * Compare one source with another. The first source is the one the user acted on — a
   * tab's buffer or a file on disk; the second is picked from what is already open,
   * because comparing two things you are working on is the common case and the tab strip
   * already lists them. When nothing else is open — or the other file lives in another
   * folder — the system file picker takes over, so the pair is not limited to what
   * happens to be open.
   */
  const startCompare = useCallback(
    async (left: CompareRef) => {
      if (compareCandidates(left).length > 0) {
        setCompareFrom(left)
        return
      }
      await browseCompareWith(left)
    },
    [browseCompareWith, compareCandidates]
  )

  /**
   * Compare a tab's unsaved text against the saved version of its own file: the disk side
   * is read fresh (so it is what the file holds now, not what the tab was opened with)
   * and the buffer side is the text on screen.
   */
  const compareWithSaved = useCallback(
    async (tabId: number) => {
      const tab = tabs.tabs.find((t) => t.id === tabId)
      if (!tab || isUntitled(tab.path)) return
      await tabs.openCompare(
        { kind: 'disk', path: tab.path },
        { kind: 'buffer', tabId: tab.id, path: tab.path }
      )
    },
    [tabs]
  )

  const pickRootFolder = useCallback(async () => {
    const dir = await pickFolder(rootDir || undefined).catch((e) => {
      toast(errorMessage(e), 'error')
      return null
    })
    if (dir) setSidebarRoot(dir)
  }, [rootDir, setSidebarRoot, toast])

  const setMenu = useCallback(
    async (installed: boolean) => {
      setMenuBusy(true)
      try {
        // Uninstalling clears the verb and every mask, so it gets the full set of known
        // types: a type excluded now may have been written by an earlier build.
        const all = openableExtensions()
        if (installed) {
          const value = await api.installContextMenu(
            all,
            settings.excludedExtensions
          )
          toast(t('menu.added', { value }), 'success')
        } else {
          await api.uninstallContextMenu(all)
          toast(t('menu.removed'), 'success')
        }
        refreshMenu()
      } catch (e) {
        toast(errorMessage(e), 'error')
      } finally {
        setMenuBusy(false)
      }
    },
    [refreshMenu, settings.excludedExtensions, toast]
  )

  const menuTabPath = useMemo(() => {
    if (!tabMenu) return null
    return tabs.tabs.find((tab) => tab.id === tabMenu.tabId)?.path ?? null
  }, [tabMenu, tabs.tabs])

  /**
   * Open one side of a comparison as a file of its own.
   *
   * A file or buffer side is a document the user already has: it opens (or comes back to)
   * that tab. A snapshot side — a recorded version or a git revision — has no file on disk
   * holding that text, so it opens as a read-only scratch buffer.
   */
  const openCompareSide = (side: CompareSide) => {
    if (side.kind === 'disk') {
      void tabs.openPath(side.path)
      return
    }
    if (side.kind === 'buffer') {
      const live = tabs.tabs.find(
        (tab) => isFileTab(tab) && pathKey(tab.path) === pathKey(side.path)
      )
      if (live) {
        void tabs.selectTab(live.id)
        return
      }
      if (!isUntitled(side.path)) {
        void tabs.openPath(side.path)
        return
      }
      void tabs.openSnapshotView(
        side.name,
        side.language,
        side.content,
        side.path
      )
      return
    }
    void tabs.openSnapshotView(
      side.name,
      side.language,
      side.content,
      side.oid ?? side.path,
      { readOnly: true }
    )
  }

  useEffect(() => {
    // A flyout belongs to the menu that raised it: once that is gone there is nothing left
    // for it to sit beside.
    if (!tabMenu) {
      setSettingsMenuAt(null)
      setSettingsPick(null)
      return
    }
    const hide = (e: MouseEvent) => {
      const target = e.target as Node | null
      // Panel switching happens by clicking inside the menu; that must not close it.
      if (target && tabMenuRef.current?.contains(target)) return
      // A right-click on a tab is TabBar's business: it opens or re-points the menu.
      // Closing here would race the pointerdown that just opened it, because the native
      // contextmenu event arrives after React has already committed the menu.
      if ((target as HTMLElement | null)?.closest?.('.tab')) return
      setTabMenu(null)
    }
    window.addEventListener('click', hide)
    window.addEventListener('contextmenu', hide)
    // Capture phase, because a press that opens another menu never reaches a bubble-phase
    // listener here: the Explorer rows call `stopPropagation` on their own context menu, and
    // React dispatches from the root container, which sits below the window. Without this the
    // two menus can be on screen at once, one of them dead to the click that raised the other.
    window.addEventListener('mousedown', hide, true)
    const onBlur = () => setTabMenu(null)
    window.addEventListener('blur', onBlur)
    // The blur handler has to come back off too: as an inline arrow it was left
    // attached forever, so every open stacked another one on the window.
    return () => {
      window.removeEventListener('click', hide)
      window.removeEventListener('contextmenu', hide)
      window.removeEventListener('mousedown', hide, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [tabMenu])

  /**
   * Opens the per-file settings beside the row that names them. The flyout is guessed to the
   * right of the row and flipped to its left when the window has no room there; the measured
   * correction in the layout effect below then pulls it back inside either edge.
   */
  const openSettingsMenu = (row: HTMLElement) => {
    const rect = row.getBoundingClientRect()
    const at = {
      // Overlaps the row by a couple of pixels rather than sitting a gap away from it: the
      // flyout closes when the pointer leaves the row's wrapper, and a gap would be a strip
      // of the menu behind it that the pointer has to cross — closing the flyout on the way
      // into it. The two pixels are padding, so nothing of the menu is hidden by them.
      left:
        rect.right + FLYOUT_WIDTH + 8 <= window.innerWidth
          ? rect.right - 2
          : rect.left - FLYOUT_WIDTH + 2,
      top: rect.top - 5
    }
    // Remembered as opened, not as clamped: the measured correction below may move it, and
    // "back" should end up at the same place either way.
    settingsMenuHome.current = at
    setSettingsMenuAt(at)
    // Every open starts on the list, not on whatever was being picked when it last closed.
    setSettingsPick(null)
    // The encoding choices are the backend's list, fetched the way the dialog fetches it and
    // kept for the rest of the run: the set of encodings does not change while the app runs.
    const path = menuTabPath
    if (path && !isUntitled(path) && settingsEncodings === null) {
      api
        .fileSettingsView(path)
        .then((view) => setSettingsEncodings(view.encodings))
        .catch(() => setSettingsEncodings(null))
    }
  }

  // Measured after render rather than trusted from the guess: a row near the bottom edge
  // would otherwise put the flyout's last item out of reach, below the window. Re-measured
  // when the view changes too, because a choice list and the settings list are far apart in
  // height and either can be the one that does not fit.
  useLayoutEffect(() => {
    const el = settingsMenuRef.current
    if (!el || !settingsMenuAt) return
    const { width, height } = el.getBoundingClientRect()
    const left = Math.max(
      8,
      Math.min(settingsMenuAt.left, window.innerWidth - width - 8)
    )
    const top = Math.max(
      8,
      Math.min(settingsMenuAt.top, window.innerHeight - height - 8)
    )
    if (left !== settingsMenuAt.left || top !== settingsMenuAt.top) {
      setSettingsMenuAt({ left, top })
    }
  }, [settingsMenuAt, settingsPick])

  /**
   * Steps into one setting's choices, and re-hangs the flyout from the row that was clicked.
   *
   * The choice list is much shorter than the settings list it replaces, so a flyout that
   * kept the list's top would shrink upward from the bottom and leave the pointer outside
   * itself — and leaving the row's wrapper is exactly what dismisses the second level, so
   * the choices would close on the click that asked for them.
   */
  const openSettingsPick = (key: keyof FileSettings, row: HTMLElement) => {
    const rect = row.getBoundingClientRect()
    setSettingsMenuAt(
      (at) => at && { left: at.left, top: Math.max(8, rect.top - 5) }
    )
    setSettingsPick(key)
  }

  /**
   * Hand a file to the OS's default application. Anything whose extension means "program,
   * not document" gets a confirmation first, because one click on a checked-out `.bat` or
   * `.js` would run it. The actual launch is one backend command, never a widened capability.
   */
  const askOpenInSystem = useCallback(
    (path: string) => {
      if (isExecutableExt(path)) {
        setRunConfirm({ path, name: basename(path) })
        return
      }
      api.openInSystem(path).catch((e) => toast(errorMessage(e), 'error'))
    },
    [toast]
  )

  /**
   * Print a markdown tab through the system print dialog, which on Windows offers "Save as
   * PDF". The buffer is used rather than the file on disk, so what comes out is what the
   * preview is showing, unsaved edits included.
   */
  const printMarkdownTab = useCallback(
    async (tab: Tab) => {
      if (!isMarkdown(tab.path)) return
      const text = tabs.tabText(tab.id) ?? tab.original
      const controller = new AbortController()
      exportAbort.current = controller
      setExportJob({ stage: 'render', done: 0, total: 0 })
      try {
        const missing = await printMarkdown(text, tab.path, {
          signal: controller.signal,
          mathRendering:
            mathFilesRef.current[tab.path] ??
            settingsRef.current.mathRenderingDefault,
          onProgress: (done, total) =>
            setExportJob({ stage: 'render', done, total }),
          onStage: (stage) =>
            setExportJob((job) => (job ? { ...job, stage } : job))
        })
        if (missing.length > 0)
          toast(t('export.missingImages', { n: missing.length }), 'warn')
      } catch (e) {
        // Cancelling is the user's own answer; reporting it back would only be noise.
        if (!(e instanceof DOMException && e.name === 'AbortError')) {
          toast(errorMessage(e), 'error')
        }
      } finally {
        exportAbort.current = null
        setExportJob(null)
      }
    },
    [tabs.tabText, toast]
  )

  /**
   * Export the markdown to a `.docx`. The document is rendered first and the destination is
   * asked for afterwards: a render that fails should not leave the user answering a save
   * dialog for a file that will never be written.
   */
  const exportWordTab = useCallback(
    async (tab: Tab) => {
      if (!isMarkdown(tab.path)) return
      const text = tabs.tabText(tab.id) ?? tab.original
      try {
        const { blob, missing } = await renderDocx(
          text,
          tab.path,
          mathFilesRef.current[tab.path] ??
          settingsRef.current.mathRenderingDefault
        )
        if (blob.size > 10 * 1024 * 1024) {
          toast(t('export.tooLarge'), 'warn')
          return
        }
        const suggested = tab.path.replace(/\.[^./\\]+$/, '') + '.docx'
        const target = await pickSaveAs(basename(suggested))
        if (!target) return
        await saveDocx(blob, target)
        if (missing.length > 0)
          toast(t('export.missingImages', { n: missing.length }), 'warn')
        toast(t('export.done', { name: basename(target) }), 'success')
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [tabs.tabText, toast]
  )

  const runTabAction = useCallback(
    async (action: 'reveal' | 'copy' | 'sidebar') => {
      const path = menuTabPath
      if (!path) return
      if (action === 'reveal') {
        try {
          await revealItemInDir(path)
        } catch (e) {
          toast(errorMessage(e), 'error')
        }
      } else if (action === 'copy') {
        toast(
          (await copyText(path))
            ? t('title.copied', { path })
            : t('title.copyFailed')
        )
      } else {
        setSidebarView('explorer')
        setSidebarVisible(true)
        // A view action only: the folder belongs to the sidebar, not to the group.
        setSidebarRoot(parentOf(path))
      }
    },
    [menuTabPath, setSidebarRoot, toast]
  )

  /**
   * Move or copy the menu's tab into another group. The store travels to the backend
   * and comes back whole, so one write covers both sides — never "gone from A, missing in B".
   */
  const runTransfer = useCallback(
    async (panel: 'move' | 'copy' | 'moveAll', toId: string) => {
      const key = menuTabPath
      if (!key) return
      const fromId = groupsRef.current.store.active
      const tabId = tabMenu?.tabId ?? null
      pausedCommit.current = true
      try {
        commitLive(true)
        const out = await api
          .transferTabs(groupsRef.current.snapshotStore(), {
            action: panel === 'copy' ? 'copy' : 'move',
            from: fromId,
            to: toId,
            tab: panel === 'moveAll' ? null : key
          })
          .catch((e) => {
            toast(errorMessage(e), 'error')
            return null
          })
        if (!out) return
        groupsRef.current.replace(out)
        const target = out.items.find((w) => w.id === toId)
        if (panel !== 'copy') {
          if (panel === 'moveAll') tabs.clearAllTabs()
          else if (tabId !== null) void tabs.closeTab(tabId)
        }
        const name = target?.name ?? ''
        toast(
          panel === 'moveAll'
            ? t('grp.movedCount', { n: target?.tabs.length ?? 0, grp: name })
            : t(panel === 'copy' ? 'grp.copied' : 'grp.moved', {
                name: basename(key),
                grp: name
              })
        )
      } finally {
        pausedCommit.current = false
        setTabMenu(null)
      }
    },
    [commitLive, menuTabPath, tabMenu, tabs, toast]
  )

  const toggleSidebar = useCallback(() => {
    const next = !sidebarVisible
    setSidebarVisible(next)
    saveSettings({ sidebarVisible: next })
  }, [saveSettings, sidebarVisible])

  const toggleAi = useCallback(() => {
    const next = !aiOpen
    setAiOpen(next)
    saveSettings({ aiOpen: next })
  }, [aiOpen, saveSettings])

  const commitSidebarWidth = useCallback(
    (width: number) => {
      setSidebarWidth(width)
      saveSettings({ sidebarWidth: width })
    },
    [saveSettings]
  )

  const commitAiWidth = useCallback(
    (width: number) => {
      setAiWidth(width)
      saveSettings({ aiWidth: width })
    },
    [saveSettings]
  )

  /** Every group except the one on screen: the destination list for move and copy. */
  const transferTargets = useMemo(
    () => groups.store.items.filter((w) => w.id !== groups.store.active),
    [groups.store]
  )

  const changeView = useCallback(
    (view: SidebarView) => {
      setSidebarView(view)
      setSidebarVisible(true)
      saveSettings({ sidebarView: view })
    },
    [saveSettings]
  )

  /** The untitled tabs with text, which the Notes view can turn into note files. */
  const scratchNotes = useMemo(
    () =>
      tabs.tabs.filter(
        (tab) =>
          isFileTab(tab) &&
          isUntitled(tab.path) &&
          (tabs.tabText(tab.id) ?? '').trim()
      ),
    [tabs.tabs, tabs.tabText]
  )

  const saveScratchNotes = useCallback(async () => {
    let saved = 0
    for (const tab of scratchNotes) {
      const text = tabs.tabText(tab.id)
      if (!text?.trim()) continue
      const firstLine =
        text.split(/\r?\n/).find((line) => line.trim()) ?? tab.name
      const title = firstLine.replace(/^#+\s*/, '').trim() || tab.name
      const content = /^#\s+/m.test(text) ? text : `# ${title}\n\n${text}`
      try {
        const note = await api.createNote(title)
        // A note is written by this app, in this app's own encoding; `save_file` refuses a
        // write that does not name one, and "auto" only describes reading.
        await api.saveFile(note.path, content, 'UTF-8', false)
        await tabs.closeTab(tab.id)
        saved += 1
      } catch (error) {
        toast(errorMessage(error), 'error')
        break
      }
    }
    if (saved > 0)
      toast(t('note.savedFromScratch', { n: String(saved) }), 'success')
  }, [scratchNotes, tabs, toast])

  /** A clean open note gets the header the Notes view just wrote. */
  const noteMetaChanged = useCallback(
    (path: string) => {
      const tab = tabs.tabs.find(
        (candidate) =>
          isFileTab(candidate) &&
          !candidate.hex &&
          pathKey(candidate.path) === pathKey(path)
      )
      if (tab && !tab.dirty) void tabs.reloadTab(tab.id)
    },
    [tabs.reloadTab, tabs.tabs]
  )

  useEffect(() => {
    // A sticky board writes the note in its own window; a clean tab showing it has to pick
    // the new text up, the same as a change made here would.
    const un = listen<string>('sticky-saved', (event) => {
      noteMetaChanged(event.payload)
    })
    return () => {
      void un.then((stop) => stop())
    }
  }, [noteMetaChanged])

  const noteDeleted = useCallback(
    (path: string) => {
      const tab = tabs.tabs.find(
        (candidate) =>
          isFileTab(candidate) &&
          !candidate.hex &&
          pathKey(candidate.path) === pathKey(path)
      )
      if (tab && !tab.dirty) void tabs.closeTab(tab.id)
    },
    [tabs.closeTab, tabs.tabs]
  )

  const showNotesFolder = useCallback(
    (dir: string) => {
      setSidebarRoot(dir)
      changeView('explorer')
    },
    [changeView, setSidebarRoot]
  )

  const copyNotePath = useCallback(
    (path: string) => {
      void copyText(path).then((ok) => {
        if (!ok) toast(t('side.copyFailed'))
      })
    },
    [toast]
  )

  const revealNote = useCallback(
    (path: string) => {
      revealItemInDir(path).catch((error) =>
        toast(errorMessage(error), 'error')
      )
    },
    [toast]
  )

  /**
   * Closing is asked for rather than assumed: a tab with unsaved edits has to be answered for
   * first. Everything clean — and a comparison or the Settings panel, which have no buffer at
   * risk — goes straight through.
   */
  const requestClose = useCallback(
    (id: number) => {
      const tab = tabs.tabs.find((t) => t.id === id)
      if (!tab?.dirty) {
        void tabs.closeTab(id)
        return
      }
      setCloseAsk((queue) => (queue.includes(id) ? queue : [...queue, id]))
    },
    [tabs]
  )

  /**
   * Close every tab, the ones on one side of the menu's tab, or every tab but the menu's own.
   *
   * Clean tabs go in one pass. A tab with unsaved edits is queued for the same prompt a single
   * close uses, so a batch never throws work away without asking: the prompts walk the queue,
   * and cancelling one stops the rest.
   */
  const requestCloseMany = useCallback(
    (scope: 'all' | 'others' | 'left' | 'right', anchorId: number) => {
      const list = tabs.tabs
      const index = list.findIndex((tab) => tab.id === anchorId)
      if (index < 0) return
      const targets =
        scope === 'all'
          ? list
          : scope === 'others'
            ? list.filter((tab) => tab.id !== anchorId)
            : scope === 'left'
              ? list.slice(0, index)
              : list.slice(index + 1)
      if (targets.length === 0) return
      const clean = targets.filter((tab) => !tab.dirty).map((tab) => tab.id)
      const dirty = targets.filter((tab) => tab.dirty).map((tab) => tab.id)
      if (clean.length > 0) void tabs.closeTabs(clean)
      if (dirty.length > 0) {
        setCloseAsk((queue) => [
          ...queue,
          ...dirty.filter((id) => !queue.includes(id))
        ])
      }
    },
    [tabs]
  )

  // A queued tab can disappear from elsewhere — closed from another menu, or its group switched
  // away — and the prompt must not wait on a tab that is gone.
  useEffect(() => {
    setCloseAsk((queue) => {
      if (queue.length === 0) return queue
      const alive = queue.filter((id) => tabs.tabs.some((tab) => tab.id === id))
      return alive.length === queue.length ? queue : alive
    })
  }, [tabs.tabs])

  /** The prompt's answer: the tab only goes if the save it asked for actually happened. */
  const closeAfterSave = useCallback(
    async (id: number) => {
      setCloseAsk((queue) => queue.filter((queued) => queued !== id))
      if (await tabs.saveTab(id)) void tabs.closeTab(id)
    },
    [tabs]
  )

  const closeWithoutSaving = useCallback(
    (id: number) => {
      setCloseAsk((queue) => queue.filter((queued) => queued !== id))
      void tabs.closeTab(id)
    },
    [tabs]
  )

  /**
   * The two ends of the strip, as menu entries. Dragging a tab across a long strip is a
   * gesture that gets harder the more tabs there are, so the ends are also reachable in one
   * click. Each row is offered only when the tab is not already there: a row that would do
   * nothing reads as broken.
   *
   * Both are shared by the file menu and the one a comparison or the Settings tab opens —
   * where a tab sits is not a fact about its path.
   */
  const moveMenuItems = (tabId: number) => {
    const index = tabs.tabs.findIndex((tab) => tab.id === tabId)
    if (index < 0) return null
    return (
      <>
        {index > 0 && (
          <div
            className="ctx-item"
            onClick={() => {
              setTabMenu(null)
              tabs.moveTab(tabId, 0)
            }}
          >
            <span className="ctx-icon">⇤</span>
            {t('tab.moveFirst')}
          </div>
        )}
        {index < tabs.tabs.length - 1 && (
          <div
            className="ctx-item"
            onClick={() => {
              setTabMenu(null)
              // The gap after the last tab, counted with this one still in place — the same
              // index a drop at the far right of the strip would report.
              tabs.moveTab(tabId, tabs.tabs.length)
            }}
          >
            <span className="ctx-icon">⇥</span>
            {t('tab.moveLast')}
          </div>
        )}
      </>
    )
  }

  /**
   * The close entries both tab menus share. "Others", "left" and "right" are only offered when
   * something actually sits there, so the menu never shows an action that would do nothing.
   */
  const closeMenuItems = (tabId: number) => {
    const index = tabs.tabs.findIndex((tab) => tab.id === tabId)
    return (
      <>
        <div className="ws-sep" />
        <div
          className="ctx-item"
          onClick={() => {
            setTabMenu(null)
            requestClose(tabId)
          }}
        >
          <span className="ctx-icon">
            <IconClose size={14} />
          </span>
          {t('tab.close')}
        </div>
        {tabs.tabs.length > 1 && (
          <div
            className="ctx-item"
            onClick={() => {
              setTabMenu(null)
              requestCloseMany('others', tabId)
            }}
          >
            <span className="ctx-icon">
              <IconClose size={14} />
            </span>
            {t('tab.closeOthers')}
          </div>
        )}
        <div
          className="ctx-item"
          onClick={() => {
            setTabMenu(null)
            requestCloseMany('all', tabId)
          }}
        >
          <span className="ctx-icon">
            <IconClose size={14} />
          </span>
          {t('tab.closeAll')}
        </div>
        {index > 0 && (
          <div
            className="ctx-item"
            onClick={() => {
              setTabMenu(null)
              requestCloseMany('left', tabId)
            }}
          >
            <span className="ctx-icon">←</span>
            {t('tab.closeLeft')}
          </div>
        )}
        {index >= 0 && index < tabs.tabs.length - 1 && (
          <div
            className="ctx-item"
            onClick={() => {
              setTabMenu(null)
              requestCloseMany('right', tabId)
            }}
          >
            <span className="ctx-icon">→</span>
            {t('tab.closeRight')}
          </div>
        )}
      </>
    )
  }

  /**
   * Reloading is answered for only when there is something to lose. A clean tab just takes the
   * text from disk, which is the whole point of the action; a dirty one would have its edits
   * replaced, and here the draft is no consolation — a reload is meant to throw them away, so
   * it has to be asked for rather than assumed the way a close can be.
   */
  const requestReload = useCallback(
    (id: number) => {
      const tab = tabs.tabs.find((t) => t.id === id)
      if (!tab) return
      if (!tab.dirty) {
        void tabs.reloadTab(id)
        return
      }
      setReloadAsk(id)
    },
    [tabs]
  )

  /**
   * A version asked for on purpose, waiting for the word about it. The tab is remembered, not its
   * text: the text either has to reach disk before it can be a version or has just reached it, and a
   * snapshot taken when the box opened would be a second copy of something `saveTab` reads itself.
   */
  const [versionNote, setVersionNote] = useState<{
    tabId: number
    path: string
    intent: 'save' | 'create'
  } | null>(null)

  /**
   * A save asked for by hand — `Ctrl+S`, or the mark on a tab.
   *
   * With *Ask for a note when I save* on, the word about the version is asked before the write, not
   * after it: a note lives inside the record it describes, so asking later would leave a row without
   * one and a second row to explain the same text. Everything that cannot hold a version is saved
   * without the question, and so is a tab with nothing to write — `Ctrl+S` on a saved file is a
   * reflex, not a request to be interviewed.
   */
  const handSave = useCallback(
    (id?: number) => {
      const target = id ?? tabs.activeId
      const tab =
        target === null ? undefined : tabs.tabs.find((t) => t.id === target)
      if (
        !settings.askNoteOnSave ||
        target === null ||
        !tab ||
        tab.isSettings ||
        tab.compare ||
        tab.merge ||
        tab.commit ||
        tab.isBinary ||
        tab.unopenable ||
        tab.encrypted ||
        isLockedBlank(tab) ||
        !tab.dirty ||
        isUntitled(tab.path)
      ) {
        if (target !== null) void tabs.saveTab(target)
        return
      }
      setVersionNote({ tabId: target, path: tab.path, intent: 'save' })
    },
    [settings.askNoteOnSave, tabs.activeId, tabs.saveTab, tabs.tabs]
  )

  const { openUntitled, openSettings } = tabs

  /** Open Settings on one category, asked for by a link outside the page. */
  const requestSettings = useCallback(
    (category: SettingsCategory) => {
      setSettingsFocus((previous) => ({
        category,
        seq: (previous?.seq ?? 0) + 1
      }))
      openSettings()
    },
    [openSettings]
  )
  const clearSettingsFocus = useCallback(() => setSettingsFocus(null), [])

  /**
   * The latest answer to "does a dialog own the window", read by the shortcut handler below.
   * A ref rather than a dependency so that answering a prompt does not tear the listener down
   * and put it back: what it has to read is filled in on every render, before effects run.
   */
  const modalOpenRef = useRef(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const key = e.key.toLowerCase()
      // A dialog is up: the window behind it is not the thing with the keyboard, and Ctrl+S/W
      // while someone is answering a question is the reflex that writes over the wrong file.
      // Esc is untouched, and the browser's own Save/Open/Close is kept out of the window exactly
      // as before — only the editor's action is skipped.
      if (modalOpenRef.current) {
        if (
          key === 's' ||
          key === 'o' ||
          key === 'n' ||
          key === 'b' ||
          key === 'w'
        ) {
          e.preventDefault()
        }
        return
      }
      if (key === 's') {
        e.preventDefault()
        handSave()
      } else if (key === 'o') {
        e.preventDefault()
        void openFiles()
      } else if (key === 'n') {
        e.preventDefault()
        void openUntitled()
      } else if (key === 'b') {
        e.preventDefault()
        toggleSidebar()
      } else if (key === 'g' && e.shiftKey) {
        // The full-width page, beside Ctrl+B for the sidebar and Ctrl+S for the file.
        e.preventDefault()
        void tabs.openGitPage()
      } else if (key === 'w') {
        e.preventDefault()
        if (tabs.activeId !== null) requestClose(tabs.activeId)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    openFiles,
    openUntitled,
    requestClose,
    handSave,
    tabs.activeId,
    toggleSidebar,
    tabs.openGitPage
  ])

  const showSettings = tabs.activeTab?.isSettings === true
  const showGitPage = tabs.activeTab?.gitPage === true
  /**
   * The file whose history the Git page is showing, if the page's repository is the selected one.
   * The tab keeps the filter so leaving for a file and coming back restores the same view.
   */
  const gitPageFilter =
    tabs.activeTab?.gitPageFilter &&
    selectedRepo &&
    pathKey(tabs.activeTab.gitPageFilter.root) === pathKey(selectedRepo)
      ? tabs.activeTab.gitPageFilter.path
      : null
  const gitPageFilterRoot =
    tabs.tabs.find((tab) => tab.gitPage)?.gitPageFilter?.root ?? null
  // Switching the selected repository leaves a file filter from the old one behind; drop it so
  // the page does not resurrect it when the user switches back.
  useEffect(() => {
    if (!gitPageFilterRoot || !selectedRepo) return
    if (pathKey(gitPageFilterRoot) !== pathKey(selectedRepo)) {
      tabs.setGitPageFilter(null)
    }
  }, [gitPageFilterRoot, selectedRepo, tabs.setGitPageFilter])
  const showGallery = tabs.activeTab?.gallery !== undefined
  /**
   * Where the gallery's pictures come from. Memoized on the tab so the gallery's listing
   * effect does not re-read the folder on every render of this component.
   */
  const gallerySource: GallerySource = useMemo(() => {
    const gallery = tabs.activeTab?.gallery
    if (gallery?.archive !== undefined) {
      return { kind: 'archive', archive: gallery.archive, inner: gallery.dir }
    }
    return { kind: 'dir', dir: gallery?.dir ?? '' }
  }, [tabs.activeTab?.gallery])
  const sidebarShown = sidebarVisible && !showSettings
  const editorTab = tabs.editorTab
  /** The line ending the tab on screen would be saved with; "" for one that has none to speak of. */
  const shownEol = eolShownFor(tabs.activeTab, settings.lineEnding)
  // Per-file overrides win over the global defaults, one field at a time.
  const fileSettingsTab =
    fileSettingsPath === null
      ? null
      : (tabs.tabs.find((t) => t.path === fileSettingsPath) ?? null)
  const renderWhitespaceMode = whitespaceMode(
    editorTab?.fileSettings.renderWhitespace ?? settings.renderWhitespace
  )
  // The menu acts on the right-clicked tab, which is not necessarily the active one.
  const menuTab = tabs.tabs.find((t) => t.path === menuTabPath) ?? null
  /** The tab the unsaved-changes prompt is about; gone if it was closed from elsewhere. */
  const closeAskTab =
    closeAsk.length === 0
      ? null
      : (tabs.tabs.find((t) => t.id === closeAsk[0]) ?? null)
  /** What the comparison picker shows as its left side: the tab's name, or the file's. */
  const compareLeftName =
    compareFrom === null
      ? ''
      : compareFrom.kind === 'disk'
        ? basename(compareFrom.path)
        : (tabs.tabs.find((tab) => tab.id === compareFrom.tabId)?.name ??
          basename(compareFrom.path))
  /** The tab the reload prompt is about; gone if it was closed while the prompt was up. */
  const reloadAskTab =
    reloadAsk === null
      ? null
      : (tabs.tabs.find((t) => t.id === reloadAsk) ?? null)
  /**
   * The conflict prompt at the front of the queue, and the tab it is about. A closed tab drops
   * its own prompt, so a missing tab here means the answer got in before the render.
   */
  const staleAsk = tabs.stale[0] ?? null
  const staleTab = staleAsk
    ? (tabs.tabs.find((t) => t.id === staleAsk.tabId) ?? null)
    : null
  /** The comparison popup, and the tab it is comparing. It opens over the prompt, not instead of it. */
  const conflictView = tabs.conflict
  const conflictTab = conflictView
    ? (tabs.tabs.find((t) => t.id === conflictView.tabId) ?? null)
    : null
  /**
   * The "file is gone" prompt at the front of the queue, and the tab whose text is at stake.
   * A tab closed from elsewhere drops its own prompt, so a missing tab means the answer got
   * in before this render.
   */
  const goneAsk = tabs.gone[0] ?? null
  const goneTab = goneAsk
    ? (tabs.tabs.find((t) => t.id === goneAsk.tabId) ?? null)
    : null
  /**
   * The encrypted file at the front of the password queue. Keyed by path where it is rendered,
   * so answering one and moving to the next starts the dialog with an empty field rather than
   * showing the password that was just typed for a different file.
   */
  const passwordAsk = tabs.passwordAsk[0] ?? null
  /** A save refused for lack of permission, waiting for "reopen as administrator" or cancel. */
  const permissionAsk = tabs.permissionAsk
  /**
   * Restart elevated and reopen the file: everything pending is written first so the elevated
   * window restores the same session and drafts, then this window closes to make room for it.
   * A refused UAC prompt leaves this window open and says why.
   */
  const reopenAsAdmin = useCallback(async () => {
    if (!permissionAsk) return
    // Take the live buffer into the group first: an untitled scratch has no draft, so this
    // snapshot is the only copy the elevated window will restore.
    commitLive()
    try {
      await flushEverything()
    } catch {
      // A state file that will not write is still no reason to refuse the restart.
    }
    try {
      await api.reopenAsAdmin(permissionAsk.path)
    } catch (e) {
      toast(errorMessage(e), 'error')
      tabs.dismissPermission(permissionAsk.tabId)
      return
    }
    // The state is already flushed above; make way for the elevated window without the close
    // handler repeating that work.
    closeApproved.current = true
    await getCurrentWindow().destroy()
  }, [commitLive, flushEverything, permissionAsk, tabs, toast])
  /**
   * The encrypted file the editor is sitting on with no text to show. It gets a lock over the
   * pane rather than an empty document: an empty buffer reads as "this file has nothing in
   * it", which is a claim about a file this window has not been let into.
   */
  const lockedTab =
    tabs.fileTab && isLockedBlank(tabs.fileTab) ? tabs.fileTab : null
  /** Only a real file tab has a path for the path actions (reveal, copy, per-file settings). */
  const menuTabIsFile = !!menuTab && isFileTab(menuTab)
  /**
   * A tab whose content is drawn rather than held as text. A picture and an Office document
   * have no buffer to compare, version or encrypt, so those actions are left out of the menu
   * instead of being offered dead.
   */
  const menuTabIsDrawn =
    !!menuTabPath && (isBitmapImage(menuTabPath) || isOfficeDoc(menuTabPath))
  /**
   * The rules the two versioning menu items have to describe, read when the menu opens. Asked
   * rather than remembered because the answer depends on two stores the user may have just
   * changed from Settings.
   */
  useEffect(() => {
    const path =
      tabMenu && menuTabIsFile && menuTabPath && !isUntitled(menuTabPath)
        ? menuTabPath
        : ''
    if (!path) {
      setMenuVersions(null)
      return
    }
    let alive = true
    versions
      .stateOf(path)
      .then((state) => {
        if (alive) setMenuVersions(state)
      })
      .catch(() => {
        if (alive) setMenuVersions(null)
      })
    return () => {
      alive = false
    }
  }, [menuTabIsFile, menuTabPath, tabMenu, versions.stateOf])

  /**
   * The active file's timeline. Re-read when it becomes the file on screen, when it is saved
   * again — `original` only changes once text has gone to disk — and when the view is opened.
   */
  const [activeVersions, setActiveVersions] = useState<VersionEntry[]>([])
  const activeVersionPath =
    editorTab && isFileTab(editorTab) && !isUntitled(editorTab.path)
      ? editorTab.path
      : null
  /** A number that moves on every successful save, which is when the store has new rows. */
  const savedRev = editorTab?.original
  useEffect(() => {
    if (!activeVersionPath) {
      setActiveVersions([])
      return
    }
    let alive = true
    versions
      .versionsOf(activeVersionPath)
      .then((list) => {
        if (alive) setActiveVersions(list)
      })
      .catch(() => {
        if (alive) setActiveVersions([])
      })
    return () => {
      alive = false
    }
  }, [activeVersionPath, savedRev, sidebarView, versions.versionsOf])

  useEffect(() => {
    // Opening the view and finishing a save are the two moments the list can be out of date.
    // Nothing here depends on the render it belongs to: a whole hook object as a dependency
    // re-fires these effects on every render, and the state they set renders again — an idle
    // window calling the backend as fast as it can.
    if (!booted) return
    refreshVersions()
  }, [booted, savedRev, sidebarView, refreshVersions])

  /**
   * One comparison of this file's history, open.
   *
   * The buffer is snapshotted here rather than read by the popup, because a comparison answers a
   * question about a moment and the answer must not move while it is being read. Which two sides
   * are shown is the popup's own business from then on.
   */
  const [versionDiff, setVersionDiff] = useState<{
    path: string
    oid: string
    name: string
    language: string
    currentText: string
  } | null>(null)

  /**
   * Whether a modal is up and owns the window, so the shortcuts read below it are not commands
   * for the editor. One list, read by the shortcut handler above through `modalOpenRef`, so a
   * dialog added here is covered there by being added in this one place.
   *
   * Every overlay counts, whichever question it asks: two can be open at once (a per-file
   * setting sheet with a close confirmation over it, say), and `||` means either one blocks
   * instead of the later one replacing the earlier. The floating export panel is deliberately
   * absent — no backdrop, draggable aside, editor still usable — so it is not a modal.
   */
  const modalOpen = Boolean(
    passwordAsk ||
      permissionAsk ||
      (conflictView && conflictTab) ||
      closeAskTab ||
      reloadAskTab ||
      (staleAsk && staleTab) ||
      (!staleAsk && goneAsk && goneTab) ||
      versionNote ||
      versionDiff ||
      confirmingClear ||
      runConfirm ||
      tabs.restoreQueue.length > 0 ||
      compareFrom ||
      newGroupOpen ||
      fileSettingsTab ||
      localSettingsRoot ||
      (cloneOpen && rootDir)
  )
  modalOpenRef.current = modalOpen

  const openVersionDiff = useCallback(
    async (path: string, oid: string) => {
      if (!editorTab) return
      // The buffer, not the file: the question a version answers is "what have I changed since
      // this", and the text on screen is the answer's other half.
      const current = tabs.tabText(editorTab.id)
      if (current === null) {
        toast(t('ver.noBuffer'))
        return
      }
      setVersionDiff({
        path,
        oid,
        name: editorTab.name,
        language: editorTab.language,
        currentText: current
      })
    },
    [editorTab, tabs, toast]
  )

  /**
   * Put the version back into the editor and close the comparison. Read from the store rather than
   * from whatever the popup was showing, because the text on screen there is a snapshot of a moment
   * ago and the history is the thing being trusted.
   */
  const restoreFromDiff = useCallback(
    async (oid: string) => {
      if (!versionDiff) return
      const { path } = versionDiff
      setVersionDiff(null)
      try {
        await tabs.restoreVersion(path, await versions.contentOf(path, oid))
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [tabs, toast, versionDiff, versions]
  )

  const restoreFromList = useCallback(
    async (path: string, oid: string) => {
      try {
        await tabs.restoreVersion(path, await versions.contentOf(path, oid))
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [tabs, toast, versions]
  )

  /** Why a diff cannot be shown as text, or null when it can. */
  const diffBlocked = (diff: {
    binary: boolean
    tooLarge: boolean
    submodule: boolean
    encrypted: boolean
  }): string | null => {
    if (diff.binary) return 'git.diffBinary'
    if (diff.tooLarge) return 'git.diffTooLarge'
    if (diff.submodule) return 'git.diffSubmodule'
    if (diff.encrypted) return 'git.diffEncrypted'
    return null
  }

  const openGitDiff = useCallback(
    async (
      file: GitStatusEntry,
      scope: 'workdir' | 'index',
      repoRoot: string | null
    ) => {
      // The panel's selected repository, not the group folder: a repository in a subdirectory
      // is a different repository, and discovering from the folder above it finds the wrong one.
      if (!repoRoot) return
      try {
        const diff = await api.gitDiff(repoRoot, file.abs, scope, file.oldPath)
        const blocked = diffBlocked(diff)
        if (blocked) {
          toast(t(blocked))
          return
        }
        const name = basename(file.abs)
        const language = langOf(file.abs, diff.right.text || diff.left.text)
        const [leftLabel, rightLabel] =
          scope === 'index'
            ? [t('git.sideHead'), t('git.sideIndex')]
            : [t('git.sideIndex'), t('git.sideWorktree')]
        await tabs.openSnapshotCompare(
          {
            path: diff.left.path,
            name: `${name} · ${leftLabel}`,
            content: diff.left.text,
            language,
            kind: 'git',
            oid: `${scope}:l:${diff.left.oid ?? 'missing'}`
          },
          {
            path: diff.right.path,
            name: `${name} · ${rightLabel}`,
            content: diff.right.text,
            language,
            kind: 'git',
            oid: `${scope}:r:${diff.right.oid ?? 'worktree'}`
          }
        )
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [tabs, toast]
  )

  const openGitMerge = useCallback(
    async (file: GitStatusEntry) => {
      if (!selectedRepo) return
      try {
        const sides = await git.conflictSides(file.abs)
        if (!sides) return
        if (sides.binary) {
          toast(t('merge.binary'))
          return
        }
        if (sides.tooLarge) {
          toast(t('merge.tooLarge'))
          return
        }
        // The regions the two sides changed differently are still marked; the ones they did
        // not disagree about are already applied, so the view opens on the real questions.
        const mergedText =
          sides.autoMerged ?? sides.merged ?? sides.ours ?? sides.theirs ?? ''
        const parsed = parseConflicts(mergedText)
        if (!parsed.ok) {
          toast(
            t(
              parsed.problem === 'diff3'
                ? 'merge.diff3'
                : parsed.problem === 'unterminated'
                  ? 'merge.unterminated'
                  : 'merge.unordered'
            )
          )
          return
        }
        await tabs.openMerge({
          root: selectedRepo,
          path: file.abs,
          base: sides.base,
          ours: sides.ours,
          theirs: sides.theirs,
          merged: mergedText,
          originalMerged: mergedText,
          binary: sides.binary,
          encoding: sides.encoding,
          bom: sides.bom,
          eol: sides.eol,
          tooLarge: sides.tooLarge,
          autosolved: sides.autosolved
        })
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [git, selectedRepo, tabs, toast]
  )

  /**
   * Compare one Explorer row against its repository state, the same comparison a click on the
   * row in the Source Control panel opens. A path that changed in the working tree is compared
   * index → working tree; one that only reached the index is compared HEAD → index. A conflicted
   * row opens the merge editor instead, its own comparison being the three sides rather than two.
   */
  const openExplorerGitDiff = useCallback(
    async (path: string) => {
      const hit = gitFileIndex.get(pathKey(path))
      if (!hit) return
      if (hit.file.kind === 'conflicted') {
        await openGitMerge(hit.file)
        return
      }
      await openGitDiff(
        hit.file,
        hit.file.workdir !== null ? 'workdir' : 'index',
        hit.root
      )
    },
    [gitFileIndex, openGitDiff, openGitMerge]
  )

  const openGitCommitDiff = useCallback(
    async (
      commit: GitLogEntry,
      file: GitCommitFile,
      repoRoot: string | null
    ) => {
      // Same repository as the one whose log listed this commit, not the folder above it.
      if (!repoRoot) return
      try {
        const diff = await api.gitDiff(
          repoRoot,
          file.abs,
          'commit',
          file.oldPath,
          commit.oid
        )
        const blocked = diffBlocked(diff)
        if (blocked) {
          toast(t(blocked))
          return
        }
        const name = basename(file.abs)
        const language = langOf(file.abs, diff.right.text || diff.left.text)
        await tabs.openSnapshotCompare(
          {
            path: diff.left.path,
            name: `${name} · ${t('git.sideParent')}`,
            content: diff.left.text,
            language,
            kind: 'git',
            oid: `${commit.oid}:l:${diff.left.oid ?? 'missing'}`
          },
          {
            path: diff.right.path,
            name: `${name} · ${commit.short}`,
            content: diff.right.text,
            language,
            kind: 'git',
            oid: `${commit.oid}:r:${diff.right.oid ?? 'missing'}`
          }
        )
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [tabs, toast]
  )

  /**
   * Read one file as one commit holds it, on its own.
   *
   * The diff puts a commit's copy beside its parent's; this shows the copy alone, which is what
   * a reader wants when the file has since been rewritten or deleted. The buffer it opens is
   * read-only: the version is a moment in the repository, and nothing there writes back.
   */
  const openGitFileAt = useCallback(
    async (
      commit: GitLogEntry,
      file: GitCommitFile,
      repoRoot: string | null
    ) => {
      if (!repoRoot) return
      try {
        const at = await api.gitFileAt(repoRoot, file.abs, commit.oid)
        if (at.missing) {
          toast(t('git.fileGoneInCommit'))
          return
        }
        const blocked = diffBlocked(at)
        if (blocked) {
          toast(t(blocked))
          return
        }
        await tabs.openSnapshotView(
          `${basename(file.abs)} · ${commit.short}`,
          langOf(file.abs, at.text),
          at.text,
          `${commit.oid}:${file.path}`,
          { readOnly: true }
        )
      } catch (e) {
        toast(errorMessage(e), 'error')
      }
    },
    [tabs, toast]
  )
  /**
   * The rows of the settings flyout: each per-file field, and what it resolves to right now —
   * the file's own value where it has one, the global default otherwise. Only a file on disk
   * has an entry to keep the overrides in, so a scratch buffer gets no such rows.
   */
  const fileSettingRows = (() => {
    if (!menuTab || isUntitled(menuTab.path)) return []
    const own = menuTab.fileSettings
    const onOff = (value: boolean) =>
      t(value ? 'fileSettingsMenu.on' : 'fileSettingsMenu.off')
    const encodingName = (value: string) => {
      const pair = settingsEncodings?.find(([option]) => option === value)
      return pair ? t(`settings.enc.${pair[1]}`) : value
    }
    const values: Record<(typeof FILE_SETTING_ROWS)[number]['key'], string> = {
      renderWhitespace: t(
        `settings.whitespace.${own.renderWhitespace ?? settings.renderWhitespace}`
      ),
      wordWrap: onOff(own.wordWrap ?? settings.wordWrap),
      stickyScroll: onOff(own.stickyScroll ?? settings.stickyScroll),
      tabSize: String(own.tabSize ?? settings.tabSize),
      insertSpaces: onOff(own.insertSpaces ?? settings.insertSpaces),
      detectIndentation: onOff(
        own.detectIndentation ?? settings.detectIndentation
      ),
      minimap: onOff(own.minimap ?? settings.minimap),
      aiCompletion: onOff(own.aiCompletion === true),
      // Without an override the file is read in whatever its bytes turned out to be, which is
      // the honest answer here: the global "auto" says nothing about this one document.
      encoding: encodingName(own.encoding ?? menuTab.encoding),
      lineEnding: eolLabel(lineEndingFor(menuTab, settings.lineEnding)),
      versioning: t(
        (own.versioning ?? (settings.versioningEnabled ? 'on' : 'off')) === 'on'
          ? 'ver.on'
          : 'ver.off'
      )
    }
    return FILE_SETTING_ROWS.filter(
      (row) => row.key !== 'aiCompletion' || settings.aiEnabled
    ).map((row) => ({ ...row, value: values[row.key] }))
  })()

  /**
   * The entries one setting's pick list offers. The first is "take the default" — worded
   * differently where leaving the field alone means something other than following a setting,
   * which is the line ending: it keeps whatever the file was read with.
   */
  const fileSettingChoices = (
    key: keyof FileSettings
  ): { value: string | number | boolean | null; label: string }[] => {
    const follow = { value: null, label: t('fileSettingsMenu.follow') }
    switch (key) {
      case 'renderWhitespace':
        return [
          follow,
          ...WHITESPACE_MODES.map((mode) => ({
            value: mode,
            label: t(`settings.whitespace.${mode}`)
          }))
        ]
      case 'wordWrap':
      case 'stickyScroll':
      case 'insertSpaces':
      case 'detectIndentation':
      case 'minimap':
        return [
          follow,
          { value: true, label: t('fileSettingsMenu.on') },
          { value: false, label: t('fileSettingsMenu.off') }
        ]
      case 'aiCompletion':
        // Off is the default, so choosing it drops the file's yes instead of storing a no.
        return [
          { value: true, label: t('fileSettingsMenu.on') },
          { value: null, label: t('fileSettingsMenu.off') }
        ]
      case 'tabSize':
        return [
          follow,
          ...[2, 4, 8].map((size) => ({ value: size, label: String(size) }))
        ]
      case 'encoding':
        return [
          follow,
          ...(settingsEncodings ?? []).map(([value, name]) => ({
            value,
            label: t(`settings.enc.${name}`)
          }))
        ]
      case 'lineEnding':
        return [
          {
            value: null,
            label: t('fileSettings.keepAsIs', {
              eol: eolLabel(
                menuTab ? lineEndingFor(menuTab, settings.lineEnding) : ''
              )
            })
          },
          ...LINE_ENDINGS.map((value) => ({
            value,
            label: t(`settings.lineEnding.${value}`)
          }))
        ]
      case 'versioning':
        return [
          follow,
          { value: 'on', label: t('ver.on') },
          { value: 'off', label: t('ver.off') }
        ]
      default:
        return [follow]
    }
  }

  /**
   * Writes one field of this file's overrides. The backend replaces the whole record, so the
   * other fields are carried over as they stand; the choice list then steps back to the list
   * so a second setting is one more click away.
   */
  const chooseFileSetting = (
    key: keyof FileSettings,
    value: string | number | boolean | null
  ) => {
    if (!menuTab) return
    void tabs.setFileSettings(menuTab.path, {
      ...menuTab.fileSettings,
      [key]: value
    } as FileSettings)
    setSettingsPick(null)
  }

  const wordWrap = editorTab?.fileSettings.wordWrap ?? settings.wordWrap
  const stickyScroll =
    editorTab?.fileSettings.stickyScroll ?? settings.stickyScroll
  const minimap = editorTab?.fileSettings.minimap ?? settings.minimap
  const tabSize = editorTab?.fileSettings.tabSize ?? settings.tabSize
  const insertSpaces =
    editorTab?.fileSettings.insertSpaces ?? settings.insertSpaces
  const detectIndentation =
    editorTab?.fileSettings.detectIndentation ?? settings.detectIndentation
  /**
   * The layout a previewable file opens in. Global rather than per file: it is the answer to
   * "what does opening one of these look like", asked once, and a per-file choice on top of
   * it is what `previewPref` remembers — written back to settings, so it survives a restart.
   */
  const previewLayout = settings.previewLayout

  /**
   * What the hex pane is showing, if anything. A file the text reader refused because its
   * bytes are binary opens there by default; any other refused file only after the reader asks
   * for it from the failure pane. The choice is keyed by tab id, so one file's answer never
   * lands on another's.
   */
  const [hexPrefs, setHexPrefs] = useState<Record<number, boolean>>({})
  const autoHex =
    !!tabs.fileTab?.unopenable &&
    tabs.fileTab.unopenable.error.split(':', 1)[0] === 'binary_content'
  /**
   * The file whose bytes are on screen. A hex tab asks for them itself; a file the text
   * reader refused as binary opens that way by default, and any other refused file only after
   * the reader asks for it from the failure pane.
   */
  const hexTab =
    tabs.activeTab?.hex === true
      ? tabs.activeTab
      : tabs.fileTab?.unopenable && (hexPrefs[tabs.fileTab.id] ?? autoHex)
        ? tabs.fileTab
        : null
  const hexOpen = !!hexTab

  /**
   * What the preview pane can draw for this file, or null when it has nothing to preview.
   * Markdown and images share the pane; only what fills it differs.
   *
   * The chosen language counts as much as the name: an unsaved buffer has no extension to
   * read, so a reader who highlights it as Markdown or HTML must get the pane the file
   * would have had if it were named `.md` or `.html`.
   */
  const previewKind: PreviewKind = editorTab
    ? editorTab.commit
      ? null
      : isMarkdown(editorTab.path) || editorTab.language === 'markdown'
        ? 'markdown'
        : isDot(editorTab.path)
          ? 'dot'
          : isHtml(editorTab.path) || editorTab.language === 'html'
            ? 'html'
            : isPreviewableImage(editorTab.path)
              ? 'image'
              : null
    : null
  /**
   * The layout a file opens in when it has no stored choice of its own.
   *
   * A picture is settled before the setting is consulted: its bytes are not text, so
   * "editor only" would put an editable-looking buffer in front of a photo and any keystroke
   * would corrupt it. Everything else that has a preview follows the setting, and a file with
   * nothing to preview is always text. `auto` keeps the per-kind behaviour this replaced —
   * markdown is read as prose, and DOT, SVG and HTML are edited as source and read as a
   * rendering of that source, so all four open side by side.
   *
   * `language` spells out the same fact for a buffer with no extension in its name, which an
   * unsaved file never has: highlighting it as Markdown or HTML gives it the same opening
   * layout as a file that carries the extension.
   */
  const defaultModeFor = useCallback(
    (path: string, language?: string | null): PreviewMode => {
      if (isBitmapImage(path)) return 'preview'
      if (
        !isMarkdown(path) &&
        language !== 'markdown' &&
        !isDot(path) &&
        !isSvg(path) &&
        !isHtml(path) &&
        language !== 'html'
      )
        return 'text'
      if (previewLayout === 'split' || previewLayout === 'preview')
        return previewLayout
      if (previewLayout === 'text') return 'text'
      // Editing in place is a markdown-only layout: the other previewable kinds (DOT, SVG,
      // HTML, pictures) have no block model to edit, so they keep the split they had.
      if (previewLayout === 'wysiwyg')
        return isMarkdown(path) || language === 'markdown' ? 'wysiwyg' : 'split'
      return 'split'
    },
    [previewLayout]
  )
  // A photo has no text to edit, and showing its bytes decoded as text is how an image
  // gets corrupted by a stray keystroke. So for a raster image the layout is not a choice:
  // it is always the picture, and the controls that would change it are not offered.
  const lockedToPicture = !!editorTab && isBitmapImage(editorTab.path)
  // The choice is remembered per file, so a document left in "preview only" reopens that way.
  // A picture cannot opt out of the preview the way a document can: the bytes behind it are
  // not text, and "editor only" would put an editable-looking buffer in front of a photo.
  // A comparison is text and nothing else: it already has two panes of its own.
  const storedMode: PreviewMode = hexOpen
    ? 'text'
    : lockedToPicture
      ? 'preview'
      : editorTab?.compare || editorTab?.merge || editorTab?.commit
        ? 'text'
        : (editorTab && previewPref[editorTab.path]) ||
          (editorTab
            ? defaultModeFor(editorTab.path, editorTab.language)
            : 'text')
  /**
   * Editing in place is only offered for markdown, but the layout can also arrive from the
   * global setting or a file saved under an older build — a file with no block model falls
   * back to the split rather than to a pane that would draw nothing.
   */
  const previewMode: PreviewMode =
    storedMode === 'wysiwyg' && previewKind !== 'markdown' ? 'split' : storedMode
  const showEditor = previewMode !== 'preview' && previewMode !== 'wysiwyg'
  const showMerge = !!editorTab?.merge
  /** A commit owns the pane like a comparison: read-only, with the editor behind it hidden. */
  const showCommit = !!editorTab?.commit
  const showPreview =
    previewMode !== 'text' && !!editorTab && !showMerge && !showCommit
  /** A comparison owns the pane; the text editor is only hidden behind it. */
  const showDiff = !!editorTab?.compare
  /**
   * A file that could not be read as text: the editor is hidden and an UnopenablePane takes
   * the space, so the failure and its two exits are the whole story rather than a toast.
   */
  /**
   * A PDF is not text, so the backend reports it as unreadable — but it is not unreadable to
   * the reader, which draws it here instead of showing that failure.
   *
   * Only while the PDF is the pane on screen. `fileTab` is the last real file, kept mounted
   * behind a comparison so its Monaco model survives (see `editorTab`), and the reader is
   * absolutely positioned above the pane — left on, it covers a diff opened over it.
   */
  const isPdf =
    !!tabs.fileTab &&
    !tabs.fileTab.hex &&
    !showDiff &&
    !showMerge &&
    !showCommit &&
    !showGitPage &&
    /\.pdf$/i.test(tabs.fileTab.path)
  /**
   * A Word document, spreadsheet or slide deck on screen: like a PDF, it is drawn from its
   * own bytes and has no text behind it, so the editor is hidden rather than emptied.
   *
   * The Git page is one more pane it must give way to: `fileTab` is the last real file, kept
   * mounted behind another tab, and this viewer carries `z-index: 1` — left on, it painted
   * over the page, and only the page's sticky header escaped above it.
   */
  const officeView =
    tabs.fileTab &&
    !showDiff &&
    !showMerge &&
    !showCommit &&
    !showGitPage &&
    !hexOpen
      ? officeKind(tabs.fileTab.path)
      : null
  /**
   * A CSV on screen as a table. Its bytes are text, so unlike a workbook there is an editor
   * behind it; the title bar's toggle says which of the two is showing, and the table is the
   * way in because that is what the file is.
   */
  const csvPath =
    tabs.fileTab &&
    !showDiff &&
    !showMerge &&
    !showCommit &&
    !showGitPage &&
    !hexOpen &&
    isCsv(tabs.fileTab.path)
      ? tabs.fileTab.path
      : null
  /**
   * A video file on screen: like a PDF it is drawn from its own bytes rather than edited as
   * text, so the editor is hidden and the player's pane takes its place. `hexOpen` keeps the
   * hex dump reachable when the reader asked for it.
   */
  const videoPath =
    tabs.fileTab &&
    !showDiff &&
    !showMerge &&
    !showCommit &&
    !showGitPage &&
    !hexOpen &&
    isVideo(tabs.fileTab.path)
      ? tabs.fileTab.path
      : null
  /** An audio file on screen, played by its own pane the way a video is. */
  const audioPath =
    tabs.fileTab &&
    !showDiff &&
    !showMerge &&
    !showCommit &&
    !showGitPage &&
    !hexOpen &&
    isAudio(tabs.fileTab.path)
      ? tabs.fileTab.path
      : null
  /**
   * The audio tab whose player stays mounted while another tab is on screen, so opening a
   * different file or the Settings page does not stop the track that was playing. The entry
   * follows whichever audio tab is on screen, and is dropped once that tab closes.
   */
  const [pinnedAudio, setPinnedAudio] = useState<{
    id: number
    path: string
  } | null>(null)
  useEffect(() => {
    const tab = tabs.fileTab
    if (!audioPath || !tab) return
    setPinnedAudio((current) =>
      current && current.id === tab.id && current.path === audioPath
        ? current
        : { id: tab.id, path: audioPath }
    )
  }, [audioPath, tabs.fileTab])
  useEffect(() => {
    if (pinnedAudio && !tabs.tabs.some((tab) => tab.id === pinnedAudio.id))
      setPinnedAudio(null)
  }, [pinnedAudio, tabs.tabs])
  /**
   * Videos playing in a window of their own, by path. The pane keeps its tab and says where
   * the video went rather than playing it twice: two players on one file would double the
   * sound and fight over the same place in the store.
   */
  const [detached, setDetached] = useState<
    Record<number, { label: string; path: string }>
  >({})
  const detachedRef = useRef(detached)
  detachedRef.current = detached
  /** The tab whose video is playing on an Android device, while it is. */
  const [androidCast, setAndroidCast] = useState<{
    tabId: number
    path: string
  } | null>(null)
  /**
   * The phone's live cast state, kept above the tab panes so the computer's audio track can
   * follow it even while another tab is on screen (the cast panel unmounts on a tab switch).
   */
  const [castState, setCastState] = useState<AndroidCastState | null>(null)
  /**
   * The cast's progress recorder. During a cast the phone is the clock, so the per-video
   * place in the player's store is fed from its reports: saved every few seconds while it
   * plays, right away when the episode changes, when a video finishes and when the session
   * stops. A finished video then counts as watched and an unfinished one resumes where it
   * was left — the same store the desktop player reads and writes.
   */
  const castPlaceRef = useRef<{
    path: string
    position: number
    duration: number
    played: boolean
    savedAt: number
    savedKey: string
  } | null>(null)
  useEffect(() => {
    let live = true
    const flush = (
      place: NonNullable<typeof castPlaceRef.current>,
      force: boolean
    ) => {
      if (!place.path || !(place.duration > 0)) return
      const key = `${place.position}:${place.played}`
      if (
        !force &&
        (place.savedKey === key ||
          Date.now() - place.savedAt < CAST_PROGRESS_EVERY_MS)
      ) {
        return
      }
      place.savedAt = Date.now()
      place.savedKey = key
      void api
        .videoProgressSave(place.path, place.position, place.duration, place.played)
        .catch(() => {})
    }
    /** After the phone moves to another episode, resume it at its saved place, like the player. */
    const resumeNewEpisode = (target: string) => {
      void api
        .videoState()
        .then((videoStore) => {
          const progress = progressMap(videoStore).get(pathKey(target)) ?? null
          const start = resumePosition(progress, progress?.duration ?? 0)
          if (start > 0) return api.androidCastCommand('seek', start)
          return null
        })
        .catch(() => {})
    }
    const un = listen<AndroidCastState>('android-cast-state', (event) => {
      if (!live) return
      const payload = event.payload
      if (!payload?.active) {
        if (castPlaceRef.current) flush(castPlaceRef.current, true)
        castPlaceRef.current = null
        setAndroidCast(null)
        setCastState(null)
        return
      }
      const prev = castPlaceRef.current
      if (prev && prev.path && pathKey(prev.path) !== pathKey(payload.path)) {
        // The phone moved on (auto-advance, next/prev, or a pick in the pane): record where
        // the old episode stopped before the new one's clock takes over.
        flush(prev, true)
        resumeNewEpisode(payload.path)
      }
      const duration = payload.duration > 0 ? payload.duration : 0
      const played =
        payload.ended || (duration > 0 && payload.position / duration >= 0.95)
      const samePath = Boolean(prev && pathKey(prev.path) === pathKey(payload.path))
      const next = {
        path: payload.path,
        position: payload.ended && duration > 0 ? duration : payload.position,
        duration,
        played,
        savedAt: samePath && prev ? prev.savedAt : 0,
        savedKey: samePath && prev ? prev.savedKey : ''
      }
      castPlaceRef.current = next
      const finishedNow = played && !(samePath && prev?.played)
      flush(next, finishedNow)
      setCastState(payload)
    })
    const onPageHide = () => {
      if (castPlaceRef.current) flush(castPlaceRef.current, true)
    }
    window.addEventListener('pagehide', onPageHide)
    api
      .androidCastState()
      .then((next) => {
        if (live && next?.active) setCastState(next)
      })
      .catch(() => {})
    return () => {
      live = false
      window.removeEventListener('pagehide', onPageHide)
      void un.then((off) => off()).catch(() => {})
    }
  }, [])
  useCastAudio(androidCast ? castState : null)
  const startAndroidCast = useCallback(
    (
      tabId: number,
      path: string,
      playlist: { path: string; name: string }[],
      position: number
    ) => {
      api
        .androidCastStart(path, playlist, position)
        .then((next) => {
          setAndroidCast({ tabId, path })
          setCastState(next)
        })
        .catch((error) =>
          toast(errorMessage(error), 'error')
        )
    },
    [toast]
  )
  const stopAndroidCast = useCallback(() => {
    setAndroidCast(null)
    setCastState(null)
  }, [])
  // Closing the tab that was casting ends the phone session too; the phone should not keep
  // playing a file the reader has already closed.
  useEffect(() => {
    if (!androidCast) return
    if (!tabs.tabs.some((tab) => tab.id === androidCast.tabId)) {
      setAndroidCast(null)
      void api.androidCastStop().catch(() => {})
    }
  }, [androidCast, tabs.tabs])
  // The phone moves between episodes on its own (auto-advance) or through the cast pane, so
  // the tab that owns the cast follows the file actually playing: its label and the cast
  // pane's path then name the current episode instead of the one the cast started with.
  useEffect(() => {
    if (!androidCast || !castState?.active || !castState.path) return
    if (pathKey(castState.path) === pathKey(androidCast.path)) return
    setAndroidCast((current) =>
      current ? { ...current, path: castState.path } : current
    )
    tabs.retargetMedia(androidCast.tabId, castState.path)
  }, [androidCast, castState, tabs.retargetMedia])
  const detachVideo = useCallback(
    (tabId: number, path: string) => {
      const label = `video-${Date.now().toString(36)}`
      const opened = new WebviewWindow(label, {
        title: basename(path),
        width: 980,
        height: 620,
        minWidth: 480,
        minHeight: 320,
        transparent: true,
        url: `index.html?video=${encodeURIComponent(path)}`,
        focus: true
      })
      setDetached((current) => ({ ...current, [tabId]: { label, path } }))
      opened.once('tauri://error', (event) => {
        setDetached((current) => {
          const next = { ...current }
          delete next[tabId]
          return next
        })
        toast(errorMessage(String(event.payload)), 'error')
      })
    },
    [toast]
  )
  const detachedLabel =
    videoPath && tabs.fileTab
      ? detached[tabs.fileTab.id]?.label
      : undefined
  /**
   * Where a media player's "next track" goes. The playlist never opens a new tab: the tab
   * that is playing changes the file it draws in place, keeping its id, its place in the
   * strip and — while fullscreen — the fullscreen container. A second tab that already holds
   * the next file is closed rather than left as a duplicate.
   */
  const handleMediaSelect = useCallback(
    (currentId: number | null, next: string) => {
      const existing = tabs.tabs.find(
        (tab) =>
          isFileTab(tab) &&
          !tab.hex &&
          pathKey(tab.path) === pathKey(next) &&
          tab.id !== currentId
      )
      if (currentId == null) {
        void tabs.openPath(next)
        return
      }
      void tabs.retargetMedia(currentId, next)
      // The audio player's pane reads its file from this record, so a background advance
      // has to move it along with the tab.
      setPinnedAudio((current) =>
        current && current.id === currentId ? { ...current, path: next } : current
      )
      if (existing) requestClose(existing.id)
    },
    [tabs, requestClose]
  )
  const mediaSelectRef = useRef(handleMediaSelect)
  mediaSelectRef.current = handleMediaSelect
  // A detached window reports each video it switches to (and the last one on close), so the
  // tab it belongs to always names what is actually playing in that window.
  useEffect(() => {
    const apply = (label: string, nextPath: string | null, closed: boolean) => {
      const found = Object.entries(detachedRef.current).find(
        ([, item]) => item.label === label
      )
      if (closed) {
        setDetached((current) => {
          const next = { ...current }
          for (const [key, value] of Object.entries(next))
            if (value.label === label) delete next[Number(key)]
          return next
        })
      } else if (found && nextPath) {
        const tabId = Number(found[0])
        setDetached((current) =>
          current[tabId]
            ? { ...current, [tabId]: { ...current[tabId], path: nextPath } }
            : current
        )
      }
      if (found && nextPath)
        mediaSelectRef.current(Number(found[0]), nextPath)
    }
    const unClosed = listen<{ label: string; path: string | null }>(
      'video-window-closed',
      (event) =>
        apply(event.payload.label, event.payload.path, true)
    )
    const unPath = listen<{ label: string; path: string | null }>(
      'video-window-path',
      (event) =>
        apply(event.payload.label, event.payload.path, false)
    )
    return () => {
      void unClosed.then((off) => off()).catch(() => {})
      void unPath.then((off) => off()).catch(() => {})
    }
  }, [])
  const [csvAsText, setCsvAsText] = useState<Record<string, boolean>>({})
  const csvTable = csvPath && !csvAsText[csvPath] ? csvPath : null
  const showUnopenable =
    !!tabs.fileTab?.unopenable &&
    !isPdf &&
    !officeView &&
    !videoPath &&
    !audioPath &&
    !csvTable &&
    !hexOpen
  /** The PDF on screen, when there is one; the status bar's page box belongs to it alone. */
  const pdfPath = isPdf ? (tabs.fileTab?.path ?? null) : null
  const onPdfPage = useCallback(
    (page: number, total: number) => {
      if (!pdfPath) return
      // A page that has not moved is not a new fact, and returning the same object keeps a
      // scroll within one page from re-rendering the whole window.
      setPdfPlace((previous) =>
        previous &&
        previous.path === pdfPath &&
        previous.page === page &&
        previous.total === total
          ? previous
          : { path: pdfPath, page, total }
      )
    },
    [pdfPath]
  )
  const galleryStackTabId =
    tabs.activeTab?.gallery !== undefined ? tabs.activeTab.id : null
  const onGalleryStack = useCallback(
    (position: { current: number; total: number } | null) => {
      if (galleryStackTabId === null) return
      setGalleryStack((previous) => {
        if (position === null) {
          return previous && previous.tabId === galleryStackTabId
            ? null
            : previous
        }
        if (
          previous &&
          previous.tabId === galleryStackTabId &&
          previous.current === position.current &&
          previous.total === position.total
        )
          return previous
        return {
          tabId: galleryStackTabId,
          current: position.current,
          total: position.total
        }
      })
    },
    [galleryStackTabId]
  )
  const onPdfGo = useCallback(
    (page: number) => pdfRef.current?.goToPage(page),
    []
  )
  /** The status bar's page box asks the gallery for a picture by the number it shows. */
  const onGalleryGo = useCallback(
    (page: number) => galleryRef.current?.goToPage(page),
    []
  )
  /**
   * A picture that is being shown as text, and the editor is not what should be on screen.
   * Reachable by switching the layout — which used to be a silent no-op from the user's
   * point of view, since the pane simply stayed empty. The hint names the cause and offers
   * the way back, instead of leaving a file that looks broken.
   */
  const showPictureAsText =
    previewKind === 'image' &&
    previewMode === 'text' &&
    !lockedToPicture &&
    !(editorTab && hintClosed.has(editorTab.path))
  const setPreviewMode = useCallback(
    (mode: PreviewMode) => {
      const path = tabs.activeTab?.path
      if (!path) return
      // Changing the mode reopens the question the hint asked, so a closed hint comes back
      // rather than staying buried under a preference the reader did not really choose.
      setHintClosed((closed) => {
        if (!closed.has(path)) return closed
        const next = new Set(closed)
        next.delete(path)
        return next
      })
      commitPreviewModes({ ...previewPrefRef.current, [path]: mode })
    },
    [tabs.activeTab?.path, commitPreviewModes]
  )

  /**
   * Context-menu shortcut: walks the layouts this file actually has instead of a fixed
   * pair, so an SVG reaches every one of them — it is a picture, but it is also text the user
   * may well want to read and edit.
   */
  const togglePreview = useCallback(
    (path: string, language?: string | null) => {
      const prev = previewPrefRef.current
      const current = prev[path] ?? defaultModeFor(path, language)
      // From text the way back is side by side, not the global default: with the default
      // set to "editor only" (the shipped value) writing that default back here changed
      // nothing, and the switch looked dead on every file that had a preview.
      if (current === 'text') commitPreviewModes({ ...prev, [path]: 'split' })
      else if (current === 'preview')
        commitPreviewModes({ ...prev, [path]: 'split' })
      else commitPreviewModes({ ...prev, [path]: 'text' })
    },
    [commitPreviewModes, defaultModeFor]
  )

  /**
   * Run what the editor's right-click menu asked for, on the tab it was opened over. The menu
   * names actions rather than owning them: saving, versioning and encryption all live here, and
   * the editor is mounted on the last file tab even while another view is on screen.
   */
  const onEditorMenuCommand = (command: EditorMenuCommand, tabId: number) => {
    const tab = tabs.tabs.find((t) => t.id === tabId)
    if (!tab) return
    switch (command) {
      case 'save':
        handSave(tabId)
        break
      case 'reload':
        requestReload(tabId)
        break
      case 'compareSaved':
        void compareWithSaved(tabId)
        break
      case 'compare':
        void startCompare({ kind: 'buffer', tabId, path: tab.path })
        break
      case 'createVersion':
        if (!isUntitled(tab.path))
          setVersionNote({ tabId, path: tab.path, intent: 'create' })
        break
      case 'encryptSaveAs':
        void tabs.saveAsEncrypted(tabId)
        break
      case 'changePassword':
        tabs.changeEncryptedPassword(tabId)
        break
      case 'removeEncryption':
        tabs.removeEncryptionFrom(tabId)
        break
      case 'reveal':
        void revealItemInDir(tab.path).catch((e) =>
          toast(errorMessage(e), 'error')
        )
        break
      case 'copyPath':
        void copyText(tab.path).then((ok) =>
          toast(
            ok ? t('title.copied', { path: tab.path }) : t('title.copyFailed')
          )
        )
        break
      case 'showInSidebar':
        setSidebarView('explorer')
        setSidebarVisible(true)
        // A view action only: the folder belongs to the sidebar, not to the group.
        setSidebarRoot(parentOf(tab.path))
        break
      case 'toggleMinimap':
        void tabs.setFileSettings(tab.path, {
          ...tab.fileSettings,
          minimap: !(tab.fileSettings.minimap ?? settings.minimap)
        })
        break
      case 'togglePreview':
        togglePreview(tab.path, tab.language)
        break
      case 'fileSettings':
        setFileSettingsFor(tab.path)
        break
      case 'close':
        requestClose(tabId)
        break
    }
  }

  /** The preview is the driver when the user scrolls it, so mirror it into the editor. */
  const scrollEditorToRatio = useCallback((ratio: number) => {
    setScrollRatio(ratio)
    const editor = editorRef.current?.editor
    if (!editor) return
    const max = editor.getScrollHeight() - editor.getLayoutInfo().height
    if (max > 0) {
      editorEcho.current = ratio
      editor.setScrollTop(max * ratio)
    }
  }, [])

  /**
   * The editor reports its own position. A report that is the echo of a move the preview
   * asked for is dropped: the two panes must not relay one scroll back and forth.
   */
  const onEditorScrollRatio = useCallback((ratio: number) => {
    const pending = editorEcho.current
    editorEcho.current = null
    if (pending !== null && Math.abs(ratio - pending) < 0.01) return
    setScrollRatio(ratio)
  }, [])

  // A fresh document starts at the top rather than inheriting the last scroll position.
  useEffect(() => {
    setScrollRatio(0)
    // The previous comparison's totals must not linger while the next one computes.
    setDiffStats(null)
  }, [editorTab?.path])

  /**
   * Monaco measures its own box once and then trusts it, so a pane that changed width
   * without the window changing size — the preview opening beside the editor, or the editor
   * coming back from behind the picture — leaves it scrolling against stale dimensions and
   * the wheel does nothing. Re-measuring on the next frame is the fix, and it has to wait
   * for the browser to have laid the new size out.
   */
  useEffect(() => {
    const raf = requestAnimationFrame(() => editorRef.current?.editor.layout())
    return () => cancelAnimationFrame(raf)
  }, [previewMode, showDiff, editorTab?.path])

  // Preview text is read straight off the model rather than mirrored into state: `editorRef`
  // is only filled in by `onReady`, which lands after the first render, so an effect that
  // seeded it would see a null handle and never retry. Reading the model for the *current*
  // path also avoids a one-frame flash of the previous file.
  //
  // Memoized, and only while a pane that draws text is actually showing: App re-renders on
  // every keystroke, and a bare model.getValue() here would copy the whole document for each
  // one even with the preview closed. `contentRev` is what says the text may have moved;
  // `stats` cannot, because caret moves change it too.
  const needsPreviewText =
    showPreview &&
    !showSettings &&
    !showGallery &&
    !!editorTab &&
    (previewKind === 'markdown' ||
      previewKind === 'dot' ||
      previewKind === 'html' ||
      (previewKind === 'image' && isSvg(editorTab.path)))
  const previewText = useMemo(() => {
    const path = editorTab?.path
    if (!needsPreviewText || !path) return ''
    const handle = editorRef.current
    if (!handle) {
      // The editor can be unmounted (settings tab is showing). Fall back to the tab's
      // baseline content rather than rendering nothing.
      return editorTab?.original ?? ''
    }
    const model = handle.monaco.editor.getModel(
      handle.monaco.Uri.parse(modelUri(path))
    )
    return model?.getValue() ?? editorTab?.original ?? ''
  }, [needsPreviewText, editorTab?.path, editorTab?.original, contentRev])

  /**
   * Writes an edit made in the in-place pane into the buffer.
   *
   * The model stays the document: the change goes through Monaco as an ordinary edit, so the
   * dirty mark, the draft, autosave and undo all behave as if it had been typed in the editor,
   * and the in-place pane is only ever a view of that one string.
   */
  const replaceEditorRange = useCallback(
    (start: number, end: number, text: string) => {
      const handle = editorRef.current
      if (!handle) return
      const editor = handle.editor
      const model = editor.getModel()
      if (!model || model.isDisposed()) return
      const from = model.getPositionAt(start)
      const to = model.getPositionAt(end)
      editor.executeEdits('markdown-wysiwyg', [
        {
          range: new handle.monaco.Range(
            from.lineNumber,
            from.column,
            to.lineNumber,
            to.column
          ),
          text,
          forceMoveMarkers: true
        }
      ])
    },
    []
  )

  /** Opens one undo group per edited block, so undo steps a block at a time. */
  const beginWysiwygEdit = useCallback(() => {
    editorRef.current?.editor.pushUndoStop()
  }, [])

  const undoTyped = useCallback(() => {
    editorRef.current?.editor.trigger('markdown-wysiwyg', 'undo', null)
  }, [])

  const redoTyped = useCallback(() => {
    editorRef.current?.editor.trigger('markdown-wysiwyg', 'redo', null)
  }, [])

  /**
   * The CSV's live buffer, so its table shows what the editor holds rather than what was last
   * saved. The editor is mounted behind the table, which is why this reads the model.
   */
  const csvText = useMemo(() => {
    if (!csvTable) return ''
    const handle = editorRef.current
    if (!handle) return tabs.fileTab?.original ?? ''
    const model = handle.monaco.editor.getModel(
      handle.monaco.Uri.parse(modelUri(csvTable))
    )
    return model?.getValue() ?? tabs.fileTab?.original ?? ''
  }, [csvTable, tabs.fileTab?.original, contentRev])

  /**
   * A debounced copy of `previewText`. Markdown is re-parsed, an HTML frame is rebuilt and a
   * DOT drawing is sent back through Graphviz from this, and doing any of them on every
   * keystroke is what makes typing in a long document stutter. A different file is shown at
   * once: waiting to switch would look like a hang.
   */
  const [docText, setDocText] = useState('')
  const previewPath = useRef<string | undefined>(undefined)
  useEffect(() => {
    const path = editorTab?.path
    if (!needsPreviewText || !path) {
      previewPath.current = undefined
      // Emptying it on a hidden pane keeps a multi-megabyte string from sitting in state.
      setDocText('')
      return
    }
    if (previewPath.current !== path) {
      previewPath.current = path
      setDocText(previewText)
      return
    }
    const timer = window.setTimeout(() => setDocText(previewText), 300)
    return () => clearTimeout(timer)
  }, [needsPreviewText, editorTab?.path, previewText])

  /** The buffer changed: let the controller do its work and mark the preview text stale. */
  const onEditorChange = useCallback(
    (value: string) => {
      setContentRev((rev) => rev + 1)
      tabs.onEditorChange(value)
    },
    [tabs.onEditorChange]
  )

  return (
    <div
      className="app"
      data-density={settings.compactMode ? 'compact' : 'cozy'}
      data-theme={theme}
      style={backdropTones(settings.imageBackdrop)}
    >
      <TitleBar
        tabs={tabs.tabs}
        activeId={tabs.activeId}
        // The backend normalizes this value; anything else falls back here rather than
        // reaching the strip as a third, unhandled mode.
        nameEllipsis={
          settings.explorerNameEllipsis === 'end' ? 'end' : 'middle'
        }
        sidebarVisible={sidebarShown}
        groupSlot={
          <GroupChip
            groups={groups.store.items}
            activeId={groups.store.active}
            onSwitch={(id) => void switchGroup(id)}
            onNew={() => setNewGroupOpen(true)}
            onRename={groups.rename}
            onClear={(id) => void clearGroup(id)}
            onRemove={(id) => void removeGroup(id)}
          />
        }
        // The control describes the tab on screen, and the Settings page has no pane for it.
        // While that page shows, `editorTab` is deliberately still the last file — that model is
        // what keeps its unsaved text alive — so the buttons would offer a layout nothing takes,
        // and the choice would be filed under the Settings page's fake path.
        previewMode={
          !showSettings &&
          editorTab &&
          !editorTab.compare &&
          previewKind &&
          !lockedToPicture
            ? previewMode
            : null
        }
        onPreviewMode={setPreviewMode}
        wysiwygAvailable={previewKind === 'markdown'}
        sheetMode={
          !showSettings && csvPath ? (csvTable ? 'sheet' : 'text') : null
        }
        onSheetMode={(mode) => {
          if (!csvPath) return
          setCsvAsText((previous) => {
            const next = { ...previous }
            if (mode === 'text') next[csvPath] = true
            else delete next[csvPath]
            return next
          })
        }}
        onSelect={tabs.selectTab}
        onClose={requestClose}
        onSave={handSave}
        onReorder={tabs.moveTab}
        onTabContextMenu={(tabId, x, y) => {
          // A menu re-pointed at another tab starts at the root, with no flyout left over
          // from the previous one.
          setSettingsMenuAt(null)
          setTabMenu({ tabId, x, y, panel: 'root' })
        }}
        renamingId={renamingTab}
        onRenameTab={renameTab}
        onRenameTabEnd={() => setRenamingTab(null)}
        onToggleSidebar={toggleSidebar}
        onNewFile={openUntitled}
        onOpenFiles={openFiles}
        onOpenSettings={openSettings}
        aiEnabled={settings.aiEnabled}
        aiOpen={aiOpen}
        onToggleAi={toggleAi}
      />

      <div className="main">
        <Sidebar
          visible={sidebarShown}
          width={sidebarWidth}
          fontSize={settings.sidebarFont}
          // The stored value is normalized by the backend; anything else falls back to the
          // default here rather than reaching the tree as a third, unhandled mode.
          nameEllipsis={
            settings.explorerNameEllipsis === 'end' ? 'end' : 'middle'
          }
          // Same rule as the ellipsis: the backend already normalized the stored order, and
          // anything this build does not know falls back rather than reaching the tree.
          sort={parseExplorerSort(settings.explorerSort)}
          onSortChange={(next) => void saveSettings({ explorerSort: next })}
          onShowFolderCountsChange={(next) =>
            void saveSettings({ showFolderCounts: next })
          }
          view={sidebarView}
          rootDir={rootDir}
          expandFolders={settings.expandFolders}
          expandDepth={settings.expandDepth}
          showFolderCounts={settings.showFolderCounts}
          history={history}
          versionList={versionList}
          activeVersions={activeVersions}
          folderHistory={folderHistory}
          activePath={editorTab?.path ?? null}
          onSetView={changeView}
          onPickFolder={pickRootFolder}
          onRemoveFolder={(path) =>
            api
              .removeFolderHistory(groups.store.active, path)
              .then(setFolderHistory)
              .catch((e) => toast(errorMessage(e), 'error'))
          }
          onOpenPath={tabs.openPath}
          onCompare={(path) => void startCompare({ kind: 'disk', path })}
          onOpenSystem={askOpenInSystem}
          onOpenHex={(path) => void tabs.openHex(path)}
          onCompareVersion={(path, oid) => void openVersionDiff(path, oid)}
          onRestoreVersion={(path, oid) => void restoreFromList(path, oid)}
          onRename={(target, name) => renameEntry(target.path, name)}
          onBatchRename={renameMany}
          gitMarks={gitMarks}
          gitDirs={gitDirs}
          onGitLocalChanged={refreshGitLocal}
          onOpenLocalSettings={setLocalSettingsRoot}
          onShowHistory={showFileHistory}
          onGitDiff={(path) => void openExplorerGitDiff(path)}
          gitPanel={
            <GitPanel
              workspaceRoot={rootDir}
              repoRoot={selectedRepo}
              repoRows={repos.rows}
              repoScanning={repos.scanning}
              repoTruncated={repos.truncated}
              decorateCapped={repos.decorationsCapped}
              repoScanError={repos.scanError}
              onSelectRepo={repos.select}
              onAddRepo={() => void addGitRepository()}
              onSwitchWorkspace={() => void pickRootFolder()}
              folderHistory={folderHistory}
              onOpenFolder={(dir) => setSidebarRoot(dir)}
              onRemoveRepo={removeGitRepository}
              onRescanRepos={() => void repos.rescan()}
              onInitWorkspace={initGitWorkspace}
              onCloneRepo={() => setCloneOpen(true)}
              git={git}
              active={sidebarView === 'git' && sidebarVisible}
              dirtyPaths={dirtyPaths}
              onOpenFile={(path) => void tabs.openPath(path)}
              onDiff={(file, scope, root) =>
                void openGitDiff(file, scope, root)
              }
              onCommitFileDiff={(commit, file, root) =>
                void openGitCommitDiff(commit, file, root)
              }
              activeDiffRow={activeGitDiffRow}
              onCommitFileVersion={(commit, file, root) =>
                void openGitFileAt(commit, file, root)
              }
              onOpenCommitTab={(entry, root) => {
                if (root) void tabs.openCommitTab({ root, entry })
              }}
              onMergeConflict={(file) => void openGitMerge(file)}
              onError={toast}
              onNotice={toast}
              onOpenLocalSettings={setLocalSettingsRoot}
              onOpenPage={() => void tabs.openGitPage()}
              treeView={settings.gitTreeView}
              onTreeViewChange={(next) =>
                void saveSettings({ gitTreeView: next })
              }
              aiEnabled={settings.aiEnabled}
              // The same value the tree and the tab strip read; neither ever reaches a third
              // mode, so the panel falls back to the middle too.
              nameEllipsis={
                settings.explorerNameEllipsis === 'end' ? 'end' : 'middle'
              }
            />
          }
          notesPanel={
            <NotesPanel
              dirtyPaths={dirtyPaths}
              scratchCount={scratchNotes.length}
              onOpenPath={(path) => void tabs.openPath(path)}
              onReveal={revealNote}
              onCopyPath={copyNotePath}
              onSetFolder={showNotesFolder}
              onOpenSettings={() => requestSettings('notes')}
              onSaveScratch={saveScratchNotes}
              onMetaChanged={noteMetaChanged}
              onNoteDeleted={noteDeleted}
              onError={toast}
            />
          }
          onRemoveHistory={(path) =>
            api
              .removeHistory(path)
              .then(setHistory)
              .catch((e) => toast(errorMessage(e), 'error'))
          }
          onRemoveHistoryMany={(paths) =>
            api
              .removeHistoryMany(paths)
              .then(setHistory)
              .catch((e) => toast(errorMessage(e), 'error'))
          }
          onClearHistory={() => setConfirmingClear(true)}
          onReveal={(path) => {
            revealItemInDir(path).catch((e) => toast(errorMessage(e), 'error'))
          }}
          onSetRoot={(dir) => {
            setSidebarView('explorer')
            setSidebarVisible(true)
            setSidebarRoot(dir)
          }}
          onBrowseImages={(dir, startPath) =>
            void tabs.openGallery(dir, startPath)
          }
          onBrowseArchive={(path) => void browseArchive(path)}
          onBrowseArchiveImages={(path) => void browseArchiveImages(path)}
          onExportFromArchive={(path) => void exportFromArchive(path)}
          archive={archiveView}
          onCloseArchive={closeArchive}
          onShowArchive={(path) => {
            revealItemInDir(path).catch((e) => toast(errorMessage(e), 'error'))
          }}
          onCreate={createEntry}
          onPaste={pasteEntry}
          onMove={moveEntryTo}
          onPasteFiles={pasteFiles}
          onDropFiles={dropFiles}
          onOpenDroppedFiles={openDroppedFiles}
          onDelete={deleteEntry}
          onError={toast}
        />
        {sidebarShown && (
          <SidebarResizer
            value={sidebarWidth}
            defaultValue={DEFAULT_SETTINGS.sidebarWidth}
            onChange={setSidebarWidth}
            onCommit={commitSidebarWidth}
          />
        )}

        <div
          className={`editor-wrap${
            previewMode === 'split'
              ? ' split'
              : previewMode === 'preview' || previewMode === 'wysiwyg'
                ? ' preview-only'
                : ''
          }`}
        >
          {/* The editor stays mounted in preview-only mode and is only hidden: unmounting
              would let @monaco-editor/react dispose the model, and the live buffer —
              unsaved edits and undo stack included — exists only in that model.
              `automaticLayout` re-measures it once it becomes visible again. */}
          {tabs.fileTab && (
            <div
              className="editor-host"
              style={{
                display:
                  showSettings ||
                  showGallery ||
                  showGitPage ||
                  !showEditor ||
                  showDiff ||
                  showMerge ||
                  showCommit ||
                  showUnopenable ||
                  hexOpen ||
                  isPdf ||
                  officeView ||
                  videoPath ||
                  audioPath ||
                  csvTable
                    ? 'none'
                    : 'block'
              }}
            >
              <Editor
                tab={tabs.fileTab}
                fontSize={settings.fontSize}
                minimap={minimap}
                renderWhitespace={renderWhitespaceMode}
                wordWrap={wordWrap}
                stickyScroll={stickyScroll}
                tabSize={tabSize}
                insertSpaces={insertSpaces}
                detectIndentation={detectIndentation}
                scrollBeyondLastLine={settings.scrollBeyondLastLine}
                theme={theme}
                onChange={onEditorChange}
                onCursor={(position, offset) => {
                  setCursor({
                    line: position.lineNumber,
                    column: position.column
                  })
                  tabs.onCursorChange(offset)
                }}
                onStats={setStats}
                onScrollRatio={onEditorScrollRatio}
                onReady={(handle) => {
                  editorRef.current = handle
                  setEditorHandle(handle)
                }}
                onLanguage={(language) => {
                  // Keyed by id rather than taken from the active tab: the editor stays mounted
                  // on the last file tab while Settings or a comparison is on screen.
                  if (tabs.fileTab)
                    void tabs.setLanguage(tabs.fileTab.id, language)
                }}
                onError={toast}
                onRequestImageSave={requestImageSave}
                onAiExplain={explainSelection}
                onAiSendToChat={sendSelectionToChat}
                onAiEnhance={enhanceSelection}
                onMenuCommand={onEditorMenuCommand}
                previewOn={
                  tabs.fileTab
                    ? (previewPref[tabs.fileTab.path] ??
                        defaultModeFor(
                          tabs.fileTab.path,
                          tabs.fileTab.language
                        )) !== 'text'
                    : false
                }
              />
              {lockedTab && (
                <div
                  className="editor-locked"
                  role="button"
                  tabIndex={0}
                  onClick={() => tabs.unlockTab(lockedTab.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      tabs.unlockTab(lockedTab.id)
                    }
                  }}
                >
                  <span className="editor-locked-name">{lockedTab.name}</span>
                  <span className="editor-locked-hint">
                    {t('enc.lockedHint')}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* A file that could not be read takes the pane, like a comparison, but the editor
              behind it is hidden rather than removed. */}
          {showUnopenable && tabs.fileTab?.unopenable && (
            <UnopenablePane
              name={tabs.fileTab.name}
              path={tabs.fileTab.path}
              error={tabs.fileTab.unopenable.error}
              onNotice={toast}
              onBrowseArchive={(path) => void browseArchive(path)}
              onBrowseImages={(path) => void browseArchiveImages(path)}
              onViewHex={() => {
                const tab = tabs.fileTab
                if (tab)
                  setHexPrefs((previous) => ({ ...previous, [tab.id]: true }))
              }}
            />
          )}

          {/* Bytes on screen: the reader refused this file as text, or the user asked to see
              the bytes of one that is text. Either way the editor is hidden and the dump is
              read a range at a time, so nothing here has to fit in memory. */}
          {hexTab && !showSettings && !showGallery && !showGitPage && (
            <HexViewer
              key={`${hexTab.id}:${hexTab.path}`}
              path={hexTab.path}
              name={hexTab.name}
              onNotice={toast}
              onDetails={
                hexTab.unopenable
                  ? () =>
                      setHexPrefs((previous) => ({
                        ...previous,
                        [hexTab.id]: false
                      }))
                  : undefined
              }
              onOpenSystem={() => askOpenInSystem(hexTab.path)}
              onReveal={() => {
                revealItemInDir(hexTab.path).catch((e) =>
                  toast(errorMessage(e), 'error')
                )
              }}
            />
          )}

          {/* A PDF takes the pane the way a picture does: there is no text behind it to
              edit, and the reader is the only view that means anything. */}
          {isPdf && tabs.fileTab && !showSettings && !showGallery && (
            <PaneErrorBoundary key={tabs.fileTab.path}>
              <Suspense
                fallback={<div className="pdf-loading">{t('app.loading')}</div>}
              >
                <PdfViewer
                  key={tabs.fileTab.path}
                  ref={pdfRef}
                  path={tabs.fileTab.path}
                  paper={settings.pdfPaper}
                  onSavePaper={(value) =>
                    void saveSettings({ pdfPaper: value })
                  }
                  outlineSide={
                    settings.pdfOutlineSide === 'left' ? 'left' : 'right'
                  }
                  outlineOpenByDefault={settings.pdfOutlineOpen}
                  outlineWidth={settings.pdfOutlineWidth}
                  onSaveOutlineWidth={(width) =>
                    void saveSettings({ pdfOutlineWidth: width })
                  }
                  onPageChange={onPdfPage}
                />
              </Suspense>
            </PaneErrorBoundary>
          )}

          {/* A video takes the pane the way a PDF does: the media element is the only view of
              it that means anything, and the tab behind it holds no text to edit. */}
          {videoPath && !showSettings && !showGallery && (
            <PaneErrorBoundary>
              {androidCast ? (
                <AndroidCastPanel
                  path={androidCast.path}
                  onStop={stopAndroidCast}
                  onNotice={(message) => toast(message, 'error')}
                />
              ) : detachedLabel ? (
                <div className="video-detached">
                  <div>{t('video.detached')}</div>
                  <div className="video-detached-actions">
                    <button
                      className="btn"
                      onClick={() =>
                        void WebviewWindow.getByLabel(detachedLabel)
                          .then((opened) => opened?.setFocus())
                          .catch(() => {})
                      }
                    >
                      {t('video.detachedFocus')}
                    </button>
                    <button
                      className="btn"
                      onClick={() =>
                        void WebviewWindow.getByLabel(detachedLabel)
                          .then((opened) => opened?.close())
                          .catch(() => {})
                      }
                    >
                      {t('video.detachedReturn')}
                    </button>
                  </div>
                  <DetachedVideoControls label={detachedLabel} />
                </div>
              ) : (
                <VideoPreview
                  path={videoPath}
                  onNotice={toast}
                  onSelect={(next) =>
                    handleMediaSelect(tabs.fileTab?.id ?? null, next)
                  }
                  onDetach={() => {
                    const tab = tabs.fileTab
                    if (tab) detachVideo(tab.id, videoPath)
                  }}
                  onUsbCast={(playlist, position) => {
                    const tab = tabs.fileTab
                    if (tab)
                      startAndroidCast(
                        tab.id,
                        videoPath,
                        playlist,
                        position
                      )
                  }}
                  missingMode={
                    settings.videoMissing === 'mark' ? 'mark' : 'remove'
                  }
                  onClose={() => {
                    const tab = tabs.fileTab
                    if (tab) requestClose(tab.id)
                  }}
                />
              )}
            </PaneErrorBoundary>
          )}

          {/* An audio file takes the pane the way a video does: the track is played by its own
              pane rather than read as text. The pane stays mounted while another tab is on
              screen — just hidden — so opening a different file does not stop the sound. */}
          {pinnedAudio && (
            <div
              className="audio-bg"
              style={{
                display:
                  audioPath &&
                  tabs.fileTab?.id === pinnedAudio.id &&
                  !showSettings &&
                  !showGallery
                    ? 'block'
                    : 'none'
              }}
            >
              <PaneErrorBoundary>
                <AudioPreview
                  key={pinnedAudio.id}
                  path={pinnedAudio.path}
                  onNotice={toast}
                  onSelect={(next) =>
                    handleMediaSelect(pinnedAudio.id, next)
                  }
                  missingMode={
                    settings.videoMissing === 'mark' ? 'mark' : 'remove'
                  }
                  onClose={() => requestClose(pinnedAudio.id)}
                />
              </PaneErrorBoundary>
            </div>
          )}

          {/* A Word document, a spreadsheet or a slide deck takes the pane the same way a PDF
              does: the renderer is the only view of it that means anything. A CSV comes here
              too, but from its text rather than its bytes. */}
          {(officeView || csvTable) &&
            tabs.fileTab &&
            !showSettings &&
            !showGallery && (
              <PaneErrorBoundary key={tabs.fileTab.path}>
                <Suspense
                  fallback={
                    <div className="office-status">{t('app.loading')}</div>
                  }
                >
                  <OfficeViewer
                    key={tabs.fileTab.path}
                    path={tabs.fileTab.path}
                    kind={officeView ?? 'sheet'}
                    csvText={csvTable ? csvText : undefined}
                    paper={settings.wordPaper}
                    onSavePaper={(value) =>
                      void saveSettings({ wordPaper: value })
                    }
                    tocSide={settings.wordTocSide === 'left' ? 'left' : 'right'}
                  />
                </Suspense>
              </PaneErrorBoundary>
            )}

          {/* A comparison takes the pane but never replaces the editor above: that one
              holds the file's live buffer, and unmounting it would dispose the model. */}
          {showDiff && editorTab?.compare && (
            <div className="editor-host">
              <ComparePane
                pair={editorTab.compare}
                identity={editorTab.path}
                fontSize={settings.fontSize}
                renderWhitespace={renderWhitespaceMode}
                // Remembered per user, not per pair: the diff opens the way it was last left.
                foldDefault={settings.compareFold}
                wrapDefault={settings.compareWrap ?? wordWrap}
                splitDefault={settings.compareSplit}
                tabSize={tabSize}
                insertSpaces={insertSpaces}
                detectIndentation={detectIndentation}
                scrollBeyondLastLine={settings.scrollBeyondLastLine}
                onStats={setDiffStats}
                // The pair's two files, back under the editor: a working-tree or buffer side
                // opens (or reuses) its file tab; a snapshot side — a commit or index version
                // that no file holds — opens its text as a scratch buffer, so a file deleted
                // from the working tree can still be read whole instead of failing to open.
                onOpenSide={(side) => {
                  const target = editorTab.compare?.[side]
                  if (!target) return
                  if (target.kind === 'disk' || target.kind === 'buffer') {
                    void tabs.openPath(target.path)
                  } else {
                    void tabs.openSnapshotView(
                      target.name,
                      target.language,
                      target.content,
                      target.oid ?? target.path
                    )
                  }
                }}
                onFoldChange={(value) => saveSettings({ compareFold: value })}
                onWrapChange={(value) => saveSettings({ compareWrap: value })}
                onSplitChange={(value) => saveSettings({ compareSplit: value })}
              />
            </div>
          )}

          {showGitPage && (
            <div className="editor-host">
              <GitPage
                git={git}
                repoRoot={selectedRepo}
                repoName={
                  repos.rows.find((row) => row.root === selectedRepo)?.name ??
                  (selectedRepo ? basename(selectedRepo) : '')
                }
                pathFilter={gitPageFilter}
                onClearPathFilter={() => tabs.setGitPageFilter(null)}
                onOpenCommit={(entry) => {
                  if (selectedRepo)
                    void tabs.openCommitTab({ root: selectedRepo, entry })
                }}
                onOpenCommitFile={(entry, file) =>
                  void openGitCommitDiff(entry, file, selectedRepo)
                }
                activeDiffRow={activeGitDiffRow}
                onOpenCommitFileVersion={(entry, file) =>
                  void openGitFileAt(entry, file, selectedRepo)
                }
                onOpenLocalSettings={setLocalSettingsRoot}
                onOpenFile={(path) => void tabs.openPath(path)}
                onNotice={toast}
                onError={(message) => toast(message, 'error')}
                onOpenSourcePanel={() => {
                  setSidebarView('git')
                  setSidebarVisible(true)
                }}
              />
            </div>
          )}

          {showCommit && editorTab?.commit && (
            <div className="editor-host">
              <CommitTabView
                key={editorTab.id}
                data={editorTab.commit}
                fontSize={settings.fontSize}
                renderWhitespace={renderWhitespaceMode}
                wordWrap={wordWrap}
                splitDefault={settings.compareSplit}
                onSplitChange={(value) => saveSettings({ compareSplit: value })}
                tabSize={tabSize}
                insertSpaces={insertSpaces}
                detectIndentation={detectIndentation}
                scrollBeyondLastLine={settings.scrollBeyondLastLine}
                // A commit side is a version the working tree may no longer hold, so its
                // text opens as a scratch buffer; saving it asks for a name.
                onOpenSide={(side) =>
                  void tabs.openSnapshotView(
                    side.name,
                    side.language,
                    side.content,
                    side.oid ?? side.path
                  )
                }
              />
            </div>
          )}

          {showMerge && editorTab?.merge && (
            <div className="editor-host">
              <MergeView
                key={editorTab.id}
                data={editorTab.merge}
                theme={theme === 'light' ? 'vs' : 'vs-dark'}
                language={editorTab.language}
                fontSize={settings.fontSize}
                renderWhitespace={renderWhitespaceMode}
                wordWrap={wordWrap}
                tabSize={tabSize}
                insertSpaces={insertSpaces}
                detectIndentation={detectIndentation}
                scrollBeyondLastLine={settings.scrollBeyondLastLine}
                onDirty={(dirty) => tabs.setMergeDirty(editorTab.id, dirty)}
                onResult={(text) => tabs.setMergeResult(editorTab.id, text)}
                onApplied={() => {
                  void tabs.closeTab(editorTab.id)
                  void git.refresh()
                  void tabs.checkDisk()
                  void repos.refreshSummaries()
                }}
                onClose={() => requestClose(editorTab.id)}
                onError={toast}
              />
            </div>
          )}

          {showPreview &&
            !showSettings &&
            !showGallery &&
            editorTab &&
            previewKind === 'image' && (
              <ImagePreview
                key={`image-tab:${editorTab.id}`}
                stateKey={`image-tab:${editorTab.id}`}
                path={editorTab.path}
                text={isSvg(editorTab.path) ? docText : null}
                backdrop={settings.imageBackdrop}
                onSaveBackdrop={(value) =>
                  void saveSettings({ imageBackdrop: value })
                }
                onBrowseFolder={(path) =>
                  void tabs.openGallery(parentOf(path), path)
                }
                ocrSource={
                  isSvg(editorTab.path)
                    ? null
                    : { kind: 'path', path: editorTab.path }
                }
                ocrAuto={settings.ocrAuto}
                onNotice={toast}
              />
            )}

          {showPictureAsText && !showGallery && editorTab && (
            <div className="pane-hint">
              <span>{t('preview.hintImage')}</span>
              {/* The picture itself, not the layout's default: when the layout is text-only the
                  default for an SVG is text again, and the button would change nothing — the one
                  thing a hint's escape must never do. */}
              <button
                className="btn small"
                onClick={() => setPreviewMode('preview')}
              >
                {t('preview.hintShow')}
              </button>
              <button
                type="button"
                className="pane-hint-close"
                title={t('preview.hintDismiss')}
                aria-label={t('preview.hintDismiss')}
                onClick={() =>
                  setHintClosed((closed) => {
                    const next = new Set(closed)
                    next.add(editorTab.path)
                    return next
                  })
                }
              >
                ×
              </button>
            </div>
          )}

          {showPreview &&
            !showSettings &&
            !showGallery &&
            editorTab &&
            previewKind === 'markdown' &&
            previewMode === 'wysiwyg' && (
              <MarkdownWysiwyg
                key={editorTab.path}
                // The live buffer, not the debounced preview copy: an edit made here is written
                // back into the model, and reading a copy a beat behind would fight it.
                text={previewText}
                path={editorTab.path}
                readOnly={
                  !!editorTab.locked ||
                  !!editorTab.readonly ||
                  (!!archiveView && isUnder(editorTab.path, archiveView.dir))
                }
                mathRendering={mathRenderingOf(editorTab.path)}
                width={settings.previewWidth}
                onReplaceRange={replaceEditorRange}
                onOpenPath={(path) => void tabs.openPath(path)}
                onError={(message) => toast(message)}
                onBeginEdit={beginWysiwygEdit}
                onUndo={undoTyped}
                onRedo={redoTyped}
              />
            )}

          {showPreview &&
            !showSettings &&
            !showGallery &&
            editorTab &&
            previewKind === 'markdown' &&
            previewMode !== 'wysiwyg' && (
              <MarkdownPreview
                text={docText}
                path={editorTab.path}
                scrollRatio={scrollRatio}
                onScrollRatio={scrollEditorToRatio}
                beyondEnd={settings.scrollBeyondLastLine}
                width={settings.previewWidth}
                theme={theme}
                showToc={previewMode === 'preview'}
                tocSide={settings.tocSide === 'left' ? 'left' : 'right'}
                tocOpenByDefault={settings.tocOpen}
                tocWidth={settings.tocWidth}
                onSaveTocWidth={(width) =>
                  void saveSettings({ tocWidth: width })
                }
                onOpenPath={(path) => void tabs.openPath(path)}
                onError={(message) => toast(message)}
                mathRendering={mathRenderingOf(editorTab.path)}
                onToggleMath={() => {
                  const current =
                    mathFilesRef.current[editorTab.path] ??
                    settingsRef.current.mathRenderingDefault
                  const next = !current
                  const map = { ...mathFilesRef.current }
                  // A choice equal to the app default is recorded by absence, so changing the
                  // default later still moves files the reader never decided on.
                  if (next === settingsRef.current.mathRenderingDefault) {
                    delete map[editorTab.path]
                  } else {
                    map[editorTab.path] = next
                  }
                  commitMathFiles(map)
                }}
              />
            )}

          {showPreview &&
            !showSettings &&
            !showGallery &&
            editorTab &&
            previewKind === 'dot' && (
              // Keyed by path so a layout or tab switch starts the next drawing at fit rather
              // than carrying the previous one's zoom; edits to the same file keep it.
              <DotPreview
                key={editorTab.path}
                text={docText}
                appTheme={theme}
                palette={settings.dotTheme}
                onPalette={(value) => void saveSettings({ dotTheme: value })}
              />
            )}

          {showPreview &&
            !showSettings &&
            !showGallery &&
            editorTab &&
            previewKind === 'html' && (
              <HtmlPreview
                text={docText}
                path={editorTab.path}
                scrollRatio={scrollRatio}
                onScrollRatio={scrollEditorToRatio}
                beyondEnd={settings.scrollBeyondLastLine}
                theme={theme}
                compact={settings.compactMode}
                dark={htmlDarkOf(editorTab.path)}
                onToggleDark={() => {
                  const map = { ...htmlDarkFilesRef.current }
                  if (map[editorTab.path]) delete map[editorTab.path]
                  else map[editorTab.path] = true
                  commitHtmlDarkFiles(map)
                }}
              />
            )}

          {!editorTab && !showDiff && !showGallery && (
            <div className="editor-empty">{t('app.empty')}</div>
          )}

          {showGallery && tabs.activeTab?.gallery && (
            <ImageGallery
              key={`${tabs.activeTab.id}:${tabs.activeTab.gallery.startPath ?? ''}`}
              stateKey={`gallery:${tabs.activeTab.id}`}
              ref={galleryRef}
              source={gallerySource}
              startPath={tabs.activeTab.gallery.startPath}
              initialRecursive={tabs.activeTab.gallery.recursive}
              interval={settings.galleryInterval}
              loop={settings.galleryLoop}
              scrollSpeed={settings.galleryScrollSpeed}
              stackPositions={galleryStackPositions}
              onSaveStackPosition={saveGalleryStackPosition}
              stackWidth={settings.galleryStackWidth}
              stackLoop={settings.galleryStackLoop}
              initialMode={settings.galleryMode}
              stackLabel={settings.galleryStackLabel}
              stackLabelPlace={settings.galleryStackLabelPlace}
              backdrop={settings.imageBackdrop}
              ocrAuto={settings.ocrAuto}
              onSaveSettings={saveSettings}
              onNotice={toast}
              onStackPosition={onGalleryStack}
            />
          )}

          {showSettings && (
            <SettingsPanel
              settings={settings}
              menu={menuTarget}
              menuBusy={menuBusy}
              onSaveSettings={saveSettings}
              onSetMenu={setMenu}
              onToast={toast}
              onVersionsChanged={refreshVersions}
              onRestoreBackup={restoreBackup}
              focusCategory={settingsFocus}
              onFocusConsumed={clearSettingsFocus}
            />
          )}
        </div>

        {settings.aiEnabled && aiOpen && (
          <aside className="ai-dock" style={{ width: aiWidth }}>
            <SidebarResizer
              value={aiWidth}
              defaultValue={DEFAULT_SETTINGS.aiWidth}
              side="right"
              min={AI_DOCK_MIN_WIDTH}
              max={Number.POSITIVE_INFINITY}
              // The drag stops at the window edge, leaving only the sidebar beside the dock.
              // The sidebar's 5px handle overlaps its edge by 3px, so 2px of it sits in the
              // row; reserve that too. Settings may hide the sidebar, but the width is kept
              // for its return, so closing Settings does not push the dock off the window.
              reserve={sidebarVisible ? sidebarWidth + 2 : 0}
              onChange={setAiWidth}
              onCommit={commitAiWidth}
            />
            <AiChatPanel
              chat={ai}
              contextLabel={aiContextLabel}
              contextScope={settings.aiContextScope}
              onContextScope={(scope) =>
                void saveSettings({ aiContextScope: scope })
              }
              onInsert={insertAiText}
              onOpenSettings={() => requestSettings('ai')}
              filesEnabled={settings.aiFilesEnabled}
              onToggleFiles={() =>
                void saveSettings({ aiFilesEnabled: !settings.aiFilesEnabled })
              }
              handoff={chatHandoff}
              mathRendering={mathRenderingOf(editorTab?.path)}
            />
          </aside>
        )}
      </div>

      {settings.showStatusBar && (
        <StatusBar
          tab={tabs.activeTab}
          line={cursor.line}
          column={cursor.column}
          stats={stats}
          eol={shownEol}
          diff={diffStats}
          git={
            statusBarHead
              ? {
                  repo: statusBarRepo,
                  branch:
                    statusBarHead.branch ??
                    statusBarHead.short ??
                    t('git.unborn'),
                  ahead: statusBarHead.ahead,
                  behind: statusBarHead.behind,
                  changed: statusBarChanged
                }
              : null
          }
          onGitClick={() => changeView('git')}
          ai={
            aiCompletionToggleAvailable
              ? { on: inlineCompletionOn, busy: inlineAi.busy }
              : null
          }
          onToggleAi={toggleInlineCompletion}
          aiLength={settings.aiCompletionLength}
          onAiLength={(length) =>
            void saveSettings({ aiCompletionLength: length })
          }
          pdf={
            pdfPath && pdfPlace?.path === pdfPath
              ? { page: pdfPlace.page, total: pdfPlace.total }
              : null
          }
          onPdfGo={onPdfGo}
          gallery={
            tabs.activeTab?.gallery && galleryStack?.tabId === tabs.activeTab.id
              ? { current: galleryStack.current, total: galleryStack.total }
              : null
          }
          onGalleryGo={onGalleryGo}
        />
      )}

      {tabMenu && menuTabPath && (
        <div
          className="ctx-menu"
          ref={tabMenuRef}
          style={{ display: 'block', left: tabMenuAt.left, top: tabMenuAt.top }}
          // A row that opens a panel or a choice list removes itself from the document while
          // React commits the click. The window's dismiss listener would then be handed a
          // detached target, `contains` would say "outside", and it would close the menu the
          // click had just navigated. Keeping the click inside the menu settles that first.
          onClick={(e) => e.stopPropagation()}
        >
          {tabMenu.panel === 'root' && !menuTabIsFile ? (
            /* A comparison or the Settings panel is not a file, so every path action in
               the full menu would be meaningless on it. What still applies: swapping the
               two sides, and closing. */
            <>
              {menuTab?.compare && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    tabs.swapCompare(menuTab.id)
                    setTabMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconSwap size={14} />
                  </span>
                  {t('cmp.swap')}
                </div>
              )}
              {menuTab?.compare && (
                <div
                  className="ctx-item"
                  onClick={() => setTabMenu({ ...tabMenu, panel: 'open' })}
                >
                  <span className="ctx-icon">
                    <IconFile size={14} />
                  </span>
                  {t('cmp.openFile')}
                  <span className="ctx-sub">›</span>
                </div>
              )}
              {menuTab && moveMenuItems(menuTab.id)}
              {menuTab && closeMenuItems(menuTab.id)}
            </>
          ) : tabMenu.panel === 'root' ? (
            <>
              {/* The menu acts on the tab that was right-clicked, which is not the one Ctrl+S
                  would write, so a tab with unsaved text needs a save of its own here. A clean
                  tab has nothing to write, and the row is left out rather than offered dead. */}
              {menuTab?.dirty && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    handSave(tabMenu.tabId)
                    setTabMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconSave size={14} />
                  </span>
                  {t('tab.save')}
                </div>
              )}
              <div
                className="ctx-item"
                onClick={() => {
                  void runTabAction('reveal')
                  setTabMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconReveal size={14} />
                </span>
                {t('title.menuReveal')}
              </div>
              {/* Any file on disk can be handed to the OS's default app, not just the ones the
                  editor cannot read. An unsaved buffer has no file to hand over. */}
              {!isUntitled(menuTabPath) && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    if (menuTabPath) askOpenInSystem(menuTabPath)
                    setTabMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconExternal size={14} />
                  </span>
                  {t('tab.menuOpenSystem')}
                </div>
              )}
              {/* The bytes themselves. A tab already showing them is not offered its own view
                  a second time; an unsaved buffer has no file to read. */}
              {!isUntitled(menuTabPath) && !menuTab?.hex && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    void tabs.openHex(menuTabPath)
                    setTabMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconHex size={14} />
                  </span>
                  {t('tab.menuHex')}
                </div>
              )}
              {/* Only a markdown document has a printable rendering; the other file types
                  would need a converter of their own. */}
              {menuTabIsFile && isMarkdown(menuTabPath) && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    setTabMenu(null)
                    if (menuTab) void printMarkdownTab(menuTab)
                  }}
                >
                  <span className="ctx-icon">
                    <IconPrint size={14} />
                  </span>
                  {t('export.print')}
                </div>
              )}
              {menuTabIsFile && isMarkdown(menuTabPath) && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    setTabMenu(null)
                    if (menuTab) void exportWordTab(menuTab)
                  }}
                >
                  <span className="ctx-icon">
                    <IconExport size={14} />
                  </span>
                  {t('export.word')}
                </div>
              )}
              <div
                className="ctx-item"
                onClick={() => {
                  void runTabAction('copy')
                  setTabMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconCopy size={14} />
                </span>
                {t('title.menuCopy')}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  void runTabAction('sidebar')
                  setTabMenu(null)
                }}
              >
                <span className="ctx-icon">
                  <IconSidebar size={14} />
                </span>
                {t('title.menuSidebar')}
              </div>
              {/* These act on a file that is on disk: an unsaved buffer has no entry to
                  rename, and nothing to read the other file against. Reload is here for
                  the same reason — a scratch buffer has no disk text to take. */}
              {menuTabIsFile && !isUntitled(menuTabPath) && (
                <>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      requestReload(tabMenu.tabId)
                      setTabMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconReload size={14} />
                    </span>
                    {t('title.menuReload')}
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setRenamingTab(tabMenu.tabId)
                      setTabMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconPencil size={14} />
                    </span>
                    {t('side.menuRename')}
                  </div>
                  {/* The one comparison that needs the file on disk: the other side is this
                      tab's buffer, and the disk side is read fresh so it shows what the
                      file holds now rather than what the tab was opened with. */}
                  {!menuTabIsDrawn && (
                    <div
                      className="ctx-item"
                      onClick={() => {
                        void compareWithSaved(tabMenu.tabId)
                        setTabMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconCompare size={14} />
                      </span>
                      {t('cmp.withSaved')}
                    </div>
                  )}
                </>
              )}
              {/* A comparison can start from any text buffer: the left side is what the tab
                  holds, saved or not. A picture has no text to compare, so it is left out. */}
              {menuTabIsFile && !menuTabIsDrawn && (
                <div
                  className="ctx-item"
                  onClick={() => {
                    void startCompare({
                      kind: 'buffer',
                      tabId: tabMenu.tabId,
                      path: menuTabPath
                    })
                    setTabMenu(null)
                  }}
                >
                  <span className="ctx-icon">
                    <IconCompare size={14} />
                  </span>
                  {t('cmp.menu')}
                </div>
              )}
              {/* Versioning is offered for the same files the encryption items cover: a picture
                  has no text to keep a history of, and a tab that was never decrypted holds the
                  empty stand-in for a document nobody has read — recording that as a version
                  would write a blank row over the real history. An encrypted file is left out even
                  once unlocked: a version is that text in the clear, in the app's own folder, next
                  to a document the user chose to encrypt. */}
              {menuTabIsFile &&
                !isUntitled(menuTabPath) &&
                !menuTabIsDrawn &&
                !isLockedBlank(menuTab) &&
                !menuTab?.encrypted && (
                  <>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        setVersionNote({
                          tabId: tabMenu.tabId,
                          path: menuTabPath,
                          intent: 'create'
                        })
                        setTabMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconVersions size={14} />
                      </span>
                      {t('ver.create')}
                    </div>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        void versions
                          .setOverride(
                            menuTabPath,
                            menuVersions?.tracking ? 'off' : 'on'
                          )
                          .then((state) => {
                            setMenuVersions(state)
                            refreshVersions()
                            toast(
                              t(
                                state.tracking
                                  ? 'ver.trackingOn'
                                  : 'ver.trackingOff'
                              )
                            )
                          })
                          .catch((e) => toast(errorMessage(e), 'error'))
                        setTabMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        {menuVersions?.tracking ? (
                          <IconStop size={14} />
                        ) : (
                          <IconRecord size={14} />
                        )}
                      </span>
                      {t(menuVersions?.tracking ? 'ver.disable' : 'ver.enable')}
                    </div>
                  </>
                )}
              {/* Encryption sits with the file actions rather than the view toggles: each of
                  these rewrites the file on disk. A tab that was never decrypted is left out —
                  its buffer is the empty stand-in for a document nobody has read, so writing
                  that back over the real one is the exact damage the lock exists to prevent.
                  Unlocking it first costs one password the user is going to type anyway. */}
              {menuTabIsFile &&
                !menuTabIsDrawn &&
                !isLockedBlank(menuTab) &&
                (menuTab?.encrypted ? (
                  <>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        tabs.changeEncryptedPassword(tabMenu.tabId)
                        setTabMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconLock size={14} />
                      </span>
                      {t('enc.menuChange')}
                    </div>
                    <div
                      className="ctx-item"
                      onClick={() => {
                        tabs.removeEncryptionFrom(tabMenu.tabId)
                        setTabMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconLock size={14} locked={false} />
                      </span>
                      {t('enc.menuRemove')}
                    </div>
                  </>
                ) : (
                  <div
                    className="ctx-item"
                    onClick={() => {
                      void tabs.saveAsEncrypted(tabMenu.tabId)
                      setTabMenu(null)
                    }}
                  >
                    <span className="ctx-icon">
                      <IconLock size={14} />
                    </span>
                    {t('enc.menuSaveAs')}
                  </div>
                ))}
              {/* Everything the file-settings dialog holds opens beside the row, one level
                  down and out of the way of the actions that change the file itself.
                  Hovering is enough: a flyout is a side trip, not a place the menu
                  navigates to, so those actions stay where the eye left them. */}
              <div
                className="ctx-subwrap"
                onMouseLeave={() => setSettingsMenuAt(null)}
              >
                <div
                  className="ctx-item"
                  onMouseEnter={(e) => openSettingsMenu(e.currentTarget)}
                  onClick={(e) => openSettingsMenu(e.currentTarget)}
                >
                  <span className="ctx-icon">
                    <IconSettings size={14} />
                  </span>
                  {t('title.menuFileSettingsGroup')}
                  <span className="ctx-sub">›</span>
                </div>
                {settingsMenuAt && (
                  <div
                    className="ctx-menu ctx-flyout"
                    ref={settingsMenuRef}
                    style={{
                      left: settingsMenuAt.left,
                      top: settingsMenuAt.top
                    }}
                  >
                    {settingsPick === null ? (
                      <>
                        {/* Preview is a layout rather than an override kept per file, so it
                            stays a plain switch at the top of the list. A raster image has no
                            text pane to toggle to, so it is not offered there. */}
                        {!menuTabIsDrawn && (
                          <div
                            className="ctx-item"
                            onClick={() => {
                              if (menuTabPath)
                                togglePreview(menuTabPath, menuTab?.language)
                              setTabMenu(null)
                            }}
                          >
                            <span className="ctx-icon">
                              <IconModePreview size={14} />
                            </span>
                            {t('title.menuPreview')}
                            <span className="ctx-check">
                              {menuTabPath &&
                              (previewPref[menuTabPath] ??
                                defaultModeFor(
                                  menuTabPath,
                                  menuTab?.language
                                )) !== 'text'
                                ? '✓'
                                : ''}
                            </span>
                          </div>
                        )}
                        {fileSettingRows.length > 0 && (
                          <>
                            <div className="ws-sep" />
                            {fileSettingRows.map(
                              ({ key, label, value, icon: Icon }) => (
                                <div
                                  key={key}
                                  className="ctx-item"
                                  onClick={(e) =>
                                    openSettingsPick(key, e.currentTarget)
                                  }
                                >
                                  <span className="ctx-icon">
                                    <Icon size={14} />
                                  </span>
                                  {t(label)}
                                  <span className="ctx-value">{value}</span>
                                  <span className="ctx-sub">›</span>
                                </div>
                              )
                            )}
                          </>
                        )}
                        <div className="ws-sep" />
                        <div
                          className="ctx-item"
                          onClick={() => {
                            setTabMenu(null)
                            setFileSettingsFor(menuTabPath)
                          }}
                        >
                          <span className="ctx-icon">
                            <IconSettings size={14} />
                          </span>
                          {t('title.menuFileSettings')}
                        </div>
                      </>
                    ) : (
                      /* One setting's choices, in place of the list it came from. */
                      <>
                        <div
                          className="ctx-item"
                          onClick={() => {
                            // Back to where the list opened, rather than to the height of the
                            // row that was picked.
                            if (settingsMenuHome.current)
                              setSettingsMenuAt(settingsMenuHome.current)
                            setSettingsPick(null)
                          }}
                        >
                          <span className="ctx-icon">←</span>
                          {t('grp.back')}
                        </div>
                        <div className="ws-sep" />
                        {fileSettingChoices(settingsPick).map((choice) => (
                          <div
                            key={String(choice.value)}
                            className="ctx-item"
                            onClick={() =>
                              chooseFileSetting(settingsPick, choice.value)
                            }
                          >
                            <span className="ctx-icon" />
                            {choice.label}
                            <span className="ctx-check">
                              {(menuTab?.fileSettings[settingsPick] ?? null) ===
                              choice.value
                                ? '✓'
                                : ''}
                            </span>
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>
              <div className="ws-sep" />
              {(['move', 'copy', 'moveAll'] as const).map((panel) => (
                <div
                  key={panel}
                  className="ctx-item"
                  onClick={() => {
                    setSettingsMenuAt(null)
                    setTabMenu({ ...tabMenu, panel })
                  }}
                >
                  {/* A copy leaves the tab behind, a move does not — the only difference
                      between two rows that otherwise read the same. */}
                  <span className="ctx-icon">
                    {panel === 'copy' ? (
                      <IconCopy size={14} />
                    ) : (
                      <IconMoveTo size={14} />
                    )}
                  </span>
                  {t(
                    panel === 'move'
                      ? 'grp.moveTitle'
                      : panel === 'copy'
                        ? 'grp.copyTitle'
                        : 'grp.moveAllTitle'
                  )}
                </div>
              ))}
              {moveMenuItems(tabMenu.tabId)}
              {closeMenuItems(tabMenu.tabId)}
            </>
          ) : tabMenu.panel === 'open' ? (
            <>
              <div
                className="ctx-item"
                onClick={() => setTabMenu({ ...tabMenu, panel: 'root' })}
              >
                <span className="ctx-icon">←</span>
                {t('grp.back')}
              </div>
              <div className="ws-sep" />
              {menuTab?.compare &&
                (['left', 'right'] as const).map((side) => {
                  const target = menuTab.compare?.[side]
                  if (!target) return null
                  const snapshot =
                    target.kind === 'version' || target.kind === 'git'
                  const label = snapshot
                    ? side === 'left'
                      ? 'cmp.openLeftVersion'
                      : 'cmp.openRightVersion'
                    : side === 'left'
                      ? 'cmp.openLeftFile'
                      : 'cmp.openRightFile'
                  return (
                    <div
                      key={side}
                      className="ctx-item"
                      title={target.path}
                      onClick={() => {
                        openCompareSide(target)
                        setTabMenu(null)
                      }}
                    >
                      <span className="ctx-icon">
                        <IconFile size={14} />
                      </span>
                      {t(label)}
                    </div>
                  )
                })}
            </>
          ) : (
            <>
              <div
                className="ctx-item"
                onClick={() => setTabMenu({ ...tabMenu, panel: 'root' })}
              >
                {/* The arrow is the whole of what this row does, so it keeps the shape it
                    had and simply moves into the icon column. */}
                <span className="ctx-icon">←</span>
                {t('grp.back')}
              </div>
              <div className="ws-sep" />
              {transferTargets.length === 0 ? (
                <div className="dd-empty">{t('grp.noOther')}</div>
              ) : (
                // A group is a place a tab goes to, so it carries the same shape the
                // folders in the Explorer do.
                transferTargets.map((w) => (
                  <div
                    key={w.id}
                    className="ctx-item"
                    onClick={() =>
                      void runTransfer(
                        tabMenu.panel as 'move' | 'copy' | 'moveAll',
                        w.id
                      )
                    }
                  >
                    <span className="ctx-icon">
                      <IconFolder size={14} />
                    </span>
                    {w.name}
                  </div>
                ))
              )}
            </>
          )}
        </div>
      )}

      {fileSettingsTab && (
        <FileSettingsDialog
          path={fileSettingsTab.path}
          name={fileSettingsTab.name}
          detectedEncoding={fileSettingsTab.encoding}
          detectedEol={eolLabel(
            lineEndingFor(fileSettingsTab, settings.lineEnding)
          )}
          onSave={(p, next) => tabs.setFileSettings(p, next)}
          onClose={() => setFileSettingsPath(null)}
          onError={toast}
        />
      )}

      {cloneOpen && rootDir && (
        <GitCloneDialog
          parent={rootDir}
          onClose={() => setCloneOpen(false)}
          onCloned={(path) => {
            setCloneOpen(false)
            // The scan is what puts the new repository in the list; selecting it afterwards
            // opens the panel on it instead of leaving the user to find the row.
            void repos.rescan().then(() => repos.select(path))
            toast(t('git.cloneDone', { name: basename(path) }), 'success')
          }}
          onError={toast}
        />
      )}

      {localSettingsRoot && (
        <GitLocalSettingsDialog
          root={localSettingsRoot}
          name={basename(localSettingsRoot)}
          onClose={() => setLocalSettingsRoot(null)}
          onChanged={() => refreshGitLocal(localSettingsRoot)}
          onOpenPath={(path) => void tabs.openPath(path)}
          onError={toast}
        />
      )}

      {confirmingClear && (
        <ClearHistoryDialog
          count={history.length}
          onConfirm={() => {
            setConfirmingClear(false)
            api
              .clearHistory()
              .then(() => {
                setHistory([])
                toast(t('side.historyCleared'), 'success')
              })
              .catch((e) => toast(errorMessage(e), 'error'))
          }}
          onCancel={() => setConfirmingClear(false)}
        />
      )}

      {runConfirm && (
        <RunConfirmDialog
          name={runConfirm.name}
          onRun={() => {
            const target = runConfirm
            setRunConfirm(null)
            api
              .openInSystem(target.path)
              .catch((e) => toast(errorMessage(e), 'error'))
          }}
          onCancel={() => setRunConfirm(null)}
        />
      )}

      {compareFrom && (
        <ComparePickerDialog
          leftKey={sideKey(compareFrom.kind, compareFrom.path)}
          leftName={compareLeftName}
          candidates={compareCandidates(compareFrom)}
          onPick={(tabId) => {
            // Resolved from the live tabs rather than the picker's row: the row is a
            // snapshot of what was open when the dialog appeared.
            const right = tabs.tabs.find((tab) => tab.id === tabId)
            if (!right) return
            const left = compareFrom
            setCompareFrom(null)
            void tabs.openCompare(left, {
              kind: 'buffer',
              tabId: right.id,
              path: right.path
            })
          }}
          onBrowse={() => {
            const left = compareFrom
            setCompareFrom(null)
            void browseCompareWith(left)
          }}
          onCancel={() => setCompareFrom(null)}
        />
      )}

      {newGroupOpen && (
        <NewGroupDialog
          validate={(name) => {
            if (!name.trim()) return 'empty'
            return groups.isNameTaken(name) ? 'duplicate' : 'ok'
          }}
          onConfirm={async (name) => {
            const created = await createGroup(name)
            setNewGroupOpen(false)
            if (created)
              toast(t('grp.created', { name: created.name }), 'success')
          }}
          onCancel={() => setNewGroupOpen(false)}
        />
      )}

      {imageSaveAsk && (
        <PasteImageDialog
          dir={imageSaveAsk.dir}
          defaultName={imageSaveAsk.defaultName}
          onSave={imageSaveAsk.save}
          onClose={imageSaveAsk.settle}
        />
      )}

      {permissionAsk && (
        <AdminPermissionDialog
          name={permissionAsk.name}
          detail={translateError(permissionAsk.error)}
          onReopen={() => void reopenAsAdmin()}
          onCancel={() => tabs.dismissPermission(permissionAsk.tabId)}
        />
      )}

      {closeAskTab && (
        <CloseConfirmDialog
          tab={closeAskTab}
          onSave={() => void closeAfterSave(closeAskTab.id)}
          onDiscard={() => closeWithoutSaving(closeAskTab.id)}
          onCancel={() => setCloseAsk([])}
        />
      )}

      {reloadAskTab && (
        <ReloadConfirmDialog
          tab={reloadAskTab}
          onReload={() => {
            setReloadAsk(null)
            void tabs.reloadTab(reloadAskTab.id)
          }}
          onCancel={() => setReloadAsk(null)}
        />
      )}

      {staleAsk && staleTab && (
        <StaleChangeDialog
          tab={staleTab}
          fromSave={staleAsk.fromSave}
          // Comparing is not an answer to the conflict, so the prompt stays up behind the
          // comparison and can be come back to. The two that do answer are what close it.
          onCompare={() => void tabs.showConflict(staleTab.id)}
          onReload={() => {
            tabs.answerStale(staleTab.id, false)
            void tabs.reloadTab(staleTab.id)
          }}
          onKeep={() => {
            tabs.answerStale(staleTab.id, true)
            // A save that raised this prompt is still the thing the user asked for: keeping
            // their own text is what lets the write through, so it goes now rather than on
            // the next keystroke of Ctrl+S.
            if (staleAsk.fromSave)
              void tabs.saveTab(staleTab.id, { overwrite: true })
          }}
        />
      )}

      {/* A file that is gone is asked about before a file that merely changed: the changed
          one can be reloaded from the disk, and this one has nothing left to reload from. */}
      {!staleAsk && goneAsk && goneTab && (
        <DeletedFileDialog
          tab={goneTab}
          onKeep={() => void tabs.answerGone(goneTab.id, 'keep')}
          onClose={() => void tabs.answerGone(goneTab.id, 'close')}
        />
      )}

      {conflictView && conflictTab && (
        <ConflictCompareModal
          pair={conflictView.pair}
          name={conflictTab.name}
          fontSize={settings.fontSize}
          renderWhitespace={renderWhitespaceMode}
          wordWrap={wordWrap}
          tabSize={tabSize}
          insertSpaces={insertSpaces}
          detectIndentation={detectIndentation}
          scrollBeyondLastLine={settings.scrollBeyondLastLine}
          onTakeDisk={() => {
            tabs.hideConflict()
            tabs.answerStale(conflictTab.id, false)
            void tabs.reloadTab(conflictTab.id)
          }}
          onKeepSave={() => {
            tabs.hideConflict()
            // Saving from the comparison is the answer the prompt was waiting for, so it settles
            // that one too rather than leaving a question up behind an answer already given.
            tabs.answerStale(conflictTab.id, true)
            void tabs.saveTab(conflictTab.id, { overwrite: true })
          }}
          onClose={() => tabs.hideConflict()}
        />
      )}

      {/* One version against what is on screen. Its own popup rather than a comparison tab: the
          question a version answers is about this file as it is being edited, and a tab would
          leave a second copy of the text sitting open after the answer. */}
      {versionDiff && (
        <VersionDiffModal
          path={versionDiff.path}
          name={versionDiff.name}
          language={versionDiff.language}
          versions={activeVersions}
          currentText={versionDiff.currentText}
          loadContent={(oid) => versions.contentOf(versionDiff.path, oid)}
          initialOid={versionDiff.oid}
          fontSize={settings.fontSize}
          renderWhitespace={renderWhitespaceMode}
          wordWrap={wordWrap}
          tabSize={tabSize}
          insertSpaces={insertSpaces}
          detectIndentation={detectIndentation}
          scrollBeyondLastLine={settings.scrollBeyondLastLine}
          onRestore={(oid) => void restoreFromDiff(oid)}
          onClose={() => setVersionDiff(null)}
        />
      )}

      {/* One box, two gestures: *Create version* always asks, and an ordinary hand save asks only
          when the setting says so. The timer is never asked — a prompt nobody is at the keyboard to
          answer would park the save behind a modal. */}
      {versionNote && (
        <VersionNoteDialog
          name={basename(versionNote.path)}
          intent={versionNote.intent}
          onConfirm={(message) => {
            const { tabId, path, intent } = versionNote
            setVersionNote(null)
            void (async () => {
              const dirty = tabs.tabs.some((t) => t.id === tabId && t.dirty)
              // A version is a record of what the file held, so text that was never written goes to
              // disk first, and the note rides on the version that write produces rather than adding
              // a second row for the same text. A save the "changed on disk" question stops takes the
              // note down with it: nothing was written, so there is nothing to mark.
              if (dirty || intent === 'save') {
                // *Create version* takes the file into history whatever the switches said. A save
                // only says so when a word was actually typed: an empty answer is the ordinary
                // `Ctrl+S`, and it must not start recording a file nobody opted in.
                if (intent === 'create' || message) {
                  await versions.setOverride(path, 'on').catch(() => null)
                }
                await tabs.saveTab(tabId, { note: message })
              } else {
                const text = tabs.tabText(tabId)
                if (text === null) return
                await versions.createVersion(path, text, message)
              }
              refreshVersions()
            })()
          }}
          onCancel={() => setVersionNote(null)}
        />
      )}

      {/* An encrypted file is asked about ahead of the drafts: a draft of one is sealed with
          the same key, so until this is answered there is nothing else to offer for it. */}
      {passwordAsk && (
        <PasswordDialog
          // Keyed on the question rather than on the file, so the next one starts from an empty
          // field: the password typed for one file is not an answer for another, and must not be
          // shown as a suggestion. Asking one file twice — unlocked now, password changed later —
          // is the case a path key would get wrong.
          key={passwordAsk.id}
          mode={tabs.passwordMode}
          name={passwordAsk.name}
          count={tabs.passwordAsk.length}
          error={tabs.passwordError}
          busy={tabs.passwordBusy}
          onSubmit={(password, remember, previous) =>
            void tabs.submitPassword(password, remember, previous)
          }
          onCancel={tabs.cancelPassword}
        />
      )}

      {/* An archive asks outside the tab queue: unpacking and the in-archive gallery are not
          tied to a tab, so the question lives here and the action that asked resumes when it
          is answered. */}
      {archiveAsk && (
        <PasswordDialog
          mode="archive"
          name={archiveAsk.name}
          count={1}
          error={archiveAsk.error}
          busy={false}
          onSubmit={(password) => {
            const resolve = archiveAsk.resolve
            setArchiveAsk(null)
            resolve({ password })
          }}
          onCancel={() => {
            const resolve = archiveAsk.resolve
            setArchiveAsk(null)
            resolve(null)
          }}
        />
      )}

      {saveAsk && (
        <SaveFileDialog
          defaultName={saveAsk.name}
          currentDir={rootDir}
          defaultDir={saveAsk.defaultDir}
          recentDirs={folderHistory}
          onPickFolder={(startDir) => pickFolder(startDir)}
          onExists={async (target) => (await api.statFile(target)) !== null}
          onClose={(target) => {
            const resolve = saveAsk.resolve
            setSaveAsk(null)
            resolve(target)
          }}
        />
      )}

      {tabs.restoreQueue.length > 1 && !reviewEach ? (
        <DraftRestoreSummary
          requests={tabs.restoreQueue}
          onRestoreAll={() => void tabs.resolveAllRestores('restore')}
          onDiscardAll={() => void tabs.resolveAllRestores('discard')}
          onReviewEach={() => setReviewEach(true)}
        />
      ) : (
        tabs.restoreQueue[0] && (
          <DraftRestoreDialog
            request={tabs.restoreQueue[0]}
            count={tabs.restoreQueue.length}
            onRestore={() => {
              void tabs.resolveRestore('restore')
              setReviewEach(false)
            }}
            onDiscard={() => {
              void tabs.resolveRestore('discard')
              setReviewEach(false)
            }}
          />
        )
      )}

      {/* A PDF export spends its first run reading every picture through the backend; this
          says so, and offers the way out. The button is disabled once the system dialog is
          opening, because from there the dialog's own Cancel is the only thing that works.
          It can be dragged aside while it waits. */}
      {exportJob && (
        <ExportProgress
          message={
            exportJob.stage === 'print'
              ? t('export.openingPrint')
              : exportJob.total > 0
                ? t('export.progress', {
                    done: exportJob.done,
                    total: exportJob.total
                  })
                : t('export.preparing')
          }
          cancelLabel={t('close.cancel')}
          onCancel={() => exportAbort.current?.abort()}
          cancelDisabled={exportJob.stage === 'print'}
        />
      )}

      {/* The inline-edit panel lives in a Monaco content widget; the portal is what puts
          React's markup inside the editor's own DOM node. */}
      {inlineEdit.node &&
        createPortal(
          <AiInlineEditPanel
            edit={inlineEdit}
            mathRendering={mathRenderingOf(editorTab?.path)}
          />,
          inlineEdit.node
        )}

      {/* The one hover bubble for the whole app: takes over every `title`, so no OS-drawn
          tooltip draws itself in the middle of the dark UI. */}
      <GlobalTip />

      <Toast
        message={toastState.message}
        kind={toastState.kind}
        visible={toastState.visible}
        onHold={holdToast}
        onRelease={releaseToast}
      />
    </div>
  )
}
