import type { Monaco } from '@monaco-editor/loader'
import type { editor } from 'monaco-editor'
import type { Draft, FileSettings, GitLogEntry } from './tauri'

export interface Tab {
  id: number
  /** Normalized absolute path from the backend, or untitled://xxx for new files. */
  path: string
  name: string
  language: string
  /** Baseline content on disk, used to decide whether the tab is dirty. */
  original: string
  /**
   * Modification time that `original` was read at, epoch milliseconds; undefined for a buffer
   * that never came off disk. It belongs to the baseline, so anything that moves `original`
   * moves this with it — a stat that disagrees means another program wrote the file.
   */
  mtime?: number
  dirty: boolean
  /**
   * Text to seed the Monaco model with when it is first created. Only restored scratch
   * tabs use it: their content has no draft file to come back from.
   */
  initialValue?: string
  isSettings?: boolean
  /**
   * A file with no text buffer: a picture the previews draw, or a PDF the reader draws. Its
   * bytes are never decoded, so `original` is empty and any edit would be nonsense: the file
   * is only ever drawn, never saved from the tab.
   */
  isBinary?: boolean
  /**
   * The editor could not read this file as text (too large, undecodable, a foreign container,
   * or binary content). `original` is empty and nothing here is ever saved, drafted or
   * versioned; the tab exists so the failure can be read and handed to another app.
   */
  unopenable?: { error: string }
  /**
   * The tab shows the file's bytes as a hex dump instead of its text. It is not a file tab:
   * the bytes are read a range at a time by the viewer, there is no model, draft or save, and
   * the editor keeps the last document mounted behind it. `path` is the real file.
   */
  hex?: boolean
  /**
   * The archive this file came out of, when the tab was opened from an unpacked copy. The copy
   * is a view: the tab is read-only, saving is refused with a word about why, and the way to
   * change the file is to export it somewhere first.
   */
  archiveSource?: { archive: string; entry: string }
  /**
   * Text that is a view of a moment rather than a document of its own: a commit's copy of a
   * file. The editor is read-only over it, and nothing here is saved, drafted or versioned —
   * the way to keep a copy is to save the text somewhere as a new file.
   */
  readonly?: boolean
  /**
   * A read-only side-by-side diff. The text is a snapshot taken when the comparison was
   * started: the pair has no model of its own, so it is never dirty and never carries a draft.
   */
  compare?: ComparePair
  /** A three-way merge of one conflicted path. Not a file tab: nothing here is saved by the
   * editor's own save path, and it is never part of the group store. */
  merge?: MergeTabData
  /**
   * A whole-folder picture view rather than a file. `path` is `gallery://<folder>` and the
   * tab has no buffer, no draft and no save: everything that looks for a file has to skip it,
   * which is what `isFileTab` does.
   */
  gallery?: {
    dir: string
    /** The picture the gallery was opened from, so "browse this folder" lands on it. */
    startPath?: string
    /**
     * The zip the pictures live in, when they are read in place rather than from a folder.
     * `dir` is then the folder inside the archive, and `path` names both.
     */
    archive?: string
    /** Whether the first listing should include subfolders. */
    recursive?: boolean
  }
  /**
   * A commit's changed files and their diffs, read-only. The tab keeps the repository root
   * because the panel may switch to another repository while this one stays open.
   */
  commit?: CommitTabData
  /**
   * The full-width Git management page. One per group, whose `path` is the key `git://page` —
   * never a file, so `isFileTab` keeps it out of every save, draft and version path.
   */
  gitPage?: boolean
  /**
   * The file whose history the Git page was opened to show, and the repository it belongs to.
   * The filter only applies while the page's selected repository is the same one.
   */
  gitPageFilter?: { root: string; path: string }
  /**
   * Encoding the file on disk turned out to be, and whether it carried a BOM. A save
   * must write the same encoding back or a legacy file comes out mangled.
   */
  encoding: string
  bom: boolean
  /** Size on disk in bytes; null when there is no file yet (untitled, settings). */
  bytes: number | null
  /** This file's overrides of the global editor view settings; null means "inherit". */
  fileSettings: FileSettings
  /**
   * The file on disk is an encrypted container. `bytes` and `mtime` then describe the
   * ciphertext, which is what a save has to beat when it checks that nobody else wrote it.
   */
  encrypted?: boolean
  /**
   * Encrypted with no key this session can reach, so a read of it comes back empty and a
   * write is refused until a password is accepted. Text already on screen stays: locking
   * stops what happens next, it does not take back what was legitimately decrypted.
   */
  locked?: boolean
}

/**
 * A locked tab the text never reached: opened encrypted, no password accepted yet, so its
 * buffer is empty because nothing was decrypted into it. This is the state that gets an
 * overlay.
 *
 * The empty baseline is what tells the two locked states apart, and it is exact rather than
 * a guess — a tab locked *after* being read holds the plaintext in `original`, so covering
 * it would hide the user's own document. An encrypted file whose plaintext really is empty
 * unlocks to `locked: false` and never comes here.
 */
