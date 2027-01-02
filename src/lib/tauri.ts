import { Channel, invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open, save } from '@tauri-apps/plugin-dialog'
import { openPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { t, translateError } from './i18n'

export interface OpenedFile {
  path: string
  /**
   * The file's own name, spelled the way the filesystem holds it. `path` is the case-folded
   * identity on Windows, so it is the wrong string to put on a tab: a file opened from the
   * Explorer would read `readme.md` there while the row that opened it says `README.md`.
   */
  name: string
  content: string
  mtime: number
  /** Encoding the bytes actually turned out to be. */
  encoding: string
  /** The file carried a BOM that was stripped from `content`. */
  bom: boolean
  /** Size on disk in bytes. */
  bytes: number
  /**
   * A file with no text to give: a picture the previews draw, or a PDF the reader draws.
   * `content` is empty and the editor must stay out of the way.
   */
  binary: boolean
  /** The file on disk is an encrypted container. `mtime` and `bytes` then describe the
   * ciphertext, which is what a later save has to beat. */
  encrypted: boolean
  /** Encrypted with no key available, so `content` is empty because nothing was decrypted.
   * This is a lock to be shown, not an empty buffer to be typed into. */
  locked: boolean
}

export interface SavedFile {
  path: string
  /** The name the write landed under, in the case the filesystem kept. */
  name: string
  mtime: number
  /** Encoding actually written, after resolving aliases. */
  encoding: string
  /** Bytes actually written; differs from the text length for legacy encodings. */
  bytes: number
}

/** What a file on disk currently is, without reading its bytes. */
export interface FileStat {
  path: string
  mtime: number
  bytes: number
}

/** What the Explorer's Properties dialog shows about one file or folder. */
export interface FileProperties {
  path: string
  name: string
  isDir: boolean
  /** Bytes on disk; 0 for a folder, whose size is what is inside it. */
  bytes: number
  /** Files directly inside a folder, or `null` for a file or an unreadable folder. */
  files: number | null
  /** Subdirectories directly inside a folder, or `null` for a file or an unreadable folder. */
  dirs: number | null
  /** ISO-8601 in UTC; shown in the reader's own timezone. */
  created: string | null
  modified: string | null
  readonly: boolean
  hidden: boolean
}

/** Files and subdirectories directly inside one folder. */
export interface DirCounts {
  files: number
  dirs: number
}

/** One entry of a batch stat: a `null` stat is "gone", an error is "could not look". */
export interface StatResult {
  path: string
  stat: FileStat | null
  error: string | null
}

export interface Draft {
  path: string
  content: string
  cursor: number
  updatedAt: string
}

export interface FsEntry {
  name: string
  path: string
  isDir: boolean
  /** Last write time, epoch milliseconds; 0 when the filesystem reports none. */
  mtime: number
  /** Size in bytes. A folder reports 0. */
  bytes: number
}

/** A folder's own modification time, epoch milliseconds; 0 when it cannot be read. */
export interface DirStamp {
  path: string
  mtime: number
}

/** One picture in a gallery listing. Metadata only; the image itself is read by the webview. */
export interface ImageEntry {
  name: string
  path: string
  bytes: number
}

/** Pictures in a folder, in natural order, plus what the walk did. */
export interface ImageList {
  items: ImageEntry[]
  /** The folder held more pictures than one listing returns. */
  truncated: boolean
  /** Directory entries examined to build the list. */
  scanned: number
}

/** One entry of an archive, as the archive itself describes it. */
export interface ArchiveEntry {
  /** Relative path inside the archive, with forward slashes. */
  path: string
  isDir: boolean
  /** Unpacked size, from the header: good enough to refuse early, not to trust in a loop. */
  bytes: number
  packed: number
  encrypted: boolean
}

/** What an archive holds, listed without unpacking any of it. */
export interface ArchiveListing {
  /** `zip`, `7z`, `tar` or `tarGz`. */
  format: string
  entries: ArchiveEntry[]
  totalBytes: number
  encrypted: boolean
  /** The listing stopped at its cap: the extract would refuse this archive. */
  truncated: boolean
}

/** One picture inside an archive, addressed by its entry name. */
export interface ArchiveImageEntry {
  /** Relative path inside the archive; what the picture URL is built from. */
  entry: string
  /** Last segment, for a card's title. */
  name: string
  bytes: number
}

/** The pictures under one folder inside an archive. */
export interface ArchiveImageList {
  items: ArchiveImageEntry[]
  /** More than the gallery's cap: the list is a prefix. */
  truncated: boolean
  /** File entries examined to build the list. */
  scanned: number
}

/** One archive password rule, as the settings panel sees it: metadata only, never a secret. */
export interface ArchiveRuleView {
  id: string
  pattern: string
  flags: string
  enabled: boolean
  /** `name` or `path`: what the pattern is matched against. */
  target: string
  note: string
}

/** A rule being saved. An empty `id` adds; an empty `password` keeps the existing secret. */
export interface ArchiveRuleInput extends ArchiveRuleView {
  password?: string
}

export interface ArchivePasswordState {
  defaultSet: boolean
  rules: ArchiveRuleView[]
}

export interface ArchiveRuleTest {
  rule: ArchiveRuleView | null
  defaultSet: boolean
}

/** Why one entry was left out of an unpacked copy. `reason` is a code, not a sentence. */
export interface ArchiveSkip {
  path: string
  reason: string
}

/** Where an archive was unpacked, and what happened on the way. */
export interface ArchiveExtract {
  /** The folder the archive now lives in, normalized like every other path. */
  dir: string
  entries: number
  skipped: ArchiveSkip[]
  bytes: number
}

/** What pasting the system clipboard produced: the copies made, and sources it could not take. */
export interface ClipboardPaste {
  copied: FsEntry[]
  failed: number
}

export interface HistoryEntry {
  path: string
  name: string
  openedAt: string
}

/**
 * A folder the Explorer has been pointed at. Each group keeps its own list of these; the id is
 * passed to every call that reads or writes one. `exists` is settled by the backend on every
 * read rather than remembered when the folder was recorded, so a drive that was unplugged while
 * the app was closed greys its row instead of offering somewhere that is not there.
 */
export interface FolderHistoryEntry {
  path: string
  name: string
  openedAt: string
  exists: boolean
}

/** What moved after a rename: both spellings are backend-normalized. */
export interface Renamed {
  oldPath: string
  path: string
  /**
   * The name the entry now carries, in the spelling the filesystem holds.
   *
   * `path` is an identity key and is lowercased on Windows, so a label cut from it would
   * read `readme.md` over `README.md` — a rename that only changes case leaves `path` as it
   * was and changes nothing but this.
   */
  name: string
}

/** One entry of a batch rename: a bare name for the entry at `path`. */
export interface RenameInput {
  path: string
  name: string
}

export interface Settings {
  fontSize: number
  minimap: boolean
  sidebarVisible: boolean
  /** Show the status bar along the bottom of the window. */
  showStatusBar: boolean
  sidebarView: string
  sidebarWidth: number
  /** Sidebar text size in CSS pixels, 11 to 20. 12 is the size the file tree was pinned at. */
  sidebarFont: number
  /**
   * Where a name too wide for its column or tab loses characters: `middle` keeps both ends
   * and cuts between them, `end` keeps the head and runs into an ellipsis at the right edge.
   * `middle` by default: the end of a name carries the extension, and usually the half that
   * tells two names apart. Unknown values read as `middle`.
   */
  explorerNameEllipsis: string
  /**
   * The Explorer's row order, as `<name|date|type|size>-<asc|desc>`. `name-asc` is the
   * order a listing arrived in before this was a choice. Unknown values read as `name-asc`.
   */
  explorerSort: string
  /** Language code; unknown values are stored as-is and fall back to English in the UI. */
  language: string
  /** Reopen the tabs of the active group on startup. */
  restoreSession: boolean
  /** Replace the comparison tab on screen with the next comparison instead of opening another. */
  compareReuseTab: boolean
  /** The comparison view remembers whether it showed only the changed lines. */
  compareFold: boolean
  /** `null` keeps following `wordWrap`; a boolean is an explicit choice of its own. */
  compareWrap: boolean | null
  /**
   * Side-by-side or one column, remembered globally. `null` lets the pane's width decide — what
   * a fresh install does — and a boolean is the reader's own choice, applied to every diff.
   */
  compareSplit: boolean | null
  /**
   * What a reopened session does with a draft the file on disk does not have: `auto` loads
   * it without asking, `ask` raises the Restore / Discard dialog per file. `auto` is the
   * default because the draft is the only copy of that typing and a dialog is one reflex
   * away from discarding it.
   */
  draftRestore: string
  /** Where the Explorer stood before groups kept their own folder; read once at startup. */
  sidebarRoot: string
  /** Expand folders when a directory is opened. Off by default. */
  expandFolders: boolean
  /** Levels to expand while `expandFolders` is on: 1 is the folders under the root. */
  expandDepth: number
  /** Show how many files and subdirectories each folder row of the Explorer holds. */
  showFolderCounts: boolean
  /**
   * File types that must not show "Open with WROLP" in Explorer's context menu, as
   * extensions without the dot. Changing this rewrites the registry entries.
   */
  excludedExtensions: string[]
  /** Tighten the app chrome. Does not touch the editor's font size or line height. */
  compactMode: boolean
  /** `auto` sniffs every file; the rest force one encoding. */
  encoding: string
  /** none | boundary | selection | all | trailing. */
  renderWhitespace: string
  wordWrap: boolean
  stickyScroll: boolean
  /**
   * Whether Monaco's TypeScript worker validates the open buffer. Off by default: it sees no
   * other files, packages or tsconfig, so imports are reported as unresolved. Colouring is not
   * affected, only the error underlines.
   */
  typescriptChecks: boolean
  /** system | dark | light. `system` follows the OS preference at runtime. */
  theme: string
  /**
   * Which palette a Graphviz DOT drawing is rendered in: `auto` | `dark` | `light`. `auto`
   * follows the app theme; the other two pin the drawing's colours.
   */
  dotTheme: string
  /**
   * What the video playlist does with a file that is no longer on disk: `remove` takes it off
   * the list, `mark` keeps the row and highlights it.
   */
  videoMissing: string
  /** Columns per indentation level, 1..8. */
  tabSize: number
  /** Insert spaces rather than a tab character. */
  insertSpaces: boolean
  /** Let a file's own content decide the indentation instead of the two settings above. */
  detectIndentation: boolean
  /**
   * How a document with no line endings of its own is written: `lf` | `crlf`. A file that was
   * read with breaks in it keeps them whatever this says — only the per-file override rewrites
   * an existing file, and that is by design, because a setting must not turn a folder of CRLF
   * files into a diff nobody asked for.
   */
  lineEnding: string
  /** Drop spaces and tabs at the end of a line as the file is saved. Off by default. */
  trimTrailingWhitespace: boolean
  /** Add the line break a file is missing when it is saved. Off by default. */
  insertFinalNewline: boolean
  /** Write dirty files back on a timer. Off by default, and it never touches an untitled buffer. */
  autoSave: boolean
  /** Seconds between two sweeps of the automatic save; only read while `autoSave` is on. */
  autoSaveInterval: number
  /** Allow scrolling past the end so the last line can sit above the bottom edge. */
  scrollBeyondLastLine: boolean
  /**
   * How a file that has a preview opens: `auto` | `text` | `split` | `preview`.
   * `text` is the default; `auto` is the per-kind behaviour (markdown and SVG side by side).
   * A picture is not covered by this — its bytes are not text, so it always opens as itself.
   */
  previewLayout: string
  /**
   * How wide the rendered markdown body is inside its pane: `narrow` | `wide` | `full`.
   * The first two cap the line length for readability and centre it; `full` lets the text
   * run the width of the pane. Only the markdown preview is measured this way — an HTML
   * preview renders a document that sets its own width.
   */
  previewWidth: string
  /**
   * The default formula rendering for files without their own choice. On by default; a file can
   * opt out from the preview's context menu. Applies to print/PDF, AI answers, sticky notes and
   * Word export.
   */
  mathRenderingDefault: boolean
  /**
   * Per-file formula rendering overrides, keyed by absolute path. A missing key follows
   * `mathRenderingDefault`. Untitled buffers stay in memory for the session but are not written
   * here.
   */
  mathFiles: Record<string, boolean>
  /**
   * Per-file HTML previews turned dark, keyed by absolute path. A missing key means the page is
   * shown in its own colours. Same shape as `mathFiles` — an explicit choice from the pane's
   * corner button, remembered across restarts; untitled buffers stay in memory only.
   */
  htmlDarkFiles: Record<string, boolean>
  /**
   * Layout each previewable file was last left in, keyed by absolute path: `text` | `split` |
   * `preview`. A missing key means the file follows `previewLayout`; the backend drops values
   * it does not recognise, so this map only ever carries explicit choices.
   */
  previewModes: Record<string, string>
  /**
   * Which side the markdown outline takes in preview-only mode: `left` | `right`. Right by
   * default, so the column does not sit against the Explorer.
   */
  tocSide: string
  /**
   * Open the markdown outline as soon as a document has headings under it, rather than leaving
   * it folded into the tab in the corner. Off by default: the column takes width from the page.
   */
  tocOpen: boolean
  /** Width of the markdown outline column, in CSS pixels (140 to 560, default 216). */
  tocWidth: number
  /**
   * Which side a PDF's bookmark column takes: `left` | `right`. Apart from `tocSide` because the
   * two are read in different panes — a document and a drawing may want opposite edges.
   */
  pdfOutlineSide: string
  /**
   * Open a PDF's bookmark column as soon as the document has an outline, rather than leaving it
   * behind the tab. Off by default, for the same reason as `tocOpen`.
   */
  pdfOutlineOpen: boolean
  /** Width of the PDF's bookmark column, in CSS pixels (140 to 560, default 220). */
  pdfOutlineWidth: number
  /**
   * Which side a Word document's contents column takes: `left` | `right`. Left by default,
   * where the first version of the column was; the Explorer is not always on that side.
   */
  wordTocSide: string
  /** Seconds a gallery slideshow keeps one picture on screen, 1 to 60. */
  galleryInterval: number
  /** Pixels per second the stacked gallery's automatic scroll moves, 10 to 1000. */
  galleryScrollSpeed: number
  /** Obfuscated stacked-gallery positions blob; decode with `decodeStackPositions`. */
  galleryStackPositions: string
  /** Width of each picture in the stacked gallery, as a percentage of the column (20 to 100). */
  galleryStackWidth: number
  /** After the last picture, the slideshow starts over instead of stopping. */
  galleryLoop: boolean
  /**
   * Whether the stacked view wraps at its ends: scrolling up on the first picture shows the
   * last one, scrolling down on the last shows the first. Off by default.
   */
  galleryStackLoop: boolean
  /** The gallery layout last picked in the toolbar: `stack`, `single`, `slideshow` or `grid`. */
  galleryMode: string
  /** Whether the stacked view labels each picture with its number and name. */
  galleryStackLabel: boolean
  /**
   * Where that label sits: a hover tooltip at one of the picture's corners, or a caption line
   * above or below it. The values are the ones `lib/stackLabel.ts` lists.
   */
  galleryStackLabelPlace: string
  /**
   * How long an archive unpacked for browsing survives: 0 deletes it together with its
   * thumbnails when the app closes (the default), any other value keeps it that many days and
   * sweeps it on the next unpack. 0 is a choice, not a missing value.
   */
  archiveKeepDays: number
  /**
   * What sits behind a picture's transparent pixels: `checker` for the theme's checkerboard, or
   * a lowercase `#rrggbb` colour. It is a colour rather than a swatch name because the picker is
   * the browser's own, and its output is the value. The backend keeps only those two shapes.
   */
  imageBackdrop: string
  /**
   * The paper a PDF page is drawn on: a lowercase `#rrggbb` colour, white when nothing is
   * tinted, or `night` to invert the page instead. A colour is a multiply layer over the page
   * rather than a backdrop behind it, so the black of the text stays black and only the sheet
   * takes the colour. The backend keeps only those two shapes.
   */
  pdfPaper: string
  /**
   * The paper a Word page is drawn on: a lowercase `#rrggbb` colour, white by default. A colour
   * rather than a mode because a document may carry its own colours, which an inverted page
   * would distort rather than tone down.
   */
  wordPaper: string
  /**
   * Minutes an encrypted file stays unlocked without being touched. 0 means never lock
   * automatically, and is a choice rather than a missing value: the backend keeps it as
   * written, so the frontend has to carry it back or a save would reset it to the default.
   */
  encryptIdleMinutes: number
  /**
   * Record a version of a file each time it is saved by hand. Off by default: versioning writes on
   * every save and does not clean up afterwards, so it is a thing to switch on rather than to find
   * switched on.
   */
  versioningEnabled: boolean
  /**
   * How many versions of one file the list reads. Not a retention limit — history is never trimmed
   * from the middle, so this only bounds how far it is walked.
   */
  versioningShowLimit: number
  /** Files bigger than this are left out of versioning, in bytes. 0 is read as the default. */
  versioningMaxFileSize: number
  /** Directory levels below the group folder scanned for repositories (0..=5). */
  gitScanDepth: number
  /** Whether the panel's file lists group their rows by folder instead of listing paths. */
  gitTreeView: boolean
  /**
   * Whether a write made by the automatic save also records a version. Off by default: the timer
   * runs whether or not anybody is at the keyboard, and recording it fills the timeline with
   * whatever the interval happened to catch. Only ever applies to a file versioning tracks.
   */
  autoSaveVersions: boolean
  /**
   * Whether a save asked for by hand is stopped first, to ask what that version is for. Its own
   * switch: a box in the way of `Ctrl+S` is only tolerable once somebody chose it.
   */
  askNoteOnSave: boolean
  /** Where configuration snapshots are written; empty means `wrolp/backups`. */
  backupDir: string
  /** Where notes live; empty means the app's own `wrolp/notes` folder. */
  notesDir: string
  /** Percent opacity a sticky note keeps while the pointer is not over it; 100 is opaque. */
  stickyIdleOpacity: number
  /** Whether the writing stays opaque while the paper fades. */
  stickyTextOpaque: boolean
  /** Seconds the pointer has to be away before a sticky note fades. */
  stickyFadeDelay: number
  /** Background colors sticky notes draw from; each note keeps one by its path. */
  stickyColors: string[]
  /** Run OCR as soon as a picture is shown; off by default. */
  ocrAuto: boolean
  /** How many snapshots are kept. Older ones are removed when a new one is written. */
  backupRetain: number
  /** Check the release endpoint after startup and every six hours; installing stays manual. */
  autoCheckUpdates: boolean
  /** Whether the AI features are switched on at all. */
  aiEnabled: boolean
  /** Whether the right-hand chat dock is open, remembered across restarts. */
  aiOpen: boolean
  /** Let the chat ask to read and change the file on screen, one approval at a time. */
  aiFilesEnabled: boolean
  /** Width of the right-hand chat dock in CSS pixels, remembered across restarts. */
  aiWidth: number
  /** The configured services, at least one; `aiActive` names the one the commit generator uses. */
  aiEndpoints: AiEndpoint[]
  aiActive: string
  /** Endpoint id inline completion uses; empty follows `aiActive`. */
  aiCompletionEndpoint: string
  /**
   * How much one inline completion may cover: `line` finishes the text at the caret (usually
   * the rest of the line), `block` lets the model finish the whole construct. The backend
   * reads anything else as `line`.
   */
  aiCompletionLength: 'line' | 'block'
  /** How long one AI request may run, in milliseconds. */
  aiTimeoutMs: number
  /** What the chat attaches to a message by default. */
  aiContextScope: AiContextScope
}

/**
 * One OpenAI-compatible service in the AI settings.
 *
 * The key is deliberately absent: it stays in the settings file as ciphertext, is read back for
 * display through `aiKey(endpointId)`, and written through `aiSetKey`.
 */
export interface AiEndpoint {
  id: string
  name: string
  baseUrl: string
  /** Model name, exactly as the provider expects it. */
  model: string
}

/**
 * The folders the app's own files live in, resolved by the backend. The frontend is not
 * given the layout because it would then have to be right twice.
 */
export interface StoreDirs {
  /** settings.json, groups.json, history.json, window.json, file-settings.json. */
  state: string
  /** One file per document with unsaved edits. */
  drafts: string
  /** One shadow repository per versioned file. Only there once something has been recorded. */
  versions: string
  /** Whether `versions` exists to be opened. */
  versionsPresent: boolean
}

/** One configuration snapshot, as the backend found it on disk. */
export interface BackupInfo {
  path: string
  file: string
  /** ISO-8601 with the local offset it was written at. */
  createdAt: string
  /** `auto`, `manual` or `pre-restore`. */
  kind: string
  bytes: number
  /** What restoring it would bring back, read from the snapshot rather than the live state. */
  groups: number
  tabs: number
  files: number
}

export interface BackupList {
  /** The folder in use, after resolving an empty setting to the default. */
  dir: string
  dirExists: boolean
  /** Newest first. Damaged files are left out rather than offered for restore. */
  backups: BackupInfo[]
}

/** One recorded version of a file: a point in its history, without its text. */
export interface VersionEntry {
  /** Opaque id every later call needs — read it, never show it. */
  oid: string
  /** ISO-8601 UTC. */
  ts: string
  /** What the user called this version: one line, in the language it was written in. */
  message: string | null
  /** What they said under that line, if anything. Keep it out of the row; show it when opened. */
  body: string | null
}

/** A file that carries history, as the store reports it. */
export interface VersionSummary {
  path: string
  name: string
  /** ISO-8601 UTC of the newest version. */
  latestTs: string
}

/** What recording a version did. */
export type AppendOutcome =
  | { status: 'created'; oid: string }
  | { status: 'skipped' }

/** The versioning rules as they stand for one file. */
export interface VersionState {
  /** Whether this file's saves are recorded. */
  tracking: boolean
  /** `on` / `off`, or null while the file follows the global default. */
  override: string | null
}

/**
 * The content a file had before the editor changed it, sent with the save that replaced it.
 * The store cannot have it — by the time a version is recorded, the file holds the new text.
 */
export interface VersionBaseline {
  content: string
  message: string | null
  /** When the file last changed on disk, in epoch seconds, read before the save overwrote it. */
  at: number | null
}

/** What HEAD points at, as the Source Control panel reads it. */
export interface GitHeadInfo {
  /** `main` for a branch; null when detached. */
  branch: string | null
  oid: string | null
  short: string | null
  detached: boolean
  /** A branch with no commit yet: a repository right after `git init`. */
  unborn: boolean
  /** `origin/main` when the current branch tracks a remote one. */
  upstream: string | null
  ahead: number
  behind: number
}

/** Where the repository is and what state it is in. */
export interface GitRepoInfo {
  /** The work tree, which may sit above the group's folder. */
  root: string
  gitDir: string
  /** The folder the panel asked about. */
  requested: string
  head: GitHeadInfo
  /** clean | merge | revert | cherry-pick | bisect | rebase | apply-mailbox */
  state: string
}

export interface GitStatusEntry {
  /** Repository-relative, forward slashes. */
  path: string
  /** Absolute path for opening, revealing and diffing. */
  abs: string
  oldPath: string | null
  /** One letter for the index half: A, M, D, R or T. */
  index: string | null
  /** One letter for the working-tree half: ?, M, D, R or T. */
  workdir: string | null
  kind: 'tracked' | 'untracked' | 'conflicted' | 'ignored'
  submodule: boolean
}

export interface GitStatusView {
  repo: GitRepoInfo
  files: GitStatusEntry[]
  staged: number
  changed: number
  untracked: number
  conflicted: number
  /** The repository had more changed paths than this answer carried. */
  truncated: boolean
}

export interface GitDiffSide {
  path: string
  name: string
  text: string
  oid: string | null
  missing: boolean
}

export interface GitDiffText {
  left: GitDiffSide
  right: GitDiffSide
  binary: boolean
  tooLarge: boolean
  submodule: boolean
  encrypted: boolean
}

/** One file as one commit holds it: the diff's right-hand side, on its own. */
export interface GitFileAt {
  /** The file's absolute path in the working tree, which names and colours the tab. */
  path: string
  name: string
  text: string
  oid: string | null
  /** The commit does not hold this path — a commit that deleted the file answers this. */
  missing: boolean
  binary: boolean
  tooLarge: boolean
  submodule: boolean
  encrypted: boolean
}

export interface GitBranchInfo {
  name: string
  remote: boolean
  current: boolean
  short: string | null
  upstream: string | null
}

/** A name pointing at a commit: HEAD, a branch, a remote-tracking branch or a tag. */
export interface GitRefLabel {
  name: string
  kind: 'head' | 'local' | 'remote' | 'tag'
}

export interface GitLogEntry {
  oid: string
  short: string
  summary: string
  message: string
  author: string
  email: string
  /** ISO-8601 UTC. */
  time: string
  parents: string[]
  /** HEAD first, then local branches, remotes and tags. Empty is ordinary. */
  refs: GitRefLabel[]
  /**
   * The name the file a history was narrowed to carried at this commit: the requested path, or
   * the older name a rename gave it. Null when the read named no file.
   */
  focusPath?: string | null
}

/** One filtered page of history, with how much of the walk it cost. */
export interface GitLogPage {
  entries: GitLogEntry[]
  /** Commits the walk looked at, including those the text filter rejected. */
  scanned: number
  /** The walk reached the end of the reachable history. */
  reachedEnd: boolean
  /** The scan ceiling stopped the walk before the end could be known. */
  scanCapped: boolean
}

/** Whether a repository has git hooks, and which ones. */
export interface GitHooksInfo {
  enabled: boolean
  dir: string | null
  names: string[]
}

/** How many files a commit touched, by kind, as the history table's change column shows it. */
export interface CommitStats {
  oid: string
  added: number
  modified: number
  deleted: number
  renamed: number
}

/** One path a commit changed, as the commit view lists it. */
export interface GitCommitFile {
  path: string
  oldPath: string | null
  status: string
  abs: string
  /** Lines added and deleted in this file; 0 / 0 for a binary file. */
  added: number
  deleted: number
}

/** One path's local-only git state, for the Explorer's context menu. */
export interface GitLocalPathState {
  repoRoot: string
  /** Path relative to the repository root, with forward slashes. */
  relPath: string
  /** An index entry exists at some stage, so ignore rules cannot hide it. */
  tracked: boolean
  /** The stage-0 entry carries assume-unchanged. */
  assumed: boolean
  /** Read-only for now: this feature never writes the skip-worktree bit. */
  skipWorktree: boolean
  ignored: boolean
  /** The line in `info/exclude` covering this path, when the app can name one. */
  localPattern: string | null
  excludePath: string
}

export interface GitLocalFile {
  path: string
  abs: string
}

/** What the local git settings dialog lists for one repository. */
export interface GitLocalView {
  repoRoot: string
  excludePath: string
  excludeExists: boolean
  /** Non-empty, non-comment lines of `info/exclude`, in file order. */
  ignores: string[]
  /** Stage-0 entries carrying assume-unchanged. */
  assumed: GitLocalFile[]
  truncated: boolean
}

export interface GitCommitResult {
  oid: string
  short: string
  summary: string
}

/** The commit HEAD points at, used to prefill the amend box. */
export interface GitHeadCommit {
  oid: string
  short: string
  message: string
}

/** One repository the Source Control panel lists. Manual entries are added by the frontend. */
export interface GitRepoEntry {
  /** Work tree, in the spelling the filesystem uses. */
  root: string
  gitDir: string
  name: string
  /** `.`, `../name`, `packages/app`, or an absolute path for a manual repository. */
  relative: string
  source: 'root' | 'parent' | 'scan' | 'manual'
}

export interface GitScanView {
  repos: GitRepoEntry[]
  /** The walk hit a directory or repository limit before finishing. */
  truncated: boolean
  scannedDirs: number
  skipped: number
}

/** One repository row's counts, without the file list. */
export interface GitRepoSummary {
  repo: GitRepoInfo
  staged: number
  changed: number
  untracked: number
  conflicted: number
  files: number
}

/** What a diff is comparing: index → working tree, HEAD → index, or a commit's parent → it. */
export type GitScope = 'workdir' | 'index' | 'commit'

/** One event while a commit message is being written by the AI. */
export type AiCommitEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; text: string }
  | { type: 'error'; code: string; detail: string }

/** What the chat is allowed to attach to a message. */
export type AiContextScope = 'selection' | 'file' | 'none'

/** One message as the chat sends it; the backend checks the role against its own list. */
export interface AiChatTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** One request to the chat endpoint. */
export interface AiChatRequest {
  /** Cancels this stream from the panel's stop button. */
  opId: string
  messages: AiChatTurn[]
  /** The active file or selection, captured when the send button was pressed. */
  context: string | null
  /** What the context is, shown to the model (`src/main.rs, lines 4-9`). */
  contextLabel: string | null
}

/** One inline-edit request: what to change and the text around the selection. */
export interface AiEditRequest {
  opId: string
  instruction: string
  /** The selection, or the current line when nothing is selected. */
  selected: string
  /** Everything before the selection; the backend keeps the nearest 100 lines. */
  before: string
  /** Everything after the selection; the backend keeps the nearest 100 lines. */
  after: string
  language: string
}

/** One tool call the model proposed; the arguments stay the JSON string it wrote. */
export interface AiToolCall {
  id: string
  name: string
  arguments: string
}

/** What one file-access turn produced: prose and the actions it wants the reader to approve. */
export interface AiFilesTurn {
  text: string
  toolCalls: AiToolCall[]
}

/** One message in the tool loop, in the shape the provider expects. */
export interface AiWireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type AiWireMessage =
  | {
      role: 'user' | 'assistant'
      content: string
      tool_calls?: AiWireToolCall[]
    }
  | { role: 'tool'; tool_call_id: string; content: string }