export function isLockedBlank(tab: Tab): boolean {
  return !!tab.locked && tab.original === ''
}

/**
 * One side of a comparison: the content it is, plus the text to show for it.
 *
 * `kind` records where the content came from, and it is part of the side's identity
 * (`sideKey`): a file's unsaved buffer and the file on disk share a path but are two
 * different things, and comparing one against the other — the same-file case — must
 * neither collide with another pair nor collapse when the two sides are swapped.
 */
export interface CompareSide {
  path: string
  name: string
  content: string
  language: string
  /**
   * Where the text came from. A version is a third answer rather than a variety of `disk`: its
   * content is a snapshot the file no longer holds, and two versions of one file have to land on
   * two different diff models.
   */
  kind: 'buffer' | 'disk' | 'version' | 'git'
  /** The version this side was read from, present when `kind` is `version`. */
  oid?: string
}

/** Identity of one side of a comparison, in the same shape for a side or a source. */
export function sideKey(
  kind: CompareSide['kind'],
  path: string,
  oid?: string
): string {
  return `${kind}:${pathKey(path)}${oid ? `:${oid}` : ''}`
}

/**
 * The key of one row in a Git status list: staged and unstaged rows of the same path are
 * different changes, so the scope leads the key rather than the path standing on its own.
 */
export function gitStatusRowKey(
  scope: 'workdir' | 'index',
  path: string
): string {
  return `${scope}:${pathKey(path)}`
}

/** The key of one file under a commit: the same path in two commits is two different rows. */
export function gitCommitFileRowKey(oid: string, path: string): string {
  return `commit:${oid}:${pathKey(path)}`
}

/**
 * The Git list row the comparison on screen was opened from, or null for any other comparison.
 *
 * Read off the pair's Git sides rather than kept as a selection beside the list, so switching
 * between comparison tabs or closing one moves the highlight with what is actually shown.
 */
export function activeGitDiffRowKey(
  pair: ComparePair | undefined
): string | null {
  if (!pair || pair.left.kind !== 'git' || pair.right.kind !== 'git') {
    return null
  }
  const { oid, path } = pair.left
  if (!oid) return null
  if (oid.startsWith('workdir:')) return gitStatusRowKey('workdir', path)
  if (oid.startsWith('index:')) return gitStatusRowKey('index', path)
  // A commit's sides carry the commit oid before the `:l:` / `:r:` tag, whichever way the
  // comparison is ordered. The hash never contains a colon, so the tag separates it from the
  // blob oid that follows.
  const match = /^([^:]+):[lr]:/.exec(oid)
  if (!match) return null
  return gitCommitFileRowKey(match[1], path)
}

/**
 * Which source a side of a comparison is read from: a file off the disk, or the live
 * buffer of an open tab. The buffer variant carries the tab's path as well as its id
 * so a source can be keyed (`sideKey`) without a tab lookup.
 */
export type CompareRef =
  | { kind: 'disk'; path: string }
  | { kind: 'buffer'; tabId: number; path: string }

export interface ComparePair {
  left: CompareSide
  right: CompareSide
}

/** The three texts and the file metadata a three-way merge tab needs. */
export interface MergeTabData {
  /** Repository work tree, for the write-back commands. */
  root: string
  /** Absolute path of the conflicted file. */
  path: string
  base: string | null
  ours: string | null
  theirs: string | null
  /** Working-tree text with markers; never empty for a file that exists. This is the live
   * snapshot the tab keeps across mounts. */
  merged: string
  /** The text the file had when the tab opened, for the dirty comparison. */
  originalMerged: string
  binary: boolean
  encoding: string
  bom: boolean
  eol: string
  tooLarge: boolean
  /** Regions a three-way merge settled before the view opened; 0 when git's markers stand. */
  autosolved?: number
}

/**
 * What the sidebar shows. Every place that used to ask `view === "history" ? … : …` has to
 * name the extra views: a fallback would file one under explorer and say nothing about it.
 */
export type SidebarView = 'explorer' | 'history' | 'notes' | 'versions' | 'git'

/**
 * How a git status letter is coloured in the Explorer. `ignored` is not a change: it says the
 * path is on disk but out of the repository's mind, and it is drawn as a dimmed `!`.
 */
export type GitMarkTone =
  | 'add'
  | 'mod'
  | 'del'
  | 'ren'
  | 'conflict'
  | 'type'
  | 'ignored'

/** One changed path as the Explorer decorates it. */
export interface GitMark {
  letter: string
  tone: GitMarkTone
  /** True when that letter comes from the index rather than the working tree. */
  staged: boolean
}

/**
 * An app-level action the editor's own right-click menu can ask for. The editor holds no tab
 * state, so it only names the action; `App` decides what it means for the tab it came from.
 */
export type EditorMenuCommand =
  | 'save'
  | 'reload'
  | 'compareSaved'
  | 'compare'
  | 'createVersion'
  | 'encryptSaveAs'
  | 'changePassword'
  | 'removeEncryption'
  | 'reveal'
  | 'copyPath'
  | 'showInSidebar'
  | 'toggleMinimap'
  | 'togglePreview'
  | 'fileSettings'
  | 'close'