/** One event while a chat answer is being written. */
export type AiChatEvent =
  | { type: 'delta'; text: string }
  /** `reason` is the provider's finish reason: `stop` is the only clean ending. */
  | { type: 'done'; text: string; reason: string }
  | { type: 'error'; code: string; detail: string; retryable: boolean }

/** Where an OCR request reads its picture from. */
export type OcrSource =
  | { kind: 'path'; path: string }
  | { kind: 'archive'; archive: string; entry: string }

/** One note in the sidebar: an ordinary markdown file plus its small header. */
export interface NoteMeta {
  path: string
  title: string
  pinned: boolean
  tags: string[]
  /** `YYYY-MM-DD`, or null. */
  due: string | null
  /** Epoch milliseconds. */
  modifiedAt: number
}

/** The three header keys the sidebar writes. */
export interface NoteMetaUpdate {
  pinned: boolean
  tags: string[]
  due: string | null
}

/** One recognized word, in the coordinate space of the bitmap the engine saw. */
export interface OcrWord {
  text: string
  x: number
  y: number
  width: number
  height: number
}

export interface OcrLine {
  words: OcrWord[]
}

export interface OcrImage {
  /** The engine's bitmap size; the image may have been scaled down before recognition. */
  width: number
  height: number
  lines: OcrLine[]
}

export interface OcrLanguage {
  /** The tag a later `ocrImage` names. */
  tag: string
  /** The name Windows shows for the language. */
  name: string
}

/** One message kept in the chat history. */
export interface AiStoredMessage {
  role: 'user' | 'assistant'
  content: string
  at: string
  /** The answer was stopped, cut off or interrupted; the text is what did arrive. */
  partial?: boolean
}

/** One conversation on disk. */
export interface AiSession {
  id: string
  /** Derived from the first question when empty. */
  title: string
  createdAt: string
  updatedAt: string
  messages: AiStoredMessage[]
}

/** The whole chat history: at most 20 sessions of 100 messages. */
export interface AiSessionStore {
  active: string
  items: AiSession[]
}

/** One step of a network operation, streamed while it runs. */
export interface GitProgress {
  /** starting | receiving | sending | message | merging | writing | done */
  phase: string
  received: number
  total: number
  bytes: number
  percent: number
  /** A line of server output (sideband), when there is one. */
  text: string | null
}

export interface GitRemote {
  name: string
  /** With any user info stripped. */
  url: string
  host: string | null
  /** The remote the repository falls back to when nothing else names one. */
  isDefault?: boolean
}

export interface GitPullOutcome {
  result: 'up_to_date' | 'fast_forward' | 'merged' | 'conflicted'
  conflicted: string[]
  repo: GitRepoInfo
}

export interface GitPushOutcome {
  repo: GitRepoInfo
  upstream: string | null
}

/** The three versions of a conflicted path the index holds; missing sides are null. */
export interface GitConflictSides {
  path: string
  base: string | null
  ours: string | null
  theirs: string | null
  /** The working-tree text, markers included; null for a deleted file. */
  merged: string | null
  /** A graphical merge is not possible. */
  binary: boolean
  /** Encoding of the working tree, for display only: the backend writes with the same rule. */
  encoding: string
  bom: boolean
  /** lf | crlf | "" */
  eol: string
  /** The working tree is above the diff ceiling. */
  tooLarge: boolean
  /**
   * A three-way merge of the three sides, when it settled at least one region. Regions both
   * sides changed differently are still marked, in git's spelling; null means git's own
   * working-tree text is all there is.
   */
  autoMerged: string | null
  /** How many regions that merge settled without asking. */
  autosolved: number
}

export interface GitIdentity {
  name: string
  email: string
}

/** A stored credential, without the secret itself. */
export interface GitCredentialView {
  host: string
  kind: 'https' | 'ssh'
  username: string | null
  keyPath: string | null
  hasSecret: boolean
  hasPassphrase: boolean
}

export interface GitKnownHostView {
  host: string
  fingerprint: string
}

export interface GitAuthView {
  identity: GitIdentity | null
  credentials: GitCredentialView[]
  knownHosts: GitKnownHostView[]
  /** HTTPS certificates accepted in spite of the system refusing them, by host. */
  certs: GitKnownHostView[]
}

/** One restored tab: either a file (path + cursor) or scratch text (untitled + content). */
export interface GroupTab {
  path: string
  cursor: number
  untitled: string
  content: string
}

export interface Group {
  id: string
  /** Chosen by the user; the only thing that tells one group from another. */
  name: string
  tabs: GroupTab[]
  /** Key of the selected tab: its path, or `untitled://<name>`. Empty when none. */
  active: string
  /** Folder the Explorer shows while this group is on screen; empty when it has none. */
  root: string
  /** Repositories added by hand to the Source Control panel, outside the scan depth. */
  gitRoots: string[]
  /** Repository the Source Control panel was showing; empty means "pick the usual one". */
  gitSelected: string
  updatedAt: string
}

export interface GroupStore {
  version: number
  active: string
  items: Group[]
}

/**
 * Where the reader last left a PDF: the page it was on, and how far down that page as a
 * fraction. A fraction rather than pixels because the page is drawn at whatever size the pane
 * and the zoom allow, so a scroll offset measured in one window lands elsewhere in another.
 */
export interface PdfPosition {
  /** 1-based, the way the reader counts pages. */
  page: number
  /** 0 for the top of the page, 1 for its bottom. */
  ratio: number
}

/** One video's place: where it was left, how long it is, and whether it was watched to the end. */
export interface VideoProgress {
  /** Seconds from the start; 0 when it has not been started. */
  position: number
  /** Seconds the file is long, as the player measured it. */
  duration: number
  /** True once the video reached its end, which greys its name in the playlist. */
  played: boolean
}

/** How the video player itself is set up. */
export interface VideoPrefs {
  /** `one` replays the same video, `sequence` plays the next one and stops, `list` wraps round. */
  loopMode: string
  /** Which edge the playlist takes: `left` or `right`. */
  side: string
  /** True when the playlist stays hidden until the pointer reaches its edge. */
  hidden: boolean
  /** `manual`, `name`, `mtime`, `size`, `played` or `progress`. */
  sortKey: string
  /** True when that sort runs from the largest to the smallest. */
  sortDesc: boolean
  /** The audio output device the player sends sound to; empty is the system default. */
  sinkId: string
  /** True when the audio player repeats its track instead of stopping at the end. */
  audioLoop: boolean
  /** Manual A/V trim in milliseconds; positive shows the picture earlier. */
  syncOffsetMs: number
  /** The named playlist currently shown; empty or absent selects the default list. */
  activePlaylist?: string
}

export interface NamedPlaylist {
  id: string
  name: string
  paths: string[]
}

/** One entry of the playlist sent to the Android cast client. */
export interface CastPlaylistItem {
  path: string
  name: string
  /** Last write time in epoch milliseconds; absent on older sessions. */
  mtime?: number
  /** File size in bytes; absent on older sessions. */
  bytes?: number
  /** Played to the end on the phone during this cast session. */
  watched?: boolean
}

/** What the desktop's adb setup found when it looked for a phone. */
export interface AdbStatus {
  available: boolean
  devices: number
  serial: string
  reversed: boolean
  launched: boolean
  message: string
}

/** Live state of a video playing on an Android device (USB or local network). */
export interface AndroidCastState {
  active: boolean
  session: number
  rev: number
  token: string
  videoUrl: string
  path: string
  title: string
  playlist: CastPlaylistItem[]
  index: number
  playing: boolean
  audioOnPc: boolean
  position: number
  volume: number
  muted: boolean
  rate: number
  reportPlaying: boolean
  duration: number
  ready: boolean
  buffering: boolean
  ended: boolean
  error: string
  connected: boolean
  port: number
  host: string
  deviceUrl: string
  /** Pairing code the phone must send as its `X-Cast-Pin` header. */
  pin: string
  adb: AdbStatus
}

/** Everything the player remembers, keyed by the backend's normalized paths. */
export interface VideoStore {
  version: number
  items: Record<string, VideoProgress>
  /** A folder's hand-made order: the normalized folder path, then its videos in order. */
  orders: Record<string, string[]>
  /** Videos added to the playlist from the Explorer, which no folder's listing holds. */
  added: string[]
  /** Videos taken off a folder's list: the normalized folder path, then its removed files. */
  removed: Record<string, string[]>
  /** Named playlists built by hand; absent on older stores. */
  playlists?: NamedPlaylist[]
  prefs: VideoPrefs
}

/**
 * Where an Office document was left: the sheet on screen and the item within it, plus the
 * settings of the records view that shows them. A spreadsheet has no fraction — one row is one
 * record, so the place is the record itself — while a Word document, which its renderer paginates
 * the way a PDF is paginated, keeps the page and how far down it the reader sat.
 */
export interface OfficeState {
  /** Records view rather than the grid. */
  records: boolean
  /** The record view's title block: drawn or not, the row it starts at, how many rows it takes. */
  showTitles: boolean
  titleRow: number
  titleRows: number
  /** The dragged width of each label column, in CSS pixels, by level; empty when none. */
  labelWidths: number[]
  /** Zero-based, as the viewer counts them. */
  sheet: number
  record: number
  /** A Word document's page, one-based; `0` is a document with no place of its own. */
  page: number
  /** `0` is the top of that page, `1` its bottom. */
  ratio: number
}

/** Where the window was left, in physical pixels. `maximized` is the state to enter with. */
export interface WindowState {
  x: number
  y: number
  width: number
  height: number
  maximized: boolean
}

export interface MonitorRect {
  x: number
  y: number
  width: number
  height: number
}

/** A stored rectangle plus the monitors that exist today, judged on the Rust side. */
export interface Placement extends WindowState {
  /** True when the saved rectangle could not be used as it was. */
  adjusted: boolean
}

/** Re-homing a tab: `tab` is a tab key, or null for every tab of the source group. */
export type TabTransfer =
  | { action: 'move'; from: string; to: string; tab: string | null }
  | { action: 'copy'; from: string; to: string; tab: string | null }

export interface MenuTarget {
  installed: boolean
  registered: string | null
  expected: string
  matchesCurrent: boolean
  /** How many file types are currently masked out of the menu. */
  excludedCount: number
  /**
   * Entries exist only under a key spelling that never worked, so the menu is invisible
   * even though the user had it switched on. The app repairs that on startup.
   */
  staleLayout: boolean
  debugBuild: boolean
}

export const EMPTY_GROUP_STORE: GroupStore = {
  version: 1,
  active: '',
  items: []
}

/**
 * Per-file overrides. A missing field means "follow the global default", which is why
 * every one is optional rather than carrying a copy of the default.
 */
export interface FileSettings {
  renderWhitespace: string | null
  wordWrap: boolean | null
  stickyScroll: boolean | null
  minimap: boolean | null
  tabSize: number | null
  insertSpaces: boolean | null
  detectIndentation: boolean | null
  encoding: string | null
  /**
   * Write this file's line breaks as `lf` or `crlf`. Unlike every other field here, `null` does
   * not mean "take the global setting": it means the file keeps the endings it was read with,
   * which is why the global value is never shown as this one's fallback.
   */
  lineEnding: string | null
  /**
   * Record this file's saves as versions: `on`, `off`, or null to follow the global default.
   * Unlike `lineEnding` the fallback is the setting, so the panel shows what following means.
   */
  versioning: string | null
  /**
   * Whether inline completion is on for this file: true turns it on; null (the default) and
   * false leave it off. Each file opts in on its own.
   */
  aiCompletion: boolean | null
  /**
   * The language this file is highlighted as, or null to detect it from the name and the first
   * line. There is no global default here: what a file is depends on the file.
   */
  language: string | null
}