/**
 * A tab backed by a real file the user can edit. Settings, comparison and gallery tabs are
 * not: they have no editable model, so everything that saves, drafts or counts edits must
 * skip them. Getting this wrong is silent — a comparison would try to save itself.
 */
export function isFileTab(tab: Tab): boolean {
  return (
    !tab.isSettings &&
    !tab.compare &&
    !tab.gallery &&
    !tab.merge &&
    !tab.commit &&
    !tab.gitPage &&
    // A hex view reads the bytes, it does not hold the document: it has no model, no draft
    // and nothing to save, and the editor must keep showing the file behind it.
    !tab.hex
  )
}

/**
 * The comparison tab a new comparison would replace: the one on screen when it is a comparison,
 * otherwise the rightmost one. New tabs append, so the rightmost is the most recently opened.
 */
export function compareReplaceTarget(
  tabs: Tab[],
  activeId: number | null
): Tab | null {
  const compareTabs = tabs.filter((tab) => !!tab.compare)
  if (compareTabs.length === 0) return null
  return (
    compareTabs.find((tab) => tab.id === activeId) ??
    compareTabs[compareTabs.length - 1]
  )
}

/** The repository and log row a commit tab was opened from. */
export interface CommitTabData {
  /** Work tree the commit belongs to; the tab keeps working when the panel switches away. */
  root: string
  entry: GitLogEntry
}

/**
 * The line ending a text came with, in the spelling the settings use: its first break. Empty
 * when the text has no break in it at all.
 */
/**
 * Whether two texts are the same document. Monaco gives every model one line ending and
 * normalizes a file with mixed breaks when it loads; a file that came with mixed breaks would
 * otherwise look edited forever even though every line is unchanged.
 */
export function sameDocumentText(a: string, b: string): boolean {
  if (a === b) return true
  return a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n')
}

export function firstEolOf(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\r') return text[i + 1] === '\n' ? 'crlf' : 'cr'
    if (text[i] === '\n') return 'lf'
  }
  return ''
}

/**
 * The two endings this app can offer. A carriage return on its own is not among them because
 * Monaco's model joins its lines with LF or CRLF and nothing else — a choice it cannot type is
 * a choice its status bar would have to lie about.
 */
export const LINE_ENDINGS = ['lf', 'crlf'] as const

/**
 * The line endings this tab is written with.
 *
 * One rule answers two questions — what the buffer is set to, and what the status bar says a
 * save will do — because a chip that guesses is worse than no chip. An override wins; a file
 * that came with breaks keeps them, which is what makes the global setting safe to change
 * around a folder written some other way; only a file with none takes that setting. A file
 * whose breaks are lone carriage returns becomes LF, which is what the editor already writes.
 */
export function lineEndingFor(
  tab: { original: string; fileSettings: FileSettings },
  defaultEol: string
): string {
  const wanted =
    tab.fileSettings.lineEnding ?? (firstEolOf(tab.original) || defaultEol)
  return wanted.toLowerCase() === 'crlf' ? 'crlf' : 'lf'
}

/**
 * Monaco's `EndOfLineSequence` member for one of the two names, taken off the editor instance
 * rather than imported: the loader hands the namespace over at mount and that is the only copy
 * of those two values worth depending on.
 */
export function eolSequence(
  sequences: { LF: number; CRLF: number },
  choice: string
): number {
  return choice === 'crlf' ? sequences.CRLF : sequences.LF
}

/** Added and removed line counts of a comparison, as Monaco reports them. */
export interface DiffStats {
  added: number
  removed: number
}

export interface EditorHandle {
  editor: editor.IStandaloneCodeEditor
  monaco: Monaco
}

/**
 * The rewrite actions the selection menu offers. Every one of them opens in the inline-edit
 * preview: the document changes only when the reader accepts the answer there.
 */
export type AiEnhanceAction =
  | 'optimize'
  | 'polish'
  | 'expand'
  | 'shorten'
  | 'translateEn'
  | 'translateZh'
  | 'comment'

/** A non-empty editor selection, handed to the AI as the context of one question. */
export interface AiSelection {
  text: string
  startLine: number
  endLine: number
}

/** Monaco cursor position (structural, so it does not depend on internal type names). */
export interface CursorPos {
  lineNumber: number
  column: number
}

export interface PendingRestore {
  tabId: number
  path: string
  name: string
  draft: Draft
}

/** Comparison key for paths: Windows is case-insensitive, separators unified. */
export function pathKey(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase()
}

/**
 * Live counters shown in the status bar. Reported as one snapshot so the selection
 * figures and the document total can never disagree for a frame.
 */
export interface EditStats {
  /** Selected characters across all cursors; 0 when nothing is selected. */
  selectionChars: number
  /** Line span of the selection; 1 for a single-line selection, 0 when empty. */
  selectionLines: number
  /** Whole-document length, newlines included. */
  totalChars: number
}