export const EMPTY_FILE_SETTINGS: FileSettings = {
  renderWhitespace: null,
  wordWrap: null,
  stickyScroll: null,
  minimap: null,
  tabSize: null,
  insertSpaces: null,
  detectIndentation: null,
  encoding: null,
  lineEnding: null,
  versioning: null,
  aiCompletion: null,
  language: null
}

export interface FileSettingsView {
  defaults: FileSettings
  overrides: FileSettings
  /** `[value, i18n key suffix]` pairs straight from the backend's accepted list. */
  encodings: [string, string][]
  whitespace: string[]
}

export const api = {
  takeStartupFiles: () => invoke<string[]>('take_startup_files'),
  /** `record: false` keeps a session restore from rewriting the recent-files history. */
  openFile: (path: string, record = true, encoding?: string) =>
    invoke<OpenedFile>('open_file', {
      path,
      record,
      encoding: encoding ?? null
    }),
  /** Hand a file to the OS's default application. Validated on the backend, not via scope. */
  openInSystem: (path: string) => invoke<void>('open_in_system', { path }),
  /** Open the OS sound settings, where a program's output device is chosen. */
  openSoundSettings: () => invoke<void>('open_sound_settings'),
  /**
   * Metadata for the Properties dialog: size, timestamps and the two attributes a reader may
   * need. Folders report the number of entries instead of a byte count.
   */
  fileProperties: (path: string) =>
    invoke<FileProperties>('file_properties', { path }),
  /** How many files and subdirectories a folder holds on disk, for its Explorer row. */
  dirCounts: (path: string) => invoke<DirCounts>('dir_counts', { path }),
  /** Read one image a document references, as base64, under the asset-protocol scope. */
  readExportAsset: (path: string) =>
    invoke<string>('read_export_asset', { path }),
  /** Write an exported document (.docx/.pdf); base64 so big bytes stay off the JSON wire. */
  writeExport: (path: string, data: string) =>
    invoke<void>('write_export', { path, data }),
  /**
   * Metadata only, so a background check of every open file stays cheap.
   *
   * `null` is an answer, not a failure: the file is not there any more. Only a failure to
   * *look* rejects, and that is deliberately left as "unknown", so a share that is not
   * answering cannot be read as a change.
   */
  statFile: (path: string) => invoke<FileStat | null>('stat_file', { path }),
  /**
   * The same answer for several paths in one round-trip. Every path comes back, in the order
   * it was asked for, so one unreadable file cannot hide the rest of the sweep.
   */
  statFiles: (paths: string[]) => invoke<StatResult[]>('stat_files', { paths }),
  /**
   * Write the text of a file that was deleted while it was open into the folder this app
   * keeps for that, under the name it had.
   *
   * The buffer is the only place the text still exists, and this makes it a file again —
   * editable, saveable, and openable later from the recent-files list.
   */
  keepFile: (path: string, content: string, encoding?: string, bom?: boolean) =>
    invoke<SavedFile>('keep_file', {
      path,
      content,
      encoding: encoding ?? null,
      bom: bom ?? null
    }),
  saveFile: (path: string, content: string, encoding?: string, bom?: boolean) =>
    invoke<SavedFile>('save_file', {
      path,
      content,
      encoding: encoding ?? null,
      bom: bom ?? null
    }),
  /**
   * Relaunch the app elevated (UAC on Windows), reopening `path` in the new window. Called only
   * after this window has flushed its state; the caller closes it once this resolves.
   */
  reopenAsAdmin: (path: string | null) =>
    invoke<void>('reopen_as_admin', { path }),
  /**
   * Rename a file or a folder on disk, and re-home every piece of state keyed by the old
   * path. `name` is a bare name: the backend refuses one carrying a separator, because
   * moving an entry between folders is a different action from renaming it.
   */
  renamePath: (path: string, name: string) =>
    invoke<Renamed>('rename_path', { path, name }),
  /**
   * Rename several entries at once.
   *
   * The whole batch is checked before anything moves, so a refused name leaves the disk
   * alone; names that are still occupied by other entries of the batch — a numbering that
   * shifts, a swap — are handled by the backend stepping through a temporary name. Returns
   * one `oldPath`/`path` pair per item, in the order asked for.
   */
  renameEntries: (items: RenameInput[]) =>
    invoke<Renamed[]>('rename_entries', { items }),
  /**
   * Create an empty file inside a folder. `name` is a bare name, and the backend appends
   * `.txt` to one typed without any dot, so the result is a text file rather than a name
   * every other tool reads as an unknown binary.
   */
  createFile: (parent: string, name: string) =>
    invoke<FsEntry>('create_file', { parent, name }),
  /** Create a folder inside a folder. `name` is a bare name, as for a rename. */
  createDir: (parent: string, name: string) =>
    invoke<FsEntry>('create_dir', { parent, name }),
  /**
   * Copy a file, or a folder and everything in it, into `target`.
   *
   * Nothing is replaced: the copy takes the next free spelling of the name, which is why the
   * entry it made is handed back — the caller shows the name the paste actually got.
   */
  copyEntry: (source: string, target: string) =>
    invoke<FsEntry>('copy_entry', { source, target }),
  /**
   * Move a file, or a folder and everything in it, into `target`.
   *
   * Unlike a copy, a move never renames what it lands on: a folder already holding that name
   * is refused, because the other name is somebody's entry and this gesture is not about it.
   * Everything the app keys by the old path is re-homed on the backend, and the pair is handed
   * back for the parts of the store the window owns.
   */
  moveEntry: (source: string, target: string) =>
    invoke<Renamed>('move_entry', { source, target }),
  /**
   * Copy the files on the system clipboard (what Explorer put there) into `target`.
   *
   * Each one lands by the same rules as `copyEntry`. A source that cannot be taken does not
   * stop the rest; nothing landing at all is an error carrying the first reason. A clipboard
   * holding a picture instead of a file list becomes one PNG in the folder.
   */
  pasteClipboardFiles: (target: string) =>
    invoke<ClipboardPaste>('paste_clipboard_files', { target }),
  /**
   * What a paste would take from the system clipboard: a file list, a picture, or nothing.
   * The caller asks before opening the picture-name dialog; file lists keep the old path.
   */
  clipboardPasteKind: () =>
    invoke<'files' | 'image' | 'empty'>('clipboard_paste_kind'),
  /**
   * The stem a pasted picture's dialog should start with. The backend adds the timestamp and
   * numbers it until `<stem>.png` is free.
   */
  pastedImageName: (dir: string) =>
    invoke<string>('pasted_image_name', { dir }),
  /**
   * Save the picture on the system clipboard into `dir` as a PNG. `name` is the stem the
   * dialog collected; without one the backend chooses a timestamped name.
   */
  pasteClipboardImage: (dir: string, name?: string) =>
    invoke<FsEntry>('paste_clipboard_image', { dir, name: name ?? null }),
  /**
   * Save a picture the WebView already has — Ctrl+V's paste event — as a PNG in `dir`.
   * `data` is the base64 body of the image; `name` is the dialog's stem.
   */
  savePastedImage: (dir: string, data: string, name?: string) =>
    invoke<FsEntry>('save_pasted_image', { dir, data, name: name ?? null }),
  /**
   * Copy the paths Windows Explorer dropped on the window into `target`. The same naming and
   * refusal rules as a clipboard paste, with the same per-source report.
   */
  copyDroppedFiles: (paths: string[], target: string) =>
    invoke<ClipboardPaste>('copy_dropped_files', { paths, target }),
  /**
   * Delete a file, or a folder and everything in it, and stop the store pointing at it.
   *
   * Nothing is moved, so there is nothing to undo and nothing reaches the Recycle Bin: the
   * caller is expected to have asked the user first. Unsaved work is not thrown away with
   * the entry — the drafts stay, and are offered again if the same path ever comes back.
   */
  removeEntry: (path: string, recycle = true) =>
    invoke<void>('remove_entry', { path, recycle }),
  getDraft: (path: string) => invoke<Draft | null>('get_draft', { path }),
  /** `null` means nothing was written because the file is encrypted and locked. Drafting
   * runs in the background, so that is an answer rather than an error. */
  saveDraft: (path: string, content: string, cursor: number) =>
    invoke<Draft | null>('save_draft', { path, content, cursor }),
  clearDraft: (path: string) => invoke<boolean>('clear_draft', { path }),
  /**
   * Decrypt a file with a password the user just typed, and cache the key for the session.
   *
   * The password goes one way: neither it nor the key is ever handed back, so the only
   * thing a caller can do with a success is read the returned document.
   */
  unlockFile: (path: string, password: string) =>
    invoke<OpenedFile>('unlock_file', { path, password }),
  /** Drop every cached key, which is what the idle lock asks for. */
  lockAll: () => invoke<void>('lock_all'),
  /**
   * Put the password in the OS credential store, so a later session opens the file without
   * asking. Best-effort by design: it is called after an unlock that already succeeded, and
   * a credential store that refuses must not be reported as a failure to open the file.
   */
  rememberPassword: (path: string, password: string) =>
    invoke<void>('remember_password', { path, password }),
  /** Stop keeping the password of one file. The session key is untouched, so an open tab
   * stays readable until it is locked. */
  forgetPassword: (path: string) => invoke<void>('forget_password', { path }),
  /**
   * Only whether a password is kept, never the password: it stays in Rust, because a value in
   * a JavaScript heap is a value in a devtools console.
   */
  recallPassword: (path: string) =>
    invoke<boolean>('recall_password', { path }),
  rememberedPasswordCount: () => invoke<number>('remembered_password_count'),
  clearRememberedPasswords: () => invoke<number>('clear_remembered_passwords'),
  /** Drop the session key of one file, locking it without waiting for the idle limit. */
  lockFile: (path: string) => invoke<void>('lock_file', { path }),
  /**
   * Write text out as a brand new encrypted file. The container gets a fresh salt at the
   * current cost, and the key is cached, so the tab that follows opens unlocked.
   */
  saveFileAsEncrypted: (path: string, content: string, password: string) =>
    invoke<SavedFile>('save_file_as_encrypted', { path, content, password }),
  /** Create an empty encrypted file in `parent`; the backend supplies `.wrolpenc` when the
   * typed name has no extension of its own. */
  createEncrypted: (parent: string, name: string, password: string) =>
    invoke<FsEntry>('create_encrypted', { parent, name, password }),
  /**
   * Re-encrypt a file under a new password. The old one is verified rather than taken from the
   * cache: the user is asserting what it is, and acting on a wrong assertion would hand back a
   * file they can no longer open.
   */
  changePassword: (path: string, oldPassword: string, newPassword: string) =>
    invoke<SavedFile>('change_password', { path, oldPassword, newPassword }),
  /** Verify the password and write the plaintext back out as UTF-8. */
  removeEncryption: (path: string, password: string) =>
    invoke<SavedFile>('remove_encryption', { path, password }),
  listDir: (path: string) => invoke<FsEntry[]>('list_dir', { path }),
  /**
   * One modification stamp per folder, in the order asked for. The Explorer holds a folder's
   * stamp between polls: a different number means an entry inside it was created, removed or
   * renamed, and the listing on screen is worth reading again. 0 means the folder is gone.
   */
  dirStamps: (paths: string[]) => invoke<DirStamp[]>('dir_stamps', { paths }),
  /**
   * Pictures in a folder, files only and in natural order (`IMG_2` before `IMG_10`).
   * A recursive listing walks up to four levels and skips `node_modules`/`target`/`dist`/`.git`.
   */
  listImages: (dir: string, recursive: boolean) =>
    invoke<ImageList>('list_images', { dir, recursive }),
  /**
   * The archive format of a file, decided by its first bytes rather than its name, or `null`
   * when it is not an archive this build can open.
   */
  archiveDetect: (path: string) =>
    invoke<string | null>('archive_detect', { path }),
  /**
   * What is inside an archive, read from its index without unpacking anything. `password` is
   * only ever the answer the user just typed: the automatic candidates are tried in Rust.
   */
  listArchive: (path: string, password?: string) =>
    invoke<ArchiveListing>('list_archive', {
      path,
      password: password ?? null
    }),
  /**
   * Unpack an archive into the app's own cache and return where it landed. The copy is
   * read-only in the editor: it is a view of the archive, not a second place to edit it.
   * Asking twice for the same unchanged archive returns the same folder.
   */
  extractArchive: (path: string, password?: string) =>
    invoke<ArchiveExtract>('extract_archive', {
      path,
      password: password ?? null
    }),
  /** Delete one unpacked archive (the folder the Explorer is showing), or all of them. */
  clearArchiveCache: (dir?: string | null) =>
    invoke<void>('clear_archive_cache', { dir: dir ?? null }),
  /**
   * Copy one unpacked file out to `targetDir`, under a name no file there has yet. This is the
   * way a file leaves an archive in an editable form; the copy itself stays untouched.
   */
  exportFromArchive: (path: string, targetDir: string) =>
    invoke<Renamed>('export_from_archive', { path, targetDir }),
  /** The pictures inside one zip, read from its central directory without unpacking it. */
  archiveListImages: (
    archive: string,
    inner: string,
    recursive: boolean,
    password?: string
  ) =>
    invoke<ArchiveImageList>('archive_list_images', {
      archive,
      inner,
      recursive,
      password: password ?? null
    }),
  /** Take one picture out of an archive into a folder the user chose. */
  archiveExportImage: (
    archive: string,
    entry: string,
    targetDir: string,
    password?: string
  ) =>
    invoke<Renamed>('archive_export_image', {
      archive,
      entry,
      targetDir,
      password: password ?? null
    }),
  // ---- Archive password chain -------------------------------------------------------------
  /** Whether a default password is set, and the rule shapes. Never a password itself. */
  archivePasswordState: () =>
    invoke<ArchivePasswordState>('archive_password_state'),
  archiveSetDefaultPassword: (password: string) =>
    invoke<void>('archive_set_default_password', { password }),
  archiveClearDefaultPassword: () =>
    invoke<void>('archive_clear_default_password'),
  archiveSavePasswordRule: (rule: ArchiveRuleInput) =>
    invoke<ArchiveRuleView>('archive_save_password_rule', { rule }),
  archiveDeletePasswordRule: (id: string) =>
    invoke<void>('archive_delete_password_rule', { id }),
  archiveMovePasswordRule: (id: string, delta: number) =>
    invoke<void>('archive_move_password_rule', { id, delta }),
  /** Which rule a name would hit, for the settings panel's test box. */
  archiveTestPasswordRule: (name: string, path: string) =>
    invoke<ArchiveRuleTest>('archive_test_password_rule', { name, path }),
  fileSettingsView: (path: string) =>
    invoke<FileSettingsView>('file_settings_view', { path }),
  saveFileSettings: (path: string, settings: FileSettings) =>
    invoke<FileSettings>('save_file_settings', { path, settings }),
  clearFileSettings: (path: string) =>
    invoke<void>('clear_file_settings', { path }),
  /**
   * Grant the asset protocol read access to one directory, so markdown can render
   * relative images. Called with the opened file's own folder and nothing wider.
   */
  allowAssetDir: (dir: string) => invoke<void>('allow_asset_dir', { dir }),
  /**
   * Render a diagram with a locally installed program, returning SVG.
   *
   * `kind` is `graphviz` or `plantuml`; anything else is refused by the backend before a
   * process is started. The error string is shown to the user as-is, so it is written to be
   * read ("diagram_missing:plantuml" says the program is not installed).
   *
   * The SVG comes back in the colours the source asks for; a dark pane recolours it on the
   * frontend, where the source's own attributes can be reached too.
   */
  renderDiagram: (kind: string, source: string) =>
    invoke<string>('render_diagram', { kind, source }),
  getHistory: () => invoke<HistoryEntry[]>('get_history'),
  removeHistory: (path: string) =>
    invoke<HistoryEntry[]>('remove_history', { path }),
  removeHistoryMany: (paths: string[]) =>
    invoke<HistoryEntry[]>('remove_history_many', { paths }),
  clearHistory: () => invoke<void>('clear_history'),
  getFolderHistory: (group: string) =>
    invoke<FolderHistoryEntry[]>('get_folder_history', { group }),
  recordFolderHistory: (group: string, dir: string) =>
    invoke<void>('record_folder_history', { group, dir }),
  removeFolderHistory: (group: string, path: string) =>
    invoke<FolderHistoryEntry[]>('remove_folder_history', { group, path }),
  getSettings: () => invoke<Settings>('get_settings'),
  saveSettings: (settings: Settings) =>
    invoke<Settings>('save_settings', { settings }),
  getStoreDirs: () => invoke<StoreDirs>('get_store_dirs'),
  createConfigBackup: () => invoke<BackupInfo>('create_config_backup'),
  listConfigBackups: () => invoke<BackupList>('list_config_backups'),
  /** Opens the backup folder in the file manager; the backend resolves it from the setting. */
  openBackupFolder: () => invoke<void>('open_backup_folder'),
  /** Replaces the state files with a snapshot; returns how many were written. */
  restoreConfigBackup: (path: string) =>
    invoke<number>('restore_config_backup', { path }),
  /**
   * Refresh the day's automatic snapshot. `force` is the open/close path, which replaces
   * today's automatic one; without it the hourly check only fills in a missing day. Null
   * means nothing was written.
   */
  maybeAutoBackup: (force = false) =>
    invoke<BackupInfo | null>('maybe_auto_backup', { force }),
  /** Which rule this file is under: the override it carries and what that resolves to. */
  versioningState: (path: string) =>
    invoke<VersionState>('versioning_state', { path }),
  /** `null` lets the file follow the global default again. */
  setVersionOverride: (path: string, mode: string | null) =>
    invoke<VersionState>('set_version_override', { path, mode }),
  /**
   * Record a save. `baseline` is the text the file had before this edit, which only the editor
   * still holds, and the backend writes it first when the file has no history yet. `automatic`
   * says the write came from the timer — the backend decides from the settings whether that counts,
   * so the caller reports rather than judges.
   */
  addVersion: (
    path: string,
    content: string,
    message: string | null,
    baseline: VersionBaseline | null,
    automatic: boolean
  ) =>
    invoke<AppendOutcome>('add_version', {
      path,
      content,
      message,
      baseline,
      automatic
    }),
  getVersions: (path: string) =>
    invoke<VersionEntry[]>('get_versions', { path }),
  /** One version's text, read when it is about to be shown or restored. */
  getVersionContent: (path: string, oid: string) =>
    invoke<string>('get_version_content', { path, oid }),
  listVersions: () => invoke<VersionSummary[]>('list_versions'),
  clearVersions: () => invoke<void>('clear_versions'),
  gitStatus: (root: string) => invoke<GitStatusView>('git_status', { root }),
  gitRepoInfo: (root: string) => invoke<GitRepoInfo>('git_repo_info', { root }),
  gitScanRepos: (root: string, depth: number) =>
    invoke<GitScanView>('git_scan_repos', { root, depth }),
  gitRepoSummary: (root: string) =>
    invoke<GitRepoSummary>('git_repo_summary', { root }),
  gitInit: (root: string) => invoke<void>('git_init', { root }),
  /**
   * A file's two texts for the diff editor. `scope` picks the pair; `oldPath` is the repository
   * path a rename came from, used only for the left-hand lookup.
   */
  gitDiff: (
    root: string,
    path: string,
    scope: GitScope,
    oldPath?: string | null,
    rev?: string | null
  ) =>
    invoke<GitDiffText>('git_diff', {
      root,
      path,
      oldPath: oldPath ?? null,
      scope,
      rev: rev ?? null
    }),
  /** One file's text as one commit holds it, for reading a history file on its own. */
  gitFileAt: (root: string, path: string, rev: string) =>
    invoke<GitFileAt>('git_file_at', { root, path, rev }),
  gitStage: (root: string, paths: string[]) =>
    invoke<void>('git_stage', { root, paths }),
  gitUnstage: (root: string, paths: string[]) =>
    invoke<void>('git_unstage', { root, paths }),
  gitDiscard: (root: string, paths: string[]) =>
    invoke<void>('git_discard', { root, paths }),
  /** The repository's own exclude file and the index's assume-unchanged bit. */
  gitLocalState: (path: string) =>
    invoke<GitLocalPathState>('git_local_state', { path }),
  gitLocalIgnore: (path: string) => invoke<void>('git_local_ignore', { path }),
  /** Append the path to the repository's tracked `.gitignore` instead of `info/exclude`. */
  gitRepoIgnore: (path: string) => invoke<void>('git_repo_ignore', { path }),
  gitLocalAddIgnore: (root: string, pattern: string) =>
    invoke<void>('git_local_add_ignore', { root, pattern }),
  gitLocalUnignore: (root: string, pattern: string) =>
    invoke<void>('git_local_unignore', { root, pattern }),
  gitAssumeUnchanged: (root: string, paths: string[], enabled: boolean) =>
    invoke<number>('git_assume_unchanged', { root, paths, enabled }),
  gitLocalView: (root: string) =>
    invoke<GitLocalView>('git_local_view', { root }),
  gitExcludeOpen: (root: string) =>
    invoke<string>('git_exclude_open', { root }),
  /** Commits what is staged. Nothing is added on the way; `amend` replaces HEAD instead. */
  gitCommit: (root: string, message: string, amend: boolean) =>
    invoke<GitCommitResult>('git_commit', { root, message, amend }),
  /** The message of the commit HEAD points at; null on an unborn branch. */
  gitHeadCommit: (root: string) =>
    invoke<GitHeadCommit | null>('git_head_commit', { root }),
  /** `all` walks every branch, tag and remote-tracking ref instead of HEAD alone. */
  gitLog: (root: string, limit?: number, skip?: number, all = false) =>
    invoke<GitLogEntry[]>('git_log', {
      root,
      limit: limit ?? null,
      skip: skip ?? null,
      all
    }),
  /**
   * One page of history for the management page. `scope` is `all`, `head` or `ref:<name>`;
   * `text` matches the message, the author's name or email, or the start of the hash; `path`
   * keeps only the commits that changed that one file.
   */
  gitLogPage: (
    root: string,
    limit?: number,
    skip?: number,
    scope?: string | null,
    text?: string | null,
    path?: string | null
  ) =>
    invoke<GitLogPage>('git_log_page', {
      root,
      limit: limit ?? null,
      skip: skip ?? null,
      scope: scope ?? null,
      text: text ?? null,
      path: path ?? null
    }),
  gitCommitFiles: (root: string, rev: string) =>
    invoke<GitCommitFile[]>('git_commit_files', { root, rev }),
  /** Change counts for a page of commits; one tree diff per entry, so ask only for rows shown. */
  gitCommitStats: (root: string, oids: string[]) =>
    invoke<CommitStats[]>('git_commit_stats', { root, oids }),
  /** One patch holding the named commits, in the order given, for saving as a file. */
  gitCommitPatch: (root: string, oids: string[]) =>
    invoke<string>('git_commit_patch', { root, oids }),
  /** Which hooks a repository has; a commit with any of them goes through the system git. */
  gitHooks: (root: string) => invoke<GitHooksInfo>('git_hooks', { root }),
  /** The user's first `~/.ssh/id_*`, for prefilling the private-key dialog. */
  gitDefaultSshKey: () => invoke<string | null>('git_default_ssh_key'),
  gitBranches: (root: string) =>
    invoke<GitBranchInfo[]>('git_branches', { root }),
  gitCreateBranch: (root: string, name: string, checkout: boolean, at: string | null) =>
    invoke<void>('git_create_branch', { root, name, checkout, at }),
  gitSwitchBranch: (root: string, name: string) =>
    invoke<void>('git_switch_branch', { root, name }),
  gitDeleteBranch: (root: string, name: string, force = false) =>
    invoke<void>('git_delete_branch', { root, name, force }),
  gitReset: (root: string, oid: string, mode: string) =>
    invoke<void>('git_reset', { root, oid, mode }),
  gitCheckoutCommit: (root: string, oid: string) =>
    invoke<void>('git_checkout_commit', { root, oid }),
  gitDeleteTag: (root: string, name: string) =>
    invoke<void>('git_delete_tag', { root, name }),
  gitCreateTag: (
    root: string,
    name: string,
    message: string | null,
    oid: string | null
  ) => invoke<void>('git_create_tag', { root, name, message, oid }),
  gitRemotes: (root: string) => invoke<GitRemote[]>('git_remotes', { root }),
  /**
   * One byte range of a file, for a viewer that decodes content itself (the PDF reader).
   * `end` is exclusive; a range running past the file is cut at its end.
   */
  readFileRange: (path: string, begin: number, end: number) =>
    invoke<ArrayBuffer>('read_file_range', { path, begin, end }),
  /** Add a remote, or move an existing one to a new URL; returns the updated list. */
  gitRemoteSave: (root: string, name: string, url: string) =>
    invoke<GitRemote[]>('git_remote_save', { root, name, url }),
  gitRemoteRemove: (root: string, name: string) =>
    invoke<GitRemote[]>('git_remote_remove', { root, name }),
  /** Rename a remote; the tracking refs and the branches that track it move with the name. */
  gitRemoteRename: (root: string, name: string, newName: string) =>
    invoke<GitRemote[]>('git_remote_rename', { root, name, newName }),
  /** Choose the remote this clone falls back to; null clears the choice. */
  gitRemoteSetDefault: (root: string, name: string | null) =>
    invoke<GitRemote[]>('git_remote_set_default', { root, name }),
  /** Long operations take an `opId` so `git_cancel` can stop them, and stream progress. */
  gitFetch: (
    root: string,
    remote: string | null,
    opId: string,
    onProgress: (progress: GitProgress) => void
  ) => {
    const channel = new Channel<GitProgress>()
    channel.onmessage = onProgress
    return invoke<GitRepoInfo>('git_fetch', {
      root,
      remote,
      opId,
      onProgress: channel
    })
  },
  gitPull: (
    root: string,
    remote: string | null,
    opId: string,
    onProgress: (progress: GitProgress) => void
  ) => {
    const channel = new Channel<GitProgress>()
    channel.onmessage = onProgress
    return invoke<GitPullOutcome>('git_pull', {
      root,
      remote,
      opId,
      onProgress: channel
    })
  },
  /**
   * Push the current branch. `tags` sends every tag along; `force` lets each ref it sends
   * move somewhere that is not a fast-forward, which is what a rewritten history needs.
   */
  gitPush: (
    root: string,
    remote: string | null,
    opId: string,
    options: { tags?: boolean; force?: boolean },
    onProgress: (progress: GitProgress) => void
  ) => {
    const channel = new Channel<GitProgress>()
    channel.onmessage = onProgress
    return invoke<GitPushOutcome>('git_push', {
      root,
      remote,
      tags: options.tags === true,
      force: options.force === true,
      opId,
      onProgress: channel
    })
  },
  /** Clone into `<parent>/<name>`; resolves with the new work tree's path. */
  gitClone: (
    url: string,
    parent: string,
    name: string,
    opId: string,
    onProgress: (progress: GitProgress) => void
  ) => {
    const channel = new Channel<GitProgress>()
    channel.onmessage = onProgress
    return invoke<string>('git_clone', {
      url,
      parent,
      name,
      opId,
      onProgress: channel
    })
  },
  gitCancel: (opId: string) => invoke<void>('git_cancel', { opId }),
  /** The stored key of one endpoint, decrypted for display; "" when none is stored. */
  aiKey: (endpointId: string) => invoke<string>('ai_key', { endpointId }),
  aiSetKey: (endpointId: string, key: string) =>
    invoke<void>('ai_set_key', { endpointId, key }),
  aiClearKey: (endpointId: string) =>
    invoke<void>('ai_clear_key', { endpointId }),
  /** Model ids the endpoint lists at `GET /models`, sorted. */
  aiModels: (endpointId: string) =>
    invoke<string[]>('ai_models', { endpointId }),
  /** Stream a commit message for what is staged. Cancellable via `aiCancel`. */
  aiCommitMessage: (
    root: string,
    opId: string,
    onEvent: (event: AiCommitEvent) => void
  ) => {
    const channel = new Channel<AiCommitEvent>()
    channel.onmessage = onEvent
    return invoke<void>('ai_commit_message', { root, opId, onEvent: channel })
  },
  /** Stream one chat answer. Cancellable via `aiCancel`. */
  aiChat: (request: AiChatRequest, onEvent: (event: AiChatEvent) => void) => {
    const channel = new Channel<AiChatEvent>()
    channel.onmessage = onEvent
    return invoke<void>('ai_chat', { request, onEvent: channel })
  },
  /** One non-streaming inline completion. Cancellable via `aiCancel`. */
  aiComplete: (
    opId: string,
    prefix: string,
    suffix: string,
    language: string
  ) => invoke<string>('ai_complete', { opId, prefix, suffix, language }),
  /** Stream a replacement for the selection. Cancellable via `aiCancel`. */
  aiEdit: (request: AiEditRequest, onEvent: (event: AiChatEvent) => void) => {
    const channel = new Channel<AiChatEvent>()
    channel.onmessage = onEvent
    return invoke<void>('ai_edit', { request, onEvent: channel })
  },
  /** One non-streaming turn with the current-file tools. Cancellable via `aiCancel`. */
  aiFilesTurn: (opId: string, messages: AiWireMessage[]) =>
    invoke<AiFilesTurn>('ai_files_turn', { opId, messages }),
  /** The effective notes folder: the chosen one, or the app's own. */
  notesDir: () => invoke<string>('notes_dir'),
  /** Every top-level `.md` in that folder, newest first. */
  listNotes: () => invoke<NoteMeta[]>('list_notes'),
  createNote: (title: string) => invoke<NoteMeta>('create_note', { title }),
  /** Rewrite only the header; the body is left byte for byte. */
  setNoteMeta: (path: string, meta: NoteMetaUpdate) =>
    invoke<NoteMeta>('set_note_meta', { path, meta }),
  /** Remove the file and its draft; false when it was already gone. */
  deleteNote: (path: string) => invoke<boolean>('delete_note', { path }),
  /** OCR languages Windows can recognize; `ocr_unsupported` off Windows. */
  ocrLanguages: () => invoke<OcrLanguage[]>('ocr_languages'),
  /** Recognize one picture. `language` is a tag from `ocrLanguages`, or null for the profile. */
  ocrImage: (source: OcrSource, language: string | null) =>
    invoke<OcrImage>('ocr_image', { source, language }),
  /** The saved conversations; an empty store on a machine that never opened the panel. */
  aiSessions: () => invoke<AiSessionStore>('ai_sessions'),
  /** Replace the whole store; the backend applies the caps before writing. */
  aiSaveSessions: (sessions: AiSessionStore) =>
    invoke<void>('ai_save_sessions', { sessions }),
  aiCancel: (opId: string) => invoke<void>('ai_cancel', { opId }),
  gitConflictSides: (root: string, path: string) =>
    invoke<GitConflictSides>('git_conflict_sides', { root, path }),
  /** `choice` is `ours`, `theirs` or `markers`. */
  gitResolveConflict: (root: string, path: string, choice: string) =>
    invoke<void>('git_resolve_conflict', { root, path, choice }),
  /** Write an arbitrary resolution over the working tree and mark the path resolved. */
  gitWriteResolution: (root: string, path: string, content: string) =>
    invoke<SavedFile>('git_write_resolution', { root, path, content }),
  /** Resolve by removing the file (the chosen side is a deletion). */
  gitDeleteResolution: (root: string, path: string) =>
    invoke<void>('git_delete_resolution', { root, path }),
  gitMergeAbort: (root: string) => invoke<void>('git_merge_abort', { root }),
  gitAuthView: () => invoke<GitAuthView>('git_auth_view'),
  gitSaveHttps: (host: string, username: string, secret: string) =>
    invoke<void>('git_save_https', { host, username, secret }),
  gitSaveSsh: (
    host: string,
    keyPath: string,
    passphrase: string | null,
    rememberPassphrase: boolean
  ) =>
    invoke<void>('git_save_ssh', {
      host,
      keyPath,
      passphrase,
      rememberPassphrase
    }),
  gitForgetCredential: (host: string) =>
    invoke<void>('git_forget_credential', { host }),
  gitSaveIdentity: (name: string, email: string) =>
    invoke<void>('git_save_identity', { name, email }),
  gitClearIdentity: () => invoke<void>('git_clear_identity'),
  gitTrustHost: (host: string, fingerprint: string) =>
    invoke<void>('git_trust_host', { host, fingerprint }),
  gitForgetHost: (host: string) => invoke<void>('git_forget_host', { host }),
  /** Accept one HTTPS certificate the system refused, until it is forgotten or it changes. */
  gitTrustCert: (host: string, fingerprint: string) =>
    invoke<void>('git_trust_cert', { host, fingerprint }),
  gitForgetCert: (host: string) => invoke<void>('git_forget_cert', { host }),
  getGroups: () => invoke<GroupStore>('get_groups'),
  saveGroups: (store: GroupStore) =>
    invoke<GroupStore>('save_groups', { store }),
  /**
   * The view an Office document was last left in: the sheet, whether its records view was on,
   * how that view was set up, and the item it was showing. `null` when never changed.
   */
  getOfficeState: (path: string) =>
    invoke<OfficeState | null>('get_office_state', { path }),
  /** Remember that view, or clear it when the state is the default one. */
  saveOfficeState: (path: string, state: OfficeState) =>
    invoke<void>('save_office_state', { path, state }),
  /** Where this PDF was last left; null when it has never been read on this machine. */
  getPdfPosition: (path: string) =>
    invoke<PdfPosition | null>('get_pdf_position', { path }),
  savePdfPosition: (path: string, page: number, ratio: number) =>
    invoke<void>('save_pdf_position', { path, page, ratio }),
  /** Everything the video player remembers: places, hand-made orders and its own settings. */
  videoState: () => invoke<VideoStore>('video_state_get'),
  /** Replace one video's place; a place of zero on a video never watched forgets it. */
  videoProgressSave: (
    path: string,
    position: number,
    duration: number,
    played: boolean
  ) =>
    invoke<void>('video_progress_save', {
      path,
      position,
      duration,
      played
    }),
  /** Replace a folder's hand-made order; an empty list forgets it. */
  videoOrderSave: (dir: string, order: string[]) =>
    invoke<void>('video_order_save', { dir, order }),
  videoPrefsSave: (prefs: VideoPrefs) =>
    invoke<void>('video_prefs_save', { prefs }),
  /** Start playing a video on an Android device (USB via adb reverse, or local discovery). */
  androidCastStart: (
    path: string,
    playlist: CastPlaylistItem[],
    position?: number
  ) =>
    invoke<AndroidCastState>('android_cast_start', {
      path,
      playlist,
      position: position ?? null
    }),
  /** Send one playback command to the casting session. */
  androidCastCommand: (action: string, value?: number, path?: string) =>
    invoke<AndroidCastState>('android_cast_command', {
      action,
      value: value ?? null,
      path: path ?? null
    }),
  /** Replace the cast playlist with the player's current playlist (order included). */
  androidCastPlaylist: (items: CastPlaylistItem[]) =>
    invoke<AndroidCastState>('android_cast_playlist', { items }),
  /** Re-run the adb reverse setup and try to launch the Android client. */
  androidCastPrepare: () => invoke<AndroidCastState>('android_cast_prepare'),
  /** Change the cast server's listening port and pairing PIN. */
  androidCastConfig: (port: number, pin: string) =>
    invoke<AndroidCastState>('android_cast_config', { port, pin }),
  /** The active casting session, or null when nothing is being cast. */
  androidCastState: () =>
    invoke<AndroidCastState | null>('android_cast_state'),
  androidCastStop: () => invoke<void>('android_cast_stop'),
  /** Put one video on the playlist; false when it was already there. */
  videoPlaylistAdd: (path: string) =>
    invoke<boolean>('video_playlist_add', { path }),
  /** Take one video off the playlist; `dir` names the folder whose listing still holds it. */
  videoPlaylistRemove: (path: string, dir: string) =>
    invoke<void>('video_playlist_remove', { path, dir }),
  /** Forget paths that are no longer on disk. */
  videoPlaylistForget: (paths: string[]) =>
    invoke<void>('video_playlist_forget', { paths }),
  /** Create a named playlist; resolves its new id. */
  videoNamedListCreate: (name: string) =>
    invoke<string>('video_named_list_create', { name }),
  videoNamedListRename: (id: string, name: string) =>
    invoke<void>('video_named_list_rename', { id, name }),
  videoNamedListDelete: (id: string) =>
    invoke<void>('video_named_list_delete', { id }),
  /** Replace a named playlist's paths (also used for manual order and row removal). */
  videoNamedListItems: (id: string, paths: string[]) =>
    invoke<void>('video_named_list_items', { id, paths }),
  /** Add many paths to a list (empty id = default list); resolves how many were new. */
  videoPlaylistAddMany: (id: string, paths: string[]) =>
    invoke<number>('video_playlist_add_to', { id, paths }),
  /** Remove many paths from a list (empty id = default list). */
  videoPlaylistRemoveMany: (id: string, paths: string[]) =>
    invoke<void>('video_playlist_remove_from', { id, paths }),
  transferTabs: (store: GroupStore, transfer: TabTransfer) =>
    invoke<GroupStore>('transfer_tabs', { store, transfer }),
  getWindowState: () => invoke<WindowState | null>('get_window_state'),
  saveWindowState: (state: WindowState) =>
    invoke<WindowState>('save_window_state', { state }),
  planWindowPlacement: (state: WindowState, monitors: MonitorRect[]) =>
    invoke<Placement>('plan_window_placement', { state, monitors }),
  contextMenuTarget: (extensions: string[]) =>
    invoke<MenuTarget>('context_menu_target', { extensions }),
  installContextMenu: (extensions: string[], excluded: string[]) =>
    invoke<string>('install_context_menu', { extensions, excluded }),
  uninstallContextMenu: (extensions: string[]) =>
    invoke<void>('uninstall_context_menu', { extensions })
}

/**
 * `openUrl` hands a URL to the OS default application. The `opener:default` capability already
 * scopes it to `http`, `https`, `mailto` and `tel`, so a document cannot name an application.
 *
 * `openPath` is the wider of the two — it hands a filesystem path to whatever the OS has
 * registered for it — so it is granted separately and used only for folders the backend named:
 * the two in `getStoreDirs`. A path from anywhere else never reaches it. The backup folder is
 * opened by the backend instead (`openBackupFolder`), because it can be a folder the user
 * picked, which a compile-time allow-list cannot cover.
 */
export { invoke, listen, open, save, revealItemInDir, openUrl, openPath }

const fileFilters = () => [{ name: t('dialog.allFiles'), extensions: ['*'] }]

export function pickFiles(defaultPath?: string): Promise<string[]> {
  return open({ multiple: true, filters: fileFilters(), defaultPath }).then(
    (r) => (Array.isArray(r) ? r : r ? [r] : [])
  )
}

/** One file, for a flow that needs a second path (currently: pick the other side of a diff). */
export function pickFile(): Promise<string | null> {
  return open({ multiple: false, filters: fileFilters() }).then((r) =>
    typeof r === 'string' ? r : null
  )
}

export function pickSaveAs(defaultPath?: string): Promise<string | null> {
  return save({ filters: fileFilters(), defaultPath }).then((r) => r ?? null)
}

export function pickFolder(defaultPath?: string): Promise<string | null> {
  return open({ directory: true, defaultPath }).then((r) =>
    typeof r === 'string' ? r : null
  )
}

/** Backend errors arrive as "code" or "code:detail"; other throws carry a message. */
export function errorMessage(e: unknown): string {
  if (typeof e === 'string') return translateError(e)
  if (e instanceof Error) return e.message
  return String(e)
}

/**
 * Copy text to the clipboard.
 *
 * `navigator.clipboard` is unavailable outside a secure context, which includes a Tauri
 * window served from a custom scheme, so the `execCommand` path is kept as a real
 * fallback rather than as legacy. It has to run inside the user gesture, so callers
 * should invoke this directly from a click handler.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  }
}

/** Path of the directory containing `path`, or "." when there is no parent. */
/** A UNC share root, e.g. `\\server\share`. There is nothing above one. */
const UNC_SHARE = /^\\\\[^\\]+\\[^\\]+$/

/**
 * Parent directory of a path, or `""` when the path is already a root.
 *
 * The awkward cases are all Windows ones. Stripping the last segment from `C:\Users`
 * leaves `C:`, which is not the root but the drive's *current directory*, so the
 * separator has to go back on; and `C:\` itself must report no parent rather than
 * returning itself. A bare `C:` designator and a UNC share root likewise have no parent.
 */
export function parentOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  if (/^[A-Za-z]:$/.test(trimmed) || UNC_SHARE.test(trimmed)) return ''
  const cut = trimmed.replace(/[\\/][^\\/]*$/, '')
  // Nothing was stripped, so the path was a bare name: `foo` is its own non-parent.
  if (cut === trimmed) return ''
  if (/^[A-Za-z]:$/.test(cut)) return `${cut}\\`
  return UNC_SHARE.test(cut) ? '' : cut
}
